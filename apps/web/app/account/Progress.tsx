"use client";

import { useState } from "react";
import { useLang } from "../i18n";
import type { Progress as ProgressData } from "./types";

/**
 * A learner's progress, readable by the learner: what they have done, how
 * each subject stands, and the one thing to do next in it. Every number is
 * counted from sessions sat and checked answers given.
 */
export default function Progress({ progress, studentId }: { progress: ProgressData; studentId: string }) {
  const { t } = useLang();
  const [open, setOpen] = useState<string | null>(null);
  const { totals, weeks, subjects } = progress;
  const nothingYet = totals.sessions === 0 && totals.answers === 0;
  const busiest = Math.max(1, ...weeks.map((w) => w.sessions));

  return (
    <section className="acct-section" data-section="progress">
      <h3>{t("Progress")}</h3>
      {nothingYet ? (
        <p className="acct-dim">{t("Nothing to show yet. Progress appears here after the first session, and every checked answer counts.")}</p>
      ) : (
        <>
          <div className="acct-stats">
            <div><b>{totals.sessions}</b><span>{t("Sessions")}</span></div>
            <div><b>{totals.activeDays}</b><span>{t("Active days, last 4 weeks")}</span></div>
            <div><b>{totals.skillsSecure}/{totals.skillsStarted}</b><span>{t("Skills secure")}</span></div>
            <div><b>{totals.answers}</b><span>{t("Answers checked")}</span></div>
          </div>
          <div className="acct-weeks" role="img" aria-label={`${t("Sessions each week")}: ${weeks.map((w) => w.sessions).join(", ")}`}>
            <small className="acct-dim">{t("Sessions each week")}</small>
            <div className="acct-bars">
              {weeks.map((w, i) => (
                <div key={w.start} title={`${w.start}: ${w.sessions}`}>
                  <span>{w.sessions > 0 ? w.sessions : ""}</span>
                  <i style={{ height: `${Math.max(4, Math.round((w.sessions / busiest) * 44))}px`, opacity: w.sessions ? 1 : 0.35 }} />
                  <small>{i === weeks.length - 1 ? t("this week") : w.start.slice(5).replace("-", "/")}</small>
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      {subjects.map((sub) => (
        <div key={sub.packId} className="acct-subject" data-subject={sub.packId}>
          <div className="acct-row">
            <b>{sub.title}</b>
            <b>{sub.percent}%</b>
          </div>
          <div className="acct-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={sub.percent} aria-label={sub.title}>
            <div style={{ width: `${sub.percent}%` }} />
          </div>
          <div className="acct-row">
            <small className="acct-dim">{t("{started} of {total} skills begun, {secure} secure", { started: sub.started, total: sub.skillsTotal, secure: sub.secure })}</small>
            {sub.skills.length > 0 && (
              <button className="acct-link" onClick={() => setOpen(open === sub.packId ? null : sub.packId)} aria-expanded={open === sub.packId}>
                {open === sub.packId ? t("Hide the skills") : t("Show every skill")}
              </button>
            )}
          </div>
          {sub.next && (
            <a
              className="plan-item link practice acct-next"
              href={`/learn?lesson=${encodeURIComponent(sub.next.skillId)}&pack=${encodeURIComponent(sub.packId)}&student=${encodeURIComponent(studentId)}`}
              title={t("Tap to start this as a lesson.")}
            >
              {t("Next: {skill}", { skill: sub.next.title })}
              {sub.next.why === "review" && <span className="acct-due">{t("due for review")}</span>}
            </a>
          )}
          {open === sub.packId &&
            sub.skills.map((m) => (
              <div key={m.skillId} style={{ marginTop: 8 }}>
                <div className="acct-row">
                  <small>
                    {m.title}
                    {m.due && <span className="acct-due">{t("due for review")}</span>}
                  </small>
                  <small className="acct-dim">{m.stage}</small>
                </div>
                <div className="acct-track thin">
                  <div style={{ width: `${Math.round(m.level * 100)}%`, background: m.level > 0.7 ? "var(--ok)" : m.level > 0.35 ? "#d9a13f" : "var(--danger)" }} />
                </div>
              </div>
            ))}
        </div>
      ))}
    </section>
  );
}
