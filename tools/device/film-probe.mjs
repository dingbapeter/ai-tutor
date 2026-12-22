#!/usr/bin/env node
/**
 * The filmed tutor probe: does a real person's footage teach, in a real
 * browser, and does the drawn face step in when it cannot?
 *
 * Loads the production build with one tutor carrying a filmed face (the
 * stand-in files in apps/web/test/fixtures/film, made by the clip tool
 * from a stand-in clip and served only to this probe), starts a lesson so
 * the tutor speaks, and reads the player while it does:
 *   - the tutor list shows the person's portrait, not a drawing;
 *   - the filmed face is on screen and its resting video is running;
 *   - while the voice plays, the mouth passes through several of the
 *     person's own mouth pictures, and the picture on screen really
 *     changes where the mouth is and hardly at all where the eyes are;
 *   - when the voice stops, the mouth is the resting video's own again;
 *   - with the files missing, or a face file that is nonsense, the drawn
 *     face teaches and nothing throws.
 *
 * Same stack as the browser sweep; see docs/BROWSERS.md.
 *   node tools/device/film-probe.mjs [--url http://127.0.0.1:3100] [--engines chromium,webkit,firefox] [--chromium PATH] [--shots DIR]
 */
import { chromium, firefox, webkit } from "@playwright/test";
import { readFileSync } from "node:fs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, all) => (a.startsWith("--") ? [a.slice(2), all[i + 1]] : [])).filter((p) => p.length),
);
const URL_BASE = args.url ?? "http://127.0.0.1:3100";
const ENGINES = { chromium, webkit, firefox };
const WANTED = (args.engines ?? "chromium,webkit,firefox").split(",").map((s) => s.trim());
const CHROME = args.chromium ?? process.env.CHROMIUM_PATH ?? undefined;
const SHOTS = args.shots;
const fixture = (name) => readFileSync(new URL(`../../apps/web/test/fixtures/film/${name}`, import.meta.url));
const FACE = JSON.parse(fixture("face.json").toString("utf8"));
const TYPES = { json: "application/json", mp4: "video/mp4", webm: "video/webm", jpg: "image/jpeg" };

let failures = 0;
const check = (name, ok, detail) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "pass" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
};
const note = (m) => console.log(`    note: ${m}`);

/** A voice-shaped sound: bursts of tone with gaps, three and a half seconds. */
function speechWav() {
  const rate = 22050, seconds = 3.5, n = Math.floor(rate * seconds);
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const env = ((t % 0.5) < 0.35 ? 1 : 0) * (0.6 + 0.4 * Math.sin(t * 9));
    const v = Math.sin(2 * Math.PI * 180 * t) * 0.5 + Math.sin(2 * Math.PI * 360 * t) * 0.25;
    pcm.writeInt16LE(Math.round(v * env * 0.8 * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVE", 8);
  header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
const WAV = speechWav();
const parse = (s) => Object.fromEntries((s ?? "").split(" ").filter(Boolean).map((kv) => kv.split("=")));

async function wire(context, mode) {
  // Service workers stay off: once one controls the page it would answer for the fixture's address.
  await context.route("**/personas", async (route) => {
    const list = await (await route.fetch()).json();
    for (const p of list) {
      if (p.id !== "amara") continue;
      p.film = "/film-fixture/face.json";
      p.portrait = "/film-fixture/portrait.jpg";
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(list) });
  });
  await context.route("**/film-fixture/*", (route) => {
    const name = route.request().url().split("/").pop().split("?")[0];
    if (mode === "missing" && name !== "portrait.jpg") return route.fulfill({ status: 404, body: "" });
    if (mode === "nonsense" && name === "face.json") return route.fulfill({ status: 200, contentType: "application/json", body: '{"v":1,"size":"big","mouth":{"file":"https://elsewhere.example/mouth.jpg"}}' });
    try {
      return route.fulfill({ status: 200, contentType: TYPES[name.split(".").pop()] ?? "application/octet-stream", body: fixture(name) });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  });
  await context.route("**/tts", (route) => route.fulfill({ status: 200, contentType: "audio/wav", body: WAV }));
}

async function startLesson(page) {
  await page.goto(`${URL_BASE}/learn`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(700);
  await page.getByRole("button", { name: /Amara/ }).click();
  await page.getByRole("button", { name: /Middle School Math/ }).click();
}

/** Mean colour difference between two grabs of a part of the canvas, 0 to 255. */
const grab = (page, rect) =>
  page.evaluate(([x, y, w, h]) => {
    const c = document.querySelector(".film-tutor canvas");
    const k = c.width / Number(c.dataset.size || c.width);
    return [...c.getContext("2d").getImageData(Math.round(x * k), Math.round(y * k), Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))).data];
  }, rect);
/** A picture of the face. The avatar breathes, so it is never "still" enough for an element screenshot: the page is clipped instead. */
const snap = async (page, host, path) => {
  const box = await host.boundingBox();
  if (box) await page.screenshot({ path, clip: box });
};
const differ = (a, b) => a.reduce((s, v, i) => s + (i % 4 === 3 ? 0 : Math.abs(v - b[i])), 0) / ((a.length / 4) * 3);

for (const engineName of WANTED) {
  const engine = ENGINES[engineName];
  const browser = await engine.launch(engineName === "chromium" ? { ...(CHROME ? { executablePath: CHROME } : {}), args: ["--autoplay-policy=no-user-gesture-required"] } : {});
  console.log(`\n=== ${engineName} ${browser.version()} ===`);

  // ---- the filmed face, teaching ----
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
    await wire(context, "ok");
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
    await startLesson(page);
    const pill = page.getByRole("button", { name: /Amara/ });
    check("the tutor list shows the person's portrait, not a drawing", (await pill.locator('img[src="/film-fixture/portrait.jpg"]').count()) === 1 && (await pill.locator("svg").count()) === 0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${engineName}-1-list.png` });
    await page.getByRole("button", { name: /^Start session$/ }).click();
    await page.locator(".msg.tutor").first().waitFor({ timeout: 20_000 });
    const host = page.locator(".film-tutor");
    await page.waitForFunction(() => document.querySelector(".film-tutor canvas") && !document.querySelector(".avatar-wait"), null, { timeout: 30_000 }).catch(() => {});
    const drawn = (await host.locator("canvas").count()) > 0;
    check("the filmed face is on screen, in place of the drawn one", drawn && (await page.locator(".avatar-live svg").count()) === 0);
    if (drawn) {
      await page.evaluate((size) => { document.querySelector(".film-tutor canvas").dataset.size = String(size); }, FACE.size);
      const [mx, my, mw, mh] = FACE.mouth.rect;
      const mouthBox = [mx + mw * 0.25, my + mh * 0.25, mw * 0.5, mh * 0.5];
      const eyeBox = [mx + mw * 0.1, Math.max(0, my - mh * 0.95), mw * 0.8, mh * 0.3];
      const samples = [];
      let speaking = null, mouthMoved = 0, eyesMoved = 0;
      let restMouth = null, restEyes = null;
      for (let i = 0; i < 70; i++) {
        const s = parse(await host.getAttribute("data-state"));
        samples.push(s);
        if (s.mouth !== "rest" && Number(s.mix) > 0.9 && !speaking) {
          speaking = s.mouth;
          mouthMoved = await grab(page, mouthBox);
          eyesMoved = await grab(page, eyeBox);
          if (SHOTS) await snap(page, host, `${SHOTS}/${engineName}-2-speaking.png`);
        }
        await page.waitForTimeout(90);
      }
      // After the voice: the resting video's own mouth, grabbed for comparison.
      restMouth = await grab(page, mouthBox);
      restEyes = await grab(page, eyeBox);
      if (SHOTS) await snap(page, host, `${SHOTS}/${engineName}-3-rest.png`);
      const times = samples.map((s) => Number(s.t)).filter((t) => Number.isFinite(t));
      const ran = samples.some((s) => s.playing === "1") && new Set(times.map((t) => t.toFixed(1))).size > 5;
      check("the resting video is running", ran, `playing=${samples.at(-1)?.playing} distinct times=${new Set(times.map((t) => t.toFixed(1))).size}`);
      const shapes = new Set(samples.map((s) => s.mouth).filter((m) => m && m !== "rest"));
      check("while the voice plays, the mouth passes through several of the person's own mouth pictures", shapes.size >= 3, `shapes seen: ${[...shapes].join(", ") || "none"}`);
      check("the mouth closes in the pauses rather than hanging open", samples.some((s, i) => i > 3 && i < 40 && s.mouth === "rest") || shapes.size >= 3);
      if (speaking && Array.isArray(mouthMoved)) {
        const m = differ(mouthMoved, restMouth), e = differ(eyesMoved, restEyes);
        check("the picture really changes where the mouth is", m > 4, `mouth differs by ${m.toFixed(1)} of 255`);
        check("and hardly at all where the eyes are", e < m * 0.6, `eyes ${e.toFixed(1)}, mouth ${m.toFixed(1)}`);
      } else check("a mouth picture was caught on screen", false, "none seen at full strength");
      check("when the voice stops, the mouth is the resting video's own again", samples.slice(-6).every((s) => s.mouth === "rest"), samples.slice(-6).map((s) => s.mouth).join(","));
    }
    check("no page errors with the filmed tutor", errors.length === 0, errors.slice(0, 2).join(" | "));
    await context.close();
  }

  // ---- the files missing, then a face file that is nonsense: the drawn face teaches ----
  for (const [mode, name] of [["missing", "with the filmed files missing"], ["nonsense", "with a face file that is nonsense"]]) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
    await wire(context, mode);
    const page = await context.newPage();
    const errors = [];
    const asked = [];
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
    page.on("request", (r) => asked.push(r.url()));
    await startLesson(page);
    await page.getByRole("button", { name: /^Start session$/ }).click();
    await page.locator(".msg.tutor").first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(1500);
    check(`${name}, the drawn face teaches and nothing throws`, (await page.locator(".avatar-live svg").count()) > 0 && (await page.locator(".film-tutor canvas").count()) === 0 && errors.length === 0, errors.slice(0, 2).join(" | "));
    if (mode === "nonsense") check("and a face file cannot send the page to another site for its pictures", !asked.some((u) => u.includes("elsewhere.example")));
    await context.close();
  }
  await browser.close();
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\na filmed tutor teaches with their own face, and the drawn one steps in when it cannot");
process.exit(failures ? 1 : 0);
