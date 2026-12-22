# Founder checklist: every variable, every pending action

Written 2026-08-24. This is the complete list of what only you can do. The
code side is done and pushed; everything below needs your accounts, your
servers, your money, or your judgment.

Order matters: Part 1 makes the deploy real, Part 2 makes it good, Part 3 is
before real children use it, Part 4 is the horizon.

---

## Part 1: make the deploy real (an evening's work)

### 1.0 Migrations — AUTOMATIC since 2026-09-08

The api applies `packages/db/migrations/` ITSELF at boot (a
`schema_migrations` ledger tracks what ran; a failed migration fails the
boot loudly so a healthcheck keeps the previous deploy serving). Nothing to
run by hand; set `AUTO_MIGRATE=off` only if you ever want the old manual
way. The files, in order, 0000 through 0014 (fifteen):
The last five build the Command Centre and the scaling layer:
`0010_command_centre.sql` (staff and the audit trail),
`0011_platform_settings.sql` (the switches on the Controls tab),
`0012_staff_hr.sql` (employment records and reporting lines),
`0013_billing_events.sql` (the money ledger behind the Money tab),
`0014_session_resume.sql` (sessions survive restarts and scale across
instances; with more than one api instance, keep sticky sessions on for the
smoothest turns, though any instance can now serve any session).

### 1.1 Postgres on Railway — nothing persists without this

Right now every redeploy wipes accounts, learner profiles, mastery
schedules, routines and care contacts. This is the single highest-value hour
you can spend.

1. Railway project → **New** → **Database** → **PostgreSQL**.
2. Copy the connection string it gives you.
3. On the **api** service → Variables → `DATABASE_URL=<that string>`.
4. Deploy the api. It applies all 15 migrations itself on boot (see 1.0);
   the manual `psql` loop remains possible but is no longer needed.
5. Confirm: `https://<api-domain>/health` should now say `"store":"postgres"`
   instead of `"memory"`.

### 1.2 The variables, api service

Copy-paste block. Values you must fill are marked `<>`.

```bash
# --- Core ---
DATABASE_URL=<from Railway Postgres>
WEB_ORIGIN=https://<your web domain>
PORT=4000

# --- The AI stack on Contabo (see 1.4) ---
AI_CHAT_PROVIDER=llamacpp
AI_STT_PROVIDER=whisper
AI_TTS_PROVIDER=kokoro
AI_VISION_PROVIDER=llamacpp
LLAMACPP_URL=http://<contabo-ip>:8080
WHISPER_URL=http://<contabo-ip>:8081
TTS_URL=http://<contabo-ip>:8082
PIPER_TTS_URL=http://<contabo-ip>:8083   # unlocks 43 more speaking languages
MATHCHECK_URL=http://<contabo-ip>:8090
# The brain-door password. Make one (`openssl rand -hex 24`), put the SAME
# value here and in deploy/.env on the model box; the gate container in
# front of the AI services rejects every request without it (401).
BRAIN_KEY=<same value as deploy/.env on the model box>

# The line in front of the model box (optional; these are the defaults).
# Match AI_MAX_CONCURRENT to llama.cpp's parallel slots (-np).
AI_MAX_CONCURRENT=4
AI_QUEUE_DEPTH=32
AI_QUEUE_TIMEOUT_MS=30000

# --- Email, your existing mailcow ---
SMTP_HOST=<mail.yourdomain>
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=tutor@dingba.ai
SMTP_PASS=<mailbox password>
SMTP_FROM="Dingba" <tutor@dingba.ai>

# --- Safety classifier (the one sanctioned paid API) ---
AI_MODERATION_PROVIDER=anthropic
ANTHROPIC_API_KEY=<your key>

# --- Push notifications: OPTIONAL since 2026-09-08 ---
# On postgres the api generates and persists its own VAPID pair at boot.
# Set these only to rotate keys or bring your own.
# VAPID_PUBLIC_KEY=<npx web-push generate-vapid-keys>
# VAPID_PRIVATE_KEY=<generated>
VAPID_SUBJECT=mailto:you@dingba.ai

# --- Command Centre (the backend of everything) ---
# Your email, and any co-founder who should have full control. Comma separated.
# Nobody can open the console until at least one address is here; every other
# person (finance, support, staff, investors) is added from inside it.
COMMAND_OWNER_EMAILS=dingbapeter@gmail.com
# Monthly price per paid plan, for the finance view. Blank means the console
# shows subscriber counts and says the prices are unset, rather than a made-up
# revenue number in front of an investor.
PRICE_PLUS_MONTHLY=<e.g. 9>
PRICE_PREMIUM_MONTHLY=<e.g. 19>
PRICE_CURRENCY=USD

# --- Ops ---
# ADMIN_KEY is OPTIONAL since 2026-09-08: on postgres the api generates one
# at boot, persists it, and shows it to the OWNER in Command Centre -> Ops
# ("Your master key"). Set it only to choose/rotate your own.
# ADMIN_KEY=<long random string, for /admin endpoints>
# Study reminders and the weekly guardian digest are AUTOMATIC since
# 2026-09-08: the api is its own alarm clock (reminders daily at
# NUDGE_HOUR_UTC, default 7; digest Sundays at DIGEST_HOUR_UTC, default 18),
# with an atomic daily claim so multiple instances never double-send.
# The /admin/nudge-plans and /admin/weekly-digest endpoints remain for
# manual runs with the master key. AUTO_JOBS=off disables the clock.
ERROR_WEBHOOK_URL=<optional: Slack/Discord webhook for 5xx alerts>
```

Optional tuning, defaults are sensible: `RATE_LIMIT_MAX=120`,
`AUTH_RATE_LIMIT=10`, `GUEST_IP_CAP=8`.

### 1.3 The variables, web service

```bash
NEXT_PUBLIC_API_URL=https://<your api domain>
PORT=3000
```

**This one bites people:** Next.js bakes `NEXT_PUBLIC_API_URL` in at BUILD
time. Set it before the web service builds, and redeploy web after any change.

### 1.4 Contabo: the AI stack

```bash
git clone https://github.com/dingbapeter/ai-tutor && cd ai-tutor
mkdir -p deploy/models

# The brain. 7B minimum: the 0.5B we tested with was a protocol test only,
# pedagogy quality needs the bigger model.
curl -L -o deploy/models/chat.gguf \
  https://huggingface.co/Qwen/Qwen2.5-7B-Instruct-GGUF/resolve/main/qwen2.5-7b-instruct-q4_k_m.gguf

docker compose -f deploy/docker-compose.contabo.yml up -d
curl localhost:8080/health && curl localhost:8081/health && curl localhost:8090/health
```

Then **firewall ports 8080-8090 to Railway's egress only**. These services
have no auth of their own; open to the internet means anyone can use your GPU.

Add Piper as a second TTS container on 8083 to turn on Swahili, Arabic,
Urdu, Telugu, Vietnamese and 38 more. Voices route automatically by id.

### 1.4b The quick way to switch the tutor on: a hosted model

Until one of 1.4 or this is done, every tutor on dingba.ai answers from a
four-line stand-in script. Testers notice within three messages ("the AI
teachers keep giving repetitive, programmed responses", first tester
round, December 2026). The lesson page now says so plainly while it is
true, and stops saying it the moment a real model is connected.

If the model box in 1.4 is not ready, the tutor can run on a model that
someone else hosts. Any service that speaks the OpenAI chat format works,
and several offer a free allowance that is enough for a round of testers.
Four variables on the api service, then redeploy:

```bash
AI_CHAT_PROVIDER=hosted
AI_CHAT_URL=https://<the service's API address, ending in /v1 or similar>
AI_CHAT_MODEL=<the model's name on that service>
AI_CHAT_KEY=<your key from that service>
AI_CHAT_SERVICE_NAME=<the service's name, as families should read it on the privacy page>
# Optional: let the same service read timetable and homework photos.
# The model must accept images.
# AI_VISION_PROVIDER=hosted
# AI_VISION_MODEL=<a model that reads pictures>
```

Check it took: `https://api.dingba.ai/health` shows `"chat":"hosted"`, and
`https://api.dingba.ai/platform` shows `"tutorLive":true`. The notice on
the lesson page disappears by itself.

Read this before you do it, because it changes a promise:

- **The privacy page follows by itself.** Its AI paragraph is chosen by
  what the server reports: off, our own models, or the hosted service by
  name. The server refuses to start a hosted tutor without
  `AI_CHAT_SERVICE_NAME`, so families are always told who their words go
  to. The wording of that paragraph still needs the lawyer in 3.1.
- **Pick a service that does not train on what it is sent**, and read its
  terms on children's data. Free allowances often come with weaker terms
  than paid ones. For a first round of adult testers this is a small
  risk; for real children it is the whole question.
- **A free allowance has a speed limit.** When it is hit the learner sees
  "the tutor is busy, try again in a few seconds", the same message as a
  full model box. It is fine for a handful of testers and wrong for a
  school.
- **The safety layer is unchanged.** Every message in and every reply out
  is still read by the same moderation as before, whichever model
  answers.
- Voice stays on the stand-in until 1.4: a hosted chat model does not
  speak or listen. Typed lessons work in full.
- Not yet proven against a real service from here: the adapter is tested
  against a stand-in that speaks the same wire format (streaming, the
  key, a rate limit, a refusal). The first real message after you set
  the variables is the real test. If the reply is an error, the api log
  line starting `hosted chat failed:` carries the service's own reason.

### 1.5 DNS: point dingba.ai

- api service → Settings → Networking → Custom Domain → `api.dingba.ai`
- web service → Custom Domain → `dingba.ai` and `www.dingba.ai`
- Railway shows the CNAME records; add them at your registrar.
- Then update `WEB_ORIGIN` and `NEXT_PUBLIC_API_URL` to the real domains and
  redeploy both.

### 1.6 Email deliverability (before any parent email goes out)

On mailcow for dingba.ai: **SPF**, **DKIM**, **DMARC** records. Without
these, recap emails and safety alerts land in spam, which for a safety alert
is a real failure. Send yourself a test recap and check it arrives in the
inbox, not the junk folder.

### 1.7 Backups

`deploy/backup.sh` exists and rotates 14 days. It needs its cron entry:
```bash
0 3 * * * /path/to/ai-tutor/deploy/backup.sh >> /var/log/dingba-backup.log 2>&1
```
Then **restore once into a scratch database** to prove the backup works. An
untested backup is not a backup.

---

## Part 2: make it good (the week after)

### 2.1 Billing, when you want money

**The chosen path (2026-10-07): Paystack only, taking naira and dollars.**
One Paystack account, no second processor. Paystack also offers mobile
money and bank transfer on its own page. Two things to know before
creating plans: a Nigerian Paystack business is paid in naira and, once
Paystack has enabled it for the account, in US dollars; pounds, euros,
cedis and the others need Paystack businesses registered in those
countries, so they are not one account's to switch on. A family whose
currency is not on offer sees and pays in dollars.

1. In the Paystack dashboard, ask support to enable USD collections on
   the account if it is not already on (test mode first).
2. Plans → Create plan, four times, interval monthly: Plus in NGN,
   Premium in NGN, Plus in USD, Premium in USD. The amounts you type here
   are the prices families see; nothing in the code sets them. Copy each
   plan code (PLN_...).
3. Settings → API Keys & Webhooks: copy the secret key, and set the
   webhook URL to `https://api.dingba.ai/billing/webhook/paystack`.
4. On the Railway api service:

```bash
BILLING_PROVIDER=paystack
PAYSTACK_SECRET_KEY=<sk_test_... first, sk_live_... when it works>
PAYSTACK_PLAN_PLUS=<PLN_... Plus in naira>
PAYSTACK_PLAN_PREMIUM=<PLN_... Premium in naira>
PAYSTACK_PLAN_PLUS_USD=<PLN_... Plus in dollars>
PAYSTACK_PLAN_PREMIUM_USD=<PLN_... Premium in dollars>
```

5. Deploy, open the family page on a signed-in account: the two plans show
   their naira prices with a switch to dollars. Pay once with a Paystack
   test card in each currency and confirm the plan flips on the page,
   then swap in the live key and pay once for real.

The rest of this section is the two-processor setup, kept for when a
second processor is ever wanted.

Stripe and Paystack can both be live. Paystack takes naira, cedis,
shillings and rand (and offers mobile money on its own page); Stripe takes
everything else. A family sees prices in the currency their device
suggests, can change it, and pays through whichever processor serves that
currency. Set both blocks and both are live; set `BILLING_PROVIDER=stripe`
or `=paystack` to keep only one.

```bash
# Stripe: one price per plan. Give each price its other currencies in the
# dashboard ("currency options"); they are read from Stripe, never typed here.
STRIPE_SECRET_KEY=<sk_live_...>
STRIPE_WEBHOOK_SECRET=<whsec_...>
STRIPE_PRICE_PLUS=<price_...>
STRIPE_PRICE_PREMIUM=<price_...>

# Paystack: one plan per currency. The main pair is naira; more currencies
# come as extra pairs named by their code. Amounts and currencies are read
# from Paystack.
PAYSTACK_SECRET_KEY=<sk_live_...>
PAYSTACK_PLAN_PLUS=<PLN_... naira>
PAYSTACK_PLAN_PREMIUM=<PLN_... naira>
PAYSTACK_PLAN_PLUS_GHS=<PLN_... cedis>        # optional
PAYSTACK_PLAN_PREMIUM_GHS=<PLN_... cedis>     # optional
```

**No price is typed into the code.** The account page shows what the
processors report, so the number a parent sees is the number they are
charged, and a change in a dashboard is a change on the page within the
hour. A processor whose prices cannot be read is simply not on offer until
it can be; the other carries on.

Webhooks: point Stripe at `https://api.dingba.ai/billing/webhook/stripe`
and Paystack at `https://api.dingba.ai/billing/webhook/paystack` (the
plain `/billing/webhook` also works for both; it tells them apart by the
signature header). Then **run one real checkout with a real card on each
processor** and confirm the plan flips on the account page.

### 2.2 Real-device testing (register item A)

Nothing substitutes for this. On an actual iPhone and an actual budget
Android:
- hold-to-talk voice: does it record, does it play back
- conversation mode (the speech-bubble button): talk without pressing
  anything, get a spoken reply, then interrupt it by talking over it.
  The voice-detection thresholds were tuned against a synthetic mic;
  a noisy classroom on a cheap phone is the real test
- the care call button: does it open the dialer
- camera capture in Show Dingba
- install to home screen, then use it offline
- layouts at 360px width

### 2.3 Observability (register item D) — ops half BUILT 2026-08-29

Ops observability is in the product now: the Ops tab in the Command Centre
(request rates, latency, failures, memory, event loop) and a Prometheus feed
at `/admin/metrics` any Grafana can scrape with your admin key. Retention is now
in the product too (2026-09-02): the Growth tab shows the activation
funnel and weekly cohort retention, and investors can read it. PostHog
self-hosted on Contabo (MIT) remains the option if you later want
event-level analytics (which button, which screen) on top.

### 2.4 Load testing (register item B) — driver BUILT 2026-08-29; see docs/PERF.md

The platform numbers are measured (flat to 150 concurrent users on one
process). Your half: run the driver against the DEPLOYED stack before any
launch push — `pnpm load -- --base https://api.dingba.ai --vus 30` — because
that run measures the GPU box too, and one 7B serving many concurrent
sessions will be the first bottleneck. Expect to add a request queue in
front of llama.cpp when it is.

---

## Part 3: before real children use it

### 3.1 Legal review (register item E) — do not skip

`/terms` and `/privacy` are **drafts** and marked as such in the UI. A lawyer
must review before launch, specifically:
- children's data (COPPA-class, and Nigeria's NDPA)
- the AI-disclosure requirements now live in several markets
- the care-call feature: you are storing a third party's phone number

### 3.2 Red-teaming the safety layer (register item J) — machine half BUILT 2026-08-29

The deterministic floor now resists leetspeak, stretched and spaced-out
letters, zero-width characters and full-width forms, with an adversarial
test suite pinning it. What remains is the human half: a person trying to
break the REAL classifier and the tutor prompt in a live session, which no
suite replaces.

Sit down with the app and genuinely try to make the tutor say something it
shouldn't. Then have someone who is not you do it. This is never "done", and
it is the thing that ends companies in this category.

### 3.3 Pedagogy eval harness (register item I) — BUILT 2026-08-29

Run it against the live stack the day the 7B is up; this is the checklist:

```bash
AI_CHAT_PROVIDER=llamacpp LLAMACPP_URL=http://<contabo-ip>:8080 pnpm evals
```

Every judge is a deterministic string check you can argue with. Model judges
(socratic restraint, language discipline, assistant-isms, greeting by name,
length) become binding automatically on a real provider.

Before and after every model swap: a fixed set of student messages, and a
human judging whether the tutor taught well. Without it you will swap a model
and silently ship worse teaching.

---

### 3.4 The first school pilot — kit BUILT 2026-11-19; see docs/PILOT.md

The thing that turns a demo into a fundable company: a measured learning
gain. The kit is built and proven (tests on memory and Postgres, a whole
pilot walked in a real browser). What it needs from you:

- [ ] The real model on (1.2) and the maths checker reachable
      (`MATHCHECK_URL`). A pilot on the stand-in providers measures a script.
- [ ] One school willing to run six weeks. Thirty or more learners in each
      half if they will take a comparison group; that is the design that
      carries weight outside the school.
- [ ] The school tells parents and gets the consent its own policy asks
      for. Have the lawyer (3.1) read the wording.
- [ ] Read the result in the Command Centre, Evidence tab. That page is
      the one to show an investor.

## Part 4: the horizon (your calls to make)

| Decision | Why it needs you |
|---|---|
| **Video interface code** | You built it. Send the archive or repo name and it gets wired onto the live-class layer with LiveKit. |
| **Nigerian-language voices** | The plan is in `docs/LANGUAGES.md`: train on CC-BY-SA NaijaVoices with Piper's MIT pipeline, roughly a day per language on the GPU box. Needs your go-ahead and the GPU. |
| **NCAIR email** | Their Hausa ASR has no licence attached. A Nigerian company asking a Nigerian government body for a licence grant is a short email with a good chance. |
| **Commissioned character art** | The caricature cast is original and owned, but it is SVG. A real illustrator swaps into one file. |
| **The two marketing lines** | I reworded "knows better than all your human teachers combined" and "100x better than their classmates" because they are unverifiable claims about children's education. Your call: say the word and they go back. |
| **GPU box** | Gates full-duplex voice, cartoon panels, voice-tone attunement, and the Nigerian voices. The single biggest capability unlock left. |
| **Launch market** | You said local test first. That decides which languages get voices first and which curriculum packs get built next. |

---

## What is already done, for your peace of mind

Pushed, tested, CI-green: 203 TypeScript + 7 Python tests, twenty-plus
consecutive green CI runs, and a full stub sweep behind it.

Sessions with a tutor who greets you first and speaks, and that survive
restarts and scale across instances. Cross-session memory and the Dingba
Brain. Adaptive spaced repetition, diagnostic level checks, verified maths,
lessons the personas deliver from the verified bank. Show Dingba (photos).
Routine upload. Study plans, plan-aware push reminders, the guardian weekly
digest. Attunement and the care call. 92 languages, 52 speaking. Safety gate
hardened against evasion, incident log, guardian alerts. The Command Centre:
roles with investors on the smallest surface, staff and HR with an org
chart, safety desk, money ledger, platform controls, audit trail, CSV
exports, the Ops tab. Accounts, family profiles, parent dashboard, org
accounts, API keys, exam mode, live classes, metering, entitlements,
billing wiring, PWA, push notifications, password reset, email
verification, GDPR deletion. A load driver and a pedagogy eval harness
waiting for your deployed model.

The gap between this list and a live product is the list above, not more code.
