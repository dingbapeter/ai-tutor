import {
  betterPlan,
  mergeProfile,
  replaceProfileLists,
  mintReferralCode,
  scheduleAttempt,
  type AccountExport,
  type AuditEntry,
  type BillingEventRecord,
  type BillingEventRow,
  type AuditRow,
  type CareContact,
  type LearnerProfile,
  type LearnerRoutine,
  type MasteryState,
  type PilotAnswer,
  type PilotAttempt,
  type PilotMember,
  type PilotRecord,
  type PlatformIncident,
  type PlatformMetrics,
  type SessionMeta,
  type SessionRecap,
  type StaffHr,
  type StaffMember,
  type Store,
  type UsageKind,
} from "./types.js";

export class MemoryStore implements Store {
  readonly kind = "memory";
  /** name+parent key -> student id. The record itself lives in `profiles`. */
  private studentKeys = new Map<string, string>();
  private memories = new Map<string, Array<{ kind: string; content: string }>>();
  private learnerProfiles = new Map<string, LearnerProfile>();
  private routines = new Map<string, LearnerRoutine>();
  private careContacts = new Map<string, CareContact>();
  private mastery = new Map<string, Map<string, MasteryState>>();
  private sessions = new Map<
    string,
    { meta: SessionMeta; startedAt: Date; endedAt: Date | null; recap?: SessionRecap }
  >();
  private accounts = new Map<
    string,
    { userId: string; passwordHash: string; role: "parent" | "student"; displayName: string; createdAt: Date }
  >();
  private tokens = new Map<string, { userId: string; createdAt: Date }>(); // tokenHash -> record
  private pushSubs = new Map<string, { userId: string; endpoint: string; p256dh: string; auth: string }>();
  private resets = new Map<string, { userId: string; used: boolean; createdAt: Date }>();
  private verifications = new Map<string, { userId: string; used: boolean; createdAt: Date }>();
  private verifiedUsers = new Set<string>();
  private subscriptions = new Map<
    string, // `${provider}::${subscriptionRef}`
    { userId: string; provider: string; customerRef: string; subscriptionRef: string; plan: string; status: "active" | "canceled"; updatedAt: Date }
  >();
  private sessionMessages = new Map<string, Array<{ role: string; content: string; createdAt: Date }>>();
  private profiles = new Map<
    string,
    {
      id: string;
      ownerUserId: string;
      displayName: string;
      tutorName?: string;
      look?: { skin: string | null; hair: string | null; hairColor: string | null };
      faceHints?: boolean;
      voiceFamiliarity?: boolean;
      voiceProfile?: unknown;
    }
  >();

  async ensureStudent(name: string, parentEmail?: string) {
    // Scope identity by parent email so two families' "Ada"s never collide.
    // Real accounts/auth replace this in the auth sprint.
    const key = `${name.toLowerCase()}::${(parentEmail ?? "").toLowerCase()}`;
    const known = this.studentKeys.get(key);
    if (known) return { id: known };
    const id = crypto.randomUUID();
    this.studentKeys.set(key, id);
    // One student record, one home. PostgresStore puts guest students in the
    // same table the family views read, so this store must do the same or
    // rosters, counts and the support desk quietly disagree with production.
    const owner = parentEmail ? this.accounts.get(parentEmail.toLowerCase())?.userId : undefined;
    this.profiles.set(id, { id, ownerUserId: owner ?? `guest:${key}`, displayName: name });
    return { id };
  }

  async createSession(meta: SessionMeta) {
    const id = crypto.randomUUID();
    this.sessions.set(id, { meta, startedAt: new Date(), endedAt: null });
    return id;
  }

  async getSessionMeta(sessionId: string) {
    const s = this.sessions.get(sessionId);
    return s ? { ...s.meta, endedAt: s.endedAt } : null;
  }

  async listSessionMessages(sessionId: string) {
    return (this.sessionMessages.get(sessionId) ?? [])
      .filter((m): m is { role: "user" | "assistant"; content: string; createdAt: Date } => m.role !== "system")
      .map(({ role, content }) => ({ role, content }));
  }

  async saveMessage(sessionId: string, role: "user" | "assistant", content: string) {
    const list = this.sessionMessages.get(sessionId) ?? [];
    list.push({ role, content, createdAt: new Date() });
    this.sessionMessages.set(sessionId, list);
  }

  async endSession(sessionId: string, recap: SessionRecap) {
    const s = this.sessions.get(sessionId);
    if (s) {
      s.recap = recap;
      s.endedAt = new Date();
    }
  }

  async getMemories(studentId: string) {
    // Newest 12, oldest-first, so long-lived students don't bloat the prompt.
    return (this.memories.get(studentId) ?? []).slice(-12).map((m) => m.content);
  }

  async addMemory(studentId: string, kind: "academic" | "personal" | "goal", content: string) {
    const list = this.memories.get(studentId) ?? [];
    list.push({ kind, content });
    this.memories.set(studentId, list);
  }

  async getProfile(studentId: string) {
    return this.learnerProfiles.get(studentId) ?? null;
  }

  async updateProfile(studentId: string, patch: Partial<LearnerProfile>) {
    this.learnerProfiles.set(studentId, mergeProfile(this.learnerProfiles.get(studentId) ?? null, patch));
  }

  async setProfileLists(studentId: string, lists: Partial<LearnerProfile>) {
    const next = replaceProfileLists(this.learnerProfiles.get(studentId) ?? null, lists);
    this.learnerProfiles.set(studentId, next);
    return next;
  }

  async getCareContact(studentId: string) {
    return this.careContacts.get(studentId) ?? null;
  }

  async saveCareContact(studentId: string, contact: CareContact) {
    this.careContacts.set(studentId, contact);
  }

  async deleteCareContact(studentId: string) {
    this.careContacts.delete(studentId);
  }

  async getRoutine(studentId: string) {
    return this.routines.get(studentId) ?? null;
  }

  async saveRoutine(studentId: string, routine: LearnerRoutine) {
    this.routines.set(studentId, routine);
  }

  async recordAttempt(studentId: string, skillId: string, correct: boolean) {
    const bySkill = this.mastery.get(studentId) ?? new Map<string, MasteryState>();
    bySkill.set(skillId, scheduleAttempt(bySkill.get(skillId) ?? null, correct));
    this.mastery.set(studentId, bySkill);
  }

  async getMasterySnapshot(studentId: string) {
    const bySkill = this.mastery.get(studentId) ?? new Map<string, MasteryState>();
    return [...bySkill.entries()].map(([skillId, v]) => ({
      skillId,
      level: v.level,
      attempts: v.attempts,
      dueAt: v.dueAt,
    }));
  }

  async getDueSkills(studentId: string, limit: number) {
    const now = Date.now();
    const bySkill = this.mastery.get(studentId) ?? new Map<string, MasteryState>();
    return [...bySkill.entries()]
      .filter(([, v]) => v.dueAt.getTime() <= now)
      .sort((a, b) => a[1].dueAt.getTime() - b[1].dueAt.getTime())
      .slice(0, limit)
      .map(([skillId, v]) => ({ skillId, level: v.level, dueAt: v.dueAt }));
  }

  // ---- Accounts & auth ----

  async createAccount(
    email: string,
    passwordHash: string,
    role: "parent" | "student",
    displayName: string,
  ) {
    const key = email.toLowerCase();
    if (this.accounts.has(key)) return null;
    const userId = crypto.randomUUID();
    this.accounts.set(key, { userId, passwordHash, role, displayName, createdAt: new Date() });
    let studentId: string | undefined;
    if (role === "student") {
      studentId = crypto.randomUUID();
      this.profiles.set(studentId, { id: studentId, ownerUserId: userId, displayName });
    }
    return { userId, studentId };
  }

  async getAccountByEmail(email: string) {
    const a = this.accounts.get(email.toLowerCase());
    return a ? { userId: a.userId, passwordHash: a.passwordHash, role: a.role } : null;
  }

  async saveToken(tokenHash: string, userId: string) {
    this.tokens.set(tokenHash, { userId, createdAt: new Date() });
  }

  async resolveToken(tokenHash: string) {
    const rec = this.tokens.get(tokenHash);
    if (!rec) return null;
    // 30-day expiry: a stolen or forgotten token doesn't live forever.
    if (Date.now() - rec.createdAt.getTime() > 30 * 24 * 60 * 60 * 1000) {
      this.tokens.delete(tokenHash);
      return null;
    }
    for (const [email, a] of this.accounts) {
      if (a.userId === rec.userId) return { userId: rec.userId, email, role: a.role };
    }
    return null;
  }

  // ---- Trust & retention ----

  async savePushSubscription(userId: string, sub: { endpoint: string; p256dh: string; auth: string }) {
    this.pushSubs.set(sub.endpoint, { userId, ...sub });
  }

  async listPushSubscriptions(userId: string) {
    return [...this.pushSubs.values()]
      .filter((s) => s.userId === userId)
      .map(({ endpoint, p256dh, auth }) => ({ endpoint, p256dh, auth }));
  }

  async deletePushSubscription(endpoint: string) {
    this.pushSubs.delete(endpoint);
  }

  async listAccounts() {
    return [...this.accounts.entries()].map(([email, a]) => ({ userId: a.userId, email }));
  }

  async listAllPushSubscriptions() {
    return [...this.pushSubs.values()].map(({ userId, endpoint, p256dh, auth }) => ({ userId, endpoint, p256dh, auth }));
  }

  async createPasswordReset(userId: string, tokenHash: string) {
    this.resets.set(tokenHash, { userId, used: false, createdAt: new Date() });
  }

  // ---- Billing & email verification ----

  async createEmailVerification(userId: string, tokenHash: string) {
    this.verifications.set(tokenHash, { userId, used: false, createdAt: new Date() });
  }

  async consumeEmailVerification(tokenHash: string, maxAgeMs: number) {
    const v = this.verifications.get(tokenHash);
    if (!v || v.used || Date.now() - v.createdAt.getTime() > maxAgeMs) return null;
    v.used = true;
    return v.userId;
  }

  async markEmailVerified(userId: string) {
    this.verifiedUsers.add(userId);
  }

  async isEmailVerified(userId: string) {
    return this.verifiedUsers.has(userId);
  }

  async recordSubscription(sub: {
    userId: string;
    provider: string;
    customerRef: string;
    subscriptionRef: string;
    plan: string;
    status: "active" | "canceled";
  }) {
    this.subscriptions.set(`${sub.provider}::${sub.subscriptionRef}`, { ...sub, updatedAt: new Date() });
  }

  async getSubscription(userId: string) {
    const mine = [...this.subscriptions.values()]
      .filter((s) => s.userId === userId)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    const s = mine[0];
    return s ? { provider: s.provider, plan: s.plan, status: s.status, subscriptionRef: s.subscriptionRef } : null;
  }

  async findSubscriptionByRef(provider: string, ref: { customerRef?: string; subscriptionRef?: string }) {
    for (const s of this.subscriptions.values()) {
      if (s.provider !== provider) continue;
      if (
        (ref.subscriptionRef && s.subscriptionRef === ref.subscriptionRef) ||
        (ref.customerRef && s.customerRef === ref.customerRef)
      ) {
        for (const [email, a] of this.accounts) {
          if (a.userId === s.userId) return { userId: s.userId, email };
        }
      }
    }
    return null;
  }

  async consumePasswordReset(tokenHash: string, maxAgeMs: number) {
    const r = this.resets.get(tokenHash);
    if (!r || r.used || Date.now() - r.createdAt.getTime() > maxAgeMs) return null;
    r.used = true;
    return r.userId;
  }

  async setPassword(userId: string, passwordHash: string) {
    for (const a of this.accounts.values()) if (a.userId === userId) a.passwordHash = passwordHash;
  }

  async revokeUserTokens(userId: string) {
    for (const [hash, rec] of this.tokens) if (rec.userId === userId) this.tokens.delete(hash);
  }

  async deleteAccount(userId: string) {
    const studentIds = [...this.profiles.values()].filter((p) => p.ownerUserId === userId).map((p) => p.id);
    for (const sid of studentIds) {
      this.profiles.delete(sid);
      for (const [key, id] of this.studentKeys) if (id === sid) this.studentKeys.delete(key);
      this.learnerProfiles.delete(sid);
      this.routines.delete(sid);
      this.careContacts.delete(sid);
      this.memories.delete(sid);
      this.mastery.delete(sid);
      this.orgStudents.delete(sid);
      this.forgetLearnerInPilots(sid);
      for (const [id, s] of this.sessions) {
        if (s.meta.studentId === sid) {
          this.sessions.delete(id);
          this.sessionMessages.delete(id);
        }
      }
      this.incidents = this.incidents.filter((i) => i.studentId !== sid);
      this.usage = this.usage.filter((u) => u.studentId !== sid);
    }
    this.usage = this.usage.filter((u) => u.userId !== userId);
    for (const [hash, k] of this.apiKeys) if (k.ownerUserId === userId) this.apiKeys.delete(hash);
    for (const [endpoint, s] of this.pushSubs) if (s.userId === userId) this.pushSubs.delete(endpoint);
    for (const [hash, r] of this.resets) if (r.userId === userId) this.resets.delete(hash);
    for (const [hash, v] of this.verifications) if (v.userId === userId) this.verifications.delete(hash);
    for (const [key, s] of this.subscriptions) if (s.userId === userId) this.subscriptions.delete(key);
    this.verifiedUsers.delete(userId);
    await this.revokeUserTokens(userId);
    this.plans.delete(userId);
    this.planBoosts.delete(userId);
    const code = this.referralCodeOf.get(userId);
    if (code) this.referralCodes.delete(code);
    this.referralCodeOf.delete(userId);
    this.referredBy.delete(userId);
    this.referralPaid.delete(userId);
    this.accessGrants.delete(userId);
    this.accessReviews = this.accessReviews.filter((r) => r.userId !== userId);
    this.staff.delete(userId);
    for (const [id, o] of this.orgs) {
      if (o.ownerUserId !== userId) continue;
      for (const p of await this.listPilots(id)) await this.deletePilot(p.id);
      this.orgs.delete(id);
    }
    for (const [email, a] of this.accounts) if (a.userId === userId) this.accounts.delete(email);
  }

  async exportAccount(userId: string): Promise<AccountExport | null> {
    const acct = this.accountFor(userId);
    if (!acct) return null;
    // Shaped like the database row: `id`, not the map's own `userId`.
    const { passwordHash: _secret, userId: id, ...account } = acct;
    const learners: AccountExport["learners"] = [...this.profiles.values()]
      .filter((p) => p.ownerUserId === userId)
      .map((p) => ({
        learner: { ...p, orgId: this.orgStudents.get(p.id) ?? null },
        learnerProfile: this.learnerProfiles.get(p.id) ?? null,
        routine: this.routines.get(p.id) ?? null,
        careContact: this.careContacts.get(p.id) ?? null,
        memories: this.memories.get(p.id) ?? [],
        mastery: [...(this.mastery.get(p.id)?.values() ?? [])],
        safetyIncidents: this.incidents.filter((i) => i.studentId === p.id),
        usage: this.usage.filter((u) => u.studentId === p.id),
        sessions: [...this.sessions.entries()]
          .filter(([, s]) => s.meta.studentId === p.id)
          .map(([id, s]) => ({ session: { id, ...s }, messages: this.sessionMessages.get(id) ?? [] })),
      }));
    return {
      account: {
        id,
        ...account,
        plan: this.plans.get(userId) ?? "free",
        emailVerified: this.verifiedUsers.has(userId),
        referralCode: this.referralCodeOf.get(userId) ?? null,
      },
      learners,
      usage: this.usage.filter((u) => u.userId === userId),
      apiKeys: [...this.apiKeys.values()].filter((k) => k.ownerUserId === userId),
      pushDevices: [...this.pushSubs.values()]
        .filter((s) => s.userId === userId)
        .map((s) => {
          let service = "unknown";
          try {
            service = new URL(s.endpoint).hostname;
          } catch {
            /* not a URL */
          }
          return { service, createdAt: null };
        }),
      billingSubscriptions: [...this.subscriptions.values()].filter((s) => s.userId === userId),
      paymentRecords: this.billingEvents.filter((e) => e.email?.toLowerCase() === acct.email.toLowerCase()),
      orgsOwned: [...this.orgs.values()].filter((o) => o.ownerUserId === userId),
      pilots: [...this.pilots.values()]
        .filter((p) => this.orgs.get(p.orgId)?.ownerUserId === userId)
        .map((p) => ({
          pilot: p,
          members: this.pilotMembers.get(p.id) ?? [],
          attempts: [...this.pilotAttempts.values()].filter((a) => a.pilotId === p.id),
        })),
      staff: this.staff.get(userId) ?? null,
      accessGrant: this.accessGrants.get(userId) ?? null,
      accessReviews: this.accessReviews.filter((r) => r.userId === userId),
    };
  }

  async listRecentMessages(studentId: string, limit: number) {
    const out: Array<{ role: string; content: string; createdAt: Date }> = [];
    for (const [sessionId, s] of this.sessions) {
      if (s.meta.studentId === studentId) out.push(...(this.sessionMessages.get(sessionId) ?? []));
    }
    return out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit).reverse();
  }

  async getStreakDays(studentId: string) {
    const days = new Set(
      [...this.sessions.values()]
        .filter((s) => s.meta.studentId === studentId)
        .map((s) => s.startedAt.toISOString().slice(0, 10)),
    );
    let streak = 0;
    const cursor = new Date();
    if (!days.has(cursor.toISOString().slice(0, 10))) cursor.setDate(cursor.getDate() - 1);
    while (days.has(cursor.toISOString().slice(0, 10))) {
      streak += 1;
      cursor.setDate(cursor.getDate() - 1);
    }
    return streak;
  }

  async addStudentProfile(parentUserId: string, displayName: string) {
    const id = crypto.randomUUID();
    this.profiles.set(id, { id, ownerUserId: parentUserId, displayName });
    return { id };
  }

  async listStudentProfiles(userId: string) {
    return [...this.profiles.values()]
      .filter((p) => p.ownerUserId === userId)
      .map((p) => ({
        id: p.id,
        displayName: p.displayName,
        tutorName: p.tutorName ?? null,
        look: p.look ?? { skin: null, hair: null, hairColor: null },
      }));
  }

  async ownsStudent(userId: string, studentId: string) {
    return this.profiles.get(studentId)?.ownerUserId === userId;
  }

  async getStudentName(studentId: string) {
    return this.profiles.get(studentId)?.displayName ?? null;
  }

  async countStudentSessions(studentId: string) {
    let n = 0;
    for (const s of this.sessions.values()) if (s.meta.studentId === studentId) n += 1;
    return n;
  }

  async firstSessionAt(studentId: string) {
    let earliest: Date | null = null;
    for (const s of this.sessions.values()) {
      if (s.meta.studentId !== studentId) continue;
      if (!earliest || s.startedAt < earliest) earliest = s.startedAt;
    }
    return earliest;
  }

  async setTutorName(studentId: string, name: string | null) {
    const p = this.profiles.get(studentId);
    if (p) p.tutorName = name ?? undefined;
  }

  async getTutorName(studentId: string) {
    return this.profiles.get(studentId)?.tutorName ?? null;
  }

  async setTutorLook(studentId: string, look: { skin: string | null; hair: string | null; hairColor: string | null }) {
    const p = this.profiles.get(studentId);
    if (p) p.look = look;
  }

  async getTutorLook(studentId: string) {
    return this.profiles.get(studentId)?.look ?? { skin: null, hair: null, hairColor: null };
  }

  async setFaceHints(studentId: string, enabled: boolean) {
    const p = this.profiles.get(studentId);
    if (p) p.faceHints = enabled;
  }

  async getFaceHints(studentId: string) {
    return this.profiles.get(studentId)?.faceHints === true;
  }

  async setVoiceFamiliarity(studentId: string, enabled: boolean) {
    const p = this.profiles.get(studentId);
    if (!p) return;
    p.voiceFamiliarity = enabled;
    if (!enabled) delete p.voiceProfile;
  }

  async getVoiceFamiliarity(studentId: string) {
    return this.profiles.get(studentId)?.voiceFamiliarity === true;
  }

  async getVoiceProfile(studentId: string) {
    return this.profiles.get(studentId)?.voiceProfile ?? null;
  }

  async saveVoiceProfile(studentId: string, profile: unknown) {
    const p = this.profiles.get(studentId);
    // Only while it is switched on: a turn that finishes after the parent
    // switched it off must not bring the profile back.
    if (p?.voiceFamiliarity) p.voiceProfile = profile;
  }

  async orgOfStudent(studentId: string) {
    return this.orgStudents.get(studentId) ?? null;
  }

  private incidents: Array<{
    id: string;
    studentId: string;
    sessionId?: string;
    direction: "student" | "tutor";
    categories: string[];
    severity: "concern" | "danger";
    excerpt: string;
    createdAt: Date;
  }> = [];

  async recordIncident(incident: {
    studentId: string;
    sessionId?: string;
    direction: "student" | "tutor";
    categories: string[];
    severity: "concern" | "danger";
    excerpt: string;
  }) {
    this.incidents.push({ ...incident, id: crypto.randomUUID(), createdAt: new Date() });
  }

  async listIncidents(studentId: string, limit: number) {
    return this.incidents
      .filter((i) => i.studentId === studentId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }

  async listSessionSummaries(studentId: string, limit: number) {
    return [...this.sessions.values()]
      .filter((s) => s.meta.studentId === studentId)
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
      .slice(0, limit)
      .map((s) => ({
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        summary: s.recap?.summary ?? null,
      }));
  }

  // ---- Business wiring ----

  private usage: Array<{
    userId?: string;
    studentId?: string;
    apiKeyId?: string;
    kind: UsageKind;
    quantity: number;
    createdAt: Date;
  }> = [];
  private plans = new Map<string, string>(); // userId -> plan
  private referralCodes = new Map<string, string>(); // code -> userId
  private referralCodeOf = new Map<string, string>(); // userId -> code
  private referredBy = new Map<string, string>(); // referred userId -> referrer userId
  private referralPaid = new Set<string>(); // referred userIds whose invite has paid out
  private planBoosts = new Map<string, { plan: string; until: Date }>();
  private orgs = new Map<string, { id: string; name: string; ownerUserId: string; seats: number; plan: string }>();
  private orgStudents = new Map<string, string>(); // studentId -> orgId
  private apiKeys = new Map<
    string,
    { id: string; ownerUserId: string; name: string; scopes: string[]; monthlyQuota: number; revoked: boolean }
  >(); // keyHash -> record

  async recordUsage(e: { userId?: string; studentId?: string; apiKeyId?: string; kind: UsageKind; quantity?: number }) {
    this.usage.push({ ...e, quantity: e.quantity ?? 1, createdAt: new Date() });
  }

  async sumUsage(
    subject: { userId?: string; studentId?: string; apiKeyId?: string },
    kind: UsageKind | null,
    since: Date,
  ) {
    return this.usage
      .filter(
        (u) =>
          u.createdAt >= since &&
          (kind === null || u.kind === kind) &&
          ((subject.userId && u.userId === subject.userId) ||
            (subject.studentId && u.studentId === subject.studentId) ||
            (subject.apiKeyId && u.apiKeyId === subject.apiKeyId)),
      )
      .reduce((n, u) => n + u.quantity, 0);
  }

  async getUserPlan(userId: string) {
    const paid = this.plans.get(userId) ?? "free";
    const boost = this.planBoosts.get(userId);
    return boost && boost.until > new Date() ? betterPlan(paid, boost.plan) : paid;
  }

  async setUserPlan(email: string, plan: string) {
    const a = this.accounts.get(email.toLowerCase());
    if (!a) return false;
    this.plans.set(a.userId, plan);
    return true;
  }

  private accessGrants = new Map<string, import("./types.js").AccessGrant>();
  private accessReviews: Array<{
    userId: string;
    reviewedBy: string | null;
    reviewedAt: Date;
    rating: string;
    decision: string;
    note: string | null;
  }> = [];

  async getAccessGrant(userId: string) {
    return this.accessGrants.get(userId) ?? null;
  }

  async setAccessGrant(grant: {
    userId: string;
    level: string;
    reason: string | null;
    grantedBy: string | null;
    expiresAt: Date | null;
    reviewIntervalDays: number;
    nextReviewAt: Date | null;
  }) {
    this.accessGrants.set(grant.userId, {
      ...grant,
      grantedAt: new Date(),
      lastReviewAt: null,
      lastRating: null,
      revokedAt: null,
    });
  }

  async revokeAccessGrant(userId: string) {
    const g = this.accessGrants.get(userId);
    if (g) g.revokedAt = new Date();
  }

  async recordAccessReview(review: {
    userId: string;
    reviewedBy: string | null;
    rating: string;
    decision: string;
    note: string | null;
    nextReviewAt: Date | null;
    revoke: boolean;
  }) {
    this.accessReviews.push({
      userId: review.userId,
      reviewedBy: review.reviewedBy,
      reviewedAt: new Date(),
      rating: review.rating,
      decision: review.decision,
      note: review.note,
    });
    const g = this.accessGrants.get(review.userId);
    if (g) {
      g.lastReviewAt = new Date();
      g.lastRating = review.rating;
      g.nextReviewAt = review.nextReviewAt;
      g.revokedAt = review.revoke ? new Date() : null;
    }
  }

  async listAccessGrants() {
    const emailOf = new Map<string, string>();
    for (const [email, a] of this.accounts) emailOf.set(a.userId, email);
    return [...this.accessGrants.values()].map((g) => ({ ...g, email: emailOf.get(g.userId) ?? g.userId }));
  }

  async getReferralCode(userId: string) {
    const existing = this.referralCodeOf.get(userId);
    if (existing) return existing;
    let code = mintReferralCode();
    while (this.referralCodes.has(code)) code = mintReferralCode();
    this.referralCodes.set(code, userId);
    this.referralCodeOf.set(userId, code);
    return code;
  }

  async userIdByReferralCode(code: string) {
    return this.referralCodes.get(code.toLowerCase()) ?? null;
  }

  async setReferredBy(userId: string, referrerId: string) {
    if (userId === referrerId || this.referredBy.has(userId)) return;
    this.referredBy.set(userId, referrerId);
  }

  async claimReferralReward(referredUserId: string) {
    if (this.referralPaid.has(referredUserId)) return null;
    const referrer = this.referredBy.get(referredUserId);
    if (!referrer) return null;
    this.referralPaid.add(referredUserId);
    return referrer;
  }

  async grantPlanBoost(userId: string, plan: string, days: number) {
    const current = this.planBoosts.get(userId);
    const from = Math.max(Date.now(), current?.until.getTime() ?? 0);
    const until = new Date(from + days * 86_400_000);
    this.planBoosts.set(userId, { plan: betterPlan(current?.plan ?? "free", plan), until });
    return until;
  }

  async referralSummary(userId: string) {
    let invited = 0;
    let rewarded = 0;
    for (const [referred, referrer] of this.referredBy) {
      if (referrer !== userId) continue;
      invited += 1;
      if (this.referralPaid.has(referred)) rewarded += 1;
    }
    const boost = this.planBoosts.get(userId);
    const live = boost && boost.until > new Date() ? boost : null;
    return {
      code: await this.getReferralCode(userId),
      invited,
      rewarded,
      boostPlan: live?.plan ?? null,
      boostUntil: live?.until ?? null,
    };
  }

  async referralStats(topN: number) {
    const byReferrer = new Map<string, { invited: number; rewarded: number }>();
    for (const [referred, referrer] of this.referredBy) {
      const row = byReferrer.get(referrer) ?? { invited: 0, rewarded: 0 };
      row.invited += 1;
      if (this.referralPaid.has(referred)) row.rewarded += 1;
      byReferrer.set(referrer, row);
    }
    const emailOf = new Map<string, string>();
    for (const [email, a] of this.accounts) emailOf.set(a.userId, email);
    const top = [...byReferrer.entries()]
      .sort((a, b) => b[1].invited - a[1].invited)
      .slice(0, topN)
      .map(([id, row]) => ({ email: emailOf.get(id) ?? id, ...row }));
    return { totalReferred: this.referredBy.size, rewarded: this.referralPaid.size, top };
  }

  async createOrg(ownerUserId: string, name: string, seats: number) {
    const id = crypto.randomUUID();
    this.orgs.set(id, { id, name, ownerUserId, seats, plan: "premium" });
    // Keep parity with PostgresStore: org owners run on the premium plan.
    this.plans.set(ownerUserId, "premium");
    return { id };
  }

  async getOrgByOwner(ownerUserId: string) {
    for (const o of this.orgs.values()) if (o.ownerUserId === ownerUserId) return o;
    return null;
  }

  async addOrgStudents(orgId: string, ownerUserId: string, names: string[]) {
    const out: Array<{ id: string; displayName: string }> = [];
    for (const name of names) {
      const s = await this.addStudentProfile(ownerUserId, name);
      this.orgStudents.set(s.id, orgId);
      out.push({ id: s.id, displayName: name });
    }
    return out;
  }

  async listOrgStudents(orgId: string) {
    const out: Array<{ id: string; displayName: string }> = [];
    for (const [studentId, oid] of this.orgStudents) {
      if (oid === orgId) {
        const p = this.profiles.get(studentId);
        if (p) out.push({ id: p.id, displayName: p.displayName });
      }
    }
    return out;
  }

  async countOrgStudents(orgId: string) {
    return (await this.listOrgStudents(orgId)).length;
  }

  // ---- School pilots ----

  private pilots = new Map<string, PilotRecord>();
  private pilotMembers = new Map<string, Array<Omit<PilotMember, "displayName">>>(); // pilotId -> members
  private pilotAttempts = new Map<string, PilotAttempt>(); // attemptId -> attempt

  async createPilot(input: Parameters<Store["createPilot"]>[0]) {
    const id = crypto.randomUUID();
    this.pilots.set(id, {
      id,
      orgId: input.orgId,
      name: input.name,
      packId: input.packId,
      skillIds: input.skillIds,
      comparison: input.comparison,
      status: "baseline",
      forms: structuredClone(input.forms),
      createdAt: new Date(),
      endlineOpenedAt: null,
      closedAt: null,
    });
    this.pilotMembers.set(id, input.members.map((m) => ({ ...m })));
    return { id };
  }

  async listPilots(orgId: string) {
    return [...this.pilots.values()].filter((p) => p.orgId === orgId).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async listAllPilots() {
    return [...this.pilots.values()]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((p) => ({ ...p, orgName: this.orgs.get(p.orgId)?.name ?? "" }));
  }

  async getPilot(pilotId: string) {
    return this.pilots.get(pilotId) ?? null;
  }

  async listPilotMembers(pilotId: string) {
    return (this.pilotMembers.get(pilotId) ?? []).map((m) => ({ ...m, displayName: this.profiles.get(m.studentId)?.displayName ?? "Student" }));
  }

  async setPilotStatus(pilotId: string, status: "endline" | "closed", at: Date) {
    const p = this.pilots.get(pilotId);
    if (!p) return;
    p.status = status;
    if (status === "endline") p.endlineOpenedAt = at;
    else p.closedAt = at;
  }

  async deletePilot(pilotId: string) {
    this.pilots.delete(pilotId);
    this.pilotMembers.delete(pilotId);
    for (const [id, a] of this.pilotAttempts) if (a.pilotId === pilotId) this.pilotAttempts.delete(id);
  }

  async pilotMemberByCode(code: string) {
    for (const [pilotId, members] of this.pilotMembers) {
      const m = members.find((x) => x.code === code);
      if (m) return { ...m, pilotId, displayName: this.profiles.get(m.studentId)?.displayName ?? "Student" };
    }
    return null;
  }

  async openPilotOfStudent(studentId: string) {
    for (const pilot of await this.listAllPilots()) {
      if (pilot.status === "closed") continue;
      const m = (this.pilotMembers.get(pilot.id) ?? []).find((x) => x.studentId === studentId);
      if (m) return { pilot: this.pilots.get(pilot.id)!, arm: m.arm, formOrder: m.formOrder };
    }
    return null;
  }

  async getPilotAttempt(pilotId: string, studentId: string, phase: "baseline" | "endline") {
    for (const a of this.pilotAttempts.values()) {
      if (a.pilotId === pilotId && a.studentId === studentId && a.phase === phase) return structuredClone(a);
    }
    return null;
  }

  async startPilotAttempt(pilotId: string, studentId: string, phase: "baseline" | "endline", form: "A" | "B") {
    // Looked up and created in one breath, with no await between: two taps
    // on the link must find the same sitting, as the database's unique key ensures.
    for (const a of this.pilotAttempts.values()) {
      if (a.pilotId === pilotId && a.studentId === studentId && a.phase === phase) return structuredClone(a);
    }
    const attempt: PilotAttempt = { id: crypto.randomUUID(), pilotId, studentId, phase, form, startedAt: new Date(), finishedAt: null, answers: {} };
    this.pilotAttempts.set(attempt.id, attempt);
    return structuredClone(attempt);
  }

  async savePilotAnswer(attemptId: string, itemId: string, record: PilotAnswer) {
    const a = this.pilotAttempts.get(attemptId);
    if (a) a.answers[itemId] = { ...record };
  }

  async addPilotMembers(pilotId: string, members: Array<Omit<PilotMember, "displayName">>) {
    this.pilotMembers.set(pilotId, [...(this.pilotMembers.get(pilotId) ?? []), ...members.map((m) => ({ ...m }))]);
  }

  async finishPilotAttempt(attemptId: string, at: Date) {
    const a = this.pilotAttempts.get(attemptId);
    if (a && !a.finishedAt) a.finishedAt = at;
  }

  async listPilotAttempts(pilotId: string) {
    return [...this.pilotAttempts.values()].filter((a) => a.pilotId === pilotId).map((a) => structuredClone(a));
  }

  /** A learner leaving takes their place in any pilot, and their sittings, with them. */
  private forgetLearnerInPilots(studentId: string) {
    for (const [pilotId, members] of this.pilotMembers) this.pilotMembers.set(pilotId, members.filter((m) => m.studentId !== studentId));
    for (const [id, a] of this.pilotAttempts) if (a.studentId === studentId) this.pilotAttempts.delete(id);
  }

  async createApiKey(ownerUserId: string, name: string, keyHash: string, scopes: string[], monthlyQuota = 10_000) {
    const id = crypto.randomUUID();
    this.apiKeys.set(keyHash, { id, ownerUserId, name, scopes, monthlyQuota, revoked: false });
    return { id };
  }

  async resolveApiKey(keyHash: string) {
    const k = this.apiKeys.get(keyHash);
    if (!k || k.revoked) return null;
    return { id: k.id, ownerUserId: k.ownerUserId, scopes: k.scopes, monthlyQuota: k.monthlyQuota };
  }

  async listApiKeys(ownerUserId: string) {
    return [...this.apiKeys.values()]
      .filter((k) => k.ownerUserId === ownerUserId)
      .map(({ id, name, scopes, monthlyQuota, revoked }) => ({ id, name, scopes, monthlyQuota, revoked }));
  }

  async revokeApiKey(ownerUserId: string, keyId: string) {
    for (const k of this.apiKeys.values()) {
      if (k.id === keyId && k.ownerUserId === ownerUserId) {
        k.revoked = true;
        return true;
      }
    }
    return false;
  }

  // ---- Command Centre ----

  private staff = new Map<string, {
    userId: string;
    role: string;
    title: string | null;
    status: "active" | "suspended";
    invitedBy: string | null;
    createdAt: Date;
    lastSeenAt: Date | null;
    hr: StaffHr;
  }>();
  private auditRows: AuditRow[] = [];

  /** Reverse lookup: the accounts map is keyed by email, staff is keyed by user. */
  private accountFor(userId: string) {
    for (const [email, a] of this.accounts) {
      if (a.userId === userId) return { email, ...a };
    }
    return null;
  }

  private toStaffMember(rec: {
    userId: string;
    role: string;
    title: string | null;
    status: "active" | "suspended";
    createdAt: Date;
    lastSeenAt: Date | null;
    hr: StaffHr;
  }): StaffMember {
    const account = this.accountFor(rec.userId);
    return {
      userId: rec.userId,
      email: account?.email ?? "",
      displayName: account?.displayName ?? null,
      role: rec.role,
      title: rec.title,
      status: rec.status,
      createdAt: rec.createdAt,
      lastSeenAt: rec.lastSeenAt,
      fullName: rec.hr.fullName ?? null,
      employmentType: rec.hr.employmentType ?? null,
      startDate: rec.hr.startDate ?? null,
      endDate: rec.hr.endDate ?? null,
      managerUserId: rec.hr.managerUserId ?? null,
      location: rec.hr.location ?? null,
      notes: rec.hr.notes ?? null,
    };
  }

  async listStaff() {
    return [...this.staff.values()]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((r) => this.toStaffMember(r));
  }

  async getStaff(userId: string) {
    const rec = this.staff.get(userId);
    return rec ? this.toStaffMember(rec) : null;
  }

  async upsertStaff(member: {
    userId: string;
    role: string;
    title?: string;
    status?: "active" | "suspended";
    invitedBy?: string;
  }) {
    const existing = this.staff.get(member.userId);
    this.staff.set(member.userId, {
      userId: member.userId,
      role: member.role,
      title: member.title ?? existing?.title ?? null,
      status: member.status ?? existing?.status ?? "active",
      invitedBy: member.invitedBy ?? existing?.invitedBy ?? null,
      createdAt: existing?.createdAt ?? new Date(),
      lastSeenAt: existing?.lastSeenAt ?? null,
      hr: existing?.hr ?? {},
    });
  }

  async updateStaffHr(userId: string, hr: StaffHr) {
    const rec = this.staff.get(userId);
    if (!rec) return false;
    // Only the keys given are touched; the rest of the record stands.
    rec.hr = { ...rec.hr, ...hr };
    return true;
  }

  async removeStaff(userId: string) {
    const gone = this.staff.delete(userId);
    // Nobody should be left reporting to someone who is no longer here.
    if (gone) {
      for (const rec of this.staff.values()) {
        if (rec.hr.managerUserId === userId) rec.hr = { ...rec.hr, managerUserId: null };
      }
    }
    return gone;
  }

  async touchStaffSeen(userId: string) {
    const rec = this.staff.get(userId);
    if (rec) rec.lastSeenAt = new Date();
  }

  async recordAudit(entry: AuditEntry) {
    this.auditRows.push({ ...entry, id: crypto.randomUUID(), createdAt: new Date() });
  }

  async listAudit(limit: number, opts: { action?: string } = {}) {
    return this.auditRows
      .filter((r) => !opts.action || r.action === opts.action)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }

  async listPlatformIncidents(limit: number, opts: { severity?: "concern" | "danger" } = {}) {
    return this.incidents
      .filter((i) => !opts.severity || i.severity === opts.severity)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((i): PlatformIncident => {
        const profile = this.profiles.get(i.studentId);
        const owner = profile ? this.accountFor(profile.ownerUserId) : null;
        return {
          id: i.id,
          studentId: i.studentId,
          studentName: profile?.displayName ?? "unknown learner",
          guardianEmail: owner?.email ?? null,
          direction: i.direction,
          categories: i.categories,
          severity: i.severity,
          excerpt: i.excerpt,
          createdAt: i.createdAt,
        };
      });
  }

  async countIncidentsSince(since: Date) {
    const recent = this.incidents.filter((i) => i.createdAt >= since);
    return {
      concern: recent.filter((i) => i.severity === "concern").length,
      danger: recent.filter((i) => i.severity === "danger").length,
    };
  }

  private settings = new Map<string, unknown>();
  private billingEvents: BillingEventRow[] = [];
  private billingEventRefs = new Set<string>();

  async recordBillingEvent(event: BillingEventRecord) {
    const key = `${event.provider}::${event.eventRef}`;
    // Processors retry webhooks; the same event lands exactly once.
    if (this.billingEventRefs.has(key)) return false;
    this.billingEventRefs.add(key);
    this.billingEvents.push({ ...event, id: crypto.randomUUID(), createdAt: new Date() });
    return true;
  }

  async listBillingEvents(limit: number, opts: { type?: string } = {}) {
    return this.billingEvents
      .filter((e) => !opts.type || e.type === opts.type)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }

  async countBillingTroubleSince(since: Date) {
    const recent = this.billingEvents.filter((e) => e.createdAt >= since);
    return {
      failed: recent.filter((e) => e.type === "payment_failed").length,
      refunded: recent.filter((e) => e.type === "refunded").length,
    };
  }

  async getSetting(key: string) {
    return this.settings.has(key) ? this.settings.get(key) : null;
  }

  async setSetting(key: string, value: unknown) {
    this.settings.set(key, value);
  }

  private jobClaims = new Set<string>();
  async claimDailyJob(key: string) {
    if (this.jobClaims.has(key)) return false;
    this.jobClaims.add(key);
    return true;
  }

  async platformMetrics(days: number): Promise<PlatformMetrics> {
    const now = new Date();
    const dayKey = (d: Date) => d.toISOString().slice(0, 10);
    const since = (n: number) => new Date(now.getTime() - n * 86_400_000);
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);

    const allSessions = [...this.sessions.values()];
    const activeSince = (from: Date) =>
      new Set(allSessions.filter((s) => s.startedAt >= from).map((s) => s.meta.studentId)).size;

    let messages = 0;
    for (const list of this.sessionMessages.values()) messages += list.length;

    const usageOf = (kind: UsageKind) =>
      this.usage.filter((u) => u.kind === kind).reduce((n, u) => n + u.quantity, 0);

    // Plan mix counts every account, defaulting to free when nothing was set.
    const planCounts = new Map<string, number>();
    for (const a of this.accounts.values()) {
      const plan = this.plans.get(a.userId) ?? "free";
      planCounts.set(plan, (planCounts.get(plan) ?? 0) + 1);
    }

    // Series run oldest-first across the whole window, zeros included, so the
    // charts never invent a shape out of missing days.
    const window: string[] = [];
    for (let i = days - 1; i >= 0; i -= 1) window.push(dayKey(since(i)));
    const series = (dates: Date[]) => {
      const counts = new Map<string, number>();
      for (const d of dates) counts.set(dayKey(d), (counts.get(dayKey(d)) ?? 0) + 1);
      return window.map((day) => ({ day, count: counts.get(day) ?? 0 }));
    };

    const windowStart = since(days - 1);
    windowStart.setHours(0, 0, 0, 0);

    return {
      learners: this.profiles.size,
      guardians: [...this.accounts.values()].filter((a) => a.role === "parent").length,
      sessions: allSessions.length,
      sessionsToday: allSessions.filter((s) => s.startedAt >= startOfToday).length,
      activeToday: activeSince(startOfToday),
      activeThisWeek: activeSince(since(7)),
      activeThisMonth: activeSince(since(30)),
      messages,
      voiceTurns: usageOf("voice_turn"),
      practiceAttempts: usageOf("practice"),
      safetyIncidents: this.incidents.length,
      safetyDanger: this.incidents.filter((i) => i.severity === "danger").length,
      paidSubscriptions: [...this.subscriptions.values()].filter((s) => s.status === "active").length,
      planMix: [...planCounts.entries()]
        .map(([plan, count]) => ({ plan, count }))
        .sort((a, b) => b.count - a.count),
      sessionsSeries: series(allSessions.filter((s) => s.startedAt >= windowStart).map((s) => s.startedAt)),
      signupsSeries: series(
        [...this.accounts.values()].filter((a) => a.createdAt >= windowStart).map((a) => a.createdAt),
      ),
    };
  }

  async growthAnalytics(now: Date = new Date()) {
    const WEEK = 7 * 24 * 60 * 60 * 1000;
    const utcMonday = (d: Date) => {
      const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
      const dow = (day.getUTCDay() + 6) % 7; // Monday = 0
      return new Date(day.getTime() - dow * 24 * 60 * 60 * 1000);
    };

    // Sessions per owning ACCOUNT. Guests have no account, so they are
    // invisible here on purpose; the funnel is about accounts.
    const accountIds = new Set([...this.accounts.values()].map((a) => a.userId));
    const ownerSessions = new Map<string, Date[]>();
    for (const s of this.sessions.values()) {
      const owner =
        (s.meta as { ownerUserId?: string | null }).ownerUserId ??
        this.profiles.get(s.meta.studentId)?.ownerUserId;
      if (!owner || !accountIds.has(owner)) continue;
      const list = ownerSessions.get(owner) ?? [];
      list.push(s.startedAt);
      ownerSessions.set(owner, list);
    }

    const returned = [...ownerSessions.values()].filter(
      (dates) => new Set(dates.map((d) => d.toISOString().slice(0, 10))).size >= 2,
    ).length;
    const subscribed = new Set(
      [...this.subscriptions.values()].filter((s) => s.status === "active").map((s) => s.userId),
    ).size;

    // Weekly signup cohorts over the last 8 weeks, 6 retention columns.
    const cohortMap = new Map<number, string[]>();
    const oldest = utcMonday(now).getTime() - 7 * WEEK;
    for (const a of this.accounts.values()) {
      const weekStart = utcMonday(a.createdAt).getTime();
      if (weekStart < oldest) continue;
      const list = cohortMap.get(weekStart) ?? [];
      list.push(a.userId);
      cohortMap.set(weekStart, list);
    }
    const cohorts = [...cohortMap.entries()]
      .sort(([a], [b]) => a - b)
      .map(([weekStart, members]) => ({
        weekStart: new Date(weekStart).toISOString().slice(0, 10),
        signups: members.length,
        retainedByWeek: Array.from({ length: 6 }, (_, k) => {
          const from = weekStart + k * WEEK;
          const to = from + WEEK;
          // "0%" and "too early to say" must never look the same.
          if (to > now.getTime()) return null;
          const retained = members.filter((userId) =>
            (ownerSessions.get(userId) ?? []).some((d) => d.getTime() >= from && d.getTime() < to),
          ).length;
          return Math.round((100 * retained) / members.length);
        }),
      }));

    return {
      funnel: {
        registered: this.accounts.size,
        startedSession: ownerSessions.size,
        returnedAnotherDay: returned,
        subscribed,
      },
      cohorts,
    };
  }

  async getAccountById(userId: string) {
    const a = this.accountFor(userId);
    if (!a) return null;
    return {
      userId,
      email: a.email,
      displayName: a.displayName,
      role: a.role,
      plan: this.plans.get(userId) ?? "free",
      createdAt: a.createdAt,
    };
  }

  async listSubscriptions(limit: number) {
    return [...this.subscriptions.values()]
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .slice(0, limit)
      .map((s) => ({
        userId: s.userId,
        email: this.accountFor(s.userId)?.email ?? "",
        provider: s.provider,
        plan: s.plan,
        status: s.status,
        subscriptionRef: s.subscriptionRef,
        updatedAt: s.updatedAt,
      }));
  }

  async searchAccounts(query: string, limit: number) {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const out: Array<{
      userId: string;
      email: string;
      displayName: string | null;
      role: string;
      plan: string;
      students: number;
      createdAt: Date;
    }> = [];
    for (const [email, a] of this.accounts) {
      if (!email.includes(q) && !a.displayName.toLowerCase().includes(q)) continue;
      out.push({
        userId: a.userId,
        email,
        displayName: a.displayName,
        role: a.role,
        plan: this.plans.get(a.userId) ?? "free",
        students: [...this.profiles.values()].filter((p) => p.ownerUserId === a.userId).length,
        createdAt: a.createdAt,
      });
    }
    return out.sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime()).slice(0, limit);
  }
}
