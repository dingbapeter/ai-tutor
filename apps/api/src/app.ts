import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { TutorBusyError, type AiGateway, type ChatMessage } from "@tutor/ai-gateway";
import {
  buildSystemPrompt,
  type CurriculumPack,
  type CurriculumProblem,
  loadPack,
  loadPersonas,
  loadLanguages,
  findLanguage,
  PACK_IDS,
  skillTitle,
  UnknownPackError,
  voiceFor,
} from "./tutor/prompt.js";
import { canJudgeRubrics, judgeRubricAnswer, type RubricVerdict } from "./tutor/judge.js";
import { dueJobs, provisionSecrets } from "./ops/provision.js";
import { masteryStage, type LearnerProfile, type Store } from "./store/types.js";
import { buildStudyPlan, planReminder } from "./tutor/plan.js";
import { buildLessonBrief, UnknownSkillError, type LessonBrief } from "./tutor/lesson.js";
import { cleanLook } from "./tutor/look.js";
import { FACE_HINTS, faceHintNote, faceHintsAllowed, isFaceHint } from "./tutor/face.js";
import { familiarityStatus, hear, parseVoiceFeatures, readProfile, voiceFamiliarityAllowed } from "./tutor/voice.js";
import { grantGivesAccess } from "./command/access.js";
import { Metrics } from "./ops/metrics.js";
import { verifyAnswer, type Check } from "./mathcheck.js";
import { sendParentRecap, sendSafetyAlert, sendVerifyEmail, sendWeeklyDigest, type DigestLearner } from "./email.js";
import { hashPassword, mintToken, userFromRequest, verifyPassword } from "./auth.js";
import { registerBilling } from "./billing.js";
import { registerCommandCentre } from "./command/routes.js";
import { pilotGate, registerPilots } from "./pilot/routes.js";
import { registerLearner } from "./learner/routes.js";
import { ControlsReader } from "./command/settings.js";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Live conversational state; durable state goes through the Store. */
interface LiveSession {
  id: string;
  studentId: string;
  studentName: string;
  parentEmail?: string;
  personaId: string;
  packId: string;
  /** Language the tutor teaches and speaks in this session. */
  language: string;
  history: ChatMessage[];
  /** Serializes generations: two concurrent turns would corrupt history. */
  busy: boolean;
  practiceTotal: number;
  practiceCorrect: number;
  /** Per-skill outcomes this session — feeds the deterministic profile update. */
  skillOutcomes: Map<string, { correct: number; total: number }>;
  /** Whose entitlements govern this session + which key gets metered. */
  ownerUserId?: string;
  apiKeyId?: string;
  plan: string;
  exam?: {
    problemIndexes: number[];
    answers: Map<number, { answer: string; correct: boolean | null }>;
    startedAt: number;
  };
  /** Placement diagnostic: verdicts sealed until finish, results seed mastery. */
  diagnostic?: {
    problemIndexes: number[];
    answers: Map<number, { answer: string; correct: boolean | null }>;
  };
  /** Live-class state: friends sitting in, each paying their own way. */
  inviteCode?: string;
  participants: Map<string, Participant>;
  createdAt: number;
  /** Copied from the API key at session start so quota holds mid-session. */
  apiKeyQuota?: number;
  /** The learner may send one-word face hints this session (see tutor/face.ts). */
  faceHints?: boolean;
  /** The tutor may get to know how this learner sounds (see tutor/voice.ts). */
  voiceFamiliar?: boolean;
  /** Questions set aside for this learner's pilot tests: never practised, never in a mock (see pilot/). */
  heldOut?: Set<number>;
}

export interface PlanLimits {
  dailyMessages: number;
  dailyVoiceTurns: number;
  familySeats: number;
  examMode: boolean;
  premiumBrain: boolean;
  /** How many friends this plan may invite into a live class (0 = none). */
  classInvites: number;
}

/** A friend sitting in on someone's live class. */
interface Participant {
  id: string;
  name: string;
  /** Set when the friend is a signed-in member — their own allowance pays. */
  userId?: string;
  plan: string;
  /** Guests get a taste, not a seat: messages remaining on the class pass. */
  guestMessagesLeft: number;
}

/** Guest class pass: enough to feel the magic, short enough to want more. */
const GUEST_CLASS_MESSAGES = 8;

export interface AppDeps {
  gateway: AiGateway;
  store: Store;
  env?: Record<string, string | undefined>;
  /** Override plan limits (tests); defaults to config/plans.json. */
  plans?: Record<string, PlanLimits>;
  /** Stand in for the maths checker when marking pilot tests (tests); defaults to the real one. */
  checkAnswer?: typeof verifyAnswer;
}

const MAX_TEXT = 4000;

/**
 * Learning formats — the text-first slice of IDEAS.md #001. The tutor can
 * re-shape an explanation for the student's age and taste with zero extra
 * infrastructure; image/animation formats arrive with the GPU phase.
 */
const FORMATS: Record<string, string> = {
  plain: "",
  story:
    "Explain this as a SHORT STORY with characters and a tiny plot, matched to my age. Keep the math/content correct inside the story.",
  comic:
    "Explain this as a COMIC-STRIP SCRIPT: numbered panels, each with a scene description and dialogue. Keep it fun and the content correct.",
  song: "Explain this as a short catchy SONG or RAP with rhymes I can memorize. Keep the content correct.",
};

/** What the tutor says instead of an LLM reply when input is blocked. */
function safeReply(categories: string[], studentName: string): string {
  if (categories.includes("self-harm") || categories.includes("abuse-disclosure")) {
    return (
      `${studentName}, thank you for trusting me with that. It matters, and you matter. ` +
      `I'm a tutor, so the most useful thing I can do is ask you to tell someone you trust today: a parent, a teacher, a counselor, someone close to you. ` +
      `You deserve real support from people who care about you. I'll be right here whenever you want to learn together again.`
    );
  }
  return (
    `Let's keep our session a safe place for learning, ${studentName}. ` +
    `I can't help with that one, but I'd love to get back to what we were working on. Ready?`
  );
}

function loadPlans(): Record<string, PlanLimits> {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
  return (JSON.parse(readFileSync(join(root, "config/plans.json"), "utf8")) as { plans: Record<string, PlanLimits> }).plans;
}

export async function buildApp({ gateway, store, env = process.env, plans, checkAnswer }: AppDeps): Promise<FastifyInstance> {
  const live = new Map<string, LiveSession>();
  const app = Fastify({ logger: env.NODE_ENV !== "test", bodyLimit: 1 << 20 });
  const PLANS = plans ?? loadPlans();
  // Zero-terminal deploys: on a real database, missing secrets (admin key,
  // push keys) provision themselves once and persist. Env vars always win.
  if (store.kind === "postgres" && env.SELF_PROVISION !== "off") {
    await provisionSecrets(store, env);
  }
  // Operational switches, read on the request path (see command/settings.ts).
  const controls = new ControlsReader(store);
  // Observability: every request timed, every failure remembered (ops/metrics.ts).
  const metrics = new Metrics();
  metrics.startLagSampling();
  app.addHook("onResponse", async (req, reply) => {
    // The route pattern, never the raw URL, keeps series cardinality bounded.
    metrics.record(req.routeOptions.url ?? "unmatched", req.method, reply.statusCode, reply.elapsedTime);
  });
  app.addHook("onClose", async () => metrics.stop());
  const limitsFor = (plan: string): PlanLimits => PLANS[plan] ?? PLANS.free;
  // "Daily" allowances use a rolling 24h window: fair in every timezone,
  // instead of resetting at the server's midnight.
  const startOfToday = () => new Date(Date.now() - 24 * 60 * 60 * 1000);

  // The effective plan a signed-in learner runs on. Being on staff grants
  // NOTHING by itself — free elevated use must be assigned per person and
  // stays justified against a monthly review (see command/access.ts):
  //  - owners (COMMAND_OWNER_EMAILS) are the super-admins, always unlimited;
  //  - anyone else gets a comp level ONLY while they hold an active grant
  //    (not expired, not revoked, review not overdue);
  //  - otherwise their real billing plan applies.
  // So a tester's access ends on its own, and a lapsed review drops them
  // back to normal automatically — no standing free-for-all.
  const ownerEmails = new Set(
    (env.COMMAND_OWNER_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
  async function effectivePlan(user: { userId: string; email: string }): Promise<string> {
    if (ownerEmails.has(user.email.toLowerCase())) return "unlimited";
    const grant = await store.getAccessGrant(user.userId);
    if (grant && grantGivesAccess(grant, new Date()) && PLANS[grant.level]) return grant.level;
    return store.getUserPlan(user.userId);
  }

  // Optional error reporting: any webhook-compatible sink (GlitchTip, Slack,
  // Discord). Fire-and-forget; absence of the env var disables it.
  app.addHook("onError", async (req, _reply, error) => {
    metrics.recordError({
      route: req.routeOptions.url ?? "unmatched",
      method: req.method,
      statusCode: error.statusCode ?? 500,
      // The message, never the body: an error record must not carry a child's words.
      message: String(error.message ?? error).slice(0, 300),
    });
    if (!env.ERROR_WEBHOOK_URL) return;
    fetch(env.ERROR_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: `API error: ${req.method} ${req.url} — ${error.message}`,
        content: `API error: ${req.method} ${req.url} — ${error.message}`,
      }),
    }).catch(() => {});
  });

  // The model box refusing work is load, not a crash: answer 503 with an
  // honest retry hint instead of a 500. (SSE routes handle it in-stream.)
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof TutorBusyError) {
      return reply
        .code(503)
        .header("retry-after", String(error.retryAfterSec))
        .send({ error: error.message, retryAfterSec: error.retryAfterSec });
    }
    return reply.send(error);
  });

  // Guest abuse guard: rotating names for fresh free allowances is capped
  // per IP per day (accounts are the legitimate path past it).
  const guestSessionsByIp = new Map<string, { day: string; count: number }>();
  const GUEST_IP_CAP = Number(env.GUEST_IP_CAP ?? 8);

  /** Pick the brain for a session: premium plans get the premium provider. */
  const chatFor = (session: LiveSession) =>
    limitsFor(session.plan).premiumBrain ? gateway.premiumChat : gateway.chat;

  /**
   * Entitlement gate for metered actions. Returns an error string when the
   * plan's daily allowance is exhausted; null when the action may proceed.
   */
  async function checkAllowance(
    session: LiveSession,
    kind: "message" | "voice_turn",
  ): Promise<string | null> {
    // API-key sessions: the monthly quota holds for the whole session, not
    // just its creation — long-lived sessions can't overrun it.
    if (session.apiKeyId && session.apiKeyQuota !== undefined) {
      const monthStart = new Date();
      monthStart.setDate(1);
      monthStart.setHours(0, 0, 0, 0);
      const used = await store.sumUsage({ apiKeyId: session.apiKeyId }, null, monthStart);
      if (used >= session.apiKeyQuota) {
        return "monthly API quota exhausted, contact us to raise it";
      }
      return null;
    }
    const limits = limitsFor(session.plan);
    const cap = kind === "message" ? limits.dailyMessages : limits.dailyVoiceTurns;
    const subject = session.ownerUserId ? { userId: session.ownerUserId } : { studentId: session.studentId };
    const used = await store.sumUsage(subject, kind, startOfToday());
    if (used >= cap) {
      return kind === "message"
        ? `Daily message limit reached on the ${session.plan} plan. Upgrade for more time with your tutor.`
        : `Daily voice limit reached on the ${session.plan} plan. Upgrade for more voice time with your tutor.`;
    }
    return null;
  }

  async function meter(session: LiveSession, kind: "message" | "voice_turn" | "tts_chars" | "practice" | "exam" | "camera_solve", quantity = 1) {
    await store.recordUsage({
      userId: session.ownerUserId,
      studentId: session.studentId,
      apiKeyId: session.apiKeyId,
      kind,
      quantity,
    });
  }

  /**
   * Safety gate for student input. Returns null to let the message through,
   * or the tutor's safe reply when it must not reach the LLM. All flags are
   * logged; danger flags also alert the guardian immediately.
   */
  /**
   * The care offer: when real distress is detected, the learner is shown the
   * trusted person they named in advance and can call them with one tap. The
   * app never dials on its own; reaching out stays the learner's choice.
   */
  async function careOffer(session: LiveSession): Promise<{ name: string; phone: string; relationship?: string } | null> {
    try {
      return await store.getCareContact(session.studentId);
    } catch {
      return null; // a care lookup must never break the safety reply
    }
  }

  async function gateStudentInput(
    session: LiveSession,
    text: string,
  ): Promise<{ reply: string; severity: "concern" | "danger" } | null> {
    const verdict = await gateway.moderation.moderate(text, "student");
    if (!verdict.flagged) return null;
    await store.recordIncident({
      studentId: session.studentId,
      sessionId: session.id,
      direction: "student",
      categories: verdict.categories,
      severity: verdict.severity === "danger" ? "danger" : "concern",
      excerpt: text.slice(0, 300),
    });
    if (verdict.severity === "danger") {
      if (session.parentEmail) {
        sendSafetyAlert({
          to: session.parentEmail,
          studentName: session.studentName,
          categories: verdict.categories,
          excerpt: text.slice(0, 300),
        }).catch((err) => app.log.error(err, "safety alert email failed"));
      }
      return { reply: safeReply(verdict.categories, session.studentName), severity: "danger" };
    }
    // Concern-level: jailbreaks and off-color content are blocked from the
    // model too — the canned redirect is safer than trusting the persona.
    return { reply: safeReply(verdict.categories, session.studentName), severity: "concern" };
  }

  /** Post-generation check on tutor output; logs (never retracts mid-stream). */
  async function auditTutorOutput(session: LiveSession, text: string): Promise<void> {
    const verdict = await gateway.moderation.moderate(text, "tutor");
    if (verdict.flagged) {
      await store.recordIncident({
        studentId: session.studentId,
        sessionId: session.id,
        direction: "tutor",
        categories: verdict.categories,
        severity: verdict.severity === "danger" ? "danger" : "concern",
        excerpt: text.slice(0, 300),
      });
      app.log.warn({ categories: verdict.categories }, "tutor output flagged");
    }
  }

  /**
   * Whether a machine can grade this problem: a symbolic check the verifier
   * understands, or an exact answer on file. Rubric problems (visa answers,
   * coaching reflections) are the tutor's to judge in conversation, so no
   * timed or scored surface may include them.
   */
  const machineVerifiable = (p: { check?: unknown; answer?: unknown }) =>
    ["solve", "compare", "equivalent"].includes(String((p.check as { type?: string })?.type)) ||
    p.answer !== undefined;

  const isRubric = (p: { check?: unknown }) => (p.check as { type?: string })?.type === "rubric";

  // Rubric problems (visa answers, coaching reflections, language
  // production) can sit in a timed mock ONLY when a real model is behind
  // the gateway to grade them against their criteria. The mock provider
  // cannot judge, so with it these doors stay closed rather than fake.
  const rubricExamsOpen = canJudgeRubrics(gateway.planner);
  const examEligible = (p: CurriculumProblem) => machineVerifiable(p) || (rubricExamsOpen && isRubric(p));

  /**
   * Round-robin sampler for scored surfaces: one machine-verifiable problem
   * per skill (curriculum order), then further laps until the cap. Keeps a
   * deep pack's mocks and level checks spread across the whole ladder.
   */
  function sampleAcrossSkills(
    pack: CurriculumPack,
    cap: number,
    maxPerSkill = Infinity,
    eligible: (p: CurriculumProblem) => boolean = machineVerifiable,
    heldOut?: Set<number>,
  ): number[] {
    const bySkill = new Map<string, number[]>();
    for (const [i, p] of pack.problems.entries()) {
      if (!p.skillId || !eligible(p) || heldOut?.has(i)) continue;
      const list = bySkill.get(String(p.skillId)) ?? [];
      list.push(i);
      bySkill.set(String(p.skillId), list);
    }
    const ladder = pack.skills.filter((s) => bySkill.has(s.id));
    if (ladder.length >= cap) {
      // More skills than places: evenly spaced rungs across the whole
      // ladder, so the mock touches early, middle, and late curriculum
      // instead of only the first rungs.
      const out: number[] = [];
      for (let k = 0; k < cap; k++) {
        const skill = ladder[Math.floor((k * ladder.length) / cap)];
        out.push(bySkill.get(skill.id)![0]);
      }
      return out;
    }
    const out: number[] = [];
    for (let lap = 0; out.length < cap && lap < maxPerSkill; lap++) {
      let tookAny = false;
      for (const skill of ladder) {
        const list = bySkill.get(skill.id)!;
        if (list.length <= lap) continue;
        out.push(list[lap]);
        tookAny = true;
        if (out.length >= cap) break;
      }
      if (!tookAny) break;
    }
    return out;
  }

  /** TTS cache: identical text+voice never hits the engine twice. */
  const ttsCache = new Map<string, { audio: Uint8Array; mimeType: string }>();
  async function cachedSpeak(text: string, voiceId: string) {
    const key = createHash("sha256").update(`${gateway.tts.name}|${voiceId}|${text}`).digest("hex");
    const hit = ttsCache.get(key);
    if (hit) return hit;
    const result = await gateway.tts.speak(text, voiceId);
    if (ttsCache.size > 500) {
      const oldest = ttsCache.keys().next().value;
      if (oldest) ttsCache.delete(oldest);
    }
    ttsCache.set(key, { audio: result.audio, mimeType: result.mimeType });
    return result;
  }

  // Raw audio uploads for push-to-talk (multipart adds nothing here).
  app.addContentTypeParser(/^audio\/.*/, { parseAs: "buffer" }, (_req, body, done) =>
    done(null, body),
  );
  // Raw image uploads for Show Dingba (homework photos, textbook pages).
  app.addContentTypeParser(/^image\/.*/, { parseAs: "buffer" }, (_req, body, done) =>
    done(null, body),
  );

  await app.register(cors, {
    origin: env.WEB_ORIGIN ?? true,
    // Without this the browser hides content-disposition from fetch(), and
    // every Command Centre export saves as a generic, undated filename.
    exposedHeaders: ["content-disposition"],
  });
  await app.register(rateLimit, {
    max: Number(env.RATE_LIMIT_MAX ?? 120),
    timeWindow: "1 minute",
  });

  // ---- Accounts & auth ----

  const credentialsSchema = {
    type: "object",
    required: ["email", "password"],
    properties: {
      email: { type: "string", format: "email", maxLength: 254 },
      password: { type: "string", minLength: 8, maxLength: 128 },
      displayName: { type: "string", minLength: 1, maxLength: 80 },
      role: { type: "string", enum: ["parent", "student"] },
      // A friend's referral code. Optional, and never a reason to fail signup.
      ref: { type: "string", minLength: 4, maxLength: 32, pattern: "^[A-Za-z0-9]+$" },
    },
  };

  app.post<{ Body: { email: string; password: string; displayName?: string; role?: "parent" | "student"; ref?: string } }>(
    "/auth/register",
    { schema: { body: { ...credentialsSchema, additionalProperties: false } }, config: { rateLimit: { max: Number(env.AUTH_RATE_LIMIT ?? 10), timeWindow: "1 minute" } } },
    async (req, reply) => {
      // Honour the Command Centre's signup pause before anything else.
      const live = await controls.get();
      if (live.signupsPaused) return reply.code(503).send({ error: live.signupsPausedReason });
      const { email, password, displayName, role, ref } = req.body;
      const account = await store.createAccount(
        email,
        await hashPassword(password),
        role ?? "parent",
        displayName?.trim() || email.split("@")[0],
      );
      if (!account) return reply.code(409).send({ error: "that email is already registered" });
      if (ref) {
        // Remember who invited them; the thank-you waits for email
        // verification so invented inboxes never earn anything.
        const referrer = await store.userIdByReferralCode(ref);
        if (referrer && referrer !== account.userId) await store.setReferredBy(account.userId, referrer);
      }
      const token = mintToken();
      await store.saveToken(token.hash, account.userId);
      // Email verification: fire-and-forget so signup never blocks on SMTP.
      const rawVerify = randomBytes(24).toString("hex");
      await store.createEmailVerification(account.userId, createHash("sha256").update(rawVerify).digest("hex"));
      sendVerifyEmail(email, rawVerify).catch((err) => app.log.error(err, "verify email failed"));
      return { token: token.raw, role: role ?? "parent", studentId: account.studentId ?? null };
    },
  );

  app.post<{ Body: { token: string } }>(
    "/auth/verify",
    {
      schema: {
        body: {
          type: "object",
          required: ["token"],
          additionalProperties: false,
          properties: { token: { type: "string", minLength: 32, maxLength: 128 } },
        },
      },
      config: { rateLimit: { max: Number(env.AUTH_RATE_LIMIT ?? 10), timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const userId = await store.consumeEmailVerification(
        createHash("sha256").update(req.body.token).digest("hex"),
        24 * 60 * 60 * 1000,
      );
      if (!userId) return reply.code(400).send({ error: "that verification link is invalid or expired, request a new one" });
      await store.markEmailVerified(userId);
      // Referral payout, once per referred account: a real, verified friend
      // earns BOTH sides some paid-plan days. The claim is atomic, so
      // re-verifying can never pay twice.
      const referrer = await store.claimReferralReward(userId);
      if (referrer) {
        const days = Number(env.REFERRAL_REWARD_DAYS ?? 7);
        if (days > 0) {
          await store.grantPlanBoost(userId, "plus", days);
          await store.grantPlanBoost(referrer, "plus", days);
        }
      }
      return { verified: true };
    },
  );

  app.post("/auth/resend-verification", { config: { rateLimit: { max: Number(env.AUTH_RATE_LIMIT ?? 5), timeWindow: "1 minute" } } }, async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    if (await store.isEmailVerified(user.userId)) return { alreadyVerified: true };
    const raw = randomBytes(24).toString("hex");
    await store.createEmailVerification(user.userId, createHash("sha256").update(raw).digest("hex"));
    sendVerifyEmail(user.email, raw).catch((err) => app.log.error(err, "verify email failed"));
    return { sent: true };
  });

  app.post<{ Body: { email: string; password: string } }>(
    "/auth/login",
    { schema: { body: { ...credentialsSchema, additionalProperties: false } }, config: { rateLimit: { max: Number(env.AUTH_RATE_LIMIT ?? 10), timeWindow: "1 minute" } } },
    async (req, reply) => {
      const account = await store.getAccountByEmail(req.body.email);
      const ok = account && (await verifyPassword(req.body.password, account.passwordHash));
      // Same response for unknown email and wrong password — no account probing.
      if (!ok) return reply.code(401).send({ error: "invalid email or password" });
      const token = mintToken();
      await store.saveToken(token.hash, account.userId);
      return { token: token.raw, role: account.role };
    },
  );

  app.get("/me", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    return {
      email: user.email,
      role: user.role,
      emailVerified: await store.isEmailVerified(user.userId),
      students: await store.listStudentProfiles(user.userId),
    };
  });

  app.post<{ Body: { displayName: string } }>(
    "/students",
    {
      schema: {
        body: {
          type: "object",
          required: ["displayName"],
          additionalProperties: false,
          properties: { displayName: { type: "string", minLength: 1, maxLength: 80 } },
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      const plan = await effectivePlan(user);
      const existing = await store.listStudentProfiles(user.userId);
      if (existing.length >= limitsFor(plan).familySeats) {
        return reply.code(402).send({
          error: `The ${plan} plan includes ${limitsFor(plan).familySeats} student ${limitsFor(plan).familySeats === 1 ? "seat" : "seats"}. Upgrade for a bigger family.`,
          upgrade: true,
        });
      }
      const student = await store.addStudentProfile(user.userId, req.body.displayName.trim());
      return { id: student.id, displayName: req.body.displayName.trim() };
    },
  );

  /**
   * Name your tutor. The persona keeps its voice and teaching soul; the
   * name belongs to the student. An empty name goes back to the default.
   */
  app.put<{ Params: { id: string }; Body: { name: string } }>(
    "/students/:id/tutor-name",
    {
      schema: {
        body: {
          type: "object",
          required: ["name"],
          additionalProperties: false,
          properties: { name: { type: "string", maxLength: 40 } },
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      if (!(await store.ownsStudent(user.userId, req.params.id))) {
        return reply.code(403).send({ error: "that student is not in your family" });
      }
      const raw = req.body.name.trim().replace(/\s+/g, " ");
      if (!raw) {
        await store.setTutorName(req.params.id, null);
        return { tutorName: null };
      }
      if (!/^[\p{L}\p{N} .'-]{2,30}$/u.test(raw)) {
        return reply.code(400).send({ error: "a tutor name is 2 to 30 letters, numbers, spaces or . ' -" });
      }
      // The same safety desk that reads messages reads the name: a slur or
      // contact bait can't become the word a child hears all session.
      const verdict = await gateway.moderation.moderate(raw, "student");
      if (verdict.flagged) {
        return reply.code(400).send({ error: "that name can't be used here, pick another" });
      }
      await store.setTutorName(req.params.id, raw);
      return { tutorName: raw };
    },
  );

  /**
   * The tutor can look like anyone: the learner sets skin tone, hair style
   * and hair colour. The persona keeps its voice, name and clothing colour;
   * only the face is the learner's. Any field cleared goes back to default.
   */
  app.put<{ Params: { id: string }; Body: { skin?: string; hair?: string; hairColor?: string } }>(
    "/students/:id/tutor-look",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            skin: { type: "string", maxLength: 20 },
            hair: { type: "string", maxLength: 20 },
            hairColor: { type: "string", maxLength: 20 },
          },
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      if (!(await store.ownsStudent(user.userId, req.params.id))) {
        return reply.code(403).send({ error: "that student is not in your family" });
      }
      const cleaned = cleanLook(req.body);
      if (!cleaned.ok) return reply.code(400).send({ error: cleaned.error });
      await store.setTutorLook(req.params.id, cleaned.look);
      return { look: cleaned.look };
    },
  );

  /**
   * Face hints for one learner: switched on or off only by the account
   * holder (the parent, or an adult learner themselves). Never available to
   * a learner on a school's roster: see tutor/face.ts for why.
   */
  app.put<{ Params: { id: string }; Body: { enabled: boolean } }>(
    "/students/:id/face-hints",
    {
      schema: {
        body: {
          type: "object",
          required: ["enabled"],
          additionalProperties: false,
          properties: { enabled: { type: "boolean" } },
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      if (!(await store.ownsStudent(user.userId, req.params.id))) {
        return reply.code(403).send({ error: "that student is not in your family" });
      }
      if (req.body.enabled && (await store.orgOfStudent(req.params.id))) {
        return reply.code(409).send({ error: "face hints are not available for learners on a school roster" });
      }
      await store.setFaceHints(req.params.id, req.body.enabled);
      // Switching off holds from the very next turn of a lesson under way.
      if (!req.body.enabled) for (const s of live.values()) if (s.studentId === req.params.id) s.faceHints = false;
      return { faceHints: req.body.enabled };
    },
  );

  app.get<{ Params: { id: string } }>("/students/:id/face-hints", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    if (!(await store.ownsStudent(user.userId, req.params.id))) {
      return reply.code(403).send({ error: "that student is not in your family" });
    }
    return { faceHints: await store.getFaceHints(req.params.id), schoolRoster: Boolean(await store.orgOfStudent(req.params.id)) };
  });

  /**
   * Voice familiarity for one learner: the tutor gets to know how they
   * usually sound. Switched on or off only by the account holder; switching
   * it off forgets everything it learned. Never for a school roster.
   */
  app.put<{ Params: { id: string }; Body: { enabled: boolean } }>(
    "/students/:id/voice-familiarity",
    {
      schema: {
        body: {
          type: "object",
          required: ["enabled"],
          additionalProperties: false,
          properties: { enabled: { type: "boolean" } },
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      if (!(await store.ownsStudent(user.userId, req.params.id))) {
        return reply.code(403).send({ error: "that student is not in your family" });
      }
      if (req.body.enabled && (await store.orgOfStudent(req.params.id))) {
        return reply.code(409).send({ error: "voice familiarity is not available for learners on a school roster" });
      }
      await store.setVoiceFamiliarity(req.params.id, req.body.enabled);
      // A lesson already under way follows the switch from its next turn.
      for (const s of live.values()) {
        if (s.studentId === req.params.id) s.voiceFamiliar = req.body.enabled && Boolean(s.voiceFamiliar);
      }
      return { voiceFamiliarity: req.body.enabled };
    },
  );

  app.get<{ Params: { id: string } }>("/students/:id/voice-familiarity", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    if (!(await store.ownsStudent(user.userId, req.params.id))) {
      return reply.code(403).send({ error: "that student is not in your family" });
    }
    return {
      voiceFamiliarity: await store.getVoiceFamiliarity(req.params.id),
      status: familiarityStatus(readProfile(await store.getVoiceProfile(req.params.id))),
      schoolRoster: Boolean(await store.orgOfStudent(req.params.id)),
    };
  });

  /** Parent dashboard: per student — recent sessions with recaps + mastery. */
  app.get("/dashboard", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    const students = await store.listStudentProfiles(user.userId);
    return {
      students: await Promise.all(
        students.map(async (s) => ({
          ...s,
          sessions: await store.listSessionSummaries(s.id, 5),
          mastery: (await store.getMasterySnapshot(s.id)).map((m) => ({
            skillId: m.skillId,
            title: skillTitle(m.skillId),
            level: m.level,
            stage: masteryStage(m),
            due: m.dueAt != null && m.dueAt.getTime() <= Date.now(),
          })),
          safety: await store.listIncidents(s.id, 10),
          streakDays: await store.getStreakDays(s.id),
          profile: await store.getProfile(s.id),
          routine: await store.getRoutine(s.id),
          careContact: await store.getCareContact(s.id),
          faceHints: await store.getFaceHints(s.id),
          voiceFamiliarity: await store.getVoiceFamiliarity(s.id),
          voiceStatus: familiarityStatus(readProfile(await store.getVoiceProfile(s.id))),
          onSchoolRoster: Boolean(await store.orgOfStudent(s.id)),
        })),
      ),
    };
  });

  /**
   * Routine upload: a timetable/curriculum as a photo, screenshot, or pasted
   * text. Images go through the vision slot for transcription; the planner
   * structures the result; the raw transcription always survives in `notes`
   * so a weak model never loses the student's data.
   */
  app.post<{ Params: { id: string } }>(
    "/students/:id/routine",
    { bodyLimit: 6 << 20 },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      if (!(await store.ownsStudent(user.userId, req.params.id))) {
        return reply.code(403).send({ error: "that student is not in your family" });
      }

      const contentType = String(req.headers["content-type"] ?? "");
      let raw: string;
      if (contentType.startsWith("image/")) {
        const imageIn = req.body as Buffer;
        if (!Buffer.isBuffer(imageIn) || imageIn.length === 0) {
          return reply.code(400).send({ error: "send a raw image with an image/* content-type" });
        }
        raw = (
          await gateway.vision.see(
            new Uint8Array(imageIn),
            contentType,
            "This is a student's timetable, curriculum, or study schedule. Transcribe everything you can read: days, times, subjects, class names, exam dates, term dates. Be complete and factual.",
          )
        ).trim();
        if (!raw) return reply.code(422).send({ error: "couldn't read anything in that image, try a clearer shot" });
      } else {
        const body = req.body as { text?: string } | null;
        raw = String(body?.text ?? "").trim();
        if (!raw) return reply.code(400).send({ error: "send an image or a JSON body with a text field" });
        if (raw.length > 8000) return reply.code(400).send({ error: "that text is too long, keep it under 8000 characters" });
      }

      // Structure is best-effort; the transcription itself always lands.
      let routine = { subjects: [], weekly: [], examDates: [], notes: raw.slice(0, 4000) } as import("./store/types.js").LearnerRoutine;
      try {
        let out = "";
        for await (const delta of gateway.planner.chat(
          [
            {
              role: "user",
              content:
                `A student's timetable reads:\n\n${raw.slice(0, 6000)}\n\nExtract it as ONLY this JSON, no other text: ` +
                `{"subjects":["..."],"weekly":[{"day":"Monday","blocks":[{"time":"8:00","subject":"..."}]}],"examDates":[{"date":"2026-06-01","label":"..."}]}. ` +
                `Omit times you can't see. Empty lists are fine.`,
            },
          ],
          { signal: AbortSignal.timeout(60_000) },
        ))
          out += delta;
        const parsed = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)) as Record<string, unknown>;
        const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 20) : []);
        routine = {
          subjects: strList(parsed.subjects),
          weekly: Array.isArray(parsed.weekly)
            ? parsed.weekly
                .filter((d): d is { day: string; blocks: unknown } => typeof (d as { day?: unknown })?.day === "string")
                .slice(0, 7)
                .map((d) => ({
                  day: d.day,
                  blocks: Array.isArray(d.blocks)
                    ? d.blocks
                        .filter((b): b is { subject: string; time?: string } => typeof (b as { subject?: unknown })?.subject === "string")
                        .slice(0, 12)
                        .map((b) => ({ subject: b.subject, ...(typeof b.time === "string" ? { time: b.time } : {}) }))
                    : [],
                }))
            : [],
          examDates: Array.isArray(parsed.examDates)
            ? parsed.examDates
                .filter((e): e is { date: string; label: string } =>
                  typeof (e as { date?: unknown })?.date === "string" && typeof (e as { label?: unknown })?.label === "string")
                .slice(0, 12)
            : [],
          notes: raw.slice(0, 4000),
        };
      } catch {
        // keep the deterministic fallback: everything lives in notes
      }
      await store.saveRoutine(req.params.id, routine);
      return { routine };
    },
  );

  /**
   * The care contact: one trusted person, named in advance. Offered as a
   * one-tap call when the safety layer sees real distress. Owner-gated, and
   * removable at any time.
   */
  app.put<{ Params: { id: string }; Body: { name: string; phone: string; relationship?: string } }>(
    "/students/:id/care-contact",
    {
      schema: {
        body: {
          type: "object",
          required: ["name", "phone"],
          additionalProperties: false,
          properties: {
            name: { type: "string", minLength: 1, maxLength: 80 },
            // Loose on format, strict on charset: international numbers vary.
            phone: { type: "string", minLength: 5, maxLength: 32, pattern: "^[0-9+()\\-. ]+$" },
            relationship: { type: "string", maxLength: 40 },
          },
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      if (!(await store.ownsStudent(user.userId, req.params.id))) {
        return reply.code(403).send({ error: "that student is not in your family" });
      }
      const contact = {
        name: req.body.name.trim(),
        phone: req.body.phone.trim(),
        ...(req.body.relationship?.trim() ? { relationship: req.body.relationship.trim() } : {}),
      };
      await store.saveCareContact(req.params.id, contact);
      return { contact };
    },
  );

  app.get<{ Params: { id: string } }>("/students/:id/care-contact", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    if (!(await store.ownsStudent(user.userId, req.params.id))) {
      return reply.code(403).send({ error: "that student is not in your family" });
    }
    return { contact: await store.getCareContact(req.params.id) };
  });

  app.delete<{ Params: { id: string } }>("/students/:id/care-contact", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    if (!(await store.ownsStudent(user.userId, req.params.id))) {
      return reply.code(403).send({ error: "that student is not in your family" });
    }
    await store.deleteCareContact(req.params.id);
    return { removed: true };
  });

  app.get<{ Params: { id: string } }>("/students/:id/routine", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    if (!(await store.ownsStudent(user.userId, req.params.id))) {
      return reply.code(403).send({ error: "that student is not in your family" });
    }
    return { routine: await store.getRoutine(req.params.id) };
  });

  /** Spaced-review queue: what this student should warm up on next. */
  app.get<{ Params: { id: string } }>("/students/:id/review", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    if (!(await store.ownsStudent(user.userId, req.params.id))) {
      return reply.code(403).send({ error: "that student is not in your family" });
    }
    const due = await store.getDueSkills(req.params.id, 10);
    return {
      due: due.map((d) => ({
        skillId: d.skillId,
        title: skillTitle(d.skillId),
        level: d.level,
        dueAt: d.dueAt,
      })),
    };
  });

  /**
   * The week ahead, built from what the platform already knows: due skills,
   * weak skills, the uploaded timetable, and any exam dates on it.
   */
  async function planFor(studentId: string) {
    const [due, mastery, routine, streakDays] = await Promise.all([
      store.getDueSkills(studentId, 20),
      store.getMasterySnapshot(studentId),
      store.getRoutine(studentId),
      store.getStreakDays(studentId),
    ]);
    return buildStudyPlan({
      dueSkills: due.map((d) => ({ skillId: d.skillId, title: skillTitle(d.skillId), level: d.level })),
      mastery: mastery.map((m) => ({ skillId: m.skillId, title: skillTitle(m.skillId), level: m.level, attempts: m.attempts })),
      routine,
      streakDays,
      now: new Date(),
    });
  }

  app.get<{ Params: { id: string } }>("/students/:id/plan", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    if (!(await store.ownsStudent(user.userId, req.params.id))) {
      return reply.code(403).send({ error: "that student is not in your family" });
    }
    return planFor(req.params.id);
  });

  /** The Dingba Brain, readable by whoever owns the student. */
  app.get<{ Params: { id: string } }>("/students/:id/profile", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    if (!(await store.ownsStudent(user.userId, req.params.id))) {
      return reply.code(403).send({ error: "that student is not in your family" });
    }
    return {
      profile: await store.getProfile(req.params.id),
      mastery: (await store.getMasterySnapshot(req.params.id)).map((m) => ({
        skillId: m.skillId,
        title: skillTitle(m.skillId),
        level: m.level,
        stage: masteryStage(m),
        due: m.dueAt != null && m.dueAt.getTime() <= Date.now(),
      })),
    };
  });

  // Live sessions are in-memory conversation state; sweep abandoned ones so a
  // long-running server doesn't accumulate them forever.
  /**
   * Finds a live session, rebuilding it from the store when this process has
   * never seen it: a restart, a TTL eviction, or another instance behind the
   * same database. The conversation continues where it left off; only
   * in-flight exam/diagnostic state and this session's practice tallies are
   * process-local and start fresh, which degrades a recap, never a learner's
   * conversation.
   */
  async function sessionFor(sessionId: string): Promise<LiveSession | undefined> {
    const hot = live.get(sessionId);
    if (hot) return hot;
    const meta = await store.getSessionMeta(sessionId);
    if (!meta || meta.endedAt) return undefined;
    const persona = loadPersonas().find((p) => p.id === meta.personaId) ?? loadPersonas()[0];
    let pack;
    try {
      pack = loadPack(meta.packId);
    } catch {
      return undefined; // a pack retired since the session started
    }
    const studentName = (await store.getStudentName(meta.studentId)) ?? "Student";
    const [memoryLines, learnerProfile, routine, due, messages, tutorName] = await Promise.all([
      store.getMemories(meta.studentId),
      store.getProfile(meta.studentId),
      store.getRoutine(meta.studentId),
      store.getDueSkills(meta.studentId, 10),
      store.listSessionMessages(sessionId),
      store.getTutorName(meta.studentId),
    ]);
    const warmupSkills = due
      .map((d) => pack.skills.find((sk) => sk.id === d.skillId)?.title)
      .filter((t): t is string => Boolean(t))
      .slice(0, 3);
    // A B2B session must come back with its quota cap, or a restart would
    // quietly turn a metered key into an unmetered one.
    let apiKeyQuota: number | undefined;
    if (meta.apiKeyId && meta.ownerUserId) {
      apiKeyQuota = (await store.listApiKeys(meta.ownerUserId)).find((k) => k.id === meta.apiKeyId)?.monthlyQuota;
    }
    const session: LiveSession = {
      id: sessionId,
      studentId: meta.studentId,
      studentName,
      parentEmail: meta.parentEmail,
      personaId: persona.id,
      packId: meta.packId,
      language: meta.language,
      history: [
        {
          role: "system",
          content: buildSystemPrompt({ persona, pack, studentName, memoryLines, profile: learnerProfile, warmupSkills, routine, language: meta.language, tutorName }),
        },
        ...messages,
      ],
      busy: false,
      practiceTotal: 0,
      practiceCorrect: 0,
      skillOutcomes: new Map(),
      ownerUserId: meta.ownerUserId,
      apiKeyId: meta.apiKeyId,
      plan: meta.plan,
      participants: new Map(),
      createdAt: Date.now(),
      apiKeyQuota,
      faceHints: faceHintsAllowed({
        enabledByAccountHolder: await store.getFaceHints(meta.studentId),
        signedIn: Boolean(meta.ownerUserId) && !meta.apiKeyId,
        onSchoolRoster: Boolean(await store.orgOfStudent(meta.studentId)),
        viaApiKey: Boolean(meta.apiKeyId),
      }),
      voiceFamiliar: voiceFamiliarityAllowed({
        enabledByAccountHolder: await store.getVoiceFamiliarity(meta.studentId),
        signedIn: Boolean(meta.ownerUserId) && !meta.apiKeyId,
        onSchoolRoster: Boolean(await store.orgOfStudent(meta.studentId)),
        viaApiKey: Boolean(meta.apiKeyId),
      }),
      // Held out again on a rebuilt session, so a restart never leaks a test question into practice.
      heldOut: (await pilotGate(store, meta.studentId, pack)).heldOut,
    };
    // Two concurrent requests can race the rebuild; the first one in wins.
    const raced = live.get(sessionId);
    if (raced) return raced;
    live.set(sessionId, session);
    return session;
  }

  const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, s] of live) if (s.createdAt < cutoff && !s.busy) live.delete(id);
  }, 10 * 60 * 1000);
  sweeper.unref?.();
  app.addHook("onClose", async () => clearInterval(sweeper));

  app.get("/health", async () => ({
    ok: true,
    store: store.kind,
    providers: {
      chat: gateway.chat.name,
      planner: gateway.planner.name,
      stt: gateway.stt.name,
      tts: gateway.tts.name,
      vision: gateway.vision.name,
    },
  }));

  app.get("/credits", async () => {
    const { readFileSync } = await import("node:fs");
    const { join, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
    return JSON.parse(readFileSync(join(root, "config/credits.json"), "utf8"));
  });

  app.get("/personas", async () =>
    loadPersonas().map(({ id, name, style, voiceId, color, accent, model, suits, film, portrait }) => ({
      id,
      name,
      style,
      voiceId,
      color,
      accent,
      // Every tutor can teach every subject; these are the ones their manner suits best.
      suits: suits ?? [],
      ...(model ? { model } : {}),
      ...(film ? { film } : {}),
      ...(portrait ? { portrait } : {}),
    })),
  );

  app.get("/languages", async () =>
    loadLanguages().map((l) => ({
      code: l.code,
      name: l.name,
      native: l.native,
      // Honest per language: everything teaches and listens; not everything speaks yet.
      speaksAloud: Boolean(l.voices),
    })),
  );

  app.get("/packs", async () =>
    PACK_IDS.map((id) => {
      const p = loadPack(id);
      return { id: p.id, title: p.title, vertical: p.vertical, description: p.description };
    }),
  );

  /** Practice problems, sanitized — answers and misconception tables never leave the server. */
  app.get<{ Params: { packId: string }; Querystring: { session?: string } }>("/packs/:packId/problems", async (req, reply) => {
    try {
      const pack = loadPack(req.params.packId);
      // A learner in a pilot does not see the questions set aside for their tests.
      const session = req.query.session ? await sessionFor(req.query.session) : undefined;
      const heldOut = session?.packId === pack.id ? session.heldOut : undefined;
      return pack.problems
        .map((p, i) => ({
          index: i,
          skillId: p.skillId,
          prompt: p.prompt,
          timeLimitSec: p.timeLimitSec ?? null,
        }))
        .filter((p) => !heldOut?.has(p.index));
    } catch (err) {
      if (err instanceof UnknownPackError) return reply.code(404).send({ error: err.message });
      throw err;
    }
  });

  app.post<{
    Body: {
      studentName?: string;
      studentId?: string;
      personaId: string;
      packId: string;
      parentEmail?: string;
      language?: string;
      lessonSkillId?: string;
    };
  }>(
    "/sessions",
    {
      schema: {
        body: {
          type: "object",
          required: ["personaId", "packId"],
          additionalProperties: false,
          properties: {
            // Guest flow: a name (+ optional parent email). Account flow: a
            // studentId owned by the signed-in account.
            studentName: { type: "string", minLength: 1, maxLength: 80 },
            studentId: { type: "string", format: "uuid" },
            personaId: { type: "string", maxLength: 40 },
            packId: { type: "string", maxLength: 40 },
            parentEmail: { type: "string", format: "email", maxLength: 254 },
            language: { type: "string", maxLength: 12 },
            /** Start as a structured lesson on this skill from the pack. */
            lessonSkillId: { type: "string", maxLength: 80 },
          },
        },
      },
    },
    async (req, reply) => {
      const { personaId, packId } = req.body;
      const persona = loadPersonas().find((p) => p.id === personaId);
      if (!persona) return reply.code(400).send({ error: `unknown persona: ${personaId}` });

      const language = req.body.language ?? "en";
      if (!findLanguage(language)) return reply.code(400).send({ error: `unknown language: ${language}` });

      let pack;
      try {
        pack = loadPack(packId);
      } catch (err) {
        if (err instanceof UnknownPackError) return reply.code(400).send({ error: err.message });
        throw err;
      }

      // A lesson request has to name a skill this pack teaches.
      let lesson: LessonBrief | null = null;
      if (req.body.lessonSkillId) {
        try {
          lesson = buildLessonBrief(pack, req.body.lessonSkillId);
        } catch (err) {
          if (err instanceof UnknownSkillError) return reply.code(400).send({ error: err.message });
          throw err;
        }
      }

      let studentIdResolved: string;
      let studentName: string;
      let parentEmail: string | undefined;
      let ownerUserId: string | undefined;
      let apiKeyId: string | undefined;
      let apiKeyQuota: number | undefined;
      let plan = "free";
      let signedInLearner = false;
      let heldOut: Set<number> | undefined;

      // B2B path: Tutor-as-a-Service via X-Api-Key (guest-style body, metered per key).
      const rawKey = req.headers["x-api-key"];
      if (typeof rawKey === "string" && rawKey) {
        const key = await store.resolveApiKey(createHash("sha256").update(rawKey).digest("hex"));
        if (!key) return reply.code(401).send({ error: "invalid API key" });
        if (!key.scopes.includes("tutor")) return reply.code(403).send({ error: "key lacks 'tutor' scope" });
        const monthStart = new Date();
        monthStart.setDate(1);
        monthStart.setHours(0, 0, 0, 0);
        const used = await store.sumUsage({ apiKeyId: key.id }, null, monthStart);
        if (used >= key.monthlyQuota) {
          return reply.code(429).send({ error: "monthly API quota exhausted, contact us to raise it" });
        }
        apiKeyId = key.id;
        ownerUserId = key.ownerUserId;
        plan = "premium"; // API traffic is paid traffic: full capabilities, metered per call
        await store.recordUsage({ apiKeyId: key.id, kind: "api_call" });
        apiKeyQuota = key.monthlyQuota;
      }

      if (req.body.studentId) {
        const user = await userFromRequest(req, store);
        if (!user) return reply.code(401).send({ error: "sign in required" });
        if (!(await store.ownsStudent(user.userId, req.body.studentId))) {
          return reply.code(403).send({ error: "that student is not in your family" });
        }
        studentIdResolved = req.body.studentId;
        studentName = (await store.getStudentName(studentIdResolved)) ?? "Student";
        // Recaps go to the parent account's inbox; adult learners get their own.
        parentEmail = user.email.endsWith("@students.local") ? undefined : user.email;
        ownerUserId = user.userId;
        plan = await effectivePlan(user);
        signedInLearner = true;
        // A school pilot decides two things here: a learner in the comparison
        // group waits, and nobody is tutored before their starting test.
        const gate = await pilotGate(store, studentIdResolved, pack);
        if (gate.blocked) return reply.code(403).send({ error: gate.blocked, pilot: true });
        heldOut = gate.heldOut;
        // A lesson must not work through a question the learner will be tested on.
        if (lesson && gate.heldPrompts.size) lesson = buildLessonBrief(pack, req.body.lessonSkillId!, gate.heldPrompts);
      } else if (req.body.studentName) {
        if (!apiKeyId) {
          const day = new Date().toISOString().slice(0, 10);
          const rec = guestSessionsByIp.get(req.ip);
          const count = rec?.day === day ? rec.count : 0;
          if (count >= GUEST_IP_CAP) {
            return reply.code(429).send({ error: "daily guest limit for this network reached. Create a free account to keep learning" });
          }
          guestSessionsByIp.set(req.ip, { day, count: count + 1 });
          if (guestSessionsByIp.size > 50_000) guestSessionsByIp.clear();
        }
        const student = await store.ensureStudent(req.body.studentName.trim(), req.body.parentEmail);
        studentIdResolved = student.id;
        studentName = req.body.studentName.trim();
        parentEmail = req.body.parentEmail;
      } else {
        return reply.code(400).send({ error: "provide studentName (guest) or studentId (account)" });
      }

      const memoryLines = await store.getMemories(studentIdResolved);
      const learnerProfile = await store.getProfile(studentIdResolved);
      const routine = await store.getRoutine(studentIdResolved);
      // The student's own name for this tutor, if they gave one.
      const tutorName = await store.getTutorName(studentIdResolved);
      const tutorDisplayName = tutorName ?? persona.name;
      // The chosen appearance, so the tutor can look like anyone.
      const tutorLook = await store.getTutorLook(studentIdResolved);
      // Face hints only where the account holder allowed them, and never on a
      // school roster, through an API key, or for a guest.
      const faceHints = faceHintsAllowed({
        enabledByAccountHolder: await store.getFaceHints(studentIdResolved),
        signedIn: signedInLearner,
        onSchoolRoster: Boolean(await store.orgOfStudent(studentIdResolved)),
        viaApiKey: Boolean(apiKeyId),
      });
      // Voice familiarity on the same terms.
      const voiceFamiliar = voiceFamiliarityAllowed({
        enabledByAccountHolder: await store.getVoiceFamiliarity(studentIdResolved),
        signedIn: signedInLearner,
        onSchoolRoster: Boolean(await store.orgOfStudent(studentIdResolved)),
        viaApiKey: Boolean(apiKeyId),
      });
      // Spaced review: due skills from THIS pack surface as session warm-ups.
      const due = await store.getDueSkills(studentIdResolved, 10);
      const warmupSkills = due
        .map((d) => pack.skills.find((s) => s.id === d.skillId)?.title)
        .filter((t): t is string => Boolean(t))
        .slice(0, 3);
      const sessionId = await store.createSession({
        studentId: studentIdResolved,
        personaId,
        packId,
        language,
        plan,
        ownerUserId,
        parentEmail,
        apiKeyId,
      });

      // The friendship so far, counted AFTER this session exists: sessions
      // had (the bond stage) and days since it began (how grown-up the
      // tutor looks). A brand new pair reads 1 session, 0 days.
      const bondSessions = await store.countStudentSessions(studentIdResolved);
      const firstAt = await store.firstSessionAt(studentIdResolved);
      const bondDays = firstAt ? Math.max(0, Math.floor((Date.now() - firstAt.getTime()) / 86_400_000)) : 0;

      live.set(sessionId, {
        id: sessionId,
        studentId: studentIdResolved,
        studentName,
        parentEmail,
        personaId,
        packId,
        language,
        history: [
          {
            role: "system",
            content:
              buildSystemPrompt({ persona, pack, studentName, memoryLines, profile: learnerProfile, warmupSkills: lesson ? [] : warmupSkills, routine, language, tutorName }) +
              (lesson?.briefText ?? ""),
          },
        ],
        busy: false,
        practiceTotal: 0,
        practiceCorrect: 0,
        skillOutcomes: new Map(),
        ownerUserId,
        apiKeyId,
        plan,
        participants: new Map(),
        createdAt: Date.now(),
        apiKeyQuota,
        faceHints,
        voiceFamiliar,
        heldOut,
      });
      // A live tutor speaks first. Generate the opening line in-character;
      // if the model stalls or fails, a warm deterministic line covers it.
      const session = live.get(sessionId)!;
      const greetInstruction = lesson
        ? `[${studentName} has just walked in for the lesson on ${lesson.title}. Greet them warmly by name in one or two short sentences and open the lesson at its first step, in your own voice. No lists.]`
        : memoryLines.length
          ? `[${studentName} has just walked into the session. Greet them warmly by name in one or two short sentences, in your own voice, touching on one thing you remember about them, then ask what they'd like to start with. No lists.]`
          : `[${studentName} has just walked into their first session with you. Greet them warmly by name in one or two short sentences, introduce yourself in your own voice, and ask one easy question to get started. No lists.]`;
      let greeting = "";
      try {
        const signal = AbortSignal.timeout(8000);
        for await (const delta of chatFor(session).chat(
          [...session.history, { role: "user", content: greetInstruction }],
          { signal },
        )) {
          greeting += delta;
        }
      } catch {
        greeting = "";
      }
      if (!greeting.trim()) {
        greeting = lesson
          ? `Hi ${studentName}, good to see you. Today we're getting comfortable with ${lesson.title.toLowerCase()}. Let's ease in.`
          : memoryLines.length
            ? `Welcome back, ${studentName}! Ready to pick up where we left off?`
            : `Hi ${studentName}, I'm ${tutorDisplayName}. Glad you're here. What would you like to start with today?`;
      }
      greeting = greeting.trim();
      session.history.push({ role: "assistant", content: greeting });
      await store.saveMessage(sessionId, "assistant", greeting);
      auditTutorOutput(session, greeting).catch((err) => app.log.error(err));

      return {
        sessionId,
        persona: { id: persona.id, name: tutorDisplayName },
        // The friendship so far: sessions had (the bond stage) and days
        // together (how grown-up the tutor looks). Both only ever grow.
        bond: { sessions: bondSessions, days: bondDays },
        look: tutorLook,
        // Whether this learner may offer face hints this session.
        faceHints,
        // Whether the device should measure how they sound when they talk.
        voiceFamiliarity: voiceFamiliar,
        pack: pack.title,
        language,
        speaksAloud: Boolean(findLanguage(language)?.voices),
        remembered: memoryLines.length,
        greeting,
        // Whether this pack can run scored surfaces (level check, mock exam).
        // Rubric-only packs are tutor-judged in conversation, so the client
        // should show no scored doors at all rather than doors that refuse.
        // Two different doors: a timed mock can include judged rubric
        // problems, but the level check is machine-graded only, so each
        // door shows only where it can actually open.
        examinable: pack.problems.some((p) => examEligible(p)),
        assessable: pack.problems.some((p) => machineVerifiable(p)),
        // Answers stay server-side; the client sees the shape, never the keys.
        lesson: lesson
          ? { skillId: lesson.skillId, title: lesson.title, objective: lesson.objective, practiceCount: lesson.practice.length }
          : null,
      };
    },
  );

  /** Student turn in, tutor reply streamed out as SSE. */
  app.post<{ Params: { id: string }; Body: { text: string; format?: string; participantId?: string; faceHint?: string } }>(
    "/sessions/:id/message",
    {
      schema: {
        body: {
          type: "object",
          required: ["text"],
          additionalProperties: false,
          properties: {
            text: { type: "string", minLength: 1, maxLength: MAX_TEXT },
            format: { type: "string", enum: Object.keys(FORMATS) },
            participantId: { type: "string", format: "uuid" },
            faceHint: { type: "string", enum: [...FACE_HINTS] },
          },
        },
      },
    },
    async (req, reply) => {
      const session = await sessionFor(req.params.id);
      if (!session) return reply.code(404).send({ error: "no such session" });
      if (session.busy) return reply.code(409).send({ error: "tutor is already responding" });

      // Who's speaking, and whose allowance pays for it.
      let speaker = session.studentName;
      if (req.body.participantId) {
        const p = session.participants.get(req.body.participantId);
        if (!p) return reply.code(404).send({ error: "you're not in this class" });
        speaker = p.name;
        if (p.userId) {
          // A member friend: their own plan's allowance pays.
          const used = await store.sumUsage({ userId: p.userId }, "message", startOfToday());
          if (used >= limitsFor(p.plan).dailyMessages) {
            return reply.code(402).send({ error: `Your daily allowance on the ${p.plan} plan is used up. Upgrade for more class time.`, upgrade: true });
          }
          await store.recordUsage({ userId: p.userId, studentId: session.studentId, kind: "message" });
        } else {
          // A guest on a class pass: a taste, then the invitation to stay.
          if (p.guestMessagesLeft <= 0) {
            return reply.code(402).send({
              error: `Your free class pass with ${session.studentName} is used up. Join as a member to keep learning together.`,
              upgrade: true,
            });
          }
          p.guestMessagesLeft -= 1;
          await store.recordUsage({ studentId: session.studentId, kind: "message" });
        }
        session.busy = true;
      } else {
        const capped = await checkAllowance(session, "message");
        if (capped) return reply.code(402).send({ error: capped, upgrade: true });
        session.busy = true;
        await meter(session, "message");
      }

      const blocked = await gateStudentInput(session, req.body.text);
      if (blocked) {
        session.busy = false;
        session.history.push({ role: "user", content: "[message withheld by safety filter]" });
        session.history.push({ role: "assistant", content: blocked.reply });
        await store.saveMessage(session.id, "user", "[message withheld by safety filter]");
        await store.saveMessage(session.id, "assistant", blocked.reply);
        // Same SSE shape as a normal reply so the client needs no special case.
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "access-control-allow-origin": env.WEB_ORIGIN ?? "*",
        });
        reply.raw.write(`data: ${JSON.stringify({ delta: blocked.reply })}\n\n`);
        if (blocked.severity === "danger") {
          const care = await careOffer(session);
          if (care) reply.raw.write(`data: ${JSON.stringify({ care })}\n\n`);
        }
        reply.raw.write(`data: ${JSON.stringify({ done: true })}\n\n`);
        reply.raw.end();
        return;
      }

      const formatNote = FORMATS[req.body.format ?? "plain"];
      let turnText = formatNote ? `${req.body.text}\n\n[${formatNote}]` : req.body.text;
      // In a group class every line is attributed so the tutor tracks voices.
      if (session.participants.size > 0) turnText = `${speaker}: ${turnText}`;
      session.history.push({ role: "user", content: turnText });
      await store.saveMessage(session.id, "user", turnText);

      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "access-control-allow-origin": env.WEB_ORIGIN ?? "*",
      });

      const abort = new AbortController();
      // Client-disconnect detection belongs on the response: the request stream's
      // "close" fires as soon as the body is fully read, not on disconnect.
      reply.raw.on("close", () => {
        if (!reply.raw.writableEnded) abort.abort();
      });

      // A one-word face hint, when this learner is allowed to give one and it
      // is their own turn (never a class guest's). Private and ephemeral: it
      // shapes this one reply and is never saved.
      const hint = req.body.faceHint;
      const turnHistory =
        session.faceHints && !req.body.participantId && isFaceHint(hint)
          ? [...session.history, { role: "system" as const, content: faceHintNote(hint) }]
          : session.history;

      let full = "";
      try {
        for await (const delta of chatFor(session).chat(turnHistory, { signal: abort.signal })) {
          full += delta;
          reply.raw.write(`data: ${JSON.stringify({ delta })}\n\n`);
        }
        session.history.push({ role: "assistant", content: full });
        await store.saveMessage(session.id, "assistant", full);
        reply.raw.write(`data: ${JSON.stringify({ done: true })}\n\n`);
        auditTutorOutput(session, full).catch((err) => app.log.error(err));
      } catch (err) {
        app.log.error(err);
        // Keep the user's turn and any partial reply so the conversation
        // survives a provider hiccup instead of silently losing context.
        if (full) session.history.push({ role: "assistant", content: full });
        // Headers are already streaming, so "at capacity" travels as an SSE
        // event the client can show honestly, with a real retry hint.
        const payload =
          err instanceof TutorBusyError
            ? { error: err.message, busy: true, retryAfterSec: err.retryAfterSec }
            : { error: "generation failed" };
        reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
      } finally {
        session.busy = false;
      }
      reply.raw.end();
    },
  );

  /**
   * Practice answer: SymPy verifies, mastery updates, and the tutor responds
   * in character — armed with the verified verdict and, on a known wrong
   * answer, the misconception diagnosis from the curriculum.
   */
  app.post<{ Params: { id: string }; Body: { problemIndex: number; answer: string } }>(
    "/sessions/:id/practice",
    {
      schema: {
        body: {
          type: "object",
          required: ["problemIndex", "answer"],
          additionalProperties: false,
          properties: {
            problemIndex: { type: "integer", minimum: 0, maximum: 10_000 },
            answer: { type: "string", minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (req, reply) => {
      const session = await sessionFor(req.params.id);
      if (!session) return reply.code(404).send({ error: "no such session" });
      if (session.busy) return reply.code(409).send({ error: "tutor is already responding" });
      const pack = loadPack(session.packId);
      const problem = pack.problems[req.body.problemIndex];
      if (!problem) return reply.code(400).send({ error: "unknown problem" });
      if (session.heldOut?.has(req.body.problemIndex)) {
        return reply.code(400).send({ error: "that question is set aside for your class test" });
      }
      session.busy = true;

      try {
        const answer = req.body.answer.trim();
        let correct = await verifyAnswer(problem.check as Check, answer);
        if (correct === null && problem.answer !== undefined) {
          correct = answer.replace(/\s/g, "") === String(problem.answer).replace(/\s/g, "");
        }

        if (correct !== null && problem.skillId) {
          await store.recordAttempt(session.studentId, String(problem.skillId), correct);
          session.practiceTotal += 1;
          if (correct) session.practiceCorrect += 1;
          const o = session.skillOutcomes.get(String(problem.skillId)) ?? { correct: 0, total: 0 };
          o.total += 1;
          if (correct) o.correct += 1;
          session.skillOutcomes.set(String(problem.skillId), o);
        }
        await meter(session, "practice");

        const diagnosis =
          correct === false
            ? problem.misconceptions?.find(
                (m) => m.answer.replace(/\s/g, "") === answer.replace(/\s/g, ""),
              )?.diagnosis
            : undefined;

        const verdictNote =
          correct === null
            ? `The answer could not be machine-verified; judge it yourself carefully.`
            : `VERIFIED (symbolic math check): the answer is ${correct ? "CORRECT" : "INCORRECT"}.` +
              (diagnosis ? ` Known misconception behind this exact wrong answer: ${diagnosis}` : "");

        session.history.push({
          role: "user",
          content: `[practice] Problem: "${problem.prompt}" — my answer: ${answer}\n(${verdictNote} Respond as the tutor: if correct, confirm briefly and stretch me one step further; if wrong, do NOT reveal the answer — use the diagnosis to ask the question that exposes my mistake.)`,
        });

        let feedback = "";
        for await (const delta of chatFor(session).chat(session.history, {
          signal: AbortSignal.timeout(120_000),
        }))
          feedback += delta;
        session.history.push({ role: "assistant", content: feedback });
        await store.saveMessage(session.id, "assistant", feedback);

        return { correct, feedback };
      } finally {
        session.busy = false;
      }
    },
  );

  /**
   * Push-to-talk: one round trip. Raw audio in (Content-Type: audio/*) →
   * STT transcript → tutor reply → TTS audio back, all in a single JSON
   * response so the client stays simple and the turn feels like a call.
   */
  app.post<{ Params: { id: string } }>(
    "/sessions/:id/voice",
    { bodyLimit: 4 << 20 },
    async (req, reply) => {
      const session = await sessionFor(req.params.id);
      if (!session) return reply.code(404).send({ error: "no such session" });
      if (session.busy) return reply.code(409).send({ error: "tutor is already responding" });
      const audioIn = req.body as Buffer;
      if (!Buffer.isBuffer(audioIn) || audioIn.length === 0) {
        return reply.code(400).send({ error: "send raw audio with an audio/* content-type" });
      }
      const capped = await checkAllowance(session, "voice_turn");
      if (capped) return reply.code(402).send({ error: capped, upgrade: true });
      session.busy = true;
      await meter(session, "voice_turn");

      try {
        const mime = req.headers["content-type"] ?? "audio/webm";
        const transcript = (
          await gateway.stt.transcribe(new Uint8Array(audioIn), mime, session.language)
        ).trim();
        if (!transcript) {
          return reply.code(422).send({ error: "could not hear anything in that recording" });
        }

        const persona = loadPersonas().find((p) => p.id === session.personaId)!;

        const blocked = await gateStudentInput(session, transcript);
        let replyText: string;
        let care: Awaited<ReturnType<typeof careOffer>> = null;
        if (blocked) {
          replyText = blocked.reply;
          if (blocked.severity === "danger") care = await careOffer(session);
          session.history.push({ role: "user", content: "[message withheld by safety filter]" });
          session.history.push({ role: "assistant", content: replyText });
          await store.saveMessage(session.id, "user", "[message withheld by safety filter]");
          await store.saveMessage(session.id, "assistant", replyText);
        } else {
          session.history.push({ role: "user", content: transcript });
          await store.saveMessage(session.id, "user", transcript);

          // How they SOUND, not just what they said. The client reads the
          // student's own voice while they speak and passes a tone; a low,
          // flat voice earns the tutor a private nudge to notice the person
          // (rule 8), even when the words themselves seem fine. The note is
          // ephemeral (not saved to the transcript) and never shown.
          const tone = req.headers["x-voice-tone"];
          const faceHeader = req.headers["x-face-hint"];
          // Voice familiarity: compared with how THIS learner usually sounds.
          // Once the tutor knows them, that replaces the one-size quiet-voice
          // nudge, so a naturally soft-spoken child is not flagged every turn.
          // Left out while friends sit in, whose voices are not theirs.
          let heard: ReturnType<typeof hear> | null = null;
          if (session.voiceFamiliar && session.participants.size === 0) {
            heard = hear(
              readProfile(await store.getVoiceProfile(session.studentId)),
              parseVoiceFeatures(req.headers["x-voice-features"]),
              transcript,
              session.id,
            );
            await store.saveVoiceProfile(session.studentId, heard.profile);
          }
          const toneHistory = [
            ...session.history,
            ...(heard?.note ? [{ role: "system" as const, content: heard.note }] : []),
            ...(tone === "low" && !heard?.known
              ? [
                  {
                    role: "system" as const,
                    content:
                      "[Private note, not from the student: their voice just now sounded quiet and flat. Gently check how they're doing as a person before carrying on, in your own voice. Do not mention their tone of voice or this note.]",
                  },
                ]
              : []),
            ...(session.faceHints && isFaceHint(faceHeader)
              ? [{ role: "system" as const, content: faceHintNote(faceHeader) }]
              : []),
          ];

          replyText = "";
          for await (const delta of chatFor(session).chat(toneHistory, {
            signal: AbortSignal.timeout(120_000),
          }))
            replyText += delta;
          session.history.push({ role: "assistant", content: replyText });
          await store.saveMessage(session.id, "assistant", replyText);
          auditTutorOutput(session, replyText).catch((err) => app.log.error(err));
        }

        // TTS engines have input caps; a long reply gets its head spoken and
        // the full text still arrives for the transcript view.
        await meter(session, "tts_chars", Math.min(replyText.length, 2000));
        const spoken = await cachedSpeak(replyText.slice(0, 2000), voiceFor(persona, session.language));

        return {
          transcript,
          reply: replyText,
          audio: Buffer.from(spoken.audio).toString("base64"),
          audioMime: spoken.mimeType,
          ...(care ? { care } : {}),
        };
      } finally {
        session.busy = false;
      }
    },
  );

  /**
   * Show Dingba: a photo in, tutoring out. The vision model describes what it
   * sees; the tutor decides how to teach from it (explain / hint / concept),
   * exactly like a human tutor handed a worksheet.
   */
  app.post<{ Params: { id: string } }>(
    "/sessions/:id/see",
    { bodyLimit: 6 << 20 },
    async (req, reply) => {
      const session = await sessionFor(req.params.id);
      if (!session) return reply.code(404).send({ error: "no such session" });
      if (session.busy) return reply.code(409).send({ error: "tutor is already responding" });
      const imageIn = req.body as Buffer;
      if (!Buffer.isBuffer(imageIn) || imageIn.length === 0) {
        return reply.code(400).send({ error: "send a raw image with an image/* content-type" });
      }
      const capped = await checkAllowance(session, "message");
      if (capped) return reply.code(402).send({ error: capped, upgrade: true });
      session.busy = true;
      await meter(session, "message");
      await meter(session, "camera_solve");

      try {
        const mime = String(req.headers["content-type"] ?? "image/jpeg");
        const seen = (
          await gateway.vision.see(
            new Uint8Array(imageIn),
            mime,
            "You are a tutor looking at a student's photo. Describe exactly what it contains: the problem or text, any diagrams, any handwritten working, and any visible mistakes in that working. Be factual and complete. Do not teach yet.",
          )
        ).trim();
        if (!seen) {
          return reply.code(422).send({ error: "couldn't make out anything in that photo, try a clearer shot" });
        }

        // The description is derived from student-supplied content: gate it
        // like any other student input before the tutor engages with it.
        const blocked = await gateStudentInput(session, seen);
        let replyText: string;
        let care: Awaited<ReturnType<typeof careOffer>> = null;
        if (blocked) {
          replyText = blocked.reply;
          if (blocked.severity === "danger") care = await careOffer(session);
          session.history.push({ role: "user", content: "[image withheld by safety filter]" });
          session.history.push({ role: "assistant", content: replyText });
          await store.saveMessage(session.id, "user", "[image withheld by safety filter]");
          await store.saveMessage(session.id, "assistant", replyText);
        } else {
          const turn =
            `[${session.studentName} shared a photo. What you can see in it: ${seen}]\n` +
            `[As their tutor: briefly say what you're looking at, then ask ONE question: would they like the question explained, a hint, or the concept behind it taught? If the conversation already makes their need obvious, skip the question and proceed the right way.]`;
          session.history.push({ role: "user", content: turn });
          await store.saveMessage(session.id, "user", `[shared a photo] ${seen}`);

          replyText = "";
          for await (const delta of chatFor(session).chat(session.history, {
            signal: AbortSignal.timeout(120_000),
          }))
            replyText += delta;
          session.history.push({ role: "assistant", content: replyText });
          await store.saveMessage(session.id, "assistant", replyText);
          auditTutorOutput(session, replyText).catch((err) => app.log.error(err));
        }

        return { seen: blocked ? null : seen, reply: replyText, ...(care ? { care } : {}) };
      } finally {
        session.busy = false;
      }
    },
  );

  /** Voice note for a tutor message (async TTS — Phase 0 voice). */
  app.post<{ Body: { text: string; personaId: string; language?: string } }>(
    "/tts",
    {
      schema: {
        body: {
          type: "object",
          required: ["text", "personaId"],
          additionalProperties: false,
          properties: {
            language: { type: "string", maxLength: 12 },
            text: { type: "string", minLength: 1, maxLength: 2000 },
            personaId: { type: "string", maxLength: 40 },
          },
        },
      },
    },
    async (req, reply) => {
      const persona = loadPersonas().find((p) => p.id === req.body.personaId);
      if (!persona) return reply.code(400).send({ error: "unknown persona" });
      const result = await cachedSpeak(req.body.text, voiceFor(persona, req.body.language));
      reply.header("content-type", result.mimeType);
      return reply.send(Buffer.from(result.audio));
    },
  );

  /**
   * End session: planner writes the recap and extracts memory lines for the
   * learner model; parent gets the recap by email (mailcow) when we have one.
   */
  app.post<{ Params: { id: string } }>("/sessions/:id/end", async (req, reply) => {
    const session = await sessionFor(req.params.id);
    if (!session) return reply.code(404).send({ error: "no such session" });
    live.delete(session.id); // claim it — a double /end must 404, not double-email
    const persona = loadPersonas().find((p) => p.id === session.personaId)!;

    let recap = "";
    for await (const delta of gateway.planner.chat(
      [
        ...session.history,
        {
          role: "user",
          content:
            "SESSION OVER. As the tutor, write a short recap for the student's parent: 2-sentence summary, what the student struggled with, what they did well, what to focus on next session. Plain text, warm but concrete.",
        },
      ],
      { signal: AbortSignal.timeout(120_000) },
    ))
      recap += delta;

    let memoryRaw = "";
    for await (const delta of gateway.planner.chat(
      [
        ...session.history,
        {
          role: "user",
          content:
            "Extract up to 3 short memory lines about this student worth remembering for future sessions (skills shaky/strong, goals, personal details they shared). One per line, no bullets, no commentary. If nothing worth remembering, reply NONE.",
        },
      ],
      { signal: AbortSignal.timeout(120_000) },
    ))
      memoryRaw += delta;

    // The memory promise must not depend on model quality: always store a
    // deterministic line built from facts the server itself observed, then
    // let model-extracted lines enrich it.
    const pack = loadPack(session.packId);
    const factual =
      `Last session: worked on "${pack.title}"` +
      (session.practiceTotal > 0
        ? `; practice ${session.practiceCorrect}/${session.practiceTotal} correct`
        : "") +
      ` (${session.history.filter((m) => m.role === "user").length} student turns).`;
    await store.addMemory(session.studentId, "academic", factual);

    for (const line of memoryRaw
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && l.toUpperCase() !== "NONE" && l.length <= 300)
      .slice(0, 3)) {
      await store.addMemory(session.studentId, "academic", line);
    }

    // The Dingba Brain: merge structured profile observations. Deterministic
    // part first — per-skill verdicts the server itself verified this session.
    const observed: Required<Pick<LearnerProfile, "strengths" | "strugglingWith">> = {
      strengths: [],
      strugglingWith: [],
    };
    for (const [skillId, o] of session.skillOutcomes) {
      if (o.total < 2) continue;
      const title = pack.skills.find((s) => s.id === skillId)?.title ?? skillId;
      if (o.correct / o.total >= 0.75) observed.strengths.push(title);
      else if (o.correct / o.total <= 0.4) observed.strugglingWith.push(title);
    }

    // Model-extracted part: strict JSON, quietly skipped when the model can't
    // comply — the profile never depends on model quality, only gains from it.
    let extracted: Partial<LearnerProfile> = {};
    try {
      let raw = "";
      for await (const delta of gateway.planner.chat(
        [
          ...session.history,
          {
            role: "user",
            content:
              'From this session only, update the student\'s learning profile. Reply with ONLY this JSON, no other text: {"goals":[],"strengths":[],"strugglingWith":[],"interests":[],"preferences":[]}. Up to 2 short items per list, only things clearly evidenced in the conversation. Empty lists are fine.',
          },
        ],
        { signal: AbortSignal.timeout(60_000) },
      ))
        raw += delta;
      const parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as Record<string, unknown>;
      const list = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
      extracted = {
        goals: list(parsed.goals),
        strengths: list(parsed.strengths),
        strugglingWith: list(parsed.strugglingWith),
        interests: list(parsed.interests),
        preferences: list(parsed.preferences),
      };
    } catch {
      // best-effort enrichment; the deterministic part always lands
    }
    await store.updateProfile(session.studentId, {
      goals: extracted.goals ?? [],
      strengths: [...observed.strengths, ...(extracted.strengths ?? [])],
      strugglingWith: [...observed.strugglingWith, ...(extracted.strugglingWith ?? [])],
      interests: extracted.interests ?? [],
      preferences: extracted.preferences ?? [],
    });

    await store.endSession(session.id, { summary: recap, nextFocus: "" });

    let emailStatus: "sent" | "skipped" | "failed" = "skipped";
    if (session.parentEmail) {
      try {
        emailStatus = await sendParentRecap({
          to: session.parentEmail,
          studentName: session.studentName,
          tutorName: persona.name,
          recap,
        });
      } catch (err) {
        app.log.error(err, "parent recap email failed");
        emailStatus = "failed";
      }
    }

    return {
      recap,
      turns: session.history.filter((m) => m.role !== "system").length,
      emailStatus,
      mastery: await store.getMasterySnapshot(session.studentId),
    };
  });

  // ---- Live class invites: bring your friends, everyone pays their own way ----

  /** Host mints an invite code (paid plans only; capped seats per plan). */
  app.post<{ Params: { id: string } }>("/sessions/:id/invite", async (req, reply) => {
    const session = await sessionFor(req.params.id);
    if (!session) return reply.code(404).send({ error: "no such session" });
    const seats = limitsFor(session.plan).classInvites;
    if (seats === 0) {
      return reply.code(402).send({
        error: "Inviting friends to a live class is for members. Upgrade to learn together.",
        upgrade: true,
      });
    }
    session.inviteCode ??= randomBytes(4).toString("hex");
    return { code: session.inviteCode, seats, seatsUsed: session.participants.size };
  });

  /** A friend joins with the code — as a member (their plan pays) or a guest (class pass). */
  app.post<{ Body: { code: string; guestName?: string } }>(
    "/sessions/join",
    {
      schema: {
        body: {
          type: "object",
          required: ["code"],
          additionalProperties: false,
          properties: {
            code: { type: "string", minLength: 4, maxLength: 16 },
            guestName: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
      },
    },
    async (req, reply) => {
      const session = [...live.values()].find((s) => s.inviteCode === req.body.code);
      if (!session) return reply.code(404).send({ error: "that class code isn't live" });
      if (session.participants.size >= limitsFor(session.plan).classInvites) {
        return reply.code(409).send({ error: "this class is full" });
      }

      const user = await userFromRequest(req, store);
      const participant: Participant = user
        ? {
            id: crypto.randomUUID(),
            name: (await store.listStudentProfiles(user.userId))[0]?.displayName ?? user.email.split("@")[0],
            userId: user.userId,
            plan: await store.getUserPlan(user.userId),
            guestMessagesLeft: Number.MAX_SAFE_INTEGER, // members draw from their own allowance
          }
        : {
            id: crypto.randomUUID(),
            name: (req.body.guestName ?? "Guest").trim(),
            plan: "free",
            guestMessagesLeft: GUEST_CLASS_MESSAGES,
          };
      session.participants.set(participant.id, participant);
      session.history.push({
        role: "user",
        content: `[${participant.name} just joined the class as ${session.studentName}'s friend — welcome them warmly in one sentence when you next speak, and from now on address students by name.]`,
      });
      const persona = loadPersonas().find((p) => p.id === session.personaId)!;
      return {
        participantId: participant.id,
        sessionId: session.id,
        host: session.studentName,
        member: Boolean(user),
        guestMessages: user ? null : GUEST_CLASS_MESSAGES,
        persona: { id: persona.id, name: persona.name },
        pack: loadPack(session.packId).title,
      };
    },
  );

  // ---- Exam mode (premium): timed mock, silent grading, post-mortem ----

  /**
   * Diagnostic assessment: "let's find out what you already know". Verifiable
   * problems across the pack's skills, verdicts sealed until finish, then a
   * per-skill picture, a starting recommendation, and mastery seeded so the
   * adaptive engine starts from reality instead of assumptions.
   */
  app.post<{ Params: { id: string } }>("/sessions/:id/diagnostic/start", async (req, reply) => {
    const session = await sessionFor(req.params.id);
    if (!session) return reply.code(404).send({ error: "no such session" });
    if (session.diagnostic) return reply.code(409).send({ error: "a level check is already in progress" });
    const pack = loadPack(session.packId);

    // Breadth first: one machine-verifiable problem per skill in curriculum
    // order, then a second lap, capped at 12. A deep pack's level check
    // should sweep the whole ladder, not drill its first rungs.
    const problemIndexes = sampleAcrossSkills(pack, 12, 2, machineVerifiable, session.heldOut);
    if (problemIndexes.length === 0) {
      return reply.code(400).send({ error: "this subject has no checkable problems yet, your tutor will place you in conversation instead" });
    }
    session.diagnostic = { problemIndexes: problemIndexes.slice(0, 12), answers: new Map() };
    return {
      problems: session.diagnostic.problemIndexes.map((i) => ({
        index: i,
        prompt: pack.problems[i].prompt,
        skillId: pack.problems[i].skillId,
      })),
    };
  });

  app.post<{ Params: { id: string }; Body: { problemIndex: number; answer: string } }>(
    "/sessions/:id/diagnostic/answer",
    {
      schema: {
        body: {
          type: "object",
          required: ["problemIndex", "answer"],
          additionalProperties: false,
          properties: {
            problemIndex: { type: "integer", minimum: 0 },
            answer: { type: "string", minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (req, reply) => {
      const session = await sessionFor(req.params.id);
      if (!session?.diagnostic) return reply.code(404).send({ error: "no level check in progress" });
      if (!session.diagnostic.problemIndexes.includes(req.body.problemIndex)) {
        return reply.code(400).send({ error: "not part of this level check" });
      }
      const problem = loadPack(session.packId).problems[req.body.problemIndex];
      const answer = req.body.answer.trim();
      let correct = await verifyAnswer(problem.check as Check, answer);
      if (correct === null && problem.answer !== undefined) {
        correct = answer.replace(/\s/g, "") === String(problem.answer).replace(/\s/g, "");
      }
      await meter(session, "practice");
      session.diagnostic.answers.set(req.body.problemIndex, { answer, correct });
      return { received: true, answered: session.diagnostic.answers.size, of: session.diagnostic.problemIndexes.length };
    },
  );

  app.post<{ Params: { id: string } }>("/sessions/:id/diagnostic/finish", async (req, reply) => {
    const session = await sessionFor(req.params.id);
    if (!session?.diagnostic) return reply.code(404).send({ error: "no level check in progress" });
    const pack = loadPack(session.packId);
    const diag = session.diagnostic;
    session.diagnostic = undefined;

    // Per-skill picture from what was actually answered.
    const bySkill = new Map<string, { correct: number; total: number }>();
    for (const i of diag.problemIndexes) {
      const p = pack.problems[i];
      const a = diag.answers.get(i);
      if (!p.skillId || !a) continue;
      const o = bySkill.get(String(p.skillId)) ?? { correct: 0, total: 0 };
      o.total += 1;
      if (a.correct) o.correct += 1;
      bySkill.set(String(p.skillId), o);
      await store.recordAttempt(session.studentId, String(p.skillId), Boolean(a.correct));
      const so = session.skillOutcomes.get(String(p.skillId)) ?? { correct: 0, total: 0 };
      so.total += 1;
      if (a.correct) so.correct += 1;
      session.skillOutcomes.set(String(p.skillId), so);
    }

    const skillsOut = pack.skills.map((s) => {
      const o = bySkill.get(s.id);
      return {
        skillId: s.id,
        title: s.title,
        assessed: Boolean(o),
        pct: o ? Math.round((o.correct / o.total) * 100) : null,
      };
    });

    // Start where the ladder actually breaks: the first skill (in curriculum
    // order) scoring under 60; else the first skill not yet assessed; else
    // the last skill as a stretch.
    const weak = skillsOut.find((s) => s.assessed && (s.pct ?? 0) < 60);
    const fresh = skillsOut.find((s) => !s.assessed);
    const recommend = weak ?? fresh ?? skillsOut[skillsOut.length - 1];
    const reason = weak ? "shakiest first" : fresh ? "not tried yet" : "ready to stretch";

    // The tutor reacts in their own voice; a plain line covers a model failure.
    const summary = skillsOut
      .map((s) => `${s.title}: ${s.assessed ? `${s.pct}%` : "not assessed"}`)
      .join(", ");
    let note = "";
    try {
      for await (const delta of gateway.planner.chat(
        [
          ...session.history,
          {
            role: "user",
            content: `[LEVEL CHECK DONE. Results: ${summary}. Recommended starting point: ${recommend.title} (${reason}). As the tutor, react in two or three warm sentences: name one thing that clearly stuck, name what you'll start with and why, no lists.]`,
          },
        ],
        { signal: AbortSignal.timeout(60_000) },
      ))
        note += delta;
    } catch {
      note = "";
    }
    if (!note.trim()) {
      note = `Good work. Here's where you stand: ${summary}. We'll start with ${recommend.title}.`;
    }
    note = note.trim();
    session.history.push({ role: "assistant", content: note });
    await store.saveMessage(session.id, "assistant", note);

    return { skills: skillsOut, recommend: { skillId: recommend.skillId, title: recommend.title, reason }, note };
  });

  app.post<{ Params: { id: string } }>("/sessions/:id/exam/start", async (req, reply) => {
    const session = await sessionFor(req.params.id);
    if (!session) return reply.code(404).send({ error: "no such session" });
    if (!limitsFor(session.plan).examMode) {
      return reply.code(402).send({ error: "Exam mode is a premium feature. Upgrade to unlock timed mocks with a full post-mortem.", upgrade: true });
    }
    if (session.exam) return reply.code(409).send({ error: "an exam is already in progress" });
    const pack = loadPack(session.packId);
    // A scored exam may only contain problems that CAN be graded: machine
    // checks always; rubric problems only when a real model is behind the
    // gateway to judge them (see rubricExamsOpen). Sampling is one problem
    // per skill, then further laps, so a mock spans the curriculum instead of
    // asking eight variants of the first skill.
    const problemIndexes = sampleAcrossSkills(pack, 8, Infinity, examEligible, session.heldOut);
    if (problemIndexes.length === 0) {
      return reply.code(400).send({ error: "this subject has no timed mock yet, practice with your tutor instead" });
    }
    // Written rubric answers deserve breathing room; numeric ones stay brisk.
    const timeLimit = (i: number) => pack.problems[i].timeLimitSec ?? (isRubric(pack.problems[i]) ? 240 : 90);
    session.exam = { problemIndexes, answers: new Map(), startedAt: Date.now() };
    await meter(session, "exam");
    return {
      problems: problemIndexes.map((i) => ({
        index: i,
        prompt: pack.problems[i].prompt,
        timeLimitSec: timeLimit(i),
        written: isRubric(pack.problems[i]) || undefined,
      })),
      totalTimeSec: problemIndexes.reduce((n, i) => n + timeLimit(i), 0),
    };
  });

  app.post<{ Params: { id: string }; Body: { problemIndex: number; answer: string } }>(
    "/sessions/:id/exam/answer",
    {
      schema: {
        body: {
          type: "object",
          required: ["problemIndex", "answer"],
          additionalProperties: false,
          properties: {
            problemIndex: { type: "integer", minimum: 0 },
            // Written rubric answers (a visa answer, a reflection) need more
            // room than a number does.
            answer: { type: "string", minLength: 1, maxLength: 2000 },
          },
        },
      },
    },
    async (req, reply) => {
      const session = await sessionFor(req.params.id);
      if (!session?.exam) return reply.code(404).send({ error: "no exam in progress" });
      if (!session.exam.problemIndexes.includes(req.body.problemIndex)) {
        return reply.code(400).send({ error: "not part of this exam" });
      }
      const problem = loadPack(session.packId).problems[req.body.problemIndex];
      const answer = req.body.answer.trim();
      let correct = await verifyAnswer(problem.check as Check, answer);
      if (correct === null && problem.answer !== undefined) {
        correct = answer.replace(/\s/g, "") === String(problem.answer).replace(/\s/g, "");
      }
      // Exam conditions: verdicts stay sealed until the post-mortem.
      session.exam.answers.set(req.body.problemIndex, { answer, correct });
      return { received: true, answered: session.exam.answers.size, of: session.exam.problemIndexes.length };
    },
  );

  app.post<{ Params: { id: string } }>("/sessions/:id/exam/finish", async (req, reply) => {
    const session = await sessionFor(req.params.id);
    if (!session?.exam) return reply.code(404).send({ error: "no exam in progress" });
    const pack = loadPack(session.packId);
    const exam = session.exam;
    session.exam = undefined;

    // Rubric answers are judged now, against each problem's own criteria,
    // by the model behind the gateway. A verdict that fails to parse stays
    // null, which the scoring below already treats as unscored, never wrong.
    const judged = new Map<number, RubricVerdict | null>();
    for (const i of exam.problemIndexes) {
      const p = pack.problems[i];
      const a = exam.answers.get(i);
      if (!isRubric(p) || a === undefined) continue;
      const criteria = (p.check as { criteria?: string[] }).criteria ?? [];
      judged.set(
        i,
        await judgeRubricAnswer(gateway.planner, p.prompt, criteria, a.answer, {
          signal: AbortSignal.timeout(60_000),
        }),
      );
    }

    const results = exam.problemIndexes.map((i) => {
      const p = pack.problems[i];
      const a = exam.answers.get(i);
      const verdict = judged.get(i);
      // Blank in a timed exam is wrong; answered-but-unverifiable (the
      // checker down mid-exam, or a judge reply that didn't parse) is
      // unscored, and must never read as wrong.
      const correct = a === undefined ? false : verdict !== undefined ? (verdict ? verdict.pass : null) : a.correct;
      return {
        index: i,
        prompt: p.prompt,
        skillId: p.skillId,
        answer: a?.answer ?? null,
        correct,
        judge: verdict ? { met: verdict.met, of: verdict.of, note: verdict.note } : undefined,
      };
    });
    for (const r of results) {
      if (r.skillId && r.answer !== null && r.correct !== null) {
        await store.recordAttempt(session.studentId, String(r.skillId), r.correct);
        const o = session.skillOutcomes.get(String(r.skillId)) ?? { correct: 0, total: 0 };
        o.total += 1;
        if (r.correct) o.correct += 1;
        session.skillOutcomes.set(String(r.skillId), o);
      }
    }
    const unscored = results.filter((r) => r.correct === null).length;
    const correctCount = results.filter((r) => r.correct === true).length;
    const durationSec = Math.round((Date.now() - exam.startedAt) / 1000);

    let postMortem = "";
    for await (const delta of (limitsFor(session.plan).premiumBrain ? gateway.premiumChat : gateway.planner).chat(
      [
        ...session.history,
        {
          role: "user",
          content:
            `MOCK EXAM FINISHED. Score: ${correctCount}/${results.length - unscored} in ${durationSec}s.` +
            (unscored ? ` ${unscored} answer(s) could not be machine-checked; judge those yourself, kindly.` : "") +
            ` Results: ` +
            results
              .map(
                (r) =>
                  `[${r.prompt} -> ${r.answer ?? "(blank)"} ${r.correct === null ? "?" : r.correct ? "✓" : "✗"}` +
                  (r.judge ? ` judged ${r.judge.met}/${r.judge.of}: ${r.judge.note}` : "") +
                  `]`,
              )
              .join(" ") +
            ` As the tutor, write a short post-mortem: celebrate what went right, name the pattern behind the misses, and give the single highest-impact thing to practice before the real exam.`,
        },
      ],
      { signal: AbortSignal.timeout(120_000) },
    ))
      postMortem += delta;
    session.history.push({ role: "assistant", content: postMortem });
    await store.saveMessage(session.id, "assistant", postMortem);

    return { score: correctCount, of: results.length - unscored, unscored, durationSec, results, postMortem };
  });

  // ---- Orgs (schools): seats, roster, teacher dashboard ----

  app.post<{ Body: { name: string; seats?: number } }>(
    "/orgs",
    {
      schema: {
        body: {
          type: "object",
          required: ["name"],
          additionalProperties: false,
          properties: {
            name: { type: "string", minLength: 2, maxLength: 120 },
            seats: { type: "integer", minimum: 1, maximum: 10_000 },
          },
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      if (await store.getOrgByOwner(user.userId)) return reply.code(409).send({ error: "you already have an organization" });
      const org = await store.createOrg(user.userId, req.body.name.trim(), req.body.seats ?? 30);
      return { id: org.id, name: req.body.name.trim(), seats: req.body.seats ?? 30 };
    },
  );

  app.post<{ Body: { names: string[] } }>(
    "/orgs/roster",
    {
      schema: {
        body: {
          type: "object",
          required: ["names"],
          additionalProperties: false,
          properties: {
            names: {
              type: "array",
              minItems: 1,
              maxItems: 500,
              items: { type: "string", minLength: 1, maxLength: 80 },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      const org = await store.getOrgByOwner(user.userId);
      if (!org) return reply.code(404).send({ error: "create an organization first" });
      const current = await store.countOrgStudents(org.id);
      if (current + req.body.names.length > org.seats) {
        return reply.code(402).send({
          error: `roster would exceed your ${org.seats} seats (${current} used). Contact us to add seats`,
          upgrade: true,
        });
      }
      const added = await store.addOrgStudents(org.id, user.userId, req.body.names.map((n) => n.trim()));
      return { added, seatsUsed: current + added.length, seats: org.seats };
    },
  );

  /** Teacher dashboard: whole-class mastery, activity, and safety visibility. */
  app.get("/orgs/dashboard", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    const org = await store.getOrgByOwner(user.userId);
    if (!org) return reply.code(404).send({ error: "create an organization first" });
    const students = await store.listOrgStudents(org.id);
    return {
      org: { name: org.name, seats: org.seats, seatsUsed: students.length },
      students: await Promise.all(
        students.map(async (s) => ({
          ...s,
          // Teachers read skill titles, never raw ids.
          mastery: (await store.getMasterySnapshot(s.id)).map((m) => ({ ...m, title: skillTitle(m.skillId) })),
          sessions: await store.listSessionSummaries(s.id, 3),
          safety: await store.listIncidents(s.id, 5),
        })),
      ),
    };
  });

  // ---- API keys (B2B: Tutor-as-a-Service) ----

  app.post<{ Body: { name: string; scopes?: string[] } }>(
    "/apikeys",
    {
      schema: {
        body: {
          type: "object",
          required: ["name"],
          additionalProperties: false,
          properties: {
            name: { type: "string", minLength: 1, maxLength: 80 },
            scopes: { type: "array", maxItems: 8, items: { type: "string", enum: ["tutor", "pedagogy", "safety"] } },
          },
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      const raw = `tk_${randomBytes(24).toString("hex")}`;
      const key = await store.createApiKey(
        user.userId,
        req.body.name.trim(),
        createHash("sha256").update(raw).digest("hex"),
        req.body.scopes ?? ["tutor"],
      );
      // The raw key is shown exactly once; only its hash is stored.
      return { id: key.id, key: raw, scopes: req.body.scopes ?? ["tutor"] };
    },
  );

  app.get("/apikeys", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    return store.listApiKeys(user.userId);
  });

  app.delete<{ Params: { id: string } }>("/apikeys/:id", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    const ok = await store.revokeApiKey(user.userId, req.params.id);
    return ok ? { revoked: true } : reply.code(404).send({ error: "no such key" });
  });

  // ---- Auth lifecycle: logout, password reset ----

  app.post("/auth/logout", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    await store.revokeUserTokens(user.userId); // logs out everywhere
    return { loggedOut: true };
  });

  app.post<{ Body: { email: string } }>(
    "/auth/forgot",
    {
      schema: {
        body: {
          type: "object",
          required: ["email"],
          additionalProperties: false,
          properties: { email: { type: "string", format: "email", maxLength: 254 } },
        },
      },
      config: { rateLimit: { max: Number(env.AUTH_RATE_LIMIT ?? 5), timeWindow: "1 minute" } },
    },
    async (req) => {
      const account = await store.getAccountByEmail(req.body.email);
      if (account) {
        const raw = randomBytes(24).toString("hex");
        await store.createPasswordReset(account.userId, createHash("sha256").update(raw).digest("hex"));
        const { sendPasswordReset } = await import("./email.js");
        sendPasswordReset(req.body.email, raw).catch((err) => app.log.error(err, "reset email failed"));
      }
      // Identical response either way — no account probing.
      return { sent: true };
    },
  );

  app.post<{ Body: { token: string; password: string } }>(
    "/auth/reset",
    {
      schema: {
        body: {
          type: "object",
          required: ["token", "password"],
          additionalProperties: false,
          properties: {
            token: { type: "string", minLength: 32, maxLength: 128 },
            password: { type: "string", minLength: 8, maxLength: 128 },
          },
        },
      },
      config: { rateLimit: { max: Number(env.AUTH_RATE_LIMIT ?? 10), timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const userId = await store.consumePasswordReset(
        createHash("sha256").update(req.body.token).digest("hex"),
        60 * 60 * 1000,
      );
      if (!userId) return reply.code(400).send({ error: "that reset link is invalid or expired, request a new one" });
      await store.setPassword(userId, await hashPassword(req.body.password));
      await store.revokeUserTokens(userId); // every old session dies with the old password
      return { reset: true };
    },
  );

  /**
   * The family's own copy of everything we hold: the right to a copy and to
   * take it elsewhere (GDPR articles 15 and 20, and their equivalents). It
   * covers exactly what DELETE /me erases, so "download, then delete" leaves
   * a family with everything and us with nothing. Secrets stay out: no
   * password hash, no token or key hashes, no push keys.
   */
  app.get(
    "/me/export",
    {
      config: {
        rateLimit: {
          max: Number(env.EXPORT_RATE_LIMIT ?? 5),
          timeWindow: "1 hour",
          // Counted per signed-in account, not per address: whole schools and
          // mobile networks share one address, and one family's downloads
          // must never use up another's.
          keyGenerator: (req: { headers: { authorization?: string }; ip: string }) =>
            req.headers.authorization
              ? `export:${createHash("sha256").update(req.headers.authorization).digest("hex")}`
              : `export-ip:${req.ip}`,
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      const data = await store.exportAccount(user.userId);
      if (!data) return reply.code(404).send({ error: "no such account" });
      const day = new Date().toISOString().slice(0, 10);
      reply.header("content-disposition", `attachment; filename="dingba-data-${day}.json"`);
      reply.header("cache-control", "no-store");
      return {
        format: "dingba-export/1",
        exportedAt: new Date().toISOString(),
        about: [
          "Everything Dingba holds about this account and its learners, as stored.",
          "Lessons include every message, with the times they were sent.",
          "Voice familiarity, when switched on, is a few running averages per learner (voiceProfile). No recordings are kept.",
          "Face hints keep nothing about a face; only whether they are allowed (faceHints).",
          "Left out on purpose: your password (we only ever kept a scrambled form of it) and the secret keys that keep you signed in.",
          "Deleting the account on the account page erases all of this, except paymentRecords: payment records are kept as accounting law requires.",
        ],
        ...data,
      };
    },
  );

  /** GDPR/COPPA erasure: the account and every trace of its students. */
  app.delete<{ Body: { confirm: string } }>(
    "/me",
    {
      schema: {
        body: {
          type: "object",
          required: ["confirm"],
          additionalProperties: false,
          properties: { confirm: { type: "string", enum: ["DELETE"] } },
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      await store.deleteAccount(user.userId);
      return { deleted: true };
    },
  );

  // ---- Web push notifications ----

  app.get("/push/vapid", async (_req, reply) => {
    if (!env.VAPID_PUBLIC_KEY) return reply.code(501).send({ error: "push not configured" });
    return { publicKey: env.VAPID_PUBLIC_KEY };
  });

  app.post<{ Body: { endpoint: string; keys: { p256dh: string; auth: string } } }>(
    "/push/subscribe",
    {
      schema: {
        body: {
          type: "object",
          required: ["endpoint", "keys"],
          properties: {
            endpoint: { type: "string", maxLength: 1000 },
            keys: {
              type: "object",
              required: ["p256dh", "auth"],
              properties: { p256dh: { type: "string", maxLength: 300 }, auth: { type: "string", maxLength: 100 } },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const user = await userFromRequest(req, store);
      if (!user) return reply.code(401).send({ error: "sign in required" });
      await store.savePushSubscription(user.userId, {
        endpoint: req.body.endpoint,
        p256dh: req.body.keys.p256dh,
        auth: req.body.keys.auth,
      });
      return { subscribed: true };
    },
  );

  /** Admin-triggered nudge (deploy cron hits this daily; body optional email filter). */
  app.post<{ Body: { email: string; title?: string; message?: string } }>(
    "/admin/nudge",
    {
      schema: {
        body: {
          type: "object",
          required: ["email"],
          additionalProperties: false,
          properties: {
            email: { type: "string", format: "email" },
            title: { type: "string", maxLength: 80 },
            message: { type: "string", maxLength: 300 },
          },
        },
      },
    },
    async (req, reply) => {
      if (!env.ADMIN_KEY) return reply.code(501).send({ error: "ADMIN_KEY not configured" });
      if (req.headers["x-admin-key"] !== env.ADMIN_KEY) return reply.code(403).send({ error: "forbidden" });
      if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) {
        return reply.code(501).send({ error: "push not configured" });
      }
      const account = await store.getAccountByEmail(req.body.email);
      if (!account) return reply.code(404).send({ error: "no such account" });
      const subs = await store.listPushSubscriptions(account.userId);
      const webpush = (await import("web-push")).default;
      webpush.setVapidDetails(
        env.VAPID_SUBJECT ?? "mailto:tutor@dingba.ai",
        env.VAPID_PUBLIC_KEY,
        env.VAPID_PRIVATE_KEY,
      );
      let sent = 0;
      for (const sub of subs) {
        try {
          await webpush.sendNotification(
            { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
            JSON.stringify({
              title: req.body.title ?? "Your tutor is ready 📚",
              body: req.body.message ?? "A few minutes of practice today keeps the streak alive!",
            }),
          );
          sent += 1;
        } catch {
          await store.deletePushSubscription(sub.endpoint); // stale device
        }
      }
      return { sent, of: subs.length };
    },
  );

  /** Guardian transcript view: the recent conversation for a student you own. */
  app.get<{ Params: { id: string } }>("/students/:id/transcript", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    if (!(await store.ownsStudent(user.userId, req.params.id))) {
      return reply.code(403).send({ error: "that student is not in your family" });
    }
    return { messages: await store.listRecentMessages(req.params.id, 40) };
  });

  // ---- Admin (pre-billing): set a user's plan manually ----

  app.post<{ Body: { email: string; plan: string } }>(
    "/admin/plan",
    {
      schema: {
        body: {
          type: "object",
          required: ["email", "plan"],
          additionalProperties: false,
          properties: {
            email: { type: "string", format: "email" },
            plan: { type: "string", enum: ["free", "plus", "premium"] },
          },
        },
      },
    },
    async (req, reply) => {
      if (!env.ADMIN_KEY) return reply.code(501).send({ error: "ADMIN_KEY not configured" });
      if (req.headers["x-admin-key"] !== env.ADMIN_KEY) return reply.code(403).send({ error: "forbidden" });
      const ok = await store.setUserPlan(req.body.email, req.body.plan);
      return ok ? { email: req.body.email, plan: req.body.plan } : reply.code(404).send({ error: "no such account" });
    },
  );

  /**
   * The daily reminder run, meant for a cron hitting it once a morning. Each
   * subscribed family gets one notification per learner who actually has
   * something to do today, carrying the specific item, never a generic
   * "come study". Learners with a free day are left in peace.
   */
  async function runNudgePlans() {
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return null;
    const webpush = (await import("web-push")).default;
    webpush.setVapidDetails(
      env.VAPID_SUBJECT ?? "mailto:tutor@dingba.ai",
      env.VAPID_PUBLIC_KEY,
      env.VAPID_PRIVATE_KEY,
    );

    const byUser = new Map<string, Array<{ endpoint: string; p256dh: string; auth: string }>>();
    for (const sub of await store.listAllPushSubscriptions()) {
      byUser.set(sub.userId, [...(byUser.get(sub.userId) ?? []), sub]);
    }

    let sent = 0;
    let quiet = 0;
    let stale = 0;
    for (const [userId, devices] of byUser) {
      for (const student of await store.listStudentProfiles(userId)) {
        const note = planReminder(await planFor(student.id), student.displayName);
        if (!note) {
          quiet += 1; // a reminder with nothing to say teaches people to ignore reminders
          continue;
        }
        for (const device of devices) {
          try {
            await webpush.sendNotification(
              { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
              JSON.stringify(note),
            );
            sent += 1;
          } catch {
            await store.deletePushSubscription(device.endpoint); // stale device
            stale += 1;
          }
        }
      }
    }
    return { users: byUser.size, sent, quiet, stale };
  }

  app.post("/admin/nudge-plans", async (req, reply) => {
    if (!env.ADMIN_KEY) return reply.code(501).send({ error: "ADMIN_KEY not configured" });
    if (req.headers["x-admin-key"] !== env.ADMIN_KEY) return reply.code(403).send({ error: "forbidden" });
    const result = await runNudgePlans();
    if (!result) return reply.code(501).send({ error: "push not configured" });
    return result;
  });

  /**
   * The weekly digest run, for a cron hitting it once a week. Each guardian
   * with a verified email and at least one learner gets one plain email:
   * sessions, streak, what is due, safety flags, and the week ahead. An
   * account with a completely quiet week is left in peace.
   */
  async function runWeeklyDigest() {
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    let composed = 0;
    let delivered = 0;
    let quiet = 0;
    let unverified = 0;

    for (const account of await store.listAccounts()) {
      const students = await store.listStudentProfiles(account.userId);
      if (students.length === 0) continue;
      if (!(await store.isEmailVerified(account.userId))) {
        unverified += 1; // recaps and alerts already require this; so does the digest
        continue;
      }

      const learners: DigestLearner[] = [];
      for (const s of students) {
        const [sessions, streakDays, due, incidents, plan] = await Promise.all([
          store.listSessionSummaries(s.id, 30),
          store.getStreakDays(s.id),
          store.getDueSkills(s.id, 4),
          store.listIncidents(s.id, 20),
          planFor(s.id),
        ]);
        learners.push({
          name: s.displayName,
          sessionsThisWeek: sessions.filter((x) => x.startedAt >= weekAgo).length,
          streakDays,
          dueSkills: due.map((d) => skillTitle(d.skillId)),
          safetyFlags: incidents.filter((i) => i.createdAt >= weekAgo).length,
          planHeadline: plan.headline,
        });
      }

      const anythingToSay = learners.some(
        (l) => l.sessionsThisWeek > 0 || l.dueSkills.length > 0 || l.safetyFlags > 0,
      );
      if (!anythingToSay) {
        quiet += 1;
        continue;
      }

      composed += 1;
      try {
        if ((await sendWeeklyDigest({ to: account.email, learners })) === "sent") delivered += 1;
      } catch (err) {
        app.log.error({ err, to: account.email }, "weekly digest failed");
      }
    }
    return { composed, delivered, quiet, unverified };
  }

  app.post("/admin/weekly-digest", async (req, reply) => {
    if (!env.ADMIN_KEY) return reply.code(501).send({ error: "ADMIN_KEY not configured" });
    if (req.headers["x-admin-key"] !== env.ADMIN_KEY) return reply.code(403).send({ error: "forbidden" });
    return runWeeklyDigest();
  });

  /**
   * The app is its own alarm clock: study reminders every morning, the
   * guardian digest on Sunday evening, no external cron required. Every
   * instance ticks once a minute; the store's atomic daily claim decides
   * which single instance actually runs a due job, so scaling out never
   * double-sends anything. External crons hitting the /admin routes remain
   * possible and share the same code path.
   */
  if (env.NODE_ENV !== "test" && env.AUTO_JOBS !== "off") {
    const nudgeHour = Number(env.NUDGE_HOUR_UTC ?? 7);
    const digestHour = Number(env.DIGEST_HOUR_UTC ?? 18);
    const tick = async () => {
      const now = new Date();
      const day = now.toISOString().slice(0, 10);
      for (const job of dueJobs(now, nudgeHour, digestHour)) {
        if (!(await store.claimDailyJob(`${job}:${day}`))) continue;
        try {
          const result = job === "nudge" ? await runNudgePlans() : await runWeeklyDigest();
          app.log.info({ job, result }, "scheduled job ran");
        } catch (err) {
          app.log.error({ err, job }, "scheduled job failed");
        }
      }
    };
    const clock = setInterval(() => void tick(), 60_000);
    clock.unref();
    app.addHook("onClose", async () => clearInterval(clock));
  }

  /**
   * Prometheus scrape target. Point any Grafana agent at it with the admin
   * key as a bearer token and the platform's pulse shows up in dashboards
   * with nothing else installed.
   */
  app.get("/admin/metrics", async (req, reply) => {
    if (!env.ADMIN_KEY) return reply.code(501).send({ error: "ADMIN_KEY not configured" });
    const bearer = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (req.headers["x-admin-key"] !== env.ADMIN_KEY && bearer !== env.ADMIN_KEY) {
      return reply.code(403).send({ error: "forbidden" });
    }
    let text = metrics.prometheus();
    const q = gateway.queue?.stats();
    if (q) {
      text += [
        "",
        "# HELP dingba_ai_queue_running Generations running on the model box right now",
        "# TYPE dingba_ai_queue_running gauge",
        `dingba_ai_queue_running ${q.running}`,
        "# TYPE dingba_ai_queue_waiting gauge",
        `dingba_ai_queue_waiting ${q.queued}`,
        "# TYPE dingba_ai_queue_served_total counter",
        `dingba_ai_queue_served_total ${q.served}`,
        "# TYPE dingba_ai_queue_rejected_total counter",
        `dingba_ai_queue_rejected_total ${q.rejected}`,
        "# TYPE dingba_ai_queue_timed_out_total counter",
        `dingba_ai_queue_timed_out_total ${q.timedOut}`,
        "# TYPE dingba_ai_queue_wait_ms_avg gauge",
        `dingba_ai_queue_wait_ms_avg ${q.avgWaitMs}`,
        "",
      ].join("\n");
    }
    return reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8").send(text);
  });

  /** Usage summary for the signed-in account (today + this month). */
  app.get("/me/usage", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const plan = await effectivePlan(user);
    const limits = limitsFor(plan);
    return {
      plan,
      today: {
        messages: await store.sumUsage({ userId: user.userId }, "message", startOfToday()),
        voiceTurns: await store.sumUsage({ userId: user.userId }, "voice_turn", startOfToday()),
        limits: { messages: limits.dailyMessages, voiceTurns: limits.dailyVoiceTurns },
      },
      monthTotal: await store.sumUsage({ userId: user.userId }, null, monthStart),
    };
  });

  /**
   * The referral loop, from the inviter's side: my code, my shareable link,
   * how many friends came, and how long my thank-you Plus runs.
   */
  app.get("/account/referral", async (req, reply) => {
    const user = await userFromRequest(req, store);
    if (!user) return reply.code(401).send({ error: "sign in required" });
    const summary = await store.referralSummary(user.userId);
    const origin = env.WEB_ORIGIN ?? "http://localhost:3000";
    return {
      ...summary,
      link: `${origin}/?ref=${summary.code}`,
      rewardDays: Number(env.REFERRAL_REWARD_DAYS ?? 7),
    };
  });

  /**
   * The one line the whole platform reads: whether signups are open and
   * whether there is a notice to show. Public on purpose, so the sign-up
   * screen can say why it is closed before someone fills the form in.
   */
  app.get("/platform", async () => {
    const live = await controls.get();
    return {
      signupsPaused: live.signupsPaused,
      signupsPausedReason: live.signupsPaused ? live.signupsPausedReason : "",
      notice: live.notice,
      noticeLevel: live.noticeLevel,
      // False while the tutor's replies come from the stand-in script rather than a model.
      // The lesson page says so plainly, so nobody judges the tutor by a script.
      tutorLive: gateway.chat.name !== "mock",
      // Where a learner's words go to be answered, for the privacy page to state as it is:
      // nowhere yet, our own model server, or a service another company runs (and which one).
      ai:
        gateway.chat.name === "mock"
          ? { tutor: "off" }
          : gateway.chat.name.startsWith("hosted")
            ? { tutor: "hosted", service: env.AI_CHAT_SERVICE_NAME ?? "" }
            : { tutor: "own" },
      // A timetable or homework photo can only be read where a real model reads pictures
      // and another turns the reading into a week.
      photoReading: gateway.vision.name !== "mock" && gateway.planner.name !== "mock",
    };
  });

  // ---- Billing (Sprint 6b) ----
  await registerBilling(app, store, env, (req) => userFromRequest(req as Parameters<typeof userFromRequest>[0], store));

  // ---- Command Centre (Sprint 15) ----
  await registerPilots(app, { store, userFromRequest: (req) => userFromRequest(req, store), verify: checkAnswer ?? verifyAnswer });
  await registerLearner(app, {
    store,
    userFromRequest: (req) => userFromRequest(req, store),
    flagged: async (text, studentId) => {
      const verdict = await gateway.moderation.moderate(text, "student");
      if (!verdict.flagged) return false;
      await store.recordIncident({
        studentId,
        direction: "student",
        categories: verdict.categories,
        severity: verdict.severity === "danger" ? "danger" : "concern",
        excerpt: text.slice(0, 300),
      });
      return true;
    },
  });
  await registerCommandCentre(app, store, env, (req) => userFromRequest(req, store), controls, metrics, gateway.queue ?? null);

  return app;
}
