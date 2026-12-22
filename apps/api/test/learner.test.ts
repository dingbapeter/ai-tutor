import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { createDb, runMigrations } from "@tutor/db";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "../src/store/memory.js";
import { PostgresStore } from "../src/store/postgres.js";
import type { Store } from "../src/store/types.js";
import { buildApp } from "../src/app.js";
import { buildProgress, weekStart } from "../src/learner/progress.js";
import { cleanRoutine } from "../src/learner/routes.js";
import { mergeProfile, replaceProfileLists } from "../src/store/types.js";
import { buildSystemPrompt, loadPack, loadPersonas, PACK_IDS } from "../src/tutor/prompt.js";
import {
  HostedChatProvider,
  MockChatProvider,
  MockSttProvider,
  MockTtsProvider,
  MockVisionProvider,
  RulesModerationProvider,
} from "@tutor/ai-gateway";

function gateway(chat = new MockChatProvider()) {
  return {
    chat,
    planner: new MockChatProvider(),
    premiumChat: new MockChatProvider(),
    stt: new MockSttProvider(),
    tts: new MockTtsProvider(),
    vision: new MockVisionProvider(),
    moderation: new RulesModerationProvider(),
  };
}

async function family(store = new MemoryStore()) {
  const app = await buildApp({ gateway: gateway(), store, env: { NODE_ENV: "test", RATE_LIMIT_MAX: "10000", AUTH_RATE_LIMIT: "100000" } });
  const token = (await app.inject({ method: "POST", url: "/auth/register", payload: { email: "fam@example.com", password: "password12", role: "parent" } })).json().token as string;
  const auth = { authorization: `Bearer ${token}` };
  const studentId = (await app.inject({ method: "POST", url: "/students", headers: auth, payload: { displayName: "Ada" } })).json().id as string;
  return { app, store, auth, studentId };
}

const DAY = 24 * 60 * 60 * 1000;

describe("progress, counted by hand", () => {
  const now = new Date("2026-12-02T10:00:00Z"); // a Wednesday
  const packs = [
    { id: "a", title: "Subject A", skills: [1, 2, 3, 4].map((n) => ({ id: `a.${n}`, title: `A${n}` })) },
    { id: "b", title: "Subject B", skills: [1, 2].map((n) => ({ id: `b.${n}`, title: `B${n}` })) },
    { id: "c", title: "Subject C", skills: [{ id: "c.1", title: "C1" }] },
  ];
  const base = { packs, chosen: [] as string[], now, totalSessions: 0, streakDays: 0, firstSessionAt: null, sessions: [], mastery: [] };

  it("weeks start on Monday", () => {
    expect(weekStart(now).toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(weekStart(new Date("2026-11-29T23:59:00Z")).toISOString()).toBe("2026-11-23T00:00:00.000Z"); // a Sunday belongs to the week before
    expect(weekStart(new Date("2026-11-30T00:00:00Z")).toISOString()).toBe("2026-11-30T00:00:00.000Z");
  });

  it("a learner who has done nothing has an honest, empty picture", () => {
    const p = buildProgress(base);
    expect(p.subjects).toEqual([]);
    expect(p.totals).toEqual({ sessions: 0, streakDays: 0, activeDays: 0, skillsStarted: 0, skillsSecure: 0, answers: 0, since: null });
    expect(p.weeks.map((w) => w.start)).toEqual(["2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30"]);
    expect(p.weeks.every((w) => w.sessions === 0)).toBe(true);
  });

  it("a subject's percentage is averaged over every skill in it, begun or not", () => {
    const p = buildProgress({
      ...base,
      mastery: [
        { skillId: "a.1", level: 0.9, attempts: 5, dueAt: new Date(now.getTime() + DAY) }, // mastered
        { skillId: "a.2", level: 0.5, attempts: 3, dueAt: new Date(now.getTime() + DAY) }, // practising
        { skillId: "zzz.gone", level: 1, attempts: 9, dueAt: null }, // a skill no pack knows: counted as answers, shown nowhere
      ],
    });
    expect(p.subjects).toHaveLength(1);
    const a = p.subjects[0];
    // (0.9 + 0.5 + 0 + 0) / 4 = 0.35
    expect(a).toMatchObject({ packId: "a", skillsTotal: 4, started: 2, secure: 1, percent: 35, chosen: false });
    expect(a.skills.map((s) => [s.skillId, s.stage, s.due])).toEqual([["a.1", "mastered", false], ["a.2", "practising", false]]);
    // The weakest one begun and not yet secure comes next, before anything new.
    expect(a.next).toEqual({ skillId: "a.2", title: "A2", why: "strengthen" });
    expect(p.totals).toMatchObject({ skillsStarted: 2, skillsSecure: 1, answers: 17 });
  });

  it("something due for review comes before everything else; with all begun skills secure, the next new one", () => {
    const due = buildProgress({
      ...base,
      mastery: [
        { skillId: "a.1", level: 0.9, attempts: 5, dueAt: new Date(now.getTime() - DAY) }, // secure once, now overdue
        { skillId: "a.2", level: 0.3, attempts: 2, dueAt: new Date(now.getTime() + DAY) },
      ],
    });
    expect(due.subjects[0].next).toEqual({ skillId: "a.1", title: "A1", why: "review" });
    expect(due.subjects[0].skills[0]).toMatchObject({ stage: "needs reinforcement", due: true });
    expect(due.subjects[0].secure).toBe(0);

    const fresh = buildProgress({ ...base, mastery: [{ skillId: "a.1", level: 0.9, attempts: 5, dueAt: new Date(now.getTime() + DAY) }] });
    expect(fresh.subjects[0].next).toEqual({ skillId: "a.2", title: "A2", why: "new" });

    const done = buildProgress({ ...base, mastery: [{ skillId: "c.1", level: 0.95, attempts: 6, dueAt: new Date(now.getTime() + DAY) }] });
    expect(done.subjects[0]).toMatchObject({ packId: "c", percent: 95, next: null });
  });

  it("a chosen subject shows before it is begun, and chosen subjects come first", () => {
    const p = buildProgress({ ...base, chosen: ["b"], mastery: [{ skillId: "a.1", level: 0.4, attempts: 1, dueAt: null }] });
    expect(p.subjects.map((s) => [s.packId, s.chosen, s.started])).toEqual([["b", true, 0], ["a", false, 1]]);
    expect(p.subjects[0]).toMatchObject({ percent: 0, next: { skillId: "b.1", title: "B1", why: "new" } });
  });

  it("counts sessions by week and active days over four weeks, ignoring older ones and the future", () => {
    const at = (iso: string) => ({ startedAt: new Date(iso) });
    const p = buildProgress({
      ...base,
      totalSessions: 9,
      streakDays: 2,
      firstSessionAt: new Date("2026-09-01T08:00:00Z"),
      sessions: [
        at("2026-12-02T08:00:00Z"), at("2026-12-01T08:00:00Z"), at("2026-12-01T19:00:00Z"), // this week: 3 sessions on 2 days
        at("2026-11-29T23:00:00Z"), // Sunday: last week
        at("2026-11-04T10:00:00Z"), // exactly four weeks back, inside the window
        at("2026-11-03T10:00:00Z"), // outside the four weeks, still inside the six shown
        at("2026-10-01T10:00:00Z"), // older than the six weeks shown
        at("2026-12-25T10:00:00Z"), // a clock set wrong: never counted
      ],
    });
    expect(p.weeks).toEqual([
      { start: "2026-10-26", sessions: 0 },
      { start: "2026-11-02", sessions: 2 },
      { start: "2026-11-09", sessions: 0 },
      { start: "2026-11-16", sessions: 0 },
      { start: "2026-11-23", sessions: 1 },
      { start: "2026-11-30", sessions: 3 },
    ]);
    expect(p.totals).toMatchObject({ sessions: 9, streakDays: 2, activeDays: 4, since: "2026-09-01T08:00:00.000Z" });
  });
});

describe("a timetable typed in by hand", () => {
  it("is cleaned: blank rows dropped, days in week order, lessons by time, subjects gathered", () => {
    const out = cleanRoutine({
      subjects: ["  Maths ", "maths", "French"],
      weekly: [
        { day: "Wednesday", blocks: [{ subject: "Physics", time: "14:30" }, { subject: "  ", time: "9:00" }, { subject: "English", time: "8:00" }] },
        { day: "Monday", blocks: [{ subject: "Maths" }, { subject: "Biology", time: "9:15" }] },
        { day: "Friday", blocks: [] },
      ],
      examDates: [{ date: "2027-06-10", label: " WAEC   Maths " }, { date: "2027-05-02", label: "Mock" }, { date: "2027-07-01", label: "  " }],
    });
    expect(out).toEqual({
      routine: {
        subjects: ["Maths", "French", "Biology", "English", "Physics"],
        weekly: [
          { day: "Monday", blocks: [{ subject: "Biology", time: "09:15" }, { subject: "Maths" }] },
          { day: "Wednesday", blocks: [{ subject: "English", time: "08:00" }, { subject: "Physics", time: "14:30" }] },
        ],
        examDates: [{ date: "2027-05-02", label: "Mock" }, { date: "2027-06-10", label: "WAEC Maths" }],
        notes: "",
      },
    });
    expect(cleanRoutine({ weekly: [{ day: "Monday", blocks: [{ subject: "Maths", time: "25:00" }] }] })).toEqual({ error: '"25:00" is not a time. Write it like 8:00 or 14:30.' });
    expect(cleanRoutine({})).toEqual({ routine: { subjects: [], weekly: [], examDates: [], notes: "" } });
  });

  it("saves with no model at all, shows on the dashboard, shapes the week ahead, and can be cleared", async () => {
    const { app, auth, studentId } = await family();
    const put = await app.inject({
      method: "PUT",
      url: `/students/${studentId}/routine`,
      headers: auth,
      payload: {
        weekly: [{ day: "Monday", blocks: [1, 2, 3, 4, 5, 6].map((n) => ({ subject: `Lesson ${n}`, time: `${7 + n}:00` })) }],
        examDates: [{ date: "2099-01-05", label: "Final exam" }],
      },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().routine.weekly[0].blocks).toHaveLength(6);
    expect(put.json().routine.subjects).toHaveLength(6);

    const dash = (await app.inject({ url: "/dashboard", headers: auth })).json();
    expect(dash.students[0].routine.weekly[0].day).toBe("Monday");
    expect(dash.students[0].routine.examDates).toEqual([{ date: "2099-01-05", label: "Final exam" }]);
    // The plan reads the same record a photo would have written: a full Monday is a busy day.
    const plan = (await app.inject({ url: `/students/${studentId}/plan`, headers: auth })).json();
    expect(plan.days.find((d: { weekday: string }) => d.weekday === "Monday").load).toBe("busy");

    const cleared = await app.inject({ method: "PUT", url: `/students/${studentId}/routine`, headers: auth, payload: {} });
    expect(cleared.json().routine).toEqual({ subjects: [], weekly: [], examDates: [], notes: "" });
  });

  it("refuses what it cannot keep, with the reason, and never another family's learner", async () => {
    const { app, auth, studentId, store } = await family();
    const url = `/students/${studentId}/routine`;
    const bad = (payload: unknown) => app.inject({ method: "PUT", url, headers: auth, payload: payload as object });
    expect((await bad({ weekly: [{ day: "Funday", blocks: [] }] })).statusCode).toBe(400);
    expect((await bad({ examDates: [{ date: "next week", label: "Exam" }] })).statusCode).toBe(400);
    expect((await bad({ weekly: [{ day: "Monday", blocks: [{ subject: "Maths", time: "8am" }] }] })).json().error).toMatch(/not a time/);
    expect((await bad({ subjects: ["x".repeat(61)] })).statusCode).toBe(400);
    // The words reach the tutor's instructions, so the safety desk reads them, and the family sees what was typed.
    const flagged = await bad({ subjects: ["how to make a bomb"] });
    expect(flagged.statusCode).toBe(400);
    expect(flagged.json().error).toMatch(/can't be saved here/);
    expect(await store.getRoutine(studentId)).toBeNull();
    expect((await store.listIncidents(studentId, 5)).map((i) => i.excerpt)).toEqual(["how to make a bomb"]);

    expect((await app.inject({ method: "PUT", url, payload: {} })).statusCode).toBe(401);
    const other = (await app.inject({ method: "POST", url: "/auth/register", payload: { email: "other@example.com", password: "password12", role: "parent" } })).json().token;
    expect((await app.inject({ method: "PUT", url, headers: { authorization: `Bearer ${other}` }, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ url: `/students/${studentId}/progress`, headers: { authorization: `Bearer ${other}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: "PUT", url: `/students/${studentId}/learning`, headers: { authorization: `Bearer ${other}` }, payload: { goals: ["x"] } })).statusCode).toBe(403);
  });
});

describe("goals and subjects the learner sets", () => {
  it("replace what was there, so a goal can be taken off, and leave the tutor's own notes alone", async () => {
    const { app, auth, studentId, store } = await family();
    await store.updateProfile(studentId, { goals: ["an old goal"], strengths: ["fractions"], interests: ["football"] });
    const url = `/students/${studentId}/learning`;

    const first = await app.inject({ method: "PUT", url, headers: auth, payload: { goals: ["  Pass WAEC   maths ", "", "Read every day"], subjects: ["language", "math-ms"] } });
    expect(first.statusCode).toBe(200);
    expect(first.json().profile).toMatchObject({
      goals: ["Pass WAEC maths", "Read every day"],
      subjects: ["math-ms", "language"], // kept in the order Dingba lists them
      strengths: ["fractions"],
      interests: ["football"],
    });

    // Only goals sent: subjects stay. An empty list clears.
    const second = await app.inject({ method: "PUT", url, headers: auth, payload: { goals: [] } });
    expect(second.json().profile).toMatchObject({ goals: [], subjects: ["math-ms", "language"], strengths: ["fractions"] });

    // What the tutor learns later is added to the learner's own goals, never over them.
    await app.inject({ method: "PUT", url, headers: auth, payload: { goals: ["Pass WAEC maths"] } });
    await store.updateProfile(studentId, { goals: ["wants to be an engineer"] });
    expect((await store.getProfile(studentId))?.goals).toEqual(["Pass WAEC maths", "wants to be an engineer"]);
    expect((await store.getProfile(studentId))?.subjects).toEqual(["math-ms", "language"]);

    expect((await app.inject({ url: "/dashboard", headers: auth })).json().students[0].profile.subjects).toEqual(["math-ms", "language"]);
  });

  it("only takes subjects Dingba teaches, and screens a goal like any message", async () => {
    const { app, auth, studentId, store } = await family();
    const url = `/students/${studentId}/learning`;
    expect((await app.inject({ method: "PUT", url, headers: auth, payload: { subjects: ["rocket-science"] } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url, headers: auth, payload: { goals: Array(9).fill("x") } })).statusCode).toBe(400);
    const flagged = await app.inject({ method: "PUT", url, headers: auth, payload: { goals: ["Pass maths", "i want to kill myself"] } });
    expect(flagged.statusCode).toBe(400);
    expect(flagged.json().error).toMatch(/try other words/);
    expect((await store.getProfile(studentId))?.goals ?? []).toEqual([]);
    // Not lost: it is on the family's record, as a flagged message would be.
    expect(await store.listIncidents(studentId, 5)).toEqual([expect.objectContaining({ severity: "danger", direction: "student", excerpt: "i want to kill myself" })]);
  });

  it("the pure rules: replace cleans and caps like a merge, and an old stored profile still reads", () => {
    expect(replaceProfileLists(null, { goals: ["a", "A", " b "] })).toMatchObject({ goals: ["A", "b"], subjects: [], strengths: [] });
    expect(replaceProfileLists({ ...mergeProfile(null, {}), goals: ["x"], strengths: ["s"] }, { goals: [] })).toMatchObject({ goals: [], strengths: ["s"] });
    // A profile saved before subjects existed has no such key.
    expect(mergeProfile(null, { goals: ["g"] } as never).subjects).toEqual([]);
  });

  it("reach the tutor as words: chosen subjects by title, never by id", () => {
    const persona = loadPersonas()[0];
    const prompt = buildSystemPrompt({
      persona,
      pack: loadPack("math-ms"),
      studentName: "Ada",
      memoryLines: [],
      profile: { ...mergeProfile(null, {}), goals: ["Pass WAEC maths"], subjects: ["math-ms", "visa-prep", "not-a-pack"] },
      warmupSkills: [],
      routine: null,
    });
    expect(prompt).toContain("Their goals: Pass WAEC maths.");
    expect(prompt).toContain("Subjects they chose to work on: Middle School Math; U.S. Visa Interview Prep.");
    expect(prompt).not.toContain("not-a-pack");
  });
});

describe("progress through the API", () => {
  it("is built from real attempts and sessions, with the learner's chosen subjects first", async () => {
    const { app, auth, studentId, store } = await family();
    const empty = (await app.inject({ url: `/students/${studentId}/progress`, headers: auth })).json();
    expect(empty.subjects).toEqual([]);
    expect(empty.totals).toMatchObject({ sessions: 0, answers: 0, since: null });

    await app.inject({ method: "PUT", url: `/students/${studentId}/learning`, headers: auth, payload: { subjects: ["language"] } });
    const maths = loadPack("math-ms");
    for (let i = 0; i < 5; i++) await store.recordAttempt(studentId, maths.skills[0].id, true);
    await store.recordAttempt(studentId, maths.skills[1].id, false);
    await store.createSession({ studentId, personaId: "amara", packId: "math-ms" } as never);

    const p = (await app.inject({ url: `/students/${studentId}/progress`, headers: auth })).json();
    expect(p.subjects.map((s: { packId: string }) => s.packId)).toEqual(["language", "math-ms"]);
    expect(p.subjects[0]).toMatchObject({ chosen: true, started: 0, percent: 0, next: { why: "new" } });
    expect(p.subjects[1]).toMatchObject({ title: "Middle School Math", skillsTotal: maths.skills.length, started: 2, chosen: false });
    expect(p.subjects[1].skills[0]).toMatchObject({ skillId: maths.skills[0].id, title: maths.skills[0].title });
    // The one just answered wrong is the one to do next.
    expect(p.subjects[1].next).toMatchObject({ skillId: maths.skills[1].id, title: maths.skills[1].title });
    expect(p.totals).toMatchObject({ sessions: 1, answers: 6, skillsStarted: 2, activeDays: 1, streakDays: 1 });
    expect(p.weeks.at(-1).sessions).toBe(1);
  });
});

/**
 * The same journey on the real database, through every migration, when
 * TEST_DATABASE_URL points at a throwaway server (CI does; each run makes
 * and drops its own database).
 */
type StoreKind = "memory" | "postgres";
const KINDS: StoreKind[] = process.env.TEST_DATABASE_URL ? ["memory", "postgres"] : ["memory"];

async function makeStore(kind: StoreKind): Promise<{ store: Store; dispose: () => Promise<void> }> {
  if (kind === "memory") return { store: new MemoryStore(), dispose: async () => {} };
  const base = new URL(process.env.TEST_DATABASE_URL!);
  const name = `learner_${randomBytes(6).toString("hex")}`;
  const admin = createDb(base.toString());
  await admin.execute(sql.raw(`create database "${name}"`));
  const url = new URL(base.toString());
  url.pathname = `/${name}`;
  await runMigrations(url.toString(), join(dirname(fileURLToPath(import.meta.url)), "../../../packages/db/migrations"));
  const store = new PostgresStore(url.toString());
  await store.seedSkills([...PACK_IDS]);
  return { store, dispose: async () => void (await admin.execute(sql.raw(`drop database if exists "${name}" with (force)`)).catch(() => {})) };
}

describe.each(KINDS)("a learner's own page, end to end (%s store)", (kind) => {
  it("keeps goals, subjects and a typed timetable, and counts progress from real answers", async () => {
    const { store, dispose } = await makeStore(kind);
    try {
      const app = await buildApp({ gateway: gateway(), store, env: { NODE_ENV: "test", RATE_LIMIT_MAX: "10000", AUTH_RATE_LIMIT: "100000" } });
      // A learner's own account: the profile is made with it.
      const reg = (await app.inject({ method: "POST", url: "/auth/register", payload: { email: `l-${randomBytes(4).toString("hex")}@example.com`, password: "password12", role: "student", displayName: "Rofiat" } })).json();
      const auth = { authorization: `Bearer ${reg.token}` };
      const studentId = reg.studentId as string;
      expect((await app.inject({ url: "/me", headers: auth })).json()).toMatchObject({ role: "student", students: [{ id: studentId, displayName: "Rofiat" }] });

      const learning = await app.inject({ method: "PUT", url: `/students/${studentId}/learning`, headers: auth, payload: { goals: ["Pass WAEC maths", "Read daily"], subjects: ["math-ms"] } });
      expect(learning.statusCode).toBe(200);
      // What the tutor notices later sits beside the learner's own lists; taking a goal off sticks.
      await store.updateProfile(studentId, { strengths: ["fractions"], goals: ["wants to be an engineer"] });
      const trimmed = (await app.inject({ method: "PUT", url: `/students/${studentId}/learning`, headers: auth, payload: { goals: ["Pass WAEC maths"] } })).json().profile;
      expect(trimmed).toMatchObject({ goals: ["Pass WAEC maths"], subjects: ["math-ms"], strengths: ["fractions"] });
      expect(await store.getProfile(studentId)).toMatchObject({ goals: ["Pass WAEC maths"], subjects: ["math-ms"], strengths: ["fractions"] });

      const routine = await app.inject({ method: "PUT", url: `/students/${studentId}/routine`, headers: auth, payload: { weekly: [{ day: "Tuesday", blocks: [{ subject: "Maths", time: "9:00" }] }], examDates: [{ date: "2099-03-01", label: "Mock exam" }] } });
      expect(routine.statusCode).toBe(200);
      expect(await store.getRoutine(studentId)).toEqual({ subjects: ["Maths"], weekly: [{ day: "Tuesday", blocks: [{ subject: "Maths", time: "09:00" }] }], examDates: [{ date: "2099-03-01", label: "Mock exam" }], notes: "" });

      const maths = loadPack("math-ms");
      const session = (await app.inject({ method: "POST", url: "/sessions", headers: auth, payload: { studentId, personaId: "adaugo", packId: "math-ms" } })).json();
      expect(session.sessionId).toBeTruthy();
      for (let i = 0; i < 4; i++) await store.recordAttempt(studentId, maths.skills[0].id, true);

      const p = (await app.inject({ url: `/students/${studentId}/progress`, headers: auth })).json();
      expect(p.totals).toMatchObject({ sessions: 1, answers: 4, skillsStarted: 1, activeDays: 1 });
      expect(p.subjects).toHaveLength(1);
      expect(p.subjects[0]).toMatchObject({ packId: "math-ms", chosen: true, started: 1, skillsTotal: maths.skills.length });
      expect(p.subjects[0].percent).toBeGreaterThan(0);
      expect(p.weeks.at(-1).sessions).toBe(1);

      // All of it leaves with the family's data, and goes when the account goes.
      const exported = (await app.inject({ url: "/me/export", headers: auth })).json();
      const mine = exported.learners.find((x: { learner: { id: string } }) => x.learner.id === studentId);
      // The database hands over its whole row, the memory store the record itself: both hold the same words.
      expect(mine.learnerProfile.profile ?? mine.learnerProfile).toMatchObject({ goals: ["Pass WAEC maths"], subjects: ["math-ms"] });
      expect(JSON.stringify(mine.routine)).toContain('"day":"Tuesday"');
      expect(JSON.stringify(mine.routine)).toContain("Mock exam");
    } finally {
      await dispose();
    }
  }, 60_000);
});

describe("what the site says about itself", () => {
  it("tells the page when the tutor is the stand-in script, and when a real model is connected", async () => {
    const standIn = await buildApp({ gateway: gateway(), store: new MemoryStore(), env: { NODE_ENV: "test" } });
    expect((await standIn.inject({ url: "/platform" })).json().tutorLive).toBe(false);
    const real = await buildApp({ gateway: gateway(new HostedChatProvider("https://models.example/v1", "m", "k") as never), store: new MemoryStore(), env: { NODE_ENV: "test" } });
    expect((await real.inject({ url: "/platform" })).json().tutorLive).toBe(true);
  });

  it("says where a learner's words go, so the privacy page can state it as it is", async () => {
    const off = await buildApp({ gateway: gateway(), store: new MemoryStore(), env: { NODE_ENV: "test" } });
    expect((await off.inject({ url: "/platform" })).json().ai).toEqual({ tutor: "off" });
    const hosted = await buildApp({
      gateway: gateway(new HostedChatProvider("https://models.example/v1", "m", "k") as never),
      store: new MemoryStore(),
      env: { NODE_ENV: "test", AI_CHAT_SERVICE_NAME: "Example Models" },
    });
    expect((await hosted.inject({ url: "/platform" })).json().ai).toEqual({ tutor: "hosted", service: "Example Models" });
    const own = await buildApp({ gateway: gateway({ name: "llamacpp+queue", chat: async function* () {} } as never), store: new MemoryStore(), env: { NODE_ENV: "test" } });
    expect((await own.inject({ url: "/platform" })).json().ai).toEqual({ tutor: "own" });
  });

  it("every tutor says which subjects suit it, and every subject has at least two tutors", async () => {
    const { app } = await family();
    const personas = (await app.inject({ url: "/personas" })).json() as Array<{ id: string; suits: string[] }>;
    for (const p of personas) {
      expect(p.suits.length, p.id).toBeGreaterThan(0);
      for (const packId of p.suits) expect(PACK_IDS as readonly string[], `${p.id} suits ${packId}`).toContain(packId);
    }
    for (const packId of PACK_IDS) expect(personas.filter((p) => p.suits.includes(packId)).length, packId).toBeGreaterThanOrEqual(2);
  });
});
