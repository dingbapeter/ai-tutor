import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LlamaCppChatProvider } from "../src/providers/llamacpp.js";
import { WhisperSttProvider } from "../src/providers/whisper.js";
import { KokoroTtsProvider } from "../src/providers/kokoro.js";
import { RoutingTtsProvider } from "../src/providers/tts-router.js";
import { createGatewayFromEnv } from "../src/config.js";
import { HostedChatProvider } from "../src/providers/hosted.js";
import { TutorBusyError } from "../src/queue.js";

/**
 * Protocol tests: stub servers speak the EXACT wire formats of llama.cpp
 * (OpenAI-compatible SSE), faster-whisper-server, and kokoro-fastapi —
 * including the nasty case of a JSON payload split across TCP chunks —
 * so adapter bugs surface here, not on deploy day.
 */

function sseChunk(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
}

let server: Server;
let base: string;
// The gate on the model box checks x-brain-key; these tests prove every
// adapter presents it when configured (and stays silent when not).
const seenKeys: Record<string, string | undefined> = {};
const hosted: { auth?: string; brainKey?: string; model?: string } = {};

beforeAll(async () => {
  server = createServer(async (req, res) => {
    seenKeys[req.url ?? ""] = req.headers["x-brain-key"] as string | undefined;
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sseChunk("Hello "));
      // Split ONE SSE event across two writes mid-JSON to prove buffering.
      const evt = sseChunk("world");
      res.write(evt.slice(0, 15));
      await new Promise((r) => setTimeout(r, 20));
      res.write(evt.slice(15));
      res.write(sseChunk("!"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    // A hosted service: bearer key, its own version path, comments on the stream, and a rate limit.
    if (req.url === "/openai/v1/chat/completions") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; stream?: boolean };
      hosted.auth = req.headers.authorization;
      hosted.brainKey = req.headers["x-brain-key"] as string | undefined;
      hosted.model = body.model;
      if (body.model === "too-fast") {
        res.writeHead(429, { "retry-after": "7" }).end("slow down");
        return;
      }
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "Monday: Maths 8:00" } }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": keep-alive\n\n");
      res.write(sseChunk("Seven "));
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n`);
      res.write(sseChunk("times eight."));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (req.url === "/v1/audio/transcriptions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "two x plus three equals eleven" }));
      return;
    }
    if (req.url === "/v1/audio/speech") {
      res.writeHead(200, { "content-type": "audio/mpeg" });
      res.end(Buffer.from([0xff, 0xfb, 0x90, 0x00]));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("LlamaCppChatProvider", () => {
  it("streams and reassembles SSE deltas, surviving mid-JSON chunk splits", async () => {
    const provider = new LlamaCppChatProvider(base);
    let out = "";
    for await (const delta of provider.chat([{ role: "user", content: "hi" }])) out += delta;
    expect(out).toBe("Hello world!");
  });

  it("throws a useful error on a non-200 response", async () => {
    const provider = new LlamaCppChatProvider(`${base}/nowhere`);
    await expect(async () => {
      for await (const _ of provider.chat([{ role: "user", content: "hi" }])) void _;
    }).rejects.toThrow(/llamacpp chat failed/);
  });
});

describe("WhisperSttProvider", () => {
  it("posts audio and returns the transcription text", async () => {
    const provider = new WhisperSttProvider(base);
    const text = await provider.transcribe(new Uint8Array([0, 1, 2]), "audio/wav");
    expect(text).toBe("two x plus three equals eleven");
  });
});

describe("KokoroTtsProvider", () => {
  it("returns audio bytes with the right mime type", async () => {
    const provider = new KokoroTtsProvider(base);
    const result = await provider.speak("hello", "af_heart");
    expect(result.mimeType).toBe("audio/mpeg");
    expect(result.audio.length).toBeGreaterThan(0);
  });
});

describe("brain key", () => {
  it("every adapter presents the shared key when configured", async () => {
    const chat = new LlamaCppChatProvider(base, "default", "sesame-key");
    for await (const _ of chat.chat([{ role: "user", content: "hi" }])) void _;
    expect(seenKeys["/v1/chat/completions"]).toBe("sesame-key");

    const stt = new WhisperSttProvider(base, undefined, "sesame-key");
    await stt.transcribe(new Uint8Array([0]), "audio/wav");
    expect(seenKeys["/v1/audio/transcriptions"]).toBe("sesame-key");

    const tts = new KokoroTtsProvider(base, "kokoro", "kokoro", "sesame-key");
    await tts.speak("hello", "af_heart");
    expect(seenKeys["/v1/audio/speech"]).toBe("sesame-key");
  });

  it("sends no key header at all when none is configured", async () => {
    const chat = new LlamaCppChatProvider(base);
    for await (const _ of chat.chat([{ role: "user", content: "hi" }])) void _;
    expect(seenKeys["/v1/chat/completions"]).toBeUndefined();
  });

  it("flows from the BRAIN_KEY env through the queued gateway to the wire", async () => {
    const gw = createGatewayFromEnv({
      AI_CHAT_PROVIDER: "llamacpp",
      LLAMACPP_URL: base,
      BRAIN_KEY: "env-key",
    });
    let out = "";
    for await (const delta of gw.chat.chat([{ role: "user", content: "hi" }])) out += delta;
    expect(out).toBe("Hello world!");
    expect(seenKeys["/v1/chat/completions"]).toBe("env-key");
  });
});

describe("a hosted model", () => {
  it("streams a reply, sending the key as a bearer token and never the box key", async () => {
    const gw = createGatewayFromEnv({
      AI_CHAT_PROVIDER: "hosted",
      AI_CHAT_URL: `${base}/openai/v1/`,
      AI_CHAT_MODEL: "small-model",
      AI_CHAT_KEY: "free-tier-key",
      AI_CHAT_SERVICE_NAME: "Example Models",
      BRAIN_KEY: "box-key",
    });
    expect(gw.chat.name).toBe("hosted");
    expect(gw.planner.name).toBe("hosted");
    expect(gw.queue).toBeUndefined();
    let out = "";
    for await (const delta of gw.chat.chat([{ role: "user", content: "7 x 8?" }])) out += delta;
    expect(out).toBe("Seven times eight.");
    expect(hosted).toEqual({ auth: "Bearer free-tier-key", brainKey: undefined, model: "small-model" });
  });

  it("turns the service's rate limit into the polite busy message, with its own wait", async () => {
    const chat = new HostedChatProvider(`${base}/openai/v1`, "too-fast", "k");
    const run = async () => {
      for await (const _ of chat.chat([{ role: "user", content: "hi" }])) void _;
    };
    await expect(run).rejects.toBeInstanceOf(TutorBusyError);
    await expect(run).rejects.toMatchObject({ retryAfterSec: 7 });
  });

  it("reads a picture through the same service when asked to", async () => {
    const gw = createGatewayFromEnv({
      AI_CHAT_PROVIDER: "hosted",
      AI_VISION_PROVIDER: "hosted",
      AI_CHAT_URL: `${base}/openai/v1`,
      AI_CHAT_MODEL: "small-model",
      AI_VISION_MODEL: "sees-pictures",
      AI_CHAT_KEY: "k",
      AI_CHAT_SERVICE_NAME: "Example Models",
    });
    expect(await gw.vision.see(new Uint8Array([1, 2, 3]), "image/png", "read this timetable")).toBe("Monday: Maths 8:00");
    expect(hosted.model).toBe("sees-pictures");
  });

  it("refuses to start half-configured, or with a key sent over plain http", () => {
    expect(() => createGatewayFromEnv({ AI_CHAT_PROVIDER: "hosted", AI_CHAT_URL: "https://x.example/v1" })).toThrow(/AI_CHAT_URL and AI_CHAT_MODEL/);
    expect(() => createGatewayFromEnv({ AI_CHAT_PROVIDER: "hosted", AI_CHAT_MODEL: "m" })).toThrow(/AI_CHAT_URL and AI_CHAT_MODEL/);
    // The service must be named, because the privacy page tells families who it is.
    expect(() => createGatewayFromEnv({ AI_CHAT_PROVIDER: "hosted", AI_CHAT_URL: "https://x.example/v1", AI_CHAT_MODEL: "m" })).toThrow(/AI_CHAT_SERVICE_NAME/);
    expect(() => createGatewayFromEnv({ AI_CHAT_PROVIDER: "hosted", AI_CHAT_URL: "https://x.example/v1", AI_CHAT_MODEL: "m", AI_CHAT_SERVICE_NAME: "  " })).toThrow(/AI_CHAT_SERVICE_NAME/);
    expect(() => new HostedChatProvider("http://models.example/v1", "m", "k")).toThrow(/https/);
    expect(() => new HostedChatProvider("not a url", "m")).toThrow(/not a URL/);
  });

  it("says what the service said when it refuses, for whoever reads the log", async () => {
    const chat = new HostedChatProvider(`${base}/nowhere`, "m", "k");
    await expect(async () => {
      for await (const _ of chat.chat([{ role: "user", content: "hi" }])) void _;
    }).rejects.toThrow(/hosted chat failed: 404/);
  });
});

describe("createGatewayFromEnv", () => {
  it("defaults every capability to mock", () => {
    const gw = createGatewayFromEnv({});
    expect([gw.chat.name, gw.stt.name, gw.tts.name, gw.vision.name]).toEqual([
      "mock",
      "mock",
      "mock",
      "mock",
    ]);
  });

  it("routes the planner slot independently of live chat, queueing only the model box", () => {
    const gw = createGatewayFromEnv({
      AI_CHAT_PROVIDER: "llamacpp",
      AI_CHAT_PLANNER_PROVIDER: "mock",
      LLAMACPP_URL: "http://x",
    });
    // The llama.cpp-backed slot sits behind the shared bounded queue; the
    // mock planner never does.
    expect(gw.chat.name).toBe("llamacpp+queue");
    expect(gw.planner.name).toBe("mock");
    expect(gw.queue).toBeDefined();
  });

  it("mock-only gateways carry no queue at all", () => {
    const gw = createGatewayFromEnv({});
    expect(gw.chat.name).toBe("mock");
    expect(gw.queue).toBeUndefined();
  });

  it("rejects unknown providers loudly", () => {
    expect(() => createGatewayFromEnv({ AI_CHAT_PROVIDER: "gpt-99" })).toThrow(/Unknown chat provider/);
  });
});

describe("multi-engine TTS routing", () => {
  it("sends Piper-shaped voice ids to Piper and Kokoro-shaped ids to Kokoro", async () => {
    const calls: string[] = [];
    const fake = (name: string) => ({
      name,
      async speak(_t: string, voiceId: string) {
        calls.push(`${name}:${voiceId}`);
        return { audio: new Uint8Array(), mimeType: "audio/mpeg" };
      },
    });
    const router = new RoutingTtsProvider(
      { kokoro: fake("kokoro"), piper: fake("piper") },
      fake("fallback"),
    );

    await router.speak("hello", "af_heart"); // Kokoro speaker handle
    await router.speak("jambo", "sw_CD-lanfrica-medium"); // Piper locale-voice
    await router.speak("hola", "ef_dora");
    await router.speak("guten tag", "de_DE-thorsten-high");
    expect(calls).toEqual([
      "kokoro:af_heart",
      "piper:sw_CD-lanfrica-medium",
      "kokoro:ef_dora",
      "piper:de_DE-thorsten-high",
    ]);
  });

  it("falls back rather than failing when an engine is not configured", async () => {
    const calls: string[] = [];
    const fake = (name: string) => ({
      name,
      async speak(_t: string, v: string) {
        calls.push(`${name}:${v}`);
        return { audio: new Uint8Array(), mimeType: "audio/mpeg" };
      },
    });
    const router = new RoutingTtsProvider({ kokoro: fake("kokoro") }, fake("fallback"));
    await router.speak("jambo", "sw_CD-lanfrica-medium"); // no Piper wired
    expect(calls).toEqual(["fallback:sw_CD-lanfrica-medium"]);
  });
});
