"use client";

import { useState } from "react";
import { useLang } from "../i18n";
import type { LearnerProfile, Pack, Tutor } from "./types";

const API = process.env.NEXT_PUBLIC_API_URL!;

/**
 * Goals and subjects, set by the learner. Each change saves itself; what
 * is on screen is always what was kept. Under each chosen subject are the
 * tutors whose manner suits it, one tap from a lesson with them.
 */
export default function Learning({
  studentId,
  profile,
  packs,
  tutors,
  token,
  onSaved,
}: {
  studentId: string;
  profile: LearnerProfile | null | undefined;
  packs: Pack[];
  tutors: Tutor[];
  token: string;
  onSaved: (profile: LearnerProfile) => void;
}) {
  const { t } = useLang();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const goals = profile?.goals ?? [];
  const subjects = profile?.subjects ?? [];

  async function save(next: { goals?: string[]; subjects?: string[] }): Promise<boolean> {
    setBusy(true);
    setProblem(null);
    try {
      const res = await fetch(`${API}/students/${studentId}/learning`, {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(next),
      });
      if (!res.ok) {
        setProblem((await res.json().catch(() => null))?.error ?? t("That could not be saved. Please try again."));
        return false;
      }
      onSaved((await res.json()).profile);
      return true;
    } catch {
      setProblem(t("That could not be saved. Please try again."));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function addGoal() {
    const goal = draft.trim().replace(/\s+/g, " ").slice(0, 160);
    if (!goal || busy) return;
    if (await save({ goals: [...goals.filter((g) => g.toLowerCase() !== goal.toLowerCase()), goal].slice(-8) })) setDraft("");
  }

  return (
    <section className="acct-section" data-section="learning">
      <h3>{t("Goals and subjects")}</h3>
      {problem && <p className="err" role="alert">{problem}</p>}

      <p className="acct-dim" style={{ marginTop: 0 }}>{t("What do you want to achieve? Your tutor works towards it.")}</p>
      {goals.length > 0 && (
        <ul className="acct-chips">
          {goals.map((g) => (
            <li key={g}>
              {g}
              <button onClick={() => save({ goals: goals.filter((x) => x !== g) })} disabled={busy} aria-label={t("Remove {item}", { item: g })}>×</button>
            </li>
          ))}
        </ul>
      )}
      <div style={{ display: "flex", gap: 8 }}>
        <input
          className="inp"
          value={draft}
          maxLength={160}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && addGoal()}
          placeholder={t("For example: pass my maths exam")}
          aria-label={t("Add a goal")}
        />
        <button className="btn" onClick={addGoal} disabled={busy || !draft.trim()}>{t("Add")}</button>
      </div>

      <p className="acct-dim" style={{ marginBottom: 8 }}>{t("Pick the subjects you want to work on.")}</p>
      <div className="acct-subjects">
        {packs.map((p) => {
          const on = subjects.includes(p.id);
          return (
            <button
              key={p.id}
              className={`pill${on ? " on" : ""}`}
              aria-pressed={on}
              disabled={busy}
              onClick={() => save({ subjects: on ? subjects.filter((s) => s !== p.id) : [...subjects, p.id] })}
            >
              {p.title}
            </button>
          );
        })}
      </div>

      {subjects.length > 0 && tutors.length > 0 && (
        <>
          {packs.filter((p) => subjects.includes(p.id)).map((p) => {
            const fit = tutors.filter((x) => (x.suits ?? []).includes(p.id));
            return (
              <div key={p.id} className="acct-tutors" data-tutors-for={p.id}>
                <b>{t("Tutors for {subject}", { subject: p.title })}</b>
                <div>
                  {(fit.length ? fit : tutors).map((x) => (
                    <a key={x.id} className="pill" href={`/learn?pack=${encodeURIComponent(p.id)}&persona=${encodeURIComponent(x.id)}&student=${encodeURIComponent(studentId)}`}>
                      <span><b>{x.name}</b><br /><small>{x.style}</small></span>
                    </a>
                  ))}
                </div>
              </div>
            );
          })}
          <small className="acct-dim">{t("Any tutor can teach any subject. These suit each one best.")}</small>
        </>
      )}
    </section>
  );
}
