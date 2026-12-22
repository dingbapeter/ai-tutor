"use client";

import { useEffect, useState } from "react";

const API = process.env.NEXT_PUBLIC_API_URL!;

/**
 * Where a learner's words are processed, stated as it is on this site
 * right now. The sentence is chosen by what the server reports, so the
 * page cannot go on promising "models we host ourselves" after the tutor
 * has been connected to another company's service, or before any model is
 * connected at all.
 */
export default function AiProcessing() {
  const [ai, setAi] = useState<{ tutor: string; service?: string } | null | "unknown">(null);
  useEffect(() => {
    fetch(`${API}/platform`)
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => setAi(b?.ai ?? "unknown"))
      .catch(() => setAi("unknown"));
  }, []);
  if (ai === null) return <p data-ai="loading">Checking where lessons are processed on this site right now.</p>;
  if (ai === "unknown") {
    return <p data-ai="unknown">We could not confirm just now where lessons are processed. Reload this page to see it, or write to us and we will tell you.</p>;
  }
  if (ai.tutor === "hosted") {
    return (
      <p data-ai="hosted">
        Lessons are processed by <b>{ai.service || "an AI service run by another company"}</b>, an AI service run by another company.
        What a learner types or says in a lesson, and the tutor&apos;s instructions for that lesson, are sent to it so it can
        write the tutor&apos;s reply. We do not send it the account email, payment details or the care contact. Its own terms
        govern how long it keeps what it is sent.
      </p>
    );
  }
  if (ai.tutor === "own") {
    return <p data-ai="own">Lessons are processed by AI models we host ourselves. What a learner types or says is not sent to another company to be answered.</p>;
  }
  return (
    <p data-ai="off">
      The tutor&apos;s AI is not switched on yet on this site, so lessons are not being processed by any AI model at the moment.
      When it is switched on, this paragraph will say where.
    </p>
  );
}
