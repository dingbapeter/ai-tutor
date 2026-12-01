/** Shapes the account page and its sections share. They mirror what the API returns. */
export interface LearnerProfile {
  goals: string[];
  strengths: string[];
  strugglingWith: string[];
  interests: string[];
  preferences: string[];
  /** Subjects the learner chose, as pack ids. Absent on a profile saved before the choice existed. */
  subjects?: string[];
}

export interface LearnerRoutine {
  subjects: string[];
  weekly: Array<{ day: string; blocks: Array<{ time?: string; subject: string }> }>;
  examDates: Array<{ date: string; label: string }>;
  notes: string;
}

export interface SkillProgress {
  skillId: string;
  title: string;
  level: number;
  stage: string;
  due: boolean;
}

export interface SubjectProgress {
  packId: string;
  title: string;
  chosen: boolean;
  skillsTotal: number;
  started: number;
  secure: number;
  percent: number;
  skills: SkillProgress[];
  next: { skillId: string; title: string; why: "review" | "strengthen" | "new" } | null;
}

export interface Progress {
  totals: { sessions: number; streakDays: number; activeDays: number; skillsStarted: number; skillsSecure: number; answers: number; since: string | null };
  weeks: Array<{ start: string; sessions: number }>;
  subjects: SubjectProgress[];
}

export interface Pack {
  id: string;
  title: string;
}

export interface Tutor {
  id: string;
  name: string;
  style: string;
  suits?: string[];
}

export const WEEK_DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

/** A weekday's name in the reader's own language, from the browser, so no dictionary is needed. */
export function dayName(day: string, lang: string): string {
  const i = (WEEK_DAYS as readonly string[]).indexOf(day);
  if (i < 0) return day;
  try {
    // 2024-01-01 was a Monday.
    return new Intl.DateTimeFormat(lang, { weekday: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, 1 + i)));
  } catch {
    return day;
  }
}

/** What the timetable form holds while it is being typed: every day present, rows possibly blank. */
export interface TimetableDraft {
  days: Record<string, Array<{ time: string; subject: string }>>;
  exams: Array<{ date: string; label: string }>;
}

export function draftFrom(routine: LearnerRoutine | null | undefined): TimetableDraft {
  const days: TimetableDraft["days"] = {};
  for (const day of WEEK_DAYS) {
    // A photo's reading may name days loosely ("Mon", "monday"); match as the planner does.
    const found = routine?.weekly.find((w) => w.day.toLowerCase().startsWith(day.slice(0, 3).toLowerCase()));
    days[day] = (found?.blocks ?? []).map((b) => ({ time: /^\d{1,2}:\d{2}$/.test(b.time ?? "") ? (b.time as string).padStart(5, "0") : "", subject: b.subject }));
  }
  return { days, exams: (routine?.examDates ?? []).map((e) => ({ ...e })) };
}

/** The request body for a draft: blank rows left out, so an untouched form clears nothing by accident. */
export function bodyFrom(draft: TimetableDraft) {
  return {
    weekly: WEEK_DAYS.map((day) => ({
      day,
      blocks: draft.days[day].filter((r) => r.subject.trim()).map((r) => ({ subject: r.subject.trim().slice(0, 60), ...(r.time ? { time: r.time } : {}) })),
    })).filter((d) => d.blocks.length > 0),
    examDates: draft.exams.filter((e) => e.label.trim() && /^\d{4}-\d{2}-\d{2}$/.test(e.date)).map((e) => ({ date: e.date, label: e.label.trim().slice(0, 80) })),
  };
}
