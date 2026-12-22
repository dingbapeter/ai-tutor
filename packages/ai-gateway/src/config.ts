import type { AiGateway } from "./types.js";
import {
  MockChatProvider,
  MockSttProvider,
  MockTtsProvider,
  MockVisionProvider,
} from "./providers/mock.js";
import { LlamaCppChatProvider, LlamaCppVisionProvider } from "./providers/llamacpp.js";
import { HostedChatProvider, HostedVisionProvider } from "./providers/hosted.js";
import { WhisperSttProvider } from "./providers/whisper.js";
import { KokoroTtsProvider } from "./providers/kokoro.js";
import { RoutingTtsProvider } from "./providers/tts-router.js";
import { RulesModerationProvider } from "./providers/moderation-rules.js";
import { AnthropicModerationProvider } from "./providers/moderation-anthropic.js";
import { AiRequestQueue, queuedChat, queuedVision } from "./queue.js";

/**
 * Builds the gateway from environment config. This file is the ONLY place
 * that knows which engine backs which capability.
 *
 *   AI_CHAT_PROVIDER=llamacpp  LLAMACPP_URL=http://contabo-box:8080
 *   AI_CHAT_PROVIDER=hosted    AI_CHAT_URL=https://host/v1  AI_CHAT_MODEL=name  AI_CHAT_KEY=...
 *
 * Adding a paid provider later = one new adapter file + one case below.
 */
export function createGatewayFromEnv(env: Record<string, string | undefined> = process.env): AiGateway {
  const llamaUrl = env.LLAMACPP_URL ?? "http://localhost:8080";
  const whisperUrl = env.WHISPER_URL ?? "http://localhost:8081";
  const ttsUrl = env.TTS_URL ?? "http://localhost:8082";
  // One shared secret unlocks every self-hosted AI door. The gate container
  // on the model box checks it, so open ports are useless to strangers.
  const brainKey = env.BRAIN_KEY;

  const chatFor = (name: string | undefined) => {
    switch (name ?? "mock") {
      case "llamacpp":
        return new LlamaCppChatProvider(llamaUrl, "default", brainKey);
      case "hosted":
        // A model someone else hosts. All three are needed; a missing one stops the
        // server at start, rather than failing a learner's first message.
        if (!env.AI_CHAT_URL || !env.AI_CHAT_MODEL) throw new Error("AI_CHAT_PROVIDER=hosted needs AI_CHAT_URL and AI_CHAT_MODEL");
        // Families are told on the privacy page which company their words are sent to. No name, no hosted tutor.
        if (!env.AI_CHAT_SERVICE_NAME?.trim()) {
          throw new Error("AI_CHAT_PROVIDER=hosted needs AI_CHAT_SERVICE_NAME: the service's name as families should read it on the privacy page");
        }
        return new HostedChatProvider(env.AI_CHAT_URL, env.AI_CHAT_MODEL, env.AI_CHAT_KEY);
      case "mock":
        return new MockChatProvider();
      default:
        throw new Error(`Unknown chat provider: ${name}`);
    }
  };

  const stt = () => {
    switch (env.AI_STT_PROVIDER ?? "mock") {
      case "whisper":
        return new WhisperSttProvider(whisperUrl, undefined, brainKey);
      case "mock":
        return new MockSttProvider();
      default:
        throw new Error(`Unknown STT provider: ${env.AI_STT_PROVIDER}`);
    }
  };

  const tts = () => {
    // Both engines can run side by side: set TTS_URL for Kokoro and
    // PIPER_TTS_URL for Piper, and voices route themselves by id shape.
    const piperUrl = env.PIPER_TTS_URL;
    switch (env.AI_TTS_PROVIDER ?? "mock") {
      case "kokoro": {
        const kokoro = new KokoroTtsProvider(ttsUrl, "kokoro", "kokoro", brainKey);
        if (!piperUrl) return kokoro;
        return new RoutingTtsProvider(
          { kokoro, piper: new KokoroTtsProvider(piperUrl, "piper", "piper", brainKey) },
          kokoro,
        );
      }
      case "piper":
        return new KokoroTtsProvider(piperUrl ?? ttsUrl, "piper", "piper", brainKey);
      case "mock":
        return new MockTtsProvider();
      default:
        throw new Error(`Unknown TTS provider: ${env.AI_TTS_PROVIDER}`);
    }
  };

  const vision = () => {
    switch (env.AI_VISION_PROVIDER ?? "mock") {
      case "llamacpp":
        return new LlamaCppVisionProvider(llamaUrl, "default", brainKey);
      case "hosted": {
        // Reads pictures with the same service as chat unless told otherwise; the model must accept images.
        const url = env.AI_VISION_URL ?? env.AI_CHAT_URL;
        const model = env.AI_VISION_MODEL ?? env.AI_CHAT_MODEL;
        if (!url || !model) throw new Error("AI_VISION_PROVIDER=hosted needs AI_VISION_URL and AI_VISION_MODEL (or the AI_CHAT_ ones)");
        return new HostedVisionProvider(url, model, env.AI_VISION_KEY ?? env.AI_CHAT_KEY);
      }
      case "mock":
        return new MockVisionProvider();
      default:
        throw new Error(`Unknown vision provider: ${env.AI_VISION_PROVIDER}`);
    }
  };

  const moderation = () => {
    switch (env.AI_MODERATION_PROVIDER ?? "rules") {
      case "anthropic":
        return new AnthropicModerationProvider(env.ANTHROPIC_API_KEY);
      case "rules":
        return new RulesModerationProvider();
      default:
        throw new Error(`Unknown moderation provider: ${env.AI_MODERATION_PROVIDER}`);
    }
  };

  const planner = chatFor(env.AI_CHAT_PLANNER_PROVIDER ?? env.AI_CHAT_PROVIDER);
  const gateway = {
    chat: chatFor(env.AI_CHAT_PROVIDER),
    planner,
    premiumChat: env.AI_PREMIUM_CHAT_PROVIDER ? chatFor(env.AI_PREMIUM_CHAT_PROVIDER) : planner,
    stt: stt(),
    tts: tts(),
    vision: vision(),
    moderation: moderation(),
  } as AiGateway;

  // Every llama.cpp-backed capability shares ONE bounded line, because they
  // share one GPU. Concurrency should match the server's parallel slots
  // (llama.cpp -np). Tune with AI_MAX_CONCURRENT / AI_QUEUE_DEPTH /
  // AI_QUEUE_TIMEOUT_MS.
  const anyLlama = [env.AI_CHAT_PROVIDER, env.AI_CHAT_PLANNER_PROVIDER, env.AI_PREMIUM_CHAT_PROVIDER, env.AI_VISION_PROVIDER]
    .includes("llamacpp");
  if (anyLlama) {
    const queue = new AiRequestQueue({
      maxConcurrent: env.AI_MAX_CONCURRENT ? Number(env.AI_MAX_CONCURRENT) : undefined,
      maxQueue: env.AI_QUEUE_DEPTH ? Number(env.AI_QUEUE_DEPTH) : undefined,
      queueTimeoutMs: env.AI_QUEUE_TIMEOUT_MS ? Number(env.AI_QUEUE_TIMEOUT_MS) : undefined,
    });
    const guard = (p: import("./types.js").ChatProvider) =>
      p.name.startsWith("llamacpp") ? queuedChat(p, queue) : p;
    gateway.chat = guard(gateway.chat);
    gateway.planner = guard(gateway.planner);
    gateway.premiumChat = guard(gateway.premiumChat);
    if (gateway.vision.name.startsWith("llamacpp")) gateway.vision = queuedVision(gateway.vision, queue);
    gateway.queue = queue;
  }
  return gateway;
}
