#!/usr/bin/env node
/**
 * The account probe: does a learner's own page put them first, and can
 * they run their learning from it?
 *
 * Runs against a local site and API (memory store is fine):
 *
 *   PORT=4100 GUEST_IP_CAP=500 AUTH_RATE_LIMIT=100000 pnpm --filter @tutor/api dev
 *   ... build and serve the web on 3100 (see docs/BROWSERS.md)
 *
 * On every engine, at phone size:
 *   - a learner signs up and lands on "My account", with their own card
 *     above the plan, the invitation and "Add a student";
 *   - before a first session the progress section says so, and invents
 *     nothing;
 *   - they add a goal, see it kept after a reload, and take it off again;
 *     a goal the safety rules flag is refused with words they can act on;
 *   - they pick a subject, and the tutors who suit it appear, each one tap
 *     from a lesson with that tutor and that subject already chosen;
 *   - they type their timetable (no photo, no upload) and it is kept, in
 *     the week's order; where the site cannot read pictures the photo
 *     button is not offered at all;
 *   - after answering checked questions their progress shows the subject,
 *     the count and what to do next, and "next" opens that lesson;
 *   - a lesson on a site whose tutor is the stand-in script says so;
 *   - nothing spills sideways and no page throws.
 *
 *   node tools/device/account-probe.mjs [--url http://127.0.0.1:3100]
 *     [--api http://127.0.0.1:4100] [--engines webkit,chromium,firefox] [--chromium PATH] [--shots DIR]
 */
import { readFileSync } from "node:fs";
import { chromium, firefox, webkit } from "@playwright/test";

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, all) => (a.startsWith("--") ? [a.slice(2), all[i + 1]] : [])).filter((p) => p.length),
);
const WEB = args.url ?? "http://127.0.0.1:3100";
const API = args.api ?? "http://127.0.0.1:4100";
const ENGINES = { chromium, webkit, firefox };
const WANTED = (args.engines ?? "webkit,chromium,firefox").split(",").map((s) => s.trim());
const CHROME = args.chromium ?? process.env.CHROMIUM_PATH ?? undefined;
const SHOTS = args.shots;
const maths = JSON.parse(readFileSync(new URL("../../curriculum/math-ms/pack.json", import.meta.url), "utf8"));

let failures = 0;
const check = (name, ok, detail) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "pass" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
};
const api = async (path, { token, method = "GET", body } = {}) => {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
};

for (const engineName of WANTED) {
  const engine = ENGINES[engineName];
  const browser = await engine.launch(engineName === "chromium" && CHROME ? { executablePath: CHROME } : {});
  console.log(`\n=== ${engineName} ${browser.version()} ===`);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  const shot = async (name) => SHOTS && page.screenshot({ path: `${SHOTS}/${engineName}-${name}.png`, fullPage: true });
  const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

  // ---- a learner signs up, in the page ----
  const email = `learner-${engineName}-${Date.now()}@probe.example`;
  await page.goto(`${WEB}/account`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /New here\? Create an account/ }).click();
  await page.locator("input.inp").first().fill("Rofiat");
  await page.getByRole("button", { name: /Learner/ }).click();
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill("password12");
  await page.getByRole("button", { name: /^Create account$/ }).click();
  await page.locator('[data-section="progress"]').waitFor({ timeout: 20_000 });
  const token = await page.evaluate(() => localStorage.getItem("tutor_token"));
  const me = (await api("/me", { token })).json;
  const studentId = me.students[0].id;

  check("a learner's page is called My account, not Family dashboard", (await page.locator("h1").innerText()).trim() === "My account");
  // Order on the page: the learner's card, then the plan, the invitation, adding a student.
  const order = await page.evaluate(() => {
    const top = (el) => (el ? el.getBoundingClientRect().top + window.scrollY : -1);
    const byText = (text) => [...document.querySelectorAll("b")].find((b) => b.textContent.includes(text));
    return {
      card: top(document.querySelector('[data-section="progress"]')),
      learning: top(document.querySelector('[data-section="learning"]')),
      timetable: top(document.querySelector('[data-section="timetable"]')),
      settings: top(document.querySelector(".acct-settings")),
      invite: top(byText("Invite a friend")),
      add: top(byText("Add a student")),
    };
  });
  check("their progress, goals and timetable come first, their settings after", order.card > 0 && order.card < order.learning && order.learning < order.timetable && order.timetable < order.settings, JSON.stringify(order));
  check("Invite a friend and Add a student are at the bottom, below the learner", order.invite > order.settings && order.add > order.invite, JSON.stringify(order));
  check("before a first session the progress section says so and shows no numbers", (await page.locator('[data-section="progress"]').innerText()).includes("Nothing to show yet") && (await page.locator(".acct-stats").count()) === 0);
  await shot("1-new-account");

  // ---- goals ----
  const learning = page.locator('[data-section="learning"]');
  await learning.getByLabel("Add a goal").fill("Pass my WAEC maths exam");
  await learning.getByRole("button", { name: "Add", exact: true }).click();
  await learning.locator(".acct-chips li").first().waitFor();
  await learning.getByLabel("Add a goal").fill("i want to kill myself");
  await learning.getByLabel("Add a goal").press("Enter");
  await learning.locator(".err").waitFor();
  check("a goal the safety rules flag is refused, with words to act on, and the good goal stays", (await learning.locator(".err").innerText()).includes("try other words") && (await learning.locator(".acct-chips li").count()) === 1);

  // ---- subjects and the tutors for them ----
  await learning.getByRole("button", { name: "Middle School Math" }).click();
  await learning.locator('[data-tutors-for="math-ms"]').waitFor();
  const personas = (await api("/personas")).json;
  const suited = personas.filter((p) => p.suits.includes("math-ms")).map((p) => p.name);
  const shown = await learning.locator('[data-tutors-for="math-ms"] a b').allInnerTexts();
  check("picking a subject shows the tutors who suit it", suited.length >= 2 && JSON.stringify(shown) === JSON.stringify(suited), `${shown} vs ${suited}`);
  const href = await learning.locator('[data-tutors-for="math-ms"] a').first().getAttribute("href");
  check("each tutor is one tap from a lesson with that tutor, subject and learner", href === `/learn?pack=math-ms&persona=${personas.find((p) => p.name === suited[0]).id}&student=${studentId}`, href);
  check("a chosen subject appears in progress before it is begun, with where to start", (await page.locator('[data-subject="math-ms"]').innerText()).includes("0%") && (await page.locator('[data-subject="math-ms"] .acct-next').count()) === 1);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-section="learning"] .acct-chips li').first().waitFor({ timeout: 20_000 });
  check("the goal and the subject are still there after a reload", (await page.locator('[data-section="learning"] .acct-chips li').innerText()).includes("Pass my WAEC maths exam") && (await page.locator('[data-section="learning"] button[aria-pressed="true"]').innerText()) === "Middle School Math");
  const profile = (await api(`/students/${studentId}/profile`, { token })).json.profile;
  check("and the server holds exactly that", JSON.stringify(profile.goals) === '["Pass my WAEC maths exam"]' && JSON.stringify(profile.subjects) === '["math-ms"]', JSON.stringify(profile));

  // ---- the timetable, typed in ----
  const tt = page.locator('[data-section="timetable"]');
  check("where the site cannot read pictures, no photo upload is offered", (await tt.locator('input[type="file"]').count()) === 0);
  await tt.getByRole("button", { name: "Type it in" }).click();
  const wed = tt.locator('fieldset[data-day="Wednesday"]');
  await wed.getByRole("button", { name: /Add a lesson/ }).click();
  await wed.locator('input[type="time"]').fill("14:30");
  await wed.locator('input:not([type="time"])').fill("Physics");
  const mon = tt.locator('fieldset[data-day="Monday"]');
  await mon.getByRole("button", { name: /Add a lesson/ }).click();
  await mon.getByRole("button", { name: /Add a lesson/ }).click();
  await mon.locator('input[type="time"]').nth(0).fill("10:00");
  await mon.locator('input:not([type="time"])').nth(0).fill("English");
  await mon.locator('input[type="time"]').nth(1).fill("08:00");
  await mon.locator('input:not([type="time"])').nth(1).fill("Maths");
  const exams = tt.locator('fieldset[data-day="exams"]');
  await exams.getByRole("button", { name: /Add an exam/ }).click();
  await exams.locator('input[type="date"]').fill("2099-06-10");
  await exams.locator('input:not([type="date"])').fill("WAEC Maths");
  check("the timetable form fits a phone with nothing spilling sideways", (await sideways()) <= 1, `overflow ${await sideways()}px`);
  await shot("2-typing-timetable");
  await tt.getByRole("button", { name: "Save timetable" }).click();
  await tt.locator(".acct-ok").waitFor({ timeout: 10_000 });
  const days = await tt.locator(".acct-day").allInnerTexts();
  check("the typed timetable is kept, days in week order and lessons by time", days.length === 3 && /Monday\s+Maths \(08:00\) · English \(10:00\)/.test(days[0]) && /Wednesday\s+Physics \(14:30\)/.test(days[1]) && /WAEC Maths \(2099-06-10\)/.test(days[2]), JSON.stringify(days));
  const routine = (await api(`/students/${studentId}/routine`, { token })).json.routine;
  check("the server holds it as a real week, not as loose notes", routine.weekly.length === 2 && routine.weekly[0].blocks.length === 2 && routine.notes === "" && routine.examDates[0].label === "WAEC Maths", JSON.stringify(routine));
  await tt.getByRole("button", { name: "Change" }).click();
  check("opening it again shows what was typed, ready to change", (await tt.locator('fieldset[data-day="Monday"] input:not([type="time"])').first().inputValue()) === "Maths" && (await tt.locator('fieldset[data-day="Monday"] input[type="time"]').first().inputValue()) === "08:00");
  await tt.getByRole("button", { name: "Cancel" }).click();

  // ---- progress, from checked answers ----
  const session = (await api("/sessions", { token, method: "POST", body: { studentId, personaId: "amara", packId: "math-ms" } })).json;
  const first = maths.skills[0].id, second = maths.skills[1].id;
  const of = (skill) => maths.problems.map((p, i) => ({ ...p, i })).filter((p) => p.skillId === skill && p.answer !== undefined);
  for (const p of of(first).slice(0, 5)) await api(`/sessions/${session.sessionId}/practice`, { token, method: "POST", body: { problemIndex: p.i, answer: String(p.answer) } });
  await api(`/sessions/${session.sessionId}/practice`, { token, method: "POST", body: { problemIndex: of(second)[0].i, answer: "definitely wrong" } });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".acct-stats").waitFor({ timeout: 20_000 });
  const stats = await page.locator(".acct-stats").innerText();
  const subject = page.locator('[data-subject="math-ms"]');
  const subjectText = await subject.innerText();
  check("after checked answers, progress counts the session and the six answers", /1\s+Sessions/.test(stats) && /6\s+Answers checked/.test(stats), stats.replace(/\s+/g, " "));
  check("the subject shows how far along it is, counted over all its skills", subjectText.includes(`2 of ${maths.skills.length} skills begun`) && !subjectText.includes("0%"), subjectText.replace(/\s+/g, " "));
  check("what to do next is the skill just got wrong", (await subject.locator(".acct-next").innerText()).includes(maths.skills[1].title));
  await subject.getByRole("button", { name: "Show every skill" }).click();
  check("every skill begun can be opened, by name", subjectText.length > 0 && (await subject.innerText()).includes(maths.skills[0].title));
  check("the account page fits a phone with nothing spilling sideways", (await sideways()) <= 1, `overflow ${await sideways()}px`);
  await shot("3-with-progress");
  const nextHref = await subject.locator(".acct-next").getAttribute("href");
  check("and next opens that lesson for this learner", nextHref === `/learn?lesson=${encodeURIComponent(second)}&pack=math-ms&student=${studentId}`, nextHref);

  // ---- a tutor chosen from the account page arrives preselected ----
  await page.goto(`${WEB}${href}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /^Start session$/ }).waitFor({ timeout: 20_000 });
  await page.waitForTimeout(600);
  const picked = await page.locator(".pill.on").allInnerTexts();
  check("the lesson page opens with that tutor and that subject already chosen", picked.some((x) => x.includes(suited[0])) && picked.some((x) => x.includes("Middle School Math")), JSON.stringify(picked));
  await page.getByRole("button", { name: /^Start session$/ }).click();
  await page.locator(".msg.tutor").first().waitFor({ timeout: 20_000 });
  const platform = (await api("/platform")).json;
  const said = await page.locator("[data-tutor-offline]").count();
  check(
    platform.tutorLive ? "with a real model connected, the lesson carries no stand-in notice" : "on a site whose tutor is the stand-in script, the lesson says so plainly",
    platform.tutorLive ? said === 0 : said === 1 && (await page.locator("[data-tutor-offline]").innerText()).includes("not real answers"),
  );
  await shot("4-lesson");

  check("no page errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await context.close();
  await browser.close();
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\na learner's account puts them first, and they can run their learning from it");
process.exit(failures ? 1 : 0);
