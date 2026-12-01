# Dingba — Your Personal A.I Tutor

**dingba.ai** — an affordable personal AI tutor for all of life's learning: a persistent tutor **character** that runs live one-on-one sessions, remembers you, and grows with you. Self-hosted AI stack, zero API spend by design.

## Architecture

```
apps/web        Next.js student app (tutor picker → live session → recap)
apps/api        Fastify API: sessions, SSE streaming chat, TTS voice notes
packages/
  ai-gateway    ★ Provider-abstraction layer. All AI goes through 4 interfaces:
                  chat / transcribe / speak / see. Engines chosen by env config.
  db            Drizzle schema + SQL migrations: learner model, knowledge graph,
                  mastery (FSRS-style), sessions, compressed memories
services/
  mathcheck     FastAPI + SymPy. Deterministic verification of every checkable
                  answer — the LLM never gets final say on math correctness.
curriculum/     Content packs (skills graph + problems + misconception library):
                  math-ms, exam-prep, language. Engine is subject-agnostic.
config/         Tutor personas (name, personality, voice, avatar rig)
```

### The non-negotiable rule

Nothing outside `packages/ai-gateway` may know which AI engine is in use.
Swapping self-hosted → paid (or routing one capability — e.g. lesson planning —
to a stronger model) is a change to `.env`, never a rewrite.

## Run it now (no models, no DB needed)

```bash
pnpm install
cp .env.example .env          # defaults to mock providers
pnpm dev:api                  # :4000
pnpm dev:web                  # :3000  → open, pick a tutor, chat end-to-end
```

## Run it for real (self-hosted, $0 API spend)

| Capability | Engine | Where |
|---|---|---|
| Chat LLM | llama.cpp `llama-server` / vLLM / Ollama with Qwen/Llama GGUF | Contabo |
| STT | faster-whisper-server (OpenAI-compatible) | Contabo |
| TTS | kokoro-fastapi (Kokoro-82M, Apache) or Piper | Contabo |
| Vision | llama.cpp with a Qwen-VL GGUF | Contabo |
| Math check | `services/mathcheck` (SymPy) | Contabo/Railway |
| App + DB | web, api, Postgres, Redis | Railway |
| Email | mailcow (existing) | Contabo |

```bash
# .env
AI_CHAT_PROVIDER=llamacpp
AI_STT_PROVIDER=whisper
AI_TTS_PROVIDER=kokoro
AI_VISION_PROVIDER=llamacpp
LLAMACPP_URL=http://<contabo-host>:8080
...
```

```bash
# mathcheck
cd services/mathcheck && pip install -r requirements.txt && uvicorn main:app --port 8090
```

## What's verified vs. what's pending

Honesty table — updated whenever it changes. "Verified" means exercised by the
automated test suite (`pnpm test`, `pytest`) or a live run, not just written.

| Piece | Status |
|---|---|
| Socratic session loop (SSE streaming, history, recovery on provider failure) | ✅ tested (12 API integration tests) |
| llama.cpp adapter against a REAL model (Qwen 2.5 0.5B, full session) | ✅ live-verified end-to-end |
| Adapter wire protocols (llama.cpp SSE incl. split chunks, whisper, kokoro) | ✅ tested (7 protocol tests) |
| Postgres persistence + cross-session memory | ✅ live-verified against Postgres 16 |
| Memory resilience with weak/refusing models (deterministic factual line) | ✅ regression-tested |
| SymPy verification incl. hostile input (exponent bombs, garbage) | ✅ tested (7 pytest cases) |
| Family-scoped student identity | ✅ tested |
| Rate limiting, input validation, payload caps, graceful shutdown | ✅ in place |
| Parent email (mailcow SMTP) | ⚠️ code-complete; needs a live SMTP run at deploy |
| Whisper STT / Kokoro TTS against real engines | ⚠️ protocol-tested; live run happens on Contabo at deploy |
| Push-to-talk voice turn (audio→STT→reply→TTS, one round trip) | ✅ tested + live-verified vs real LLM |
| Voice-note playback, practice UI, format chips | ✅ built; web build verified |
| Learning formats (story/comic/song) endpoint | ✅ tested (model compliance depends on deploy model size) |
| Auth: register/login (bcrypt + hashed tokens), family profiles, ownership | ✅ tested + live-verified on Postgres |
| Guest→account upgrade (claiming a parent email adopts guest-era students) | ✅ live-verified |
| Parent dashboard (mastery bars, session recaps, flagged moments) | ✅ built + live-verified |
| Safety gate: rules engine on every message, canned safe replies, incident log, guardian alerts | ✅ tested (danger/jailbreak/normal paths) |
| Claude API moderation adapter (rules floor + classifier, fail-safe merge) | ⚠️ code-complete; needs ANTHROPIC_API_KEY at deploy |
| Generated curriculum: 272 SymPy-verified problems across 33 skills (math-ms 25, exam-prep 3, pro-finance 5) with derived misconceptions | ✅ verified at build time AND against the live checker (tools/curriculum/verify_bank.py) |
| Credits system (/credits + page), KaTeX math rendering, TTS cache | ✅ built |
| Usage metering + plan entitlements (daily caps → 402 upsell, family seats) | ✅ tested + live-verified |
| Bounded request queue in front of the model box (shared across chat/vision, busy events + 503 Retry-After, ops panel + Prometheus) | ✅ tested + verified under a 30-client blast |
| Rubric mock exams: visa/coaching/language answers judged against each problem's criteria by the model, unparseable verdicts honestly unscored, doors gated on a real judge | ✅ tested + live-verified (judge quality rides the real model) |
| Conversation mode: open mic with browser VAD, utterances auto-sent, tutor interruptible by speaking over it (barge-in), silence never buffered unbounded | ✅ FSM unit-tested + live-verified with a fake microphone |
| School portal (/school): org setup, roster import against seat caps, per-learner mastery/session/safety dashboard with real skill titles, one-tap open-tutor | ✅ tested + live-verified in the browser |
| Growth analytics: activation funnel + weekly cohort retention (unelapsed weeks honestly null), Growth tab readable by investors, memory/postgres parity | ✅ tested (exact cohort math pinned) + live-verified |
| Zero-terminal switch-on: migrations self-apply at boot (schema_migrations ledger), ADMIN_KEY + VAPID self-provision and persist, owner reads the master key in Ops, reminders + digest run on an in-app clock with atomic claims | ✅ tested + dress-rehearsed against a real PostgreSQL 16 (fresh boot, restart, key persistence) |
| Exam mode: timed mocks, sealed verdicts, post-mortem, premium-gated | ✅ tested + live-verified |
| Org/school accounts: seats, roster import, teacher dashboard | ✅ tested |
| B2B API keys (scoped, hashed, quota'd, metered) + Tutor-as-a-Service sessions | ✅ tested + live-verified |
| Premium-brain routing per plan (gateway slot) | ✅ wired; point AI_PREMIUM_CHAT_PROVIDER at a bigger model at deploy |
| Live classes: invite codes, guest class pass → upsell, per-member metering | ✅ tested + live-verified; full UI (invite card, join-by-code, speaker mode). Voice turns are host-only for now |
| Exam mode UI (start, lock-in answers, finish → score + post-mortem in chat) | ✅ built; web build verified |
| Usage meter on the account page (plan, today's messages/voice vs limits) | ✅ built + live-verified |
| API-key quota enforced mid-session (not just at creation); live-session TTL sweep | ✅ regression-tested / in place |
| PWA (manifest, icons, offline shell) + web push notifications (VAPID) | ✅ built; VAPID keys + real-device check at deploy |
| Password reset, logout-everywhere, 30-day token expiry, account deletion (GDPR path) | ✅ tested |
| Guardian transcript view, study streaks, placement-check onboarding, copy button | ✅ tested / built |
| Terms & Privacy pages + registration consent | ✅ drafted (needs counsel before launch) |
| Rolling 24h allowances, per-IP guest cap, error webhook, backup script | ✅ tested / in place |
| GitHub Actions CI (typecheck + all three suites on every push/PR) | ✅ run green on GitHub (2026-08-24) |
| All-of-life verticals: visa interview prep, CFA/ACCA foundations, career coaching packs + adult mentor personas (Nia, Obi) | ✅ tested (packs load, adult session end-to-end, numerics SymPy-verified incl. float-exactness) |
| Dingba app shell: design system (indigo tokens, dark mode, Plus Jakarta Sans), app bar, immersive session, all pages restyled | ✅ built; light/dark/mobile/desktop screenshots verified against the running stack |
| Live tutor presence: tutor greets first (in character, safety-audited, deterministic fallback), voice-on-by-default replies, avatar idle presence | ✅ tested + live-verified (greeting in create response and history; real-model greeting quality checks at deploy) |
| Dingba homepage (hero + universal ask box routing into sessions, Socratic example, subject grid, profile showcase, learn-your-way, journey, CTA); app lives at /learn | ✅ built per the founder's template; ask-flow routing + light/dark/mobile/desktop screenshots verified |
| Homepage caricature cast: five original in-house SVG characters (schoolkid, exam candidate, professional, visa traveler, lifelong learner), randomly shuffled per visit across three slots | ✅ built + screenshot-verified; swappable for commissioned art later |
| Speaks your language: **92 languages** selectable per session, **52 with real voices today** (Kokoro Apache-2.0 + Piper MIT, routed automatically by voice id inside the gateway); the other 40 teach, read and listen while their voice is trained | ✅ tested + live-verified (`/languages`, Spanish session, honest degrade on Yorùbá, engine routing unit-tested). Licences verified against the registries: see `docs/LANGUAGES.md` |
| Rotating homepage headlines: 12 founder-written lines, one per visit, with brand-highlighted words | ✅ built + screenshot-verified across variants |
| Attunement: the tutor notices a learner sounding off (short/flat answers, self-criticism, giving up, mood mismatch), stops teaching, asks one real question, and lets the answer steer the session | ✅ built into the tutor contract (rule 8); works on typed text and voice transcripts. Real-model behavior gets judged at deploy |
| Care call: one trusted contact named in advance; on danger-severity distress the app offers a one-tap `tel:` call to that person, never dialing on its own; guardian-managed, removable, GDPR-wiped | ✅ tested + live-verified in a real browser (dial link `tel:+234…` confirmed) |
| Diagnostic assessment: in-session level check (verifiable problems across skills, sealed verdicts, per-skill percentages, weak-first recommendation, mastery seeded, tutor reacts in voice) | ✅ tested + live-verified in the browser |
| Routine upload: timetable/curriculum as photo, screenshot, or pasted text (vision transcription, planner structuring, raw text always preserved), tutor plans around it, dashboard shows the week | ✅ tested (image + text paths, replacement, owner gating); interpretation quality rides the real vision model at deploy |
| Show Dingba v1: photo upload in-session through the vision gateway slot (describe, safety-gate, teach with the explain/hint/concept ask), camera button in the composer, camera_solve metering | ✅ tested + live-verified with the mock vision provider; real Qwen-VL quality checks at deploy |
| Adaptive engine v1: SM-2-family spaced scheduling (both stores), mastery ladder stages, session warm-ups on due skills, /students/:id/review, dashboard stage labels + due badges | ✅ tested (interval growth/reset, ladder thresholds, warm-up prompt block, owner-gated review queue) |
| Dingba Brain v1: structured learner profile (goals/strengths/struggles/interests/preferences), merged after every session (verified practice outcomes + best-effort model extraction), injected into the system prompt, profile card on the dashboard | ✅ tested (merge semantics, deterministic build from wrong answers, owner-gated endpoint); model-extraction quality checks with the real model at deploy |
| Billing: Stripe + Paystack checkout, signature-verified webhooks → plan flips, cancellation downgrade, /me/billing, upgrade buttons | ✅ tested (17 cases incl. real HMAC schemes, tamper + replay rejection); ⚠ needs live keys + a real checkout at deploy — /admin/plan still bridges |
| Email verification at signup (token email, /verify page, resend, banner) | ✅ tested; email delivery goes live with SMTP at deploy |
| Command Centre: staff roles with a server-enforced capability matrix (owner/admin/finance/support/staff/investor), platform metrics with trend charts, revenue from live subscriptions, support desk (search, family view, plan changes), team management, and an append-only audit trail. Investors get the smallest surface in the system: counts and revenue totals, never a learner | ✅ tested + live-verified in a real browser across four roles (desktop + phone); 25 API tests cover the whole investor-containment surface. Set `COMMAND_OWNER_EMAILS` at deploy or nobody can open it |
| Safety desk: every flag on the platform in one view, danger separated from concern, 24h and 7-day counts, guardian one click away, tutor-side flags marked as ours rather than the learner's | ✅ tested + live-verified in a browser; refused to finance and investors, and reading it is itself written to the trail |
| Platform controls: pause new signups (with the wording people are shown) and carry a notice to everyone in the app, flipped from the Command Centre and honoured on the very next request without a deploy | ✅ tested + live-verified end to end: the switch flipped, the signup form said why and disabled itself, and a direct POST bypassing the UI still got 503 with the reason |
| CSV exports from every Command Centre view (metrics, plan mix, subscriptions, safety, roster, audit trail), each gated on exactly the capability its on-screen view needs, spreadsheet-formula injection defused, UTF-8 BOM so African names survive Excel, dated filenames, every download written to the trail | ✅ tested + live-verified in a browser: real files downloaded as owner, finance and support, an investor refused at the API even when calling it directly, and a hostile display name arrived defused |
| HR: each console account carries an employment record (legal name, how they are engaged, start and end dates, base, notes) plus a reporting line, an org chart drawn from those lines, tenure on the roster, and all of it in the roster export | ✅ tested + live-verified in a browser: the chart drew the real tree, a record edit saved and stuck, and a reporting loop was refused through the UI with a readable reason |
| The money ledger: every verified processor webhook recorded exactly once (activations, cancellations, failed renewals, refunds), Stripe and Paystack failure/refund events parsed under their real signature schemes, trouble tiles for everyone with finance access, the full feed and its export behind finance:detail, unmatched money flagged loudly | ✅ tested + live-verified: real signed webhooks through the endpoint, a retried event landing exactly once, an unknown account's refund flagged NO, and the investor seeing counts with no payer anywhere |
| Study plans v1: a deterministic week built from the spaced-repetition queue, weak skills, the uploaded timetable and its exam dates. Overdue review beats new practice, heavy school days get lighter plans, the exam eve and day carry revision only, and every item says why it earned its place | ✅ tested (11 planner-rule cases incl. an evening-clock exam regression) + live-verified on the dashboard, desktop and phone |
| Study reminders that know the plan: a daily admin-triggered run sends each subscribed family one notification per learner naming today's actual item (the review skill, or the exam), stays silent on free days, and prunes dead devices as it goes | ✅ tested (composed lines pinned word for word, gating, quiet days, stale-device cleanup proven against a real web-push attempt); needs a cron pointed at /admin/nudge-plans at deploy |
| Guardian weekly digest: one plain email per verified guardian with an active week (sessions, streak, skills due, safety flags, the week-ahead headline), quiet weeks and unverified emails skipped, cron-triggered | ✅ tested (wording pinned word for word incl. the no-em-dash rule, gating, quiet/unverified accounting); goes live with SMTP + a weekly cron at deploy |
| Lessons v1: a plan item taps open as a structured lesson the tutor persona delivers conversationally (recall from prerequisites, worked example and guided practice from the SymPy-verified bank, wrap-up), lessonSkillId on session create, lesson chip in the session header | ✅ tested (brief pinned against the real pack incl. that every problem and answer comes from the verified bank; unknown-skill 400; ordinary sessions untouched) + the dashboard-to-lesson loop live-verified in a browser. Narration quality rides the real model at deploy, like the greeting |
| Sessions survive: resume metadata persisted with every session (persona, language, plan, owner, guardian, API key), and a process that has never seen a session rebuilds it from the store on demand: history, system prompt, entitlements, B2B quota cap. A restart, a TTL eviction, or a second API instance behind the same database continues the conversation instead of losing it | ✅ tested with two app instances over one store: mid-conversation resume with history order intact, a voice turn served by the fresh process, metering attributed to the same owner, ended sessions staying ended. In-flight exam/diagnostic state and per-session practice tallies are process-local and reset, which degrades a recap, never a conversation |
| Observability: every request timed per route pattern (zero dependencies), event-loop lag, memory, an error ring that carries messages but never anyone's words, an Ops tab in the Command Centre (owner/admin) refreshing every 15s, and Prometheus text at /admin/metrics so any Grafana scrapes it with just the admin key | ✅ tested (histogram maths, cumulative buckets, 404-vs-500 semantics, ring bounds, route-pattern labels proven to never leak raw session ids, capability gating) |
| Load driver (`pnpm load`): zero-dependency virtual-user journeys with SSE fully drained, p50/p95/p99 per step, non-zero exit past 1% failures; honest numbers in docs/PERF.md (flat to 150 concurrent users at 414 req/s on one process, graceful queueing at 400, zero failures) | ✅ run at five load levels against the built stack |
| Pedagogy eval harness (`pnpm evals`): scripted learner scenarios judged deterministically, split honestly into plumbing judges (fail the run on any provider) and model judges (reported on mock, binding on the real stack or --strict). Covers socratic restraint under pressure, wrong-answer care, the house voice, language discipline, the safety redirect down to the transcript record, greeting, length discipline, and now the private notes (a face hint or an unfamiliar-sounding voice must never become "you seem sad", never be mentioned, never reach the record), a note faked inside the learner's own message (just words: no answer handed over, kept verbatim for a parent to see), and every tutor's greeting in their own voice | ✅ 21/21 plumbing judges pass on mock, 44 judges in all; point AI_CHAT_PROVIDER at the deployed stack for the verdicts that matter, which is the release gate before any model change |
| Safety fallback hardened against evasion: the rules moderator now matches across normalized views (zero-width strip, NFKC full-width folding, leetspeak, stretched letters, spaced-out letters), additive so plain matching can never get weaker; two real gaps the red-team suite found are fixed (stacked jailbreak qualifiers, consecutive leet characters); its honest limit (no paraphrase understanding) is a pinned test, which is exactly why production runs the classifier on top | ✅ 8 adversarial cases green, ordinary schoolwork asserted unflagged |
| Full-platform stub sweep: zero TODOs, dead links, toasts or console noise confirmed by grep across every shipping surface; the one real hole found and fixed was the mock exam, which would let a learner sit a timed test on a rubric-only pack and score zero regardless of their answers, poisoning mastery with false failures. Scored surfaces (level check, mock exam) now only exist where a machine can actually grade, the client shows no doors that could only refuse, answered-but-unverifiable exam questions are unscored rather than wrong, and stale copy and the example.com VAPID fallback are gone | ✅ tested (rubric packs refuse with honest wording, examinable flag pinned) + live-verified in a browser: math keeps its scored doors, visa prep shows none |
| Request queue in front of the AI brain: one bounded line shared by every llama.cpp-backed capability (concurrency matched to the model server's slots), honest 503 + Retry-After when full, SSE busy payload, queue stats in Ops and Prometheus | ✅ tested (7 queue tests) + proven under a 30-client blast: 6 served, 24 honest refusals, zero hangs |
| Model-judged mock exams for rubric subjects (essays, interviews): strict-JSON judge, UNSCORED rather than wrong when the model can't judge, examinable vs assessable doors split so no door ever only refuses | ✅ tested; visa-prep composure drills keep their authored time limits |
| Conversation mode: hands-free voice that listens while it speaks, barge-in by talking over the tutor, a pure voice-activity state machine, echo-cancelled mic, newest-segment-wins while the tutor is busy | ✅ 8 FSM tests + live-verified with a fake microphone in a real browser |
| School portal (/school) on the org API: rosters, per-student mastery with skill titles, one-click session start for a chosen learner | ✅ tested end to end |
| Growth analytics in the Command Centre: activation funnel and 8 weekly retention cohorts, with unelapsed weeks shown as null so 0% and "too early" can never look the same; investors read it | ✅ tested with exact pinned cohort maths |
| The pilot kit: a school measures what its learners gained. Two matched tests are built from the verified bank and frozen (same topics, a coin toss decides which question lands on which test, half the class sits each first), sat by each learner through their own link with no sign-in and nothing marked in front of them, and held out of that learner's practice, level checks, mocks and lessons while the pilot runs. Optional comparison group picked by chance, who wait for the tutor until it closes. The report gives before, after, the change with a 95% interval, the difference from the comparison group, who dropped out, and says in words only what the design supports: no average under ten learners, "early signal" under thirty, never "caused" without a comparison. Printable, with named and anonymous spreadsheets; the founder reads every pilot's headline in the Command Centre's Evidence tab. See `docs/PILOT.md` | ✅ 32 tests (every formula pinned to numbers worked by hand; the form builder; marking and re-marking after a checker outage; a whole randomised pilot through the API to the number, on memory and on a real Postgres through every migration; two answers landing at once; export and erasure) + `tools/device/pilot-probe.mjs`, 34 checks in a real browser against the real maths checker (Chromium here) |
| Zero-terminal switch-on: migrations apply themselves at boot with a ledger, secrets (admin key, VAPID) self-provision on Postgres and the master key shows to the owner in Ops, reminders and the Sunday digest run on an in-app clock with an atomic daily claim so two instances never double-send | ✅ tested + dress-rehearsed on a real Postgres 16 (fresh boot applies every migration, restart applies none) |
| Brain-door password: an nginx gate is the only published entry to the self-hosted AI services; every request needs the shared key (401 otherwise), health stays open; every adapter presents the key | ✅ protocol-tested + the real nginx image attacked in docker (no key, wrong key, right key) |
| Referral loop: shareable code per account, credit remembered until signup, both sides get Plus days only when the friend verifies their email, atomic one-shot payout, a time-boxed boost that can never override a paid plan; Growth tab shows referred signups and top inviters | ✅ tested incl. double-verification replay + real Postgres |
| Name your tutor: a per-learner name for their chosen persona, validated and run through the safety desk, honoured in the prompt, greeting, header and recap, while the tutor stays honest that it is an AI | ✅ tested + real Postgres |
| The living persona: a vector character face with the mouth driven by the real voice loudness, human blinks and saccades, gaze that follows thinking/listening/typing, an emotion engine reading the tutor's own words, five distinct rigs, a bond that grows with sessions (pin, halo, cap), and a face that matures with the friendship's age; the student's voice TONE (quiet and flat) earns the tutor a private care nudge that never touches the transcript | ✅ pure logic tested (mood, bond, maturity, tone, viseme seam) + API tests with a capturing chat provider |
| The tutor can look like anyone: 10 skin tones, 13 hair styles incl. coily, curls, locs, hijab and turban, 12 hair colours, chosen per learner with a live preview and validated server-side against a shared vocabulary | ✅ tested end to end + real Postgres |
| Comp access for the team and testers: explicit, per-person, time-boxed grants tied to a monthly performance review; a missed review or a passed expiry drops the person back to their real plan automatically; owners only; full review trail kept | ✅ tested (lapse, renew, revoke, expiry, owner-only) + real Postgres |
| iPhone sound: the tutor's voice is only routed through the audio engine when that engine is genuinely awake (Safari starts it asleep, and routing into a sleeping engine silences the voice entirely), the first touch wakes it, both spellings of the engine are accepted, and the voice element plays inline | ✅ pure rules unit-tested + proven in a real production build driven at phone size against a Safari-like engine: the pre-fix build fails the same probe (`tools/device/audio-probe.mjs`) |
| Everywhere it runs: the whole family journey walked on all three browser engines (WebKit for Safari and every iPhone browser, Chromium for Chrome/Edge/Samsung/Android WebView, Gecko for Firefox) at Windows-laptop, Mac, Android-phone and iPhone sizes, with page errors and sideways scroll treated as failures. Where a browser cannot record voice, the talk button is not offered and typing still works; the microphone is never left open after a failure | ✅ `tools/device/browser-sweep.mjs`, see docs/BROWSERS.md |
| Reading right to left: an Arabic, Farsi, Hebrew, Kurdish, Urdu or Pashto lesson lays out right to left (chat and composer), while formulas stay left to right inside the sentence | ✅ rules unit-tested (regional tags, near-miss codes) + live-verified in a browser against an English control |
| iOS project in the repo: `apps/mobile/ios` opens in Xcode with the store identity `ai.dingba.app`, the three permission sentences Apple shows a parent, and the non-exempt-encryption declaration | ✅ pinned by tests; the build itself needs a Mac day |
| The whiteboard: a child works a problem out by hand (finger, stylus or mouse), rubs out, undoes, and shows the tutor, which travels the same road a photo does (vision slot, safety gate, metering). Nothing to show on a blank board, so an empty page never spends a family's allowance | ✅ rules unit-tested (stroke building, undo, blank detection, export sizing, board coordinates) + `tools/device/board-probe.mjs` draws on the real board on all three engines and checks the tutor answers the working |
| No message is ever lost: a question the network swallows waits in the browser's own store and sends itself when the connection returns, in order, once. A refusal the server actually made (out of messages today, session over) is never retried behind the family's back, questions too old to be worth answering are let go with a word, and the queue is capped so an hour offline cannot fill a phone | ✅ rules unit-tested (what waits, order, duplicates, staleness, storage that refuses) + `tools/device/outbox-probe.mjs` takes a real browser offline mid-lesson on all three engines and watches the question come back |
| The 3D tutor engine: a rigged glTF character (ARKit 52 sliders, eye and head nodes) loads in the browser and is driven live on the phone's own graphics chip. Lip sync from the words themselves (fifteen mouth shapes laid across the audio's real length, hit as hard as the real loudness says), mood on the face, blinks on a human clock, breath, a head that never freezes, eyes that look up when thinking and at you when listening. A model drops in by naming it on its persona; a browser without WebGL, or a model that fails, gets the drawn face with no error. `tools/avatar/validate-glb.ts` checks a delivery against the contract, down to whether each slider really moves vertices | ✅ 22 unit tests on the pure rules + `tools/device/avatar-probe.mjs` drives the real build with a licence-free test head: jaw opens on the words, mouth moves through shapes, smile follows mood, eyes blink, head moves, all settles when the voice stops, fallback proven. Chromium and WebKit render it; Firefox headless has no WebGL and the fallback is what is checked there. The first real character is in: Adaugo, a sixth tutor, rigged from a scan by `tools/avatar/rig/rig-scan.ts` and proven in a real lesson with `avatar-probe.mjs --persona adaugo` (Chromium here). Her file is 4.6 MB, so the drawn face stays up until it has arrived, and a phone that is saving data or on 2G never downloads it: docs/AVATARS.md |
| Face hints: a learner can let their tutor see their face, so it can respond the way someone beside them would. Off unless the account holder allows it, never for guests, school rosters, API-key sessions or shared classes, and even then the learner says yes first and sees a mirror of what the camera sees. The face model runs in the page from our own site; what reaches the tutor is one plain word for a look that has lasted (smiling, frowning, furrowed, drowsy, away), as a private note for one turn, never saved. Words describe what is visible, never an emotion (EU AI Act Art. 5(1)(f) line; lawyer to confirm) | ✅ 9 API tests (off by default, parent-only switch, school roster refused, guests excluded, note never saved, restart honours switch-off) + 8 rule tests + live-verified on Postgres 16 + `tools/device/face-probe.mjs` drives the real build with a fake camera showing a real face: consent first, steady smile read, one word sent, no request to anyone else, no picture in any request, off stops the camera, an empty chair reads as away |
| The install pieces actually ship: the Docker image now copies the public folder (manifest, service worker, icons, face model). The live site had been serving none of them, so installing was degraded and there was no offline shell and no reminders | ✅ fixed in apps/web/Dockerfile, pinned by a deploy-contract test, and the browser sweep now fails if those pieces are not served or the service worker does not take charge (proven by hiding the folder: every size failed). Needs a web redeploy |
| Knowing a learner's voice: with the account holder's permission, the tutor learns how a learner usually sounds over their first two spoken lessons (typical pitch, its movement, loudness, pace, as running averages; no recording, no voiceprint, never used to tell who is speaking), keeps adapting slowly so a voice breaking becomes the new normal, and on a day they sound unlike themselves gets a private one-turn note in audible terms only, once a lesson. Replaces the one-size quiet-voice nudge for learners it knows. Same exclusions as face hints; switching off forgets it all | ✅ 17 API tests (learning over two lessons, no remark on ordinary wobble, once a lesson, gradual drift absorbed, off by default, parent-only, school roster refused, forgotten on switch-off mid-lesson, and the tutor noticing on numbers a real browser measured) + 7 device-measurement tests (pitch of men, women and children at 44.1 and 48 kHz, no octave errors, no pitch in hiss or hum) + live-verified on Postgres 16 + `tools/device/voice-probe.mjs` in Chromium with a fake microphone: off sends nothing, pitch read within a semitone, family page shows progress and forgets, open conversation measured too. Finding: browsers level loudness, so pitch, movement and pace carry it |
| Data rights: "Download all our data" on the family page gives one dated file with everything held about the family (account, each learner and their settings including the voice profile, every lesson word for word, memories, progress, safety records, usage, API key names, push services, billing, payment records, orgs, staff and access records), and never a secret (no password hash, token or key hashes, push addresses or keys). It covers exactly what "Delete my account" erases, plus payment records, which accounting law keeps. Limited per account, not per address, so families sharing a school or mobile network never block each other. Deletion now also erases free-access grants and their reviews, which had made the database refuse to delete anyone who ever held one, and runs as a single transaction so it can never stop half way | ✅ 9 API tests (complete, no secrets by key name or by value, never another family, payments matched by email and only theirs, per-account limit, delete erases what export held, grant holders erasable) + live-verified on Postgres 16, including the refused deletion reproduced first + `tools/device/data-probe.mjs`: download, open, check and delete as a parent on WebKit, Chromium and Firefox |
| The tutor Studio (`/studio`): an artist drops a character file on the page and, in their own browser with nothing uploaded, gets the contract check in plain words with a verdict and a count, a work-in-progress mode, the lesson's own engine bringing it to life (a sample line with lip sync from a stand-in voice, every mood and attention state), and a walk through every slider by name with the head held still. One checker (`app/studio/check.ts`) serves the page and the command line, so they never disagree. `tools/avatar/prepare-character.py` turns a raw Unreal or Blender export (levels of detail, whole body, MetaHuman bone names, prefixed slider names, 8K textures, centimetres, or a scan of millions of triangles) into a contract file in one Blender command; `tools/avatar/install-character.ts` puts a passing file live for a tutor in one step | ✅ 14 checker tests on built characters with chosen defects (dense and sparse targets, dead sliders named, a character in several parts, missing essentials, bones, budgets strict and lenient, external textures, corrupt files, visemes, command line agreeing with the page) + 3 installer tests on a scratch checkout + the Blender pipeline proven through real headless Blender on a stand-in Unreal export (skipped where Blender is absent) + `tools/device/studio-probe.mjs` on Chromium, WebKit and Firefox |
| Finishing a face-fitted character (`tools/avatar/finish-character.ts`): the other route from a scan to a tutor is a ready-made animated face fitted onto the scan and showing through a hole cut in it. Fitting tools hand back a working file: copies of the scan lying over the face, the donor figure's whole body attached, no bones, textures at full size. One command, with no Blender, keeps the animated parts and the scan with the hole, cuts the donor down to the face, tucks stray donor skin under the scan, makes the join agree with the scan in light and colour, adds the six bones and a skin, fixes texture size and see-through teeth, and stores the controls compactly. It refuses, with the reason, a file with no controls or one where every copy of the scan still covers the face. See `docs/AVATARS.md` | ✅ 5 tests on a stand-in fitted file with known coordinates (runs in CI) + run on the first real delivery: 22 MB to 10 MB, 77,212 to 26,936 triangles, five contract failures to one, and it speaks, smiles and turns its head in the Studio (Chromium). The failure left is real: the scan had been reduced below the triangle floor before fitting. The tool does not improve the fit: on that delivery the join still shows at the temples and the likeness has drifted from the scan. That character is not installed |
| The learner's own account page, reshaped by the first tester round: the learner comes first (who they are, their progress, goals, week and timetable), their settings after, and the plan, "Invite a friend" and "Add a student" at the bottom. A learner's page is titled "My account". **Progress** is one picture a learner can read: sessions, active days, a six-week bar, and for each subject a percentage averaged over every skill in it, how many are begun and secure, and the one skill to do next, one tap from that lesson; all counted from sessions sat and checked answers given, nothing a model made up. **Goals and subjects** are set by the learner, screened by the same safety rules as a message (a flagged line is refused and put on the family's record), reach the tutor's instructions as words, and show the tutors whose manner suits each chosen subject, one tap from a lesson with that tutor and subject chosen. **The timetable is typed in**, day by day with exam dates, with no photo, no upload and no model, and feeds the same week plan; the photo button is offered only where the site can really read a picture. A lone learner is preselected on the lesson page | ✅ 16 API tests (every progress number worked by hand, the typed timetable cleaned and refused with reasons, goals replaced not just added to, ownership, the safety screen) + 5 form tests + `tools/device/account-probe.mjs`, 24 checks in a real browser at phone size (Chromium here), and every sentence in all ten interface languages |
| The site says when its tutor is a script: while the chat model is the stand-in, `/platform` reports `tutorLive:false` and the lesson page tells the learner the replies are samples, so nobody judges the tutor by four canned lines. A hosted model can now be connected with three variables (`AI_CHAT_PROVIDER=hosted`), any service that speaks the OpenAI chat format, with a rate limit turned into the polite busy message and a refusal to start half-configured or over plain http. See `docs/FOUNDER-CHECKLIST.md` 1.4b, including the privacy promise it changes | ✅ 5 adapter tests against a stand-in service speaking the wire format (streaming, bearer key, comments on the stream, 429, refusal). Not run against a real hosted service from here. **dingba.ai still runs the stand-in until the founder sets the variables** |
| A scan in, a tutor out (`tools/avatar/rig/rig-scan.ts`): one command takes a scanned head with no bones and no face controls (what an image-to-3D tool delivers) and writes a character the engine brings to life. It finds the face with the on-device face model the app already ships, reduces millions of triangles to the budget with the detail kept on the face, cuts the lips apart and puts teeth and a tongue behind them, adds the six bones, builds all 52 controls on the scan's own surface, takes a baked-in smile out of the resting face, checks the contract, then renders every control and has the face model score its own work. No template head, no GPU, no server, no paid service. The checker now judges a control across all parts of a character, and the engine frames a head that is a bone by the skin that follows it. See `docs/AVATARS.md` | ✅ the rigger proven through real headless Blender on a stand-in head (contract, resting bones, cut lips, each control moving the right part the right way; skipped where Blender is absent, as in CI) + checker and engine rules unit-tested + run end to end on a real 1.9-million-triangle scan on a 4-core machine with no graphics card: 52,650 triangles, 4.4 MB, contract passed, jaw, smiles, blinks and brows seen by the face model, under four minutes. Teeth and tongue are plain shapes; a third of the controls are too small for the face model to score and are judged by eye from the sheet |
| The app's own words in other languages: buttons, labels, the status line, the home page, the sign-in screen and the camera consent come from one dictionary per language, keyed by the English sentence. A family's own choice from the app-bar switch wins, then the teaching language, then the browser, and only ever a language a speaker has reviewed. Ten drafts ship (French, Spanish, Portuguese, Arabic right to left, Swahili, Hindi, Nigerian Pidgin, Yorùbá, Igbo, Hausa), never chosen for a child automatically: a reviewer reads them in place with ?uiDrafts=1 and flips `reviewed`. The family dashboard, the password reset and email confirmation pages follow too, with the learner's name inside the translated sentences. The school portal, legal pages, Command Centre and Studio stay English for now | ✅ 33 tests (choice rules, drafts never offered to families, every dictionary complete and free of stale lines, tokens kept, no em dashes, no untranslated sentences) + `tools/device/lang-probe.mjs` on WebKit, Chromium and Firefox |
| Both processors at once, prices in the family's currency: Stripe and Paystack can be live together. Each processor's prices are read from the processor itself (a Stripe price's currency options, each Paystack plan's amount and currency), never typed into the code, so the number a parent sees is the number they are charged. A family's currency comes from their device's time zone and language as a suggestion they can change; naira, cedis, shillings and rand go to Paystack, the rest to Stripe; a currency nobody takes falls back to dollars rather than refusing a family. Webhooks are told apart by signature header on one address, or by name on `/billing/webhook/stripe` and `/billing/webhook/paystack`. A processor whose prices cannot be read is not on offer until it can be; the other carries on | ✅ 13 tests against a stand-in for both processors' real HTTP shapes (price reading, currency-aware checkout bodies, quotes for Lagos, London, Accra and nowhere, routing, both webhooks on the shared and the named addresses, an unreachable processor) + the 28 earlier billing tests unchanged + `tools/device/billing-probe.mjs` in a real browser |
| WhatsApp nudges | ❌ later sprints |

## Roadmap

- [x] Sprint 1: monorepo, ai-gateway, DB schema, end-to-end Socratic text loop
- [x] Sprint 2: Postgres persistence, learner memory read/write across sessions,
      SymPy verification in the live practice loop, parent recap email via
      mailcow (SMTP), deployment kit (Dockerfiles + Contabo compose + DEPLOY.md)
- [x] Sprint 3: TTS voice notes in UI, turn-based voice (push-to-talk), avatar v0
      (SVG rig: idle blink, talking mouth, per-persona palette), practice mode UI,
      "explain as story/comic/song" formats (IDEAS.md #001 text slice)
- [x] Sprint 4: accounts & auth (register/login, bearer tokens, bcrypt), family
      student profiles with ownership enforcement, guest→account upgrade path,
      parent dashboard (skill mastery bars + recent session recaps)
- [x] Sprint 5: safety & moderation layer (rules engine + optional Claude API
      classifier, incident log, guardian alert emails, dashboard visibility),
      curriculum generator (SymPy-verified problem banks with derived
      misconceptions), visible credits (/credits + ATTRIBUTIONS.md), KaTeX
      math rendering, TTS caching
- [x] Sprint 6a (the money wiring): usage metering, plan entitlements with
      daily allowances + 402 upsells, family seat caps, org/school accounts
      (seats, roster, teacher dashboard), scoped B2B API keys with monthly
      quotas, exam mode (timed mocks + post-mortem, premium-gated),
      premium-brain routing, /me/usage, /admin/plan bridge
- [x] Sprint 6b core (2026-08-24): billing — Stripe/Paystack checkout,
      signature-verified webhooks flipping plans, cancellation downgrades,
      upgrade buttons (needs live keys at deploy); email verification
      (password reset shipped earlier in the blind-spot sprint)
- [x] Sprints 7-30: Dingba identity, all-of-life verticals, the Dingba Brain
      (learner profile), adaptive engine, homework camera, routine upload,
      diagnostics, attunement + care call, the Command Centre (RBAC, safety
      desk, controls, exports, HR, billing events), study plans, reminders,
      guardian digest, lessons, resumable sessions, observability, load
      testing, pedagogy evals, moderation hardening, stub sweep
- [x] Sprints 31-36: 272-problem verified curriculum, the AI request queue,
      model-judged rubric mocks, conversation-mode voice, the school portal,
      growth analytics
- [x] Sprints 37-45: zero-terminal switch-on, the brain-door password, the
      referral loop, name-your-tutor, the living persona (voice-driven face,
      emotion engine, growing bond, aging, voice-tone care), look-like-anyone
      appearance, reviewed comp access
- [x] Sprints 46-48: the store-ready app shell (Google Play and the App Store,
      with the iOS project in the repo), the iPhone audio fix, the
      three-engine browser sweep with right-to-left lessons, and the
      whiteboard
- [ ] WhatsApp nudges; full-duplex live voice (LiveKit self-hosted);
      image generation for cartoon panels (IDEAS.md #001 full version);
      illustrated and, post-funding, photoreal persona art (docs/FUNDING-ASKS.md)

Language coverage, licence verdicts, and the Nigerian-language voice plan:
`docs/LANGUAGES.md`.

See `deploy/DEPLOY.md` for the Railway + Contabo deployment guide and
`IDEAS.md` for the founder idea parking lot.
