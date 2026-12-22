/**
 * What a learner sets and reads for themselves: their goals and subjects,
 * a timetable typed in by hand, and their progress.
 *
 * None of it needs a model. A timetable photo still goes through the
 * vision route in app.ts; this is the way that always works, on any
 * phone, with nothing to upload.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { LearnerRoutine, Store } from "../store/types.js";
import { loadPack, PACK_IDS } from "../tutor/prompt.js";
import { buildProgress } from "./progress.js";

export const WEEK_DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export interface LearnerDeps {
  store: Store;
  userFromRequest: (req: FastifyRequest) => Promise<{ userId: string } | null>;
  /**
   * The same safety desk that reads messages. True when the words cannot be
   * kept; a flagged entry is also put on the family's record, exactly as a
   * flagged message is, so a worrying line typed here is not lost.
   */
  flagged: (text: string, studentId: string) => Promise<boolean>;
}

const TIME = "^([01]?\\d|2[0-3]):[0-5]\\d$";
const DATE = "^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$";

const routineSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    subjects: { type: "array", maxItems: 20, items: { type: "string", maxLength: 60 } },
    weekly: {
      type: "array",
      maxItems: 7,
      items: {
        type: "object",
        required: ["day", "blocks"],
        additionalProperties: false,
        properties: {
          day: { type: "string", enum: [...WEEK_DAYS] },
          blocks: {
            type: "array",
            maxItems: 12,
            items: {
              type: "object",
              required: ["subject"],
              additionalProperties: false,
              properties: { subject: { type: "string", maxLength: 60 }, time: { type: "string", maxLength: 5 } },
            },
          },
        },
      },
    },
    examDates: {
      type: "array",
      maxItems: 12,
      items: {
        type: "object",
        required: ["date", "label"],
        additionalProperties: false,
        properties: { date: { type: "string", pattern: DATE }, label: { type: "string", maxLength: 80 } },
      },
    },
  },
} as const;

interface RoutineBody {
  subjects?: string[];
  weekly?: Array<{ day: string; blocks: Array<{ subject: string; time?: string }> }>;
  examDates?: Array<{ date: string; label: string }>;
}

const tidy = (s: string) => s.trim().replace(/\s+/g, " ");

/** A typed-in timetable, cleaned: blank rows dropped, days in week order, each day's blocks by time. */
export function cleanRoutine(body: RoutineBody): { routine: LearnerRoutine } | { error: string } {
  const weekly: LearnerRoutine["weekly"] = [];
  for (const day of WEEK_DAYS) {
    const rows = (body.weekly ?? []).filter((d) => d.day === day).flatMap((d) => d.blocks);
    const blocks: Array<{ subject: string; time?: string }> = [];
    for (const row of rows) {
      const subject = tidy(row.subject);
      const time = (row.time ?? "").trim();
      if (!subject) continue;
      if (time && !new RegExp(TIME).test(time)) return { error: `"${time}" is not a time. Write it like 8:00 or 14:30.` };
      blocks.push({ subject, ...(time ? { time: time.padStart(5, "0") } : {}) });
    }
    if (blocks.length > 12) return { error: `${day} has more than 12 lessons. Keep it to 12.` };
    blocks.sort((a, b) => (a.time ?? "99:99").localeCompare(b.time ?? "99:99"));
    if (blocks.length) weekly.push({ day, blocks });
  }
  const examDates = (body.examDates ?? [])
    .map((e) => ({ date: e.date, label: tidy(e.label) }))
    .filter((e) => e.label)
    .sort((a, b) => a.date.localeCompare(b.date));
  // The subjects are what the learner listed, plus anything on the week they did not list.
  const seen = new Set<string>();
  const subjects: string[] = [];
  for (const name of [...(body.subjects ?? []).map(tidy), ...weekly.flatMap((d) => d.blocks.map((b) => b.subject))]) {
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    subjects.push(name);
  }
  return { routine: { subjects: subjects.slice(0, 20), weekly, examDates, notes: "" } };
}

export async function registerLearner(app: FastifyInstance, { store, userFromRequest, flagged }: LearnerDeps) {
  /** The signed-in owner of this learner, or a reply already sent. */
  async function owner(req: FastifyRequest<{ Params: { id: string } }>, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) {
    const user = await userFromRequest(req);
    if (!user) {
      reply.code(401).send({ error: "sign in required" });
      return null;
    }
    if (!(await store.ownsStudent(user.userId, req.params.id))) {
      reply.code(403).send({ error: "that student is not in your family" });
      return null;
    }
    return user;
  }

  /**
   * The timetable, typed in. Replaces whatever was there, a photo's reading
   * included: what the learner typed is what they mean. Sending nothing
   * clears it.
   */
  app.put<{ Params: { id: string }; Body: RoutineBody }>(
    "/students/:id/routine",
    { schema: { body: routineSchema } },
    async (req, reply) => {
      if (!(await owner(req, reply))) return reply;
      const cleaned = cleanRoutine(req.body ?? {});
      if ("error" in cleaned) return reply.code(400).send({ error: cleaned.error });
      const { routine } = cleaned;
      // These words reach the tutor's instructions, so the safety desk reads them first.
      const words = [...routine.subjects, ...routine.examDates.map((e) => e.label)].join(". ");
      if (words && (await flagged(words, req.params.id))) {
        return reply.code(400).send({ error: "something in that timetable can't be saved here, please reword it" });
      }
      await store.saveRoutine(req.params.id, routine);
      return { routine };
    },
  );

  /**
   * Goals and subjects, set by the learner. Goals are their own words;
   * subjects are picked from the ones Dingba teaches. Both replace what was
   * there, so one can be taken off again.
   */
  app.put<{ Params: { id: string }; Body: { goals?: string[]; subjects?: string[] } }>(
    "/students/:id/learning",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            goals: { type: "array", maxItems: 8, items: { type: "string", maxLength: 160 } },
            subjects: { type: "array", maxItems: PACK_IDS.length, items: { type: "string", enum: [...PACK_IDS] } },
          },
        },
      },
    },
    async (req, reply) => {
      if (!(await owner(req, reply))) return reply;
      const lists: { goals?: string[]; subjects?: string[] } = {};
      if (req.body.goals) {
        const goals = req.body.goals.map(tidy).filter(Boolean);
        for (const goal of goals) {
          if (await flagged(goal, req.params.id)) return reply.code(400).send({ error: "that goal can't be saved here, try other words" });
        }
        lists.goals = goals;
      }
      if (req.body.subjects) lists.subjects = PACK_IDS.filter((id) => req.body.subjects!.includes(id));
      return { profile: await store.setProfileLists(req.params.id, lists) };
    },
  );

  /** Progress, counted from sessions sat and checked answers given. */
  app.get<{ Params: { id: string } }>("/students/:id/progress", async (req, reply) => {
    if (!(await owner(req, reply))) return reply;
    const id = req.params.id;
    const [mastery, sessions, totalSessions, streakDays, firstSessionAt, profile] = await Promise.all([
      store.getMasterySnapshot(id),
      store.listSessionSummaries(id, 200),
      store.countStudentSessions(id),
      store.getStreakDays(id),
      store.firstSessionAt(id),
      store.getProfile(id),
    ]);
    return buildProgress({
      mastery,
      sessions,
      totalSessions,
      streakDays,
      firstSessionAt,
      packs: PACK_IDS.map((packId) => {
        const p = loadPack(packId);
        return { id: p.id, title: p.title, skills: p.skills.map((s) => ({ id: s.id, title: s.title })) };
      }),
      chosen: profile?.subjects ?? [],
      now: new Date(),
    });
  });
}
