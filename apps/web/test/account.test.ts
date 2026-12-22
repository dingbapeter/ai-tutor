import { describe, expect, it } from "vitest";
import { bodyFrom, dayName, draftFrom, WEEK_DAYS } from "../app/account/types";

describe("the timetable form", () => {
  it("opens empty for a learner with no timetable: seven days, no rows, nothing to send", () => {
    const draft = draftFrom(null);
    expect(Object.keys(draft.days)).toEqual([...WEEK_DAYS]);
    expect(Object.values(draft.days).every((rows) => rows.length === 0)).toBe(true);
    expect(bodyFrom(draft)).toEqual({ weekly: [], examDates: [] });
  });

  it("opens on what was saved, and sends back the same thing", () => {
    const routine = {
      subjects: ["Maths", "English"],
      weekly: [
        { day: "Monday", blocks: [{ subject: "Maths", time: "08:00" }, { subject: "English" }] },
        { day: "Wednesday", blocks: [{ subject: "Physics", time: "14:30" }] },
      ],
      examDates: [{ date: "2027-06-10", label: "WAEC Maths" }],
      notes: "",
    };
    const draft = draftFrom(routine);
    expect(draft.days.Monday).toEqual([{ time: "08:00", subject: "Maths" }, { time: "", subject: "English" }]);
    expect(draft.days.Tuesday).toEqual([]);
    expect(bodyFrom(draft)).toEqual({ weekly: routine.weekly, examDates: routine.examDates });
  });

  it("reads a photo's looser week into the form: short day names, times it cannot use left blank", () => {
    const draft = draftFrom({
      subjects: [],
      weekly: [{ day: "mon", blocks: [{ subject: "Maths", time: "8:00" }, { subject: "Art", time: "after lunch" }] }, { day: "THURSDAY", blocks: [{ subject: "PE" }] }],
      examDates: [],
      notes: "",
    });
    expect(draft.days.Monday).toEqual([{ time: "08:00", subject: "Maths" }, { time: "", subject: "Art" }]);
    expect(draft.days.Thursday).toEqual([{ time: "", subject: "PE" }]);
  });

  it("leaves out rows left blank, half-typed exams, and trims what it sends", () => {
    const draft = draftFrom(null);
    draft.days.Friday = [{ time: "09:00", subject: "   " }, { time: "", subject: "  Chemistry  " }, { time: "11:15", subject: "x".repeat(80) }];
    draft.exams = [{ date: "", label: "No date yet" }, { date: "2027-05-01", label: "   " }, { date: "2027-05-02", label: " Mock " }];
    const body = bodyFrom(draft);
    expect(body.weekly).toEqual([{ day: "Friday", blocks: [{ subject: "Chemistry" }, { subject: "x".repeat(60), time: "11:15" }] }]);
    expect(body.examDates).toEqual([{ date: "2027-05-02", label: "Mock" }]);
  });

  it("names the days in the reader's language, and falls back to English when it cannot", () => {
    expect(dayName("Monday", "en")).toBe("Monday");
    expect(dayName("Sunday", "en")).toBe("Sunday");
    expect(dayName("Monday", "fr").toLowerCase()).toBe("lundi");
    expect(dayName("Wednesday", "es").toLowerCase()).toBe("miércoles");
    expect(dayName("Funday", "fr")).toBe("Funday");
    expect(dayName("Monday", "not a language tag!")).toBe("Monday");
  });
});
