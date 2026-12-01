import { TutorBusyError } from "../queue.js";
import type { ChatMessage, ChatOptions, ChatProvider, VisionProvider } from "../types.js";

/**
 * Adapter for a model someone else hosts, reached over the internet with
 * a key: any service that speaks the OpenAI chat-completions wire format.
 * Several offer a free allowance, which is how the tutor can be switched
 * on before the business owns a model box of its own.
 *
 * It differs from the llama.cpp adapter in three ways a hosted service
 * needs: the key travels as a standard bearer token, the base address
 * already carries the service's version path (so only /chat/completions is
 * added), and "you are sending too fast" (429) becomes the same polite
 * "the tutor is busy" a learner sees when our own box is full.
 *
 * What is sent leaves our servers. Which service, and what it does with a
 * child's words, is a decision for the account owner, never a default.
 */
function checkedBase(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`hosted model address is not a URL: ${baseUrl}`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  // A key sent over plain http can be read by anyone on the way.
  if (url.protocol !== "https:" && !local) throw new Error("hosted model address must start with https://");
  return baseUrl.replace(/\/+$/, "");
}

function busy(res: Response): TutorBusyError {
  const after = Number(res.headers.get("retry-after"));
  return new TutorBusyError(Number.isFinite(after) && after > 0 ? Math.min(60, Math.ceil(after)) : 5);
}

export class HostedChatProvider implements ChatProvider {
  readonly name = "hosted";
  private readonly base: string;
  constructor(
    baseUrl: string,
    private model: string,
    private key?: string,
  ) {
    this.base = checkedBase(baseUrl);
    if (!model) throw new Error("hosted model needs a model name");
  }

  async *chat(messages: ChatMessage[], opts?: ChatOptions): AsyncIterable<string> {
    const res = await fetch(`${this.base}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.key ? { authorization: `Bearer ${this.key}` } : {}),
      },
      signal: opts?.signal,
      body: JSON.stringify({
        model: this.model,
        messages,
        stream: true,
        temperature: opts?.temperature ?? 0.6,
        max_tokens: opts?.maxTokens ?? 1024,
      }),
    });
    if (res.status === 429) throw busy(res);
    if (!res.ok || !res.body) {
      // The service's own words help whoever reads the log; the key is never in them.
      throw new Error(`hosted chat failed: ${res.status} ${(await res.text().catch(() => "")).slice(0, 300)}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue; // comments and keep-alives
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          const delta = JSON.parse(data).choices?.[0]?.delta?.content;
          if (typeof delta === "string" && delta) yield delta;
        } catch {
          // not JSON: nothing a learner should see
        }
      }
    }
  }
}

/** The same kind of service, asked to read a picture. Needs a model that accepts images. */
export class HostedVisionProvider implements VisionProvider {
  readonly name = "hosted";
  private readonly base: string;
  constructor(
    baseUrl: string,
    private model: string,
    private key?: string,
  ) {
    this.base = checkedBase(baseUrl);
    if (!model) throw new Error("hosted vision needs a model name");
  }

  async see(image: Uint8Array, mimeType: string, instruction: string): Promise<string> {
    const b64 = Buffer.from(image).toString("base64");
    const res = await fetch(`${this.base}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.key ? { authorization: `Bearer ${this.key}` } : {}),
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: instruction },
              { type: "image_url", image_url: { url: `data:${mimeType};base64,${b64}` } },
            ],
          },
        ],
        max_tokens: 1024,
      }),
      signal: AbortSignal.timeout(120_000),
    });
    if (res.status === 429) throw busy(res);
    if (!res.ok) throw new Error(`hosted vision failed: ${res.status}`);
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return json.choices?.[0]?.message?.content ?? "";
  }
}
