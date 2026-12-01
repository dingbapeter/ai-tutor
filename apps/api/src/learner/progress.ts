/**
 * A learner's progress, in one picture they can read themselves.
 *
 * Everything here is counted from what the platform already holds: the
 * sessions they sat and the answers they gave to checked questions. There
 * is no score a model made up. A subject's percentage is the mastery of
 * its skills averaged over ALL the skills in it, so a subject barely begun
 * reads as barely begun, however well its first skill went.
 */
import { masteryStage, type MasteryStage } from "../store/types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ProgressInput {
  mastery: Array<{ skillId: string; level: number; attempts: number; dueAt: Date | null }>;
  /** Recent sessions, any order. */
  sessions: Array<{ startedAt: Date }>;
  totalSessions: number;
  streakDays: number;
  firstSessionAt: Date | null;
  packs: Array<{ id: string; title: string; skills: Array<{ id: string; title: string }> }>;
  /** Pack ids the learner chose to work on. */
  chosen: string[];
  now: Date;
}

export interface SkillProgress {
  skillId: string;
  title: string;
  level: number;
  stage: MasteryStage;
  due: boolean;
}

export interface SubjectProgress {
  packId: string;
  title: string;
  chosen: boolean;
  skillsTotal: number;
  started: number;
  secure: number;
  /** 0 to 100: mastery averaged over every skill in the subject. */
  percent: number;
  skills: SkillProgress[];
  /** The skill to do next: the weakest one begun and not yet secure, else the first not begun. */
  next: { skillId: string; title: string; why: "review" | "strengthen" | "new" } | null;
}

export interface Progress {
  totals: {
    sessions: number;
    streakDays: number;
    /** Days with at least one session in the last four weeks. */
    activeDays: number;
    skillsStarted: number;
    skillsSecure: number;
    /** Checked answers given, over all time. */
    answers: number;
    since: string | null;
  };
  /** The last six weeks, oldest first; each week starts on its Monday (UTC). */
  weeks: Array<{ start: string; sessions: number }>;
  subjects: SubjectProgress[];
}

const isSecure = (stage: MasteryStage) => stage === "proficient" || stage === "mastered";
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

/** The Monday (UTC) of the week a date falls in. */
export function weekStart(d: Date): Date {
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const back = (day.getUTCDay() + 6) % 7;
  return new Date(day.getTime() - back * DAY_MS);
}

export function buildProgress(input: ProgressInput): Progress {
  const { now } = input;
  const byId = new Map(input.mastery.map((m) => [m.skillId, m]));

  const subjects: SubjectProgress[] = [];
  let skillsStarted = 0;
  let skillsSecure = 0;
  for (const pack of input.packs) {
    const skills: SkillProgress[] = [];
    let sum = 0;
    for (const sk of pack.skills) {
      const m = byId.get(sk.id);
      if (!m) continue;
      const stage = masteryStage(m, now);
      skills.push({ skillId: sk.id, title: sk.title, level: m.level, stage, due: m.dueAt != null && m.dueAt.getTime() <= now.getTime() });
      sum += Math.max(0, Math.min(1, m.level));
    }
    const chosen = input.chosen.includes(pack.id);
    if (skills.length === 0 && !chosen) continue;
    const secure = skills.filter((s) => isSecure(s.stage)).length;
    skillsStarted += skills.length;
    skillsSecure += secure;

    const due = skills.filter((s) => s.due).sort((a, b) => a.level - b.level)[0];
    const weak = skills.filter((s) => !isSecure(s.stage) && !s.due).sort((a, b) => a.level - b.level)[0];
    const fresh = pack.skills.find((sk) => !byId.has(sk.id));
    const next: SubjectProgress["next"] = due
      ? { skillId: due.skillId, title: due.title, why: "review" }
      : weak
        ? { skillId: weak.skillId, title: weak.title, why: "strengthen" }
        : fresh
          ? { skillId: fresh.id, title: fresh.title, why: "new" }
          : null;

    subjects.push({
      packId: pack.id,
      title: pack.title,
      chosen,
      skillsTotal: pack.skills.length,
      started: skills.length,
      secure,
      percent: pack.skills.length ? Math.round((sum / pack.skills.length) * 100) : 0,
      skills,
      next,
    });
  }
  // What the learner chose comes first; inside each group the packs keep their own order.
  subjects.sort((a, b) => Number(b.chosen) - Number(a.chosen));

  const thisWeek = weekStart(now);
  const weeks = Array.from({ length: 6 }, (_, i) => {
    const start = new Date(thisWeek.getTime() - (5 - i) * 7 * DAY_MS);
    return { start: dayKey(start), sessions: 0 };
  });
  const since28 = now.getTime() - 28 * DAY_MS;
  const days = new Set<string>();
  for (const s of input.sessions) {
    const t = s.startedAt.getTime();
    if (t > now.getTime()) continue;
    const wk = weeks.find((w) => w.start === dayKey(weekStart(s.startedAt)));
    if (wk) wk.sessions++;
    if (t >= since28) days.add(dayKey(s.startedAt));
  }

  return {
    totals: {
      sessions: input.totalSessions,
      streakDays: input.streakDays,
      activeDays: days.size,
      skillsStarted,
      skillsSecure,
      answers: input.mastery.reduce((n, m) => n + m.attempts, 0),
      since: input.firstSessionAt ? input.firstSessionAt.toISOString() : null,
    },
    weeks,
    subjects,
  };
}
