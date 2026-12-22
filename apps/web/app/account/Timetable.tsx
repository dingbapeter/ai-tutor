"use client";

import { useState, type ReactNode } from "react";
import { useLang } from "../i18n";
import { bodyFrom, dayName, draftFrom, WEEK_DAYS, type LearnerRoutine, type TimetableDraft } from "./types";

const API = process.env.NEXT_PUBLIC_API_URL!;

/**
 * The learner's week, typed in: each day's lessons and any exam dates.
 * Nothing to photograph or upload, and no model in the way, so it works
 * on any phone. The photo route is offered beside it only where the site
 * can really read a picture.
 */
export default function Timetable({
  studentId,
  routine,
  token,
  photo,
  onSaved,
}: {
  studentId: string;
  routine: LearnerRoutine | null | undefined;
  token: string;
  /** The photo upload control, when this site can read pictures. */
  photo: ReactNode;
  onSaved: (routine: LearnerRoutine) => void;
}) {
  const { t, lang } = useLang();
  const [draft, setDraft] = useState<TimetableDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const has = Boolean(routine && (routine.weekly.length > 0 || routine.examDates.length > 0 || routine.subjects.length > 0 || routine.notes));

  const setRow = (day: string, i: number, patch: Partial<{ time: string; subject: string }>) =>
    setDraft((d) => d && { ...d, days: { ...d.days, [day]: d.days[day].map((r, k) => (k === i ? { ...r, ...patch } : r)) } });
  const setExam = (i: number, patch: Partial<{ date: string; label: string }>) =>
    setDraft((d) => d && { ...d, exams: d.exams.map((e, k) => (k === i ? { ...e, ...patch } : e)) });

  async function save() {
    if (!draft) return;
    setBusy(true);
    setProblem(null);
    try {
      const res = await fetch(`${API}/students/${studentId}/routine`, {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(bodyFrom(draft)),
      });
      if (!res.ok) {
        setProblem((await res.json().catch(() => null))?.error ?? t("That could not be saved. Please try again."));
        return;
      }
      onSaved((await res.json()).routine);
      setDraft(null);
      setSaved(true);
    } catch {
      setProblem(t("That could not be saved. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="acct-section" data-section="timetable">
      <div className="acct-row">
        <h3>{t("Timetable")}</h3>
        {draft ? (
          <button className="btn ghost small" onClick={() => { setDraft(null); setProblem(null); }}>{t("Cancel")}</button>
        ) : (
          <button className="btn quiet small" onClick={() => { setDraft(draftFrom(routine)); setSaved(false); }}>
            {has ? t("Change") : t("Type it in")}
          </button>
        )}
      </div>
      {problem && <p className="err" role="alert">{problem}</p>}
      {saved && !draft && <p className="acct-ok" role="status">{t("Timetable saved.")}</p>}

      {!draft && !has && <p className="acct-dim">{t("Type in the week. Your tutor plans around it.")}</p>}

      {!draft && has && routine && (
        <div>
          {routine.weekly.map((d) => (
            <p key={d.day} className="acct-day">
              <b>{dayName(d.day, lang)}</b>{" "}
              <span className="acct-dim">{d.blocks.map((b) => (b.time ? `${b.subject} (${b.time})` : b.subject)).join(" · ")}</span>
            </p>
          ))}
          {routine.examDates.length > 0 && (
            <p className="acct-day">
              <b>{t("Exams")}:</b> <span className="acct-dim">{routine.examDates.map((e) => `${e.label} (${e.date})`).join(" · ")}</span>
            </p>
          )}
          {routine.weekly.length === 0 && routine.subjects.length > 0 && (
            <div className="acct-chips plain">{routine.subjects.map((s) => <span key={s}>{s}</span>)}</div>
          )}
          {routine.weekly.length === 0 && routine.subjects.length === 0 && routine.examDates.length === 0 && routine.notes && (
            <p className="acct-dim">{routine.notes.slice(0, 300)}</p>
          )}
        </div>
      )}

      {draft && (
        <div className="acct-tt">
          {WEEK_DAYS.map((day) => (
            <fieldset key={day} data-day={day}>
              <legend>{dayName(day, lang)}</legend>
              {draft.days[day].map((row, i) => (
                <div key={i} className="acct-tt-row">
                  <input type="time" className="inp" value={row.time} onChange={(e) => setRow(day, i, { time: e.target.value })} aria-label={`${dayName(day, lang)}: ${t("Time")}`} />
                  <input className="inp" value={row.subject} maxLength={60} onChange={(e) => setRow(day, i, { subject: e.target.value })} placeholder={t("Subject")} aria-label={`${dayName(day, lang)}: ${t("Subject")}`} />
                  <button
                    className="acct-x"
                    onClick={() => setDraft((d) => d && { ...d, days: { ...d.days, [day]: d.days[day].filter((_, k) => k !== i) } })}
                    aria-label={t("Remove {item}", { item: row.subject || dayName(day, lang) })}
                  >×</button>
                </div>
              ))}
              {draft.days[day].length < 12 && (
                <button className="acct-link" onClick={() => setDraft((d) => d && { ...d, days: { ...d.days, [day]: [...d.days[day], { time: "", subject: "" }] } })}>
                  + {t("Add a lesson")}
                </button>
              )}
            </fieldset>
          ))}
          <fieldset data-day="exams">
            <legend>{t("Exam dates")}</legend>
            {draft.exams.map((e, i) => (
              <div key={i} className="acct-tt-row">
                <input type="date" className="inp" value={e.date} onChange={(ev) => setExam(i, { date: ev.target.value })} aria-label={t("Exam dates")} />
                <input className="inp" value={e.label} maxLength={80} onChange={(ev) => setExam(i, { label: ev.target.value })} placeholder={t("Exam name")} aria-label={t("Exam name")} />
                <button className="acct-x" onClick={() => setDraft((d) => d && { ...d, exams: d.exams.filter((_, k) => k !== i) })} aria-label={t("Remove {item}", { item: e.label || t("Exam name") })}>×</button>
              </div>
            ))}
            {draft.exams.length < 12 && (
              <button className="acct-link" onClick={() => setDraft((d) => d && { ...d, exams: [...d.exams, { date: "", label: "" }] })}>
                + {t("Add an exam")}
              </button>
            )}
          </fieldset>
          <button className="btn" onClick={save} disabled={busy}>{t("Save timetable")}</button>
        </div>
      )}

      {!draft && photo}
    </section>
  );
}
