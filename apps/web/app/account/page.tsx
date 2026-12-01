"use client";

import { useEffect, useState } from "react";
import { clearRef, storedRef } from "../referral";
import { useLang } from "../i18n";
import Learning from "./Learning";
import Progress from "./Progress";
import Timetable from "./Timetable";
import type { LearnerProfile, LearnerRoutine, Pack, Progress as ProgressData, Tutor } from "./types";

const API = process.env.NEXT_PUBLIC_API_URL!;

interface SessionSummary {
  startedAt: string;
  endedAt: string | null;
  summary: string | null;
}
interface PlanItem {
  kind: "review" | "practice" | "exam-prep" | "rest";
  skillId?: string;
  packId?: string;
  title: string;
  why: string;
}
interface PlanDay {
  date: string;
  weekday: string;
  load: "free" | "light" | "busy";
  items: PlanItem[];
  examLabel?: string;
}
interface StudyPlan {
  headline: string;
  days: PlanDay[];
}

interface StudentRow {
  id: string;
  displayName: string;
  sessions: SessionSummary[];
  mastery: Array<{ skillId: string; title?: string; level: number; stage?: string; due?: boolean }>;
  safety: Array<{ direction: string; categories: string[]; severity: string; excerpt: string; createdAt: string }>;
  streakDays?: number;
  profile?: LearnerProfile | null;
  routine?: LearnerRoutine | null;
  careContact?: { name: string; phone: string; relationship?: string } | null;
  /** The account holder has let this learner turn on face hints. */
  faceHints?: boolean;
  voiceFamiliarity?: boolean;
  voiceStatus?: { stage: "listening" | "knows"; sessionsHeard: number };
  onSchoolRoster?: boolean;
  plan?: StudyPlan | null;
  progress?: ProgressData | null;
}

/** What the tutor has noticed over their sessions. Goals and subjects are the learner's own, set just above. */
type Noticed = "strengths" | "strugglingWith" | "interests" | "preferences";
const PROFILE_SECTIONS: Noticed[] = ["strengths", "strugglingWith", "interests", "preferences"];

export default function Account() {
  const { t, tx } = useLang();
  const profileLabel: Record<Noticed, string> = {
    strengths: t("Going well"),
    strugglingWith: t("Working on"),
    interests: t("Interests"),
    preferences: t("Learns best with"),
  };
  const [token, setToken] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [mode, setMode] = useState<"login" | "register">("login");
  const [role, setRole] = useState<"parent" | "student">("parent");
  const [students, setStudents] = useState<StudentRow[]>([]);
  const [meEmail, setMeEmail] = useState("");
  const [newChild, setNewChild] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [usage, setUsage] = useState<{
    plan: string;
    today: { messages: number; voiceTurns: number; limits: { messages: number; voiceTurns: number } };
  } | null>(null);
  const [transcript, setTranscript] = useState<{ studentId: string; messages: Array<{ role: string; content: string; createdAt: string }> } | null>(null);
  const [pushState, setPushState] = useState<"unknown" | "on" | "off" | "unsupported">("unknown");
  const [forgotSent, setForgotSent] = useState(false);
  const [signupsPaused, setSignupsPaused] = useState<{ paused: boolean; reason: string }>({ paused: false, reason: "" });
  const [emailVerified, setEmailVerified] = useState(true);
  const [verifySent, setVerifySent] = useState(false);
  const [billingOn, setBillingOn] = useState(false);
  // What this family would pay, in the currency their device suggests or the
  // one they chose; the amounts are what the processor will charge.
  const [quote, setQuote] = useState<{ currency: string; provider: string; currencies: string[]; monthly: { plus: { amount: number }; premium: { amount: number } } } | null>(null);
  const [pricesDown, setPricesDown] = useState(false);
  const [upgrading, setUpgrading] = useState<string | null>(null);
  const [routineBusy, setRoutineBusy] = useState<string | null>(null);
  const [careEditing, setCareEditing] = useState<string | null>(null);
  const [careForm, setCareForm] = useState<{ name: string; phone: string; relationship: string }>({ name: "", phone: "", relationship: "" });
  const [referral, setReferral] = useState<{
    link: string;
    invited: number;
    rewarded: number;
    boostPlan: string | null;
    boostUntil: string | null;
    rewardDays: number;
  } | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  const [myRole, setMyRole] = useState<string>("parent");
  const [loaded, setLoaded] = useState(false);
  const [packs, setPacks] = useState<Pack[]>([]);
  const [tutors, setTutors] = useState<Tutor[]>([]);
  // A timetable photo is only offered where the site can really read one.
  const [photoReading, setPhotoReading] = useState(false);

  useEffect(() => {
    const t = localStorage.getItem("tutor_token");
    if (t) setToken(t);
    // Whether new accounts are open is a Command Centre switch; ask before
    // showing someone a form that cannot succeed.
    fetch(`${API}/platform`)
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => {
        if (!b) return;
        setSignupsPaused({ paused: !!b.signupsPaused, reason: b.signupsPausedReason ?? "" });
        setPhotoReading(b.photoReading === true);
      })
      .catch(() => {});
    // The subjects and the tutors, for choosing between. Without them the choosers simply stay empty.
    fetch(`${API}/packs`).then((r) => (r.ok ? r.json() : [])).then(setPacks).catch(() => {});
    fetch(`${API}/personas`).then((r) => (r.ok ? r.json() : [])).then(setTutors).catch(() => {});
  }, []);

  useEffect(() => {
    if (token) refresh(token);
  }, [token]);

  /** One part of the page; a part that fails to load is left out and the rest still shows. */
  async function getJson<T>(path: string, tok: string): Promise<T | null> {
    try {
      const res = await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${tok}` } });
      return res.ok ? ((await res.json()) as T) : null;
    } catch {
      return null;
    }
  }

  /** Subjects chosen or a timetable typed: the parts worked out from them are fetched again. */
  async function reloadProgress(studentId: string) {
    if (!token) return;
    const progress = await getJson<ProgressData>(`/students/${studentId}/progress`, token);
    if (progress) setStudents((list) => list.map((st) => (st.id === studentId ? { ...st, progress } : st)));
  }
  async function reloadPlan(studentId: string) {
    if (!token) return;
    const plan = await getJson<StudyPlan>(`/students/${studentId}/plan`, token);
    if (plan) setStudents((list) => list.map((st) => (st.id === studentId ? { ...st, plan } : st)));
  }

  async function refresh(tok: string) {
    try {
      const res = await fetch(`${API}/dashboard`, { headers: { authorization: `Bearer ${tok}` } });
      if (res.status === 401) {
        localStorage.removeItem("tutor_token");
        setToken(null);
        return;
      }
      const dash = await res.json();
      // The week ahead, per learner. A plan that fails to load is simply not
      // shown; the dashboard never breaks over it.
      const withPlans = await Promise.all(
        (dash.students as StudentRow[]).map(async (s) => {
          const [plan, progress] = await Promise.all([
            getJson<StudyPlan>(`/students/${s.id}/plan`, tok),
            getJson<ProgressData>(`/students/${s.id}/progress`, tok),
          ]);
          return { ...s, plan, progress };
        }),
      );
      setStudents(withPlans);
      setLoaded(true);
      const me = await fetch(`${API}/me`, { headers: { authorization: `Bearer ${tok}` } });
      if (me.ok) {
        const meJson = await me.json();
        setMeEmail(meJson.email);
        setEmailVerified(meJson.emailVerified !== false);
        setMyRole(meJson.role ?? "parent");
      }
      const u = await fetch(`${API}/me/usage`, { headers: { authorization: `Bearer ${tok}` } });
      if (u.ok) setUsage(await u.json());
      const r = await fetch(`${API}/account/referral`, { headers: { authorization: `Bearer ${tok}` } });
      if (r.ok) setReferral(await r.json());
      const b = await fetch(`${API}/billing/status`);
      if (b.ok && (await b.json()).configured === true) {
        setBillingOn(true);
        await loadQuote(null);
      }
    } catch {
      setError(t("The dashboard could not be loaded."));
    }
  }

  async function submit() {
    setError(null);
    try {
      const res = await fetch(`${API}/auth/${mode}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          mode === "register"
            ? {
                email,
                password,
                role,
                ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
                // Credit the friend whose link brought them here, if any.
                ...(storedRef() ? { ref: storedRef() } : {}),
              }
            : { email, password },
        ),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `error ${res.status}`);
      const json = await res.json();
      if (mode === "register") clearRef();
      localStorage.setItem("tutor_token", json.token);
      setToken(json.token);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Sign-in failed."));
    }
  }

  async function addChild() {
    if (!newChild.trim() || !token) return;
    setError(null);
    try {
      const res = await fetch(`${API}/students`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ displayName: newChild.trim() }),
      });
      if (!res.ok) throw new Error(t("That student could not be added."));
      setNewChild("");
      refresh(token);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("That student could not be added."));
    }
  }

  /** The family's own currency choice is kept on this device. */
  async function loadQuote(chosen: string | null) {
    let stored: string | null = null;
    try {
      stored = chosen ?? localStorage.getItem("dingba_currency");
    } catch {
      /* no storage: the device's suggestion is used */
    }
    const q = new URLSearchParams({
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
      lang: navigator.language ?? "",
      ...(stored ? { currency: stored } : {}),
    });
    const res = await fetch(`${API}/billing/quote?${q}`).catch(() => null);
    if (res?.ok) {
      setQuote(await res.json());
      setPricesDown(false);
    } else {
      setQuote(null);
      setPricesDown(true);
    }
  }

  function chooseCurrency(code: string) {
    try {
      localStorage.setItem("dingba_currency", code);
    } catch {
      /* kept for this visit only */
    }
    void loadQuote(code);
  }

  function money(amount: number, currency: string) {
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: Number.isInteger(amount) ? 0 : 2 }).format(amount);
    } catch {
      return `${amount} ${currency}`;
    }
  }

  async function upgrade(plan: "plus" | "premium") {
    if (!token) return;
    setUpgrading(plan);
    setError(null);
    try {
      const res = await fetch(`${API}/billing/checkout`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ plan, ...(quote ? { currency: quote.currency } : {}) }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "checkout unavailable");
      window.location.href = (await res.json()).url;
    } catch (e) {
      setError(e instanceof Error ? e.message : "checkout unavailable");
      setUpgrading(null);
    }
  }

  async function signOut() {
    if (token) {
      fetch(`${API}/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${token}` } }).catch(() => {});
    }
    localStorage.removeItem("tutor_token");
    setToken(null);
    setStudents([]);
  }

  async function enableNotifications() {
    try {
      if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
        setPushState("unsupported");
        return;
      }
      const vapid = await fetch(`${API}/push/vapid`);
      if (!vapid.ok) {
        setError(t("Notifications are not switched on for this server yet."));
        return;
      }
      const { publicKey } = await vapid.json();
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
      const res = await fetch(`${API}/push/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(sub.toJSON()),
      });
      setPushState(res.ok ? "on" : "off");
    } catch {
      setPushState("off");
    }
  }

  async function uploadRoutine(studentId: string, file: File) {
    if (!token) return;
    if (file.size > 5 * 1024 * 1024) {
      setError(t("That picture is too large. Keep it under 5MB."));
      return;
    }
    setRoutineBusy(studentId);
    setError(null);
    try {
      const res = await fetch(`${API}/students/${studentId}/routine`, {
        method: "POST",
        headers: { "content-type": file.type || "image/jpeg", authorization: `Bearer ${token}` },
        body: file,
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "could not read that timetable");
      await refresh(token);
    } catch (e) {
      setError(e instanceof Error ? e.message : "could not read that timetable");
    } finally {
      setRoutineBusy(null);
    }
  }

  async function saveCareContact(studentId: string) {
    if (!token) return;
    if (!careForm.name.trim() || !careForm.phone.trim()) {
      setError(t("A care contact needs both a name and a phone number."));
      return;
    }
    setError(null);
    try {
      const res = await fetch(`${API}/students/${studentId}/care-contact`, {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: careForm.name.trim(),
          phone: careForm.phone.trim(),
          ...(careForm.relationship.trim() ? { relationship: careForm.relationship.trim() } : {}),
        }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "could not save that contact");
      setCareEditing(null);
      await refresh(token);
    } catch (e) {
      setError(e instanceof Error ? e.message : "could not save that contact");
    }
  }

  async function setFaceHints(studentId: string, enabled: boolean) {
    if (!token) return;
    setError(null);
    const res = await fetch(`${API}/students/${studentId}/face-hints`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) {
      setError((await res.json().catch(() => null))?.error ?? "could not change face hints");
      return;
    }
    setStudents((list) => list.map((st) => (st.id === studentId ? { ...st, faceHints: enabled } : st)));
  }

  async function setVoiceFamiliarity(studentId: string, enabled: boolean) {
    if (!token) return;
    setError(null);
    const res = await fetch(`${API}/students/${studentId}/voice-familiarity`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) {
      setError((await res.json().catch(() => null))?.error ?? "could not change voice familiarity");
      return;
    }
    // Switching off forgets what was learned, so it starts again from scratch.
    setStudents((list) =>
      list.map((st) =>
        st.id === studentId
          ? { ...st, voiceFamiliarity: enabled, voiceStatus: enabled ? st.voiceStatus : { stage: "listening", sessionsHeard: 0 } }
          : st,
      ),
    );
  }

  async function removeCareContact(studentId: string) {
    if (!token) return;
    await fetch(`${API}/students/${studentId}/care-contact`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    }).catch(() => {});
    await refresh(token);
  }

  async function viewTranscript(studentId: string) {
    if (transcript?.studentId === studentId) {
      setTranscript(null);
      return;
    }
    const res = await fetch(`${API}/students/${studentId}/transcript`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.ok) setTranscript({ studentId, messages: (await res.json()).messages });
  }

  /** The family's own copy of everything we hold, as one file. */
  async function downloadEverything() {
    if (!token) return;
    setError(null);
    setExporting(true);
    try {
      const res = await fetch(`${API}/me/export`, { headers: { authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "could not prepare your download");
      const name =
        res.headers.get("content-disposition")?.match(/filename="([^"]+)"/)?.[1] ??
        `dingba-data-${new Date().toISOString().slice(0, 10)}.json`;
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "could not prepare your download");
    } finally {
      setExporting(false);
    }
  }

  async function deleteEverything() {
    const sure = prompt(t("This permanently erases your account, every student, and all their history. If you want a copy, use \"Download all our data\" first. Type DELETE to confirm."));
    if (sure !== "DELETE" || !token) return;
    const res = await fetch(`${API}/me`, {
      method: "DELETE",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    if (res.ok) {
      localStorage.removeItem("tutor_token");
      setToken(null);
      setStudents([]);
    }
  }

  async function forgotPassword() {
    if (!email) {
      setError(t("Type your email above first, then tap forgot password."));
      return;
    }
    await fetch(`${API}/auth/forgot`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    }).catch(() => {});
    setForgotSent(true);
  }

  if (!token) {
    return (
      <main className="shell" style={{ maxWidth: 480 }}>
        <div className="hero fadeUp" style={{ paddingBottom: 12 }}>
          <h1>{mode === "login" ? t("Welcome back") : t("Create your account")}</h1>
        </div>
        {error && <p className="err">{error}</p>}
        <div className="card fadeUp">
          {mode === "register" && signupsPaused.paused && (
            <p className="notice" style={{ marginTop: 0 }}>{signupsPaused.reason}</p>
          )}
          {mode === "register" && (
            <>
              <label className="lbl">{t("Your name")}</label>
              <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} className="inp" />
              <label className="lbl">{t("I am a…")}</label>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={() => setRole("parent")} className={`pill${role === "parent" ? " on" : ""}`} style={{ flex: 1 }}>
                  <span><b>{t("Parent")}</b><br /><small>{t("my kids will learn")}</small></span>
                </button>
                <button onClick={() => setRole("student")} className={`pill${role === "student" ? " on" : ""}`} style={{ flex: 1 }}>
                  <span><b>{t("Learner")}</b><br /><small>{t("it's for me")}</small></span>
                </button>
              </div>
            </>
          )}
          <label className="lbl">{t("Email")}</label>
          <input value={email} onChange={(e) => setEmail(e.target.value)} className="inp" type="email" />
          <label className="lbl">{t("Password")} {mode === "register" && <small>{t("(8+ characters)")}</small>}</label>
          <input value={password} onChange={(e) => setPassword(e.target.value)} className="inp" type="password"
            onKeyDown={(e) => e.key === "Enter" && submit()} />
          {mode === "register" && (
            <p style={{ fontSize: 13, color: "var(--text-dim)", marginBottom: 0 }}>
              {tx("By creating an account you confirm you are an adult, you agree to our {terms} and {privacy}, and you consent to your children's learning data being processed to run their tutoring.", {
                terms: <a href="/terms">{t("Terms")}</a>,
                privacy: <a href="/privacy">{t("Privacy Policy")}</a>,
              })}
            </p>
          )}
          <button
            onClick={submit}
            className="btn big"
            style={{ marginTop: 18 }}
            disabled={mode === "register" && signupsPaused.paused}
          >
            {mode === "login" ? t("Sign in") : signupsPaused.paused ? t("Signups are closed right now") : t("Create account")}
          </button>
          <p style={{ textAlign: "center", marginBottom: 0 }}>
            <button onClick={() => setMode(mode === "login" ? "register" : "login")}
              style={{ border: "none", background: "none", color: "var(--brand)", cursor: "pointer", fontFamily: "inherit", fontSize: 14.5 }}>
              {mode === "login" ? t("New here? Create an account") : t("Already have an account? Sign in")}
            </button>
          </p>
          {mode === "login" && (
            <p style={{ textAlign: "center", marginBottom: 0 }}>
              {forgotSent ? (
                <small style={{ color: "var(--ok)" }}>{t("If that email has an account, a reset link is on its way.")} ✉️</small>
              ) : (
                <button onClick={forgotPassword}
                  style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 13, fontFamily: "inherit" }}>
                  {t("Forgot password?")}
                </button>
              )}
            </p>
          )}
        </div>
      </main>
    );
  }

  return (
    <main className="shell wide">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
        <h1 style={{ margin: "6px 0" }}>{myRole === "student" ? t("My account") : t("Family dashboard")}</h1>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <small style={{ color: "var(--text-dim)" }}>{meEmail}</small>
          <button onClick={signOut} className="btn quiet small">{t("Sign out")}</button>
        </div>
      </div>
      {error && <p className="err">{error}</p>}

      {!emailVerified && (
        <p className="notice">
          {t("Please confirm your email so recaps and safety alerts reach you. Check your inbox.")}{" "}
          {verifySent ? (
            <b>{t("Sent!")}</b>
          ) : (
            <button
              onClick={async () => {
                await fetch(`${API}/auth/resend-verification`, {
                  method: "POST",
                  headers: { authorization: `Bearer ${token}` },
                }).catch(() => {});
                setVerifySent(true);
              }}
              style={{ border: "none", background: "none", color: "inherit", textDecoration: "underline", cursor: "pointer", padding: 0, fontFamily: "inherit" }}
            >
              {t("Resend the link")}
            </button>
          )}
        </p>
      )}

      {loaded && students.length === 0 && <p>{tx("No students yet. Add one below, then start a session from the {home}.", { home: <a href="/">{t("home page")}</a> })}</p>}

      {/* The learner comes first: who they are, how they are doing, what is next. Settings and the account itself follow. */}
      {students.map((s) => (
        <div key={s.id} className="card fadeUp" style={{ marginBottom: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <h2 style={{ margin: 0 }}>
              {s.displayName}
              {(s.streakDays ?? 0) > 0 && (
                <span style={{ fontSize: 15, marginLeft: 10 }}>🔥 {t("{n}-day streak", { n: s.streakDays ?? 0 })}</span>
              )}
            </h2>
            <span style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <button onClick={() => viewTranscript(s.id)}
                style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontFamily: "inherit", fontSize: 14 }}>
                {transcript?.studentId === s.id ? t("Hide transcript") : t("View transcript")}
              </button>
              <a href={`/learn?student=${encodeURIComponent(s.id)}`}>{t("Start a session")}</a>
            </span>
          </div>

          {transcript?.studentId === s.id && (
            <div style={{ background: "var(--surface-2)", borderRadius: 10, padding: 12, margin: "10px 0", maxHeight: 260, overflowY: "auto" }}>
              {transcript.messages.length === 0 && <small>{t("No conversation recorded yet.")}</small>}
              {transcript.messages.map((m, i) => (
                <p key={i} style={{ margin: "4px 0", fontSize: 13 }}>
                  <b>{m.role === "user" ? s.displayName : t("Tutor")}:</b> {m.content.slice(0, 400)}
                </p>
              ))}
            </div>
          )}

          {s.progress ? (
            <Progress progress={s.progress} studentId={s.id} />
          ) : (
            <>
              {s.mastery.length > 0 && (
            <>
              <h4 style={{ marginBottom: 6 }}>{t("Skill progress")}</h4>
              {s.mastery.map((m) => (
                <div key={m.skillId} style={{ marginBottom: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
                    <small>
                      {m.title ?? m.skillId.split(".").slice(1).join(" · ").replace(/-/g, " ")}
                      {m.due && (
                        <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 700, color: "var(--brand-strong)", background: "var(--brand-soft)", borderRadius: 999, padding: "1px 8px" }}>
                          {t("due for review")}
                        </span>
                      )}
                    </small>
                    {m.stage && <small style={{ color: "var(--text-dim)" }}>{m.stage}</small>}
                  </div>
                  <div style={{ background: "var(--surface-2)", borderRadius: 6, height: 10 }}>
                    <div style={{
                      width: `${Math.round(m.level * 100)}%`, height: "100%", borderRadius: 6,
                      background: m.level > 0.7 ? "var(--ok)" : m.level > 0.35 ? "#d9a13f" : "var(--danger)",
                      transition: "width .4s",
                    }} />
                  </div>
                </div>
              ))}
            </>
          )}
            </>
          )}

          <Learning
            studentId={s.id}
            profile={s.profile}
            packs={packs}
            tutors={tutors}
            token={token}
            onSaved={(profile) => { setStudents((list) => list.map((st) => (st.id === s.id ? { ...st, profile } : st))); void reloadProgress(s.id); }}
          />

          {s.plan && (
            <div style={{ marginTop: 14 }}>
              <h4 style={{ marginBottom: 2 }}>{t("The week ahead")}</h4>
              <p style={{ color: "var(--text-dim)", fontSize: 13.5, margin: "0 0 10px" }}>{s.plan.headline}</p>
              <div className="plan-week">
                {s.plan.days.map((d) => (
                  <div className={`plan-day${d.examLabel ? " exam" : ""}`} key={d.date}>
                    <div className="plan-day-head">
                      <b>{d.weekday.slice(0, 3)}</b>
                      <span>{d.date.slice(8)}</span>
                      {d.load === "busy" && <span className="plan-load">{t("busy day")}</span>}
                    </div>
                    {d.examLabel && <div className="plan-exam">{d.examLabel}</div>}
                    {d.items.map((item, i) =>
                      item.skillId && item.packId ? (
                        <a
                          className={`plan-item link ${item.kind}`}
                          key={i}
                          title={`${item.why}. ${t("Tap to start this as a lesson.")}`}
                          href={`/learn?lesson=${encodeURIComponent(item.skillId)}&pack=${encodeURIComponent(item.packId)}&student=${encodeURIComponent(s.id)}`}
                        >
                          {item.title}
                        </a>
                      ) : (
                        <div className={`plan-item ${item.kind}`} key={i} title={item.why}>
                          {item.title}
                        </div>
                      ),
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <Timetable
            studentId={s.id}
            routine={s.routine}
            token={token}
            onSaved={(routine) => { setStudents((list) => list.map((st) => (st.id === s.id ? { ...st, routine } : st))); void reloadPlan(s.id); }}
            photo={photoReading ? (
              <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "10px 0", flexWrap: "wrap" }}>
                <label className="btn quiet small" style={{ cursor: "pointer" }}>
                  {routineBusy === s.id ? t("Reading timetable…") : s.routine ? t("Replace timetable") : `📅 ${t("Upload timetable")}`}
                  <input
                    type="file"
                    accept="image/*"
                    style={{ display: "none" }}
                    disabled={routineBusy !== null}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) uploadRoutine(s.id, f);
                      e.target.value = "";
                    }}
                  />
                </label>
                <small style={{ color: "var(--text-dim)" }}>
                  {s.routine
                    ? t("Their tutor plans around this schedule.")
                    : t("A photo or screenshot of their timetable teaches Dingba their week.")}
                </small>
              </div>
            ) : null}
          />

          {s.profile && PROFILE_SECTIONS.some((key) => (s.profile?.[key] ?? []).length > 0) && (
            <>
              <h4 style={{ marginBottom: 6 }}>{t("{name}'s learning profile", { name: s.displayName })}</h4>
              <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 10 }}>
                {PROFILE_SECTIONS.map((key) =>
                  (s.profile?.[key] ?? []).length > 0 ? (
                    <div key={key} style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "baseline" }}>
                      <small style={{ color: "var(--text-dim)", minWidth: 96 }}>{profileLabel[key]}</small>
                      {(s.profile?.[key] ?? []).map((item) => (
                        <span key={item} style={{ fontSize: 13, background: "var(--brand-soft)", color: "var(--brand-strong)", borderRadius: 999, padding: "2px 10px" }}>
                          {item}
                        </span>
                      ))}
                    </div>
                  ) : null,
                )}
              </div>
            </>
          )}

          {s.sessions.length > 0 && (
            <>
              <h4 style={{ marginBottom: 6 }}>{t("Recent sessions")}</h4>
              {s.sessions.map((sess, i) => (
                <div key={i} style={{ borderLeft: "3px solid var(--line)", paddingLeft: 10, marginBottom: 8 }}>
                  <small style={{ color: "var(--text-dim)" }}>{new Date(sess.startedAt).toLocaleString()}</small>
                  <p style={{ margin: "4px 0", whiteSpace: "pre-wrap" }}>
                    {sess.summary ? sess.summary.slice(0, 300) : sess.endedAt ? t("(no recap)") : t("(in progress)")}
                  </p>
                </div>
              ))}
            </>
          )}
          {s.sessions.length === 0 && <small style={{ color: "var(--text-dim)" }}>{t("No sessions yet. A fresh start is a beautiful thing.")}</small>}

          {s.safety?.length > 0 && (
            <>
              <h4 style={{ marginBottom: 6, color: "var(--danger)" }}>{t("Flagged moments ({n})", { n: s.safety.length })}</h4>
              {s.safety.map((i, idx) => (
                <div key={idx} style={{ borderLeft: `3px solid ${i.severity === "danger" ? "var(--danger)" : "#d9a13f"}`, paddingLeft: 10, marginBottom: 8 }}>
                  <small style={{ color: "var(--text-dim)" }}>
                    {new Date(i.createdAt).toLocaleString()} · {i.severity} · {i.categories.join(", ")} · {t("said by {who}", { who: i.direction === "student" ? s.displayName : t("the tutor") })}
                  </small>
                  <p style={{ margin: "2px 0", fontSize: 14 }}>&ldquo;{i.excerpt}&rdquo;</p>
                </div>
              ))}
            </>
          )}

          <h3 className="acct-settings">{t("Settings for {name}", { name: s.displayName })}</h3>
          <div style={{ margin: "12px 0", padding: "12px 14px", borderRadius: 12, background: "var(--surface-2)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <b style={{ fontSize: 14.5 }}>{t("Care contact")}</b>
              {careEditing === s.id ? (
                <button onClick={() => setCareEditing(null)} className="btn ghost small">{t("Cancel")}</button>
              ) : (
                <span style={{ display: "flex", gap: 8 }}>
                  <button
                    onClick={() => {
                      setCareEditing(s.id);
                      setCareForm({
                        name: s.careContact?.name ?? "",
                        phone: s.careContact?.phone ?? "",
                        relationship: s.careContact?.relationship ?? "",
                      });
                    }}
                    className="btn quiet small"
                  >
                    {s.careContact ? t("Change") : t("Add someone")}
                  </button>
                  {s.careContact && (
                    <button onClick={() => removeCareContact(s.id)} className="btn ghost small">{t("Remove")}</button>
                  )}
                </span>
              )}
            </div>

            {careEditing === s.id ? (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
                <input value={careForm.name} onChange={(e) => setCareForm((f) => ({ ...f, name: e.target.value }))}
                  className="inp" style={{ flex: "1 1 130px" }} placeholder={t("Their name")} />
                <input value={careForm.phone} onChange={(e) => setCareForm((f) => ({ ...f, phone: e.target.value }))}
                  className="inp" style={{ flex: "1 1 130px" }} placeholder={t("Phone number")} type="tel" />
                <input value={careForm.relationship} onChange={(e) => setCareForm((f) => ({ ...f, relationship: e.target.value }))}
                  className="inp" style={{ flex: "1 1 110px" }} placeholder={t("Mum, uncle, coach…")} />
                <button onClick={() => saveCareContact(s.id)} className="btn">{t("Save")}</button>
              </div>
            ) : (
              <p style={{ margin: "6px 0 0", fontSize: 13.5, color: "var(--text-dim)" }}>
                {s.careContact
                  ? `${s.careContact.name}${s.careContact.relationship ? ` (${s.careContact.relationship})` : ""} · ${s.careContact.phone}. ${t("If {name} ever sounds like they're in real trouble, their tutor offers a one-tap call to this number. Dingba never dials on its own.", { name: s.displayName })}`
                  : t("Name one trusted person. If {name} ever sounds like they're in real trouble, their tutor will offer a one-tap call to them. Nothing is ever dialed automatically.", { name: s.displayName })}
              </p>
            )}
          </div>

          {!s.onSchoolRoster && (
            <div style={{ margin: "12px 0", padding: "12px 14px", borderRadius: 12, background: "var(--surface-2)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <b style={{ fontSize: 14.5 }}>{t("Face hints")}</b>
                <button
                  onClick={() => setFaceHints(s.id, !s.faceHints)}
                  className={`btn small${s.faceHints ? " ghost" : " quiet"}`}
                  aria-pressed={Boolean(s.faceHints)}
                >
                  {s.faceHints ? t("Switch off") : t("Allow")}
                </button>
              </div>
              <p style={{ margin: "6px 0 0", fontSize: 13.5, color: "var(--text-dim)" }}>
                {s.faceHints
                  ? t("{name} may turn on their camera in a lesson, if they want to. It is off at the start of every lesson. The camera is read on their own device; no picture or video is recorded or sent. Their tutor only gets a plain word now and then, like \"smiling\" or \"looking away\", and never a guess at how they feel.", { name: s.displayName })
                  : t("Off. If you allow it, {name} can choose to turn on their camera in a lesson so their tutor can respond to their face the way a person in the room would. Pictures never leave their device.", { name: s.displayName })}
              </p>
            </div>
          )}

          {!s.onSchoolRoster && (
            <div style={{ margin: "12px 0", padding: "12px 14px", borderRadius: 12, background: "var(--surface-2)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <b style={{ fontSize: 14.5 }}>{t("Knowing their voice")}</b>
                <button
                  onClick={() => setVoiceFamiliarity(s.id, !s.voiceFamiliarity)}
                  className={`btn small${s.voiceFamiliarity ? " ghost" : " quiet"}`}
                  aria-pressed={Boolean(s.voiceFamiliarity)}
                >
                  {s.voiceFamiliarity ? t("Switch off and forget") : t("Allow")}
                </button>
              </div>
              <p style={{ margin: "6px 0 0", fontSize: 13.5, color: "var(--text-dim)" }}>
                {s.voiceFamiliarity
                  ? `${
                      s.voiceStatus?.stage === "knows"
                        ? t("Their tutor knows how {name} usually sounds.", { name: s.displayName })
                        : t("Their tutor is getting to know how {name} usually sounds ({heard} of 2 spoken lessons so far).", { name: s.displayName, heard: s.voiceStatus?.sessionsHeard ?? 0 })
                    } ${t("When they talk, it keeps a few running averages (how high their voice is, how much it moves, how loud and how fast they speak), never a recording. If one day they sound quite unlike themselves, their tutor may gently ask how they are, and never guesses how they feel. Switching off forgets it all.")}`
                  : t("Off. If you allow it, their tutor gets to know how {name} usually sounds over their first two spoken lessons, so it can notice on a day they sound unlike themselves, the way someone who knows them would. It keeps a few averages, never a recording, and nothing that could identify their voice.", { name: s.displayName })}
              </p>
            </div>
          )}
        </div>
      ))}

      {usage && (
        <div className="card" style={{ marginBottom: 14, display: "flex", gap: 20, flexWrap: "wrap", alignItems: "center" }}>
          <b style={{ textTransform: "capitalize" }}>{t("{plan} plan", { plan: usage.plan })}</b>
          <span>💬 {t("Today: {used}/{limit} messages", { used: usage.today.messages, limit: usage.today.limits.messages })}</span>
          <span>🎤 {t("{used}/{limit} voice turns", { used: usage.today.voiceTurns, limit: usage.today.limits.voiceTurns })}</span>
          {pushState === "on" ? (
            <span style={{ color: "var(--ok)" }}>🔔 {t("Notifications on")}</span>
          ) : pushState === "unsupported" ? (
            <small style={{ color: "var(--text-dim)" }}>{t("notifications unsupported on this browser")}</small>
          ) : (
            <button onClick={enableNotifications} className="btn quiet small">🔔 {t("Enable study reminders")}</button>
          )}
          {billingOn && usage.plan !== "premium" && (
            <span className="plan-offer">
              {usage.plan === "free" && (
                <button disabled={upgrading !== null} onClick={() => upgrade("plus")} className="btn small">
                  {upgrading === "plus" ? t("Opening checkout…") : quote ? `⭐ ${t("Plus, {price} a month", { price: money(quote.monthly.plus.amount, quote.currency) })}` : `⭐ ${t("Upgrade to Plus")}`}
                </button>
              )}
              <button disabled={upgrading !== null} onClick={() => upgrade("premium")} className="btn small" style={{ background: "var(--brand-deep)" }}>
                {upgrading === "premium" ? t("Opening checkout…") : quote ? `👑 ${t("Premium, {price} a month", { price: money(quote.monthly.premium.amount, quote.currency) })}` : `👑 ${t("Go Premium")}`}
              </button>
              {quote && quote.currencies.length > 1 && (
                <label className="plan-currency">
                  {t("Prices in")}{" "}
                  <select value={quote.currency} onChange={(e) => chooseCurrency(e.target.value)} aria-label={t("Currency")}>
                    {quote.currencies.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </label>
              )}
              {quote && <small className="plan-note">{t("Cancel any time. Paid through {provider}.", { provider: quote.provider === "paystack" ? "Paystack" : quote.provider === "stripe" ? "Stripe" : quote.provider })}</small>}
              {pricesDown && <small className="plan-note">{t("Prices are not available right now. The buttons still work; the price is shown at checkout.")}</small>}
            </span>
          )}
        </div>
      )}

      {referral && (
        <div className="card" style={{ marginBottom: 14 }}>
          <b>🎁 {t("Invite a friend")}</b>
          <p style={{ margin: "6px 0 8px", color: "var(--text-dim)", fontSize: 14 }}>
            {t("Share your link. When a friend joins and confirms their email, you BOTH get {n} days of Plus free.", { n: referral.rewardDays })}
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <code style={{ padding: "6px 10px", background: "var(--bg-soft, rgba(0,0,0,0.06))", borderRadius: 8, fontSize: 13, wordBreak: "break-all" }}>
              {referral.link}
            </code>
            <button
              className="btn quiet small"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(referral.link);
                  setLinkCopied(true);
                  setTimeout(() => setLinkCopied(false), 2500);
                } catch {
                  // Clipboard blocked (rare): the link is visible to copy by hand.
                }
              }}
            >
              {linkCopied ? t("Copied!") : t("Copy link")}
            </button>
          </div>
          <small style={{ color: "var(--text-dim)", display: "block", marginTop: 8 }}>
            {referral.invited === 0
              ? t("No friends yet. Send it to someone who would love a tutor.")
              : t("{joined} joined so far, {confirmed} confirmed.", { joined: referral.invited, confirmed: referral.rewarded })}
            {referral.boostUntil &&
              " " + t("Your thank-you {plan} runs until {date}.", { plan: referral.boostPlan ?? "plus", date: new Date(referral.boostUntil).toLocaleDateString() })}
          </small>
        </div>
      )}

      <div className="card" style={{ marginBottom: 14 }}>
        <b>{t("Add a student")}</b>
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <input value={newChild} onChange={(e) => setNewChild(e.target.value)} className="inp"
            placeholder={t("Child's name")} onKeyDown={(e) => e.key === "Enter" && addChild()} />
          <button onClick={addChild} className="btn">{t("Add")}</button>
        </div>
      </div>

      <p className="data-rights">
        <button onClick={downloadEverything} disabled={exporting}
          title={t("Everything Dingba holds about your family, as one file you keep")}
          style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 13, fontFamily: "inherit", textDecoration: "underline" }}>
          {exporting ? t("Preparing your download…") : t("Download all our data")}
        </button>
        <button onClick={deleteEverything}
          style={{ border: "none", background: "none", color: "var(--danger)", cursor: "pointer", fontSize: 13, fontFamily: "inherit" }}>
          {t("Delete my account and all data")}
        </button>
      </p>
      <p className="footlinks">
        {t("Teaching a class or running a school?")} <a href="/school">{t("Open the school portal")}</a>
      </p>
    </main>
  );
}
