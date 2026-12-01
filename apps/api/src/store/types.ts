/**
 * Persistence behind the API. Same philosophy as the AI gateway: the server
 * talks to this interface only. `memory` runs anywhere with zero setup;
 * `postgres` is production. Selected by DATABASE_URL presence.
 */
import type { Arm, FormOrder, PilotForms } from "../pilot/forms.js";

/** What a session needs to be picked back up by any process. */
export interface SessionMeta {
  studentId: string;
  personaId: string;
  packId: string;
  language: string;
  plan: string;
  ownerUserId?: string;
  parentEmail?: string;
  apiKeyId?: string;
}

/**
 * Everything held about one account, for the family to download: exactly
 * what deleteAccount erases, minus secrets (password hash, token and key
 * hashes, push keys). Rows are as stored, so nothing is reworded away.
 */
export interface AccountExport {
  account: Record<string, unknown>;
  learners: Array<{
    learner: Record<string, unknown>;
    learnerProfile: unknown;
    routine: unknown;
    careContact: unknown;
    memories: unknown[];
    mastery: unknown[];
    safetyIncidents: unknown[];
    usage: unknown[];
    sessions: Array<{ session: Record<string, unknown>; messages: unknown[] }>;
  }>;
  usage: unknown[];
  apiKeys: unknown[];
  /** Devices that get reminders: which push service and when, never the keys. */
  pushDevices: Array<{ service: string; createdAt: Date | null }>;
  billingSubscriptions: unknown[];
  /** Payments the card processors told us about for this email. Kept after
   *  deletion, as accounting law requires, so the family sees them here. */
  paymentRecords: unknown[];
  orgsOwned: unknown[];
  /** Pilots run by a school this account owns, with who was enrolled and what each learner answered. */
  pilots: Array<{ pilot: unknown; members: unknown[]; attempts: unknown[] }>;
  staff: unknown;
  accessGrant: unknown;
  accessReviews: unknown[];
}

export interface PilotRecord {
  id: string;
  orgId: string;
  name: string;
  packId: string;
  skillIds: string[];
  comparison: boolean;
  status: "baseline" | "endline" | "closed";
  forms: PilotForms;
  createdAt: Date;
  endlineOpenedAt: Date | null;
  closedAt: Date | null;
}
export interface PilotMember {
  studentId: string;
  displayName: string;
  arm: Arm;
  formOrder: FormOrder;
  code: string;
}
/** One answer in a sitting. `exact` marks one judged by plain matching because the maths checker could not be reached. */
export interface PilotAnswer {
  answer: string;
  correct: boolean | null;
  exact?: boolean;
}
export interface PilotAttempt {
  id: string;
  pilotId: string;
  studentId: string;
  phase: "baseline" | "endline";
  form: "A" | "B";
  startedAt: Date;
  finishedAt: Date | null;
  answers: Record<string, PilotAnswer>;
}

export interface SessionRecap {
  summary: string;
  nextFocus: string;
}

/**
 * The Dingba Brain: the distilled "who am I teaching". Short capped lists,
 * merged after every session — never transcripts.
 */
export interface LearnerProfile {
  goals: string[];
  strengths: string[];
  strugglingWith: string[];
  interests: string[];
  preferences: string[];
  /** Subjects the learner chose to work on, as pack ids. Only the learner sets these. */
  subjects: string[];
}

export const EMPTY_PROFILE: LearnerProfile = {
  goals: [],
  strengths: [],
  strugglingWith: [],
  interests: [],
  preferences: [],
  subjects: [],
};

/** Plan ordering for the referral boost: a boost can only ever improve. */
export const PLAN_RANK: Record<string, number> = { free: 0, plus: 1, premium: 2 };

export function betterPlan(a: string, b: string): string {
  return (PLAN_RANK[b] ?? 0) > (PLAN_RANK[a] ?? 0) ? b : a;
}

/** Short, shareable, readable-aloud: no 0/o, 1/l/i lookalikes. */
export function mintReferralCode(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  for (const byte of crypto.getRandomValues(new Uint8Array(8))) out += alphabet[byte % alphabet.length];
  return out;
}

/**
 * Adaptive engine v1: an SM-2-family scheduler (not full FSRS yet — the
 * fields are ready for it). Correct recall stretches the interval, and
 * stretches it further the stronger the mastery; a miss resets the skill
 * to due-now so it resurfaces in the next session's warm-up.
 */
export interface MasteryState {
  level: number; // 0..1 estimated mastery (EMA)
  attempts: number;
  correct: number;
  stabilityDays: number;
  dueAt: Date;
}

const MAX_STABILITY_DAYS = 120;
const DAY_MS = 86_400_000;

export function scheduleAttempt(cur: MasteryState | null, isCorrect: boolean, now = new Date()): MasteryState {
  const level = 0.7 * (cur?.level ?? 0) + 0.3 * (isCorrect ? 1 : 0);
  if (!isCorrect) {
    // Missed: back to the front of the queue.
    return {
      level,
      attempts: (cur?.attempts ?? 0) + 1,
      correct: cur?.correct ?? 0,
      stabilityDays: 1,
      dueAt: now,
    };
  }
  const growth = 1.6 + level; // stronger mastery earns longer gaps (1.6x..2.6x)
  const stabilityDays = cur ? Math.min(MAX_STABILITY_DAYS, cur.stabilityDays * growth) : 2;
  return {
    level,
    attempts: (cur?.attempts ?? 0) + 1,
    correct: (cur?.correct ?? 0) + 1,
    stabilityDays,
    dueAt: new Date(now.getTime() + stabilityDays * DAY_MS),
  };
}

export type MasteryStage =
  | "introduced"
  | "developing"
  | "practising"
  | "proficient"
  | "mastered"
  | "needs reinforcement";

/** The vision's mastery ladder, computed from state — never stored. */
export function masteryStage(s: { level: number; attempts: number; dueAt?: Date | null }, now = new Date()): MasteryStage {
  const overdue = s.dueAt != null && s.dueAt.getTime() <= now.getTime();
  if (s.level >= 0.7 && overdue) return "needs reinforcement";
  if (s.level >= 0.85 && s.attempts >= 4) return "mastered";
  if (s.level >= 0.7) return "proficient";
  if (s.level >= 0.45) return "practising";
  if (s.level >= 0.2) return "developing";
  return "introduced";
}

/**
 * A student's real-world learning routine, parsed from an uploaded
 * timetable/curriculum (image or text). Structure is best-effort from the
 * model; `notes` always carries the raw transcription so nothing is lost
 * when the model can't produce clean structure.
 */
export interface LearnerRoutine {
  subjects: string[];
  weekly: Array<{ day: string; blocks: Array<{ time?: string; subject: string }> }>;
  examDates: Array<{ date: string; label: string }>;
  notes: string;
}

/** One trusted person, named in advance, offered when distress is detected. */
export interface CareContact {
  name: string;
  phone: string;
  relationship?: string;
}

const PROFILE_LIST_CAP = 8;
const PROFILE_ITEM_MAX_LEN = 160;

/**
 * Merge new observations into a profile: newest wins, case-insensitive
 * dedupe, each list capped (oldest dropped). Pure — both stores share it.
 */
export function mergeProfile(
  current: LearnerProfile | null,
  patch: Partial<LearnerProfile>,
): LearnerProfile {
  const base = current ?? EMPTY_PROFILE;
  const out = { ...EMPTY_PROFILE };
  for (const key of Object.keys(EMPTY_PROFILE) as Array<keyof LearnerProfile>) {
    const additions = (patch[key] ?? [])
      .map((s) => String(s).trim())
      .filter((s) => s.length > 0 && s.length <= PROFILE_ITEM_MAX_LEN);
    const merged = [...(base[key] ?? [])];
    for (const item of additions) {
      const i = merged.findIndex((m) => m.toLowerCase() === item.toLowerCase());
      if (i >= 0) merged.splice(i, 1); // re-mention refreshes recency
      merged.push(item);
    }
    out[key] = merged.slice(-PROFILE_LIST_CAP);
  }
  return out;
}

/**
 * Set some of a profile's lists outright, as the learner typed them: the
 * given lists replace what was there (so a goal can be removed), the rest
 * are kept. Cleaned and capped exactly as merged observations are.
 */
export function replaceProfileLists(
  current: LearnerProfile | null,
  lists: Partial<LearnerProfile>,
): LearnerProfile {
  const out = mergeProfile(current, {});
  for (const key of Object.keys(EMPTY_PROFILE) as Array<keyof LearnerProfile>) {
    if (lists[key] === undefined) continue;
    out[key] = mergeProfile(null, { [key]: lists[key] })[key];
  }
  return out;
}

export interface Store {
  readonly kind: string;

  /** Find-or-create a student by display name (auth comes later). */
  ensureStudent(name: string, parentEmail?: string): Promise<{ id: string }>;

  createSession(meta: SessionMeta): Promise<string>;
  /** Everything needed to rehydrate a live session on a fresh process. */
  getSessionMeta(sessionId: string): Promise<(SessionMeta & { endedAt: Date | null }) | null>;
  /** The session's saved turns, oldest first, for rebuilding history. */
  listSessionMessages(sessionId: string): Promise<Array<{ role: "user" | "assistant"; content: string }>>;
  saveMessage(sessionId: string, role: "user" | "assistant", content: string): Promise<void>;
  endSession(sessionId: string, recap: SessionRecap): Promise<void>;

  /** Compressed learner model — short lines injected into the system prompt. */
  getMemories(studentId: string): Promise<string[]>;
  addMemory(studentId: string, kind: "academic" | "personal" | "goal", content: string): Promise<void>;

  /** The Dingba Brain: structured learning profile, merged after sessions. */
  getProfile(studentId: string): Promise<LearnerProfile | null>;
  updateProfile(studentId: string, patch: Partial<LearnerProfile>): Promise<void>;
  /** The learner's own edits: the given lists replace what was there. */
  setProfileLists(studentId: string, lists: Partial<LearnerProfile>): Promise<LearnerProfile>;

  /** Uploaded timetable/curriculum, parsed. A new upload replaces the old. */
  getRoutine(studentId: string): Promise<LearnerRoutine | null>;
  saveRoutine(studentId: string, routine: LearnerRoutine): Promise<void>;

  /** The trusted person offered on a one-tap call when distress is detected. */
  getCareContact(studentId: string): Promise<CareContact | null>;
  saveCareContact(studentId: string, contact: CareContact): Promise<void>;
  deleteCareContact(studentId: string): Promise<void>;

  /** Mastery bookkeeping for spaced repetition & adaptive difficulty. */
  recordAttempt(studentId: string, skillId: string, correct: boolean): Promise<void>;
  getMasterySnapshot(
    studentId: string,
  ): Promise<Array<{ skillId: string; level: number; attempts: number; dueAt: Date | null }>>;
  /** Skills due (or overdue) for spaced review, most overdue first. */
  getDueSkills(
    studentId: string,
    limit: number,
  ): Promise<Array<{ skillId: string; level: number; dueAt: Date }>>;

  // ---- Accounts & auth (Sprint 4) ----

  /**
   * Create an account. role "parent" gets an empty family to add students to;
   * role "student" (adult self-learner) also gets their own student profile.
   * Returns null if the email is already registered.
   */
  createAccount(
    email: string,
    passwordHash: string,
    role: "parent" | "student",
    displayName: string,
  ): Promise<{ userId: string; studentId?: string } | null>;
  getAccountByEmail(
    email: string,
  ): Promise<{ userId: string; passwordHash: string | null; role: string } | null>;

  /** Store sha256(rawToken) → user. Raw token never touches the database. */
  saveToken(tokenHash: string, userId: string): Promise<void>;
  resolveToken(
    tokenHash: string,
  ): Promise<{ userId: string; email: string; role: string } | null>;

  addStudentProfile(parentUserId: string, displayName: string): Promise<{ id: string }>;
  /** Profiles this account may act for: own profile plus children. */
  listStudentProfiles(userId: string): Promise<
    Array<{
      id: string;
      displayName: string;
      tutorName?: string | null;
      look?: { skin: string | null; hair: string | null; hairColor: string | null };
    }>
  >;
  ownsStudent(userId: string, studentId: string): Promise<boolean>;
  getStudentName(studentId: string): Promise<string | null>;
  listSessionSummaries(
    studentId: string,
    limit: number,
  ): Promise<Array<{ startedAt: Date; endedAt: Date | null; summary: string | null }>>;

  // ---- Safety (Sprint 5) ----

  recordIncident(incident: {
    studentId: string;
    sessionId?: string;
    direction: "student" | "tutor";
    categories: string[];
    severity: "concern" | "danger";
    excerpt: string;
  }): Promise<void>;
  listIncidents(
    studentId: string,
    limit: number,
  ): Promise<
    Array<{ direction: string; categories: string[]; severity: string; excerpt: string; createdAt: Date }>
  >;

  // ---- Business wiring (Sprint 6a) ----

  /** Metering: attribute a billable action to whoever should pay for it. */
  recordUsage(event: {
    userId?: string;
    studentId?: string;
    apiKeyId?: string;
    kind: UsageKind;
    quantity?: number;
  }): Promise<void>;
  /** Sum of a kind since `since`, keyed by user OR student OR api key. */
  sumUsage(
    subject: { userId?: string; studentId?: string; apiKeyId?: string },
    kind: UsageKind | null,
    since: Date,
  ): Promise<number>;

  /** The EFFECTIVE plan: the better of the paid plan and any un-expired
   *  referral boost. Everything that gates on plan reads this. */
  getUserPlan(userId: string): Promise<string>;
  setUserPlan(email: string, plan: string): Promise<boolean>;

  // ---- Comp access grants (see command/access.ts) ----

  /** The comp grant for a user, or null. Raw record; activity is computed. */
  getAccessGrant(userId: string): Promise<AccessGrant | null>;
  /** Create or replace a grant. Resets the review clock. */
  setAccessGrant(grant: {
    userId: string;
    level: string;
    reason: string | null;
    grantedBy: string | null;
    expiresAt: Date | null;
    reviewIntervalDays: number;
    nextReviewAt: Date | null;
  }): Promise<void>;
  /** Mark a grant revoked (kept for the record). */
  revokeAccessGrant(userId: string): Promise<void>;
  /** Log a performance review and roll the grant's review clock / state forward. */
  recordAccessReview(review: {
    userId: string;
    reviewedBy: string | null;
    rating: string;
    decision: string;
    note: string | null;
    nextReviewAt: Date | null;
    revoke: boolean;
  }): Promise<void>;
  /** Every grant, for the Command Centre HR view. */
  listAccessGrants(): Promise<Array<AccessGrant & { email: string }>>;

  /** How many sessions this student has ever had — the bond the tutor and
   *  student have built, which the living persona wears visibly. */
  countStudentSessions(studentId: string): Promise<number>;
  /** When this friendship began (the earliest session), or null if none
   *  yet. Drives the tutor aging alongside the child over real time. */
  firstSessionAt(studentId: string): Promise<Date | null>;

  // ---- Name your tutor ----

  /** The student's own name for their tutor; null clears back to default. */
  setTutorName(studentId: string, name: string | null): Promise<void>;
  getTutorName(studentId: string): Promise<string | null>;

  /** The tutor's appearance the student chose, so it can look like anyone.
   *  Each field null = the persona's default. */
  setTutorLook(studentId: string, look: { skin: string | null; hair: string | null; hairColor: string | null }): Promise<void>;
  getTutorLook(studentId: string): Promise<{ skin: string | null; hair: string | null; hairColor: string | null }>;
  /** Face hints: off unless the account holder switched them on for this learner. */
  setFaceHints(studentId: string, enabled: boolean): Promise<void>;
  getFaceHints(studentId: string): Promise<boolean>;
  /** Voice familiarity: off unless the account holder switched it on.
   *  Switching it off also forgets the profile. */
  setVoiceFamiliarity(studentId: string, enabled: boolean): Promise<void>;
  getVoiceFamiliarity(studentId: string): Promise<boolean>;
  /** Running averages of how they usually sound (tutor/voice.ts); null if none yet. */
  getVoiceProfile(studentId: string): Promise<unknown | null>;
  saveVoiceProfile(studentId: string, profile: unknown): Promise<void>;
  /** The school or organisation a learner is on the roster of, if any. */
  orgOfStudent(studentId: string): Promise<string | null>;

  // ---- Referral loop ----

  /** My shareable code; minted on first ask, stable afterwards. */
  getReferralCode(userId: string): Promise<string>;
  userIdByReferralCode(code: string): Promise<string | null>;
  /** Recorded once at signup; silently ignored if already set. */
  setReferredBy(userId: string, referrerId: string): Promise<void>;
  /** One-shot: the first call after the referred account verifies returns
   *  the referrer's id and marks the reward paid; every later call returns
   *  null. This is what stops re-verification from paying twice. */
  claimReferralReward(referredUserId: string): Promise<string | null>;
  /** Extend the thank-you plan by `days` from max(now, current expiry).
   *  Returns the new expiry. Never touches the billing-owned plan. */
  grantPlanBoost(userId: string, plan: string, days: number): Promise<Date>;
  referralSummary(userId: string): Promise<{
    code: string;
    invited: number;
    rewarded: number;
    boostPlan: string | null;
    boostUntil: Date | null;
  }>;
  /** For the Command Centre: how the loop is doing platform-wide. */
  referralStats(topN: number): Promise<{
    totalReferred: number;
    rewarded: number;
    top: Array<{ email: string; invited: number; rewarded: number }>;
  }>;

  createOrg(ownerUserId: string, name: string, seats: number): Promise<{ id: string }>;
  getOrgByOwner(ownerUserId: string): Promise<{ id: string; name: string; seats: number; plan: string } | null>;
  addOrgStudents(orgId: string, ownerUserId: string, names: string[]): Promise<Array<{ id: string; displayName: string }>>;
  listOrgStudents(orgId: string): Promise<Array<{ id: string; displayName: string }>>;
  countOrgStudents(orgId: string): Promise<number>;

  // ---- School pilots: a before-and-after measurement (see ../pilot) ----

  createPilot(input: {
    orgId: string;
    name: string;
    packId: string;
    skillIds: string[];
    comparison: boolean;
    forms: PilotForms;
    members: Array<{ studentId: string; arm: Arm; formOrder: FormOrder; code: string }>;
  }): Promise<{ id: string }>;
  listPilots(orgId: string): Promise<PilotRecord[]>;
  /** Every pilot on the platform with its school's name, for the Command Centre. */
  listAllPilots(): Promise<Array<PilotRecord & { orgName: string }>>;
  getPilot(pilotId: string): Promise<PilotRecord | null>;
  listPilotMembers(pilotId: string): Promise<PilotMember[]>;
  setPilotStatus(pilotId: string, status: "endline" | "closed", at: Date): Promise<void>;
  deletePilot(pilotId: string): Promise<void>;
  /** Whose test link this is, or null. */
  pilotMemberByCode(code: string): Promise<(PilotMember & { pilotId: string }) | null>;
  /** The pilot this learner is in that has not been closed, if any. */
  openPilotOfStudent(studentId: string): Promise<{ pilot: PilotRecord; arm: Arm; formOrder: FormOrder } | null>;
  getPilotAttempt(pilotId: string, studentId: string, phase: "baseline" | "endline"): Promise<PilotAttempt | null>;
  /** Starts the sitting, or returns the one already started: a learner sits each test once. */
  startPilotAttempt(pilotId: string, studentId: string, phase: "baseline" | "endline", form: "A" | "B"): Promise<PilotAttempt>;
  savePilotAnswer(attemptId: string, itemId: string, record: PilotAnswer): Promise<void>;
  /** Enrols more of the roster while the starting test is still open. */
  addPilotMembers(pilotId: string, members: Array<{ studentId: string; arm: Arm; formOrder: FormOrder; code: string }>): Promise<void>;
  finishPilotAttempt(attemptId: string, at: Date): Promise<void>;
  listPilotAttempts(pilotId: string): Promise<PilotAttempt[]>;

  // ---- Trust & retention (blind-spot sprint) ----

  savePushSubscription(userId: string, sub: { endpoint: string; p256dh: string; auth: string }): Promise<void>;
  listPushSubscriptions(userId: string): Promise<Array<{ endpoint: string; p256dh: string; auth: string }>>;
  /** Every real account, for the weekly digest run. Generated learner
   *  bookkeeping accounts are not included. */
  listAccounts(): Promise<Array<{ userId: string; email: string }>>;

  /** Every device on the platform that asked for reminders, with its owner. */
  listAllPushSubscriptions(): Promise<Array<{ userId: string; endpoint: string; p256dh: string; auth: string }>>;
  deletePushSubscription(endpoint: string): Promise<void>;

  /** Store sha256(raw); raw goes to the user by email. 1h validity, single use. */
  createPasswordReset(userId: string, tokenHash: string): Promise<void>;
  consumePasswordReset(tokenHash: string, maxAgeMs: number): Promise<string | null>;
  setPassword(userId: string, passwordHash: string): Promise<void>;
  revokeUserTokens(userId: string): Promise<void>;

  /** GDPR/COPPA erasure: the account and every trace of its students. */
  deleteAccount(userId: string): Promise<void>;
  /** Everything deleteAccount would erase, for the family to keep. Null if no such account. */
  exportAccount(userId: string): Promise<AccountExport | null>;

  /** Recent conversation lines for the guardian transcript view. */
  listRecentMessages(
    studentId: string,
    limit: number,
  ): Promise<Array<{ role: string; content: string; createdAt: Date }>>;

  /** Consecutive days (ending today or yesterday) with at least one session. */
  getStreakDays(studentId: string): Promise<number>;

  // ---- Billing & email verification (Sprint 6b) ----

  /** Same sha256/single-use pattern as password resets, 24h validity. */
  createEmailVerification(userId: string, tokenHash: string): Promise<void>;
  consumeEmailVerification(tokenHash: string, maxAgeMs: number): Promise<string | null>;
  markEmailVerified(userId: string): Promise<void>;
  isEmailVerified(userId: string): Promise<boolean>;

  /** Upsert by (provider, subscriptionRef); webhooks are retried, so idempotent. */
  recordSubscription(sub: {
    userId: string;
    provider: string;
    customerRef: string;
    subscriptionRef: string;
    plan: string;
    status: "active" | "canceled";
  }): Promise<void>;
  /** Latest subscription for the account page. */
  getSubscription(
    userId: string,
  ): Promise<{ provider: string; plan: string; status: string; subscriptionRef: string } | null>;
  /** Cancellation events carry only provider refs — map them back to the user. */
  findSubscriptionByRef(
    provider: string,
    ref: { customerRef?: string; subscriptionRef?: string },
  ): Promise<{ userId: string; email: string } | null>;

  // ---- Command Centre ----

  /** Staff roster, investors included. */
  listStaff(): Promise<StaffMember[]>;
  getStaff(userId: string): Promise<StaffMember | null>;
  upsertStaff(member: {
    userId: string;
    role: string;
    title?: string;
    status?: "active" | "suspended";
    invitedBy?: string;
  }): Promise<void>;
  removeStaff(userId: string): Promise<boolean>;
  /** Writes the employment half of a record. Only the keys given are touched. */
  updateStaffHr(userId: string, hr: StaffHr): Promise<boolean>;
  touchStaffSeen(userId: string): Promise<void>;

  /** Append-only audit trail. */
  recordAudit(entry: AuditEntry): Promise<void>;
  listAudit(limit: number, opts?: { action?: string }): Promise<AuditRow[]>;

  /**
   * Every safety flag across the platform, newest first. Names the learner and
   * the account behind them, so it is gated on safety:read and nothing less.
   */
  listPlatformIncidents(
    limit: number,
    opts?: { severity?: "concern" | "danger" },
  ): Promise<PlatformIncident[]>;
  /** Flags raised since a moment, split by severity. For the desk's headline. */
  countIncidentsSince(since: Date): Promise<{ concern: number; danger: number }>;

  /**
   * The money ledger. record returns false when the event was already seen
   * (processors retry webhooks), so the caller can skip re-applying it.
   */
  recordBillingEvent(event: BillingEventRecord): Promise<boolean>;
  listBillingEvents(limit: number, opts?: { type?: string }): Promise<BillingEventRow[]>;
  /** Failures and refunds since a moment, for the Money tab's warning tiles. */
  countBillingTroubleSince(since: Date): Promise<{ failed: number; refunded: number }>;

  /** Operational switches, flipped from the Command Centre without a deploy. */
  getSetting(key: string): Promise<unknown | null>;
  /** updatedBy is a user id, or null when the platform itself writes. */
  setSetting(key: string, value: unknown, updatedBy: string | null): Promise<void>;

  /**
   * Atomic once-only claim for a scheduled job (e.g. "digest:2026-09-13").
   * Exactly one caller across all api instances gets true; everyone else
   * gets false. This is what makes the in-app alarm clock safe to run on
   * every instance without double-sending anything.
   */
  claimDailyJob(key: string): Promise<boolean>;

  /** Aggregate metrics for the Command Centre. No PII. */
  platformMetrics(days: number): Promise<PlatformMetrics>;

  /**
   * Growth analytics: the activation funnel and weekly signup cohorts with
   * retention. Counts only, never PII. Guests are invisible here on purpose:
   * a funnel is about accounts.
   */
  growthAnalytics(now?: Date): Promise<GrowthAnalytics>;

  /** One account by id, for the support view. Returns PII, so it is gated. */
  getAccountById(userId: string): Promise<{
    userId: string;
    email: string;
    displayName: string | null;
    role: string;
    plan: string;
    createdAt: Date;
  } | null>;

  /** Recent subscriptions, newest first. Names payers, so finance:detail only. */
  listSubscriptions(limit: number): Promise<Array<{
    userId: string;
    email: string;
    provider: string;
    plan: string;
    status: string;
    subscriptionRef: string;
    updatedAt: Date;
  }>>;

  /** Account search for support. Returns PII, so it is capability-gated. */
  searchAccounts(query: string, limit: number): Promise<Array<{
    userId: string;
    email: string;
    displayName: string | null;
    role: string;
    plan: string;
    students: number;
    createdAt: Date;
  }>>;

  createApiKey(
    ownerUserId: string,
    name: string,
    keyHash: string,
    scopes: string[],
    monthlyQuota?: number,
  ): Promise<{ id: string }>;
  resolveApiKey(
    keyHash: string,
  ): Promise<{ id: string; ownerUserId: string; scopes: string[]; monthlyQuota: number } | null>;
  listApiKeys(
    ownerUserId: string,
  ): Promise<Array<{ id: string; name: string; scopes: string[]; monthlyQuota: number; revoked: boolean }>>;
  revokeApiKey(ownerUserId: string, keyId: string): Promise<boolean>;
}

/** A Command Centre staff member (investors included, on their own role). */
/** A comp access grant record (see command/access.ts for the rules). */
export interface AccessGrant {
  userId: string;
  level: string;
  reason: string | null;
  grantedBy: string | null;
  grantedAt: Date;
  expiresAt: Date | null;
  reviewIntervalDays: number;
  nextReviewAt: Date | null;
  lastReviewAt: Date | null;
  lastRating: string | null;
  revokedAt: Date | null;
}

export interface StaffMember {
  userId: string;
  email: string;
  displayName: string | null;
  role: string;
  title: string | null;
  status: "active" | "suspended";
  createdAt: Date;
  lastSeenAt: Date | null;
  /** The employment record. Null throughout until someone fills it in. */
  fullName: string | null;
  employmentType: EmploymentType | null;
  startDate: string | null;
  endDate: string | null;
  managerUserId: string | null;
  location: string | null;
  notes: string | null;
}

export const EMPLOYMENT_TYPES = ["employee", "contractor", "advisor", "investor"] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];

/** The employment half of a staff record, all of it optional. */
export interface StaffHr {
  fullName?: string | null;
  employmentType?: EmploymentType | null;
  startDate?: string | null;
  endDate?: string | null;
  managerUserId?: string | null;
  location?: string | null;
  notes?: string | null;
}

export interface AuditEntry {
  actorUserId: string;
  actorEmail: string;
  actorRole: string;
  action: string;
  target?: string;
  meta: Record<string, unknown>;
  ip?: string;
}

export interface AuditRow extends AuditEntry {
  id: string;
  createdAt: Date;
}

/** One verified processor webhook, as recorded. */
export interface BillingEventRecord {
  provider: string;
  eventRef: string;
  type: "activated" | "canceled" | "payment_failed" | "refunded";
  email?: string;
  customerRef?: string;
  subscriptionRef?: string;
  plan?: string;
  amountMinor?: number;
  currency?: string;
  matched: boolean;
}

export interface BillingEventRow extends BillingEventRecord {
  id: string;
  createdAt: Date;
}

/** A safety flag with enough context to act on it. Contains PII by design. */
export interface PlatformIncident {
  id: string;
  studentId: string;
  studentName: string;
  /** The account that owns this learner, for reaching a guardian. */
  guardianEmail: string | null;
  direction: string;
  categories: string[];
  severity: string;
  excerpt: string;
  createdAt: Date;
}

/** Aggregate platform metrics. Contains no personally identifying data. */
export interface GrowthAnalytics {
  funnel: {
    /** Accounts ever created. */
    registered: number;
    /** Accounts whose family started at least one session. */
    startedSession: number;
    /** Accounts with sessions on two or more different days: the habit signal. */
    returnedAnotherDay: number;
    /** Accounts with an active paid subscription. */
    subscribed: number;
  };
  /**
   * Weekly signup cohorts (Mondays, UTC), newest last. retainedByWeek[k] is
   * the percentage of the cohort with at least one session during week k
   * after their signup week; null marks a week that has not fully elapsed,
   * because "0%" and "too early to say" must never look the same.
   */
  cohorts: Array<{ weekStart: string; signups: number; retainedByWeek: Array<number | null> }>;
}

export interface PlatformMetrics {
  learners: number;
  guardians: number;
  sessions: number;
  sessionsToday: number;
  activeToday: number;
  activeThisWeek: number;
  activeThisMonth: number;
  messages: number;
  voiceTurns: number;
  practiceAttempts: number;
  safetyIncidents: number;
  safetyDanger: number;
  paidSubscriptions: number;
  planMix: Array<{ plan: string; count: number }>;
  /** Daily counts, oldest first, for the trend charts. */
  sessionsSeries: Array<{ day: string; count: number }>;
  signupsSeries: Array<{ day: string; count: number }>;
}

export type UsageKind = "message" | "voice_turn" | "tts_chars" | "practice" | "exam" | "api_call" | "camera_solve";
