#!/usr/bin/env node
/**
 * A filmed clip in, a tutor's face out.
 *
 * A person is filmed once, following the script in docs/REAL-TUTORS.md.
 * This turns that clip into the three small files the lesson page plays:
 *
 *   idle.mp4    a few seconds of them at rest, blinking, joined into a loop
 *   mouth.jpg   their own mouth in each of the shapes speech uses
 *   face.json   where the mouth sits, and which picture is which shape
 *
 * and a portrait for the tutor list. On the phone the resting loop plays,
 * and while the tutor speaks their real mouth pictures are laid over it in
 * time with the voice. Every pixel is footage of the person. Nothing runs
 * on a server and nothing is generated.
 *
 *   node tools/avatar/film/ingest.mjs clip.mp4 out-folder [--size 480] [--keep-frames DIR]
 *
 * Needs ffmpeg and ffprobe on the PATH, Node 22.18 or newer and this
 * repository's packages (the browser comes from Playwright; CHROMIUM_PATH
 * points at another one). No GPU. The clip never leaves this computer.
 *
 * It prints what it chose and anything that will show (a head that moved,
 * a mouth shape it could not find), and writes review.jpg, every mouth
 * picture on one sheet, for a person to look over.
 */
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { compose, LOOK_NAMES, plan, POINTS } from "./analyse.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, "..", "..", "..", "apps", "web");
const vision = join(web, "node_modules", "@mediapipe", "tasks-vision");
const argv = process.argv.slice(2);
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const files = argv.filter((a, i) => !a.startsWith("--") && !["--size", "--keep-frames"].includes(argv[i - 1]));
if (files.length !== 2) {
  console.error("usage: node tools/avatar/film/ingest.mjs <clip.mp4> <out-folder> [--size 480] [--keep-frames DIR]");
  process.exit(2);
}
const [clip, outDir] = files.map((f) => resolve(f));
const FPS = 25;
const SHAPE_ORDER = ["PP", "FF", "TH", "DD", "kk", "CH", "SS", "nn", "RR", "aa", "E", "ih", "oh", "ou"];
const fail = (message) => {
  console.error(`could not make a tutor from this clip: ${message}`);
  process.exit(1);
};
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.error) fail(`${cmd} is not installed or not on the PATH`);
  if (r.status !== 0) fail(`${cmd} failed: ${(r.stderr || "").trim().split("\n").slice(-2).join(" ")}`);
  return r.stdout;
};

// ---- 1. the clip, as still frames ----
if (!existsSync(clip)) fail(`no such file: ${clip}`);
const probe = JSON.parse(run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,avg_frame_rate:format=duration", "-of", "json", clip]));
const stream = probe.streams?.[0];
if (!stream) fail("there is no video in that file");
const seconds = Number(probe.format?.duration ?? 0);
if (seconds < 20) fail(`the clip is ${seconds.toFixed(0)} seconds long; the script takes about 90`);
console.log(`  clip: ${seconds.toFixed(1)} seconds, ${stream.width}x${stream.height}, ${stream.codec_name}`);
const frameDir = flag("--keep-frames") ? resolve(flag("--keep-frames")) : mkdtempSync(join(tmpdir(), "film-frames-"));
mkdirSync(frameDir, { recursive: true });
// ffmpeg turns a phone's sideways recording upright by itself. The short side is brought to 720: more is not needed for a tutor's face.
run("ffmpeg", ["-y", "-loglevel", "error", "-i", clip, "-vf", `fps=${FPS},scale='if(lt(iw,ih),720,-2)':'if(lt(iw,ih),-2,720)'`, "-q:v", "3", join(frameDir, "f%05d.jpg")]);
const names = readdirSync(frameDir).filter((n) => /^f\d{5}\.jpg$/.test(n)).sort();
if (!names.length) fail("no frames could be read from the clip");

// ---- 2. a browser, for the face model and for drawing ----
const TYPES = { ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".task": "application/octet-stream", ".jpg": "image/jpeg" };
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file = null;
  if (path === "/") return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>film</title>");
  if (path === "/vision.mjs") file = join(vision, "vision_bundle.mjs");
  else if (path.startsWith("/wasm/") && !path.includes("..")) file = join(vision, path);
  else if (path === "/model.task") file = join(web, "public", "face", "face_landmarker.task");
  else if (/^\/frames\/f\d{5}\.jpg$/.test(path)) file = join(frameDir, path.slice(8));
  try {
    if (!file) throw new Error("no such file");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const page = await browser.newPage();
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.evaluate(async () => {
  const vision = await import("/vision.mjs");
  const files = await vision.FilesetResolver.forVisionTasks("/wasm");
  window.reader = await vision.FaceLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: "/model.task" }, runningMode: "IMAGE", numFaces: 1, outputFaceBlendshapes: true });
  window.load = async (name) => {
    const img = new Image();
    img.src = `/frames/${name}`;
    await img.decode();
    return img;
  };
});

// ---- 3. the face in every frame ----
const frames = [];
let source = null;
for (let at = 0; at < names.length; at += 40) {
  const batch = names.slice(at, at + 40);
  const read = await page.evaluate(
    async ({ batch, points, looks }) => {
      const out = [];
      for (const name of batch) {
        const img = await window.load(name);
        const r = window.reader.detect(img);
        const face = r.faceLandmarks[0];
        if (!face) {
          out.push({ w: img.width, h: img.height, face: null });
          continue;
        }
        const scores = Object.fromEntries((r.faceBlendshapes?.[0]?.categories ?? []).map((c) => [c.categoryName, c.score]));
        out.push({ w: img.width, h: img.height, face: points.map((n) => [face[n].x * img.width, face[n].y * img.height]), blink: Math.max(scores.eyeBlinkLeft ?? 0, scores.eyeBlinkRight ?? 0), look: looks.map((n) => scores[n] ?? 0) });
      }
      return out;
    },
    { batch, points: POINTS, looks: LOOK_NAMES },
  );
  for (const r of read) {
    source ??= { width: r.w, height: r.h };
    frames.push(r.face ? { points: Object.fromEntries(POINTS.map((n, i) => [n, r.face[i]])), blink: r.blink, look: Object.fromEntries(LOOK_NAMES.map((n, i) => [n, r.look[i]])) } : null);
  }
  if (at % 400 === 0) console.log(`  read ${Math.min(names.length, at + 40)} of ${names.length} frames`);
}

if (flag("--keep-frames")) writeFileSync(join(frameDir, "readings.json"), JSON.stringify({ fps: FPS, source, frames }));

// ---- 4. decide ----
let made;
try {
  made = plan(frames, FPS, { source, size: flag("--size") ? Number(flag("--size")) : undefined });
} catch (e) {
  await browser.close();
  server.close();
  fail(e instanceof Error ? e.message : String(e));
}
const { size, crop, loop, mouth } = made;
const t = (i) => `${(i / FPS).toFixed(2)}s`;
console.log(`  rest: a loop of ${(loop.frames / FPS).toFixed(1)} seconds from ${t(loop.start)} to ${t(loop.end)}, ${loop.blinks.length} blink(s) in it, its two ends ${(loop.gap * 100).toFixed(2)}% of an eye-width apart`);
console.log(`  mouth shapes: ${SHAPE_ORDER.map((n) => `${n} at ${t(mouth.shapes[n].frame)}`).join(", ")}`);

// ---- 5. draw ----
mkdirSync(outDir, { recursive: true });
/** One output frame: a source frame laid over the reference and cropped, optionally fading into another. */
const draw = async (jobs, what) =>
  page.evaluate(
    async ({ jobs, size, what }) => {
      const canvas = (window.stage ??= document.createElement("canvas"));
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext("2d");
      const out = [];
      for (const job of jobs) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, size, size);
        for (const layer of job) {
          const img = await window.load(layer.name);
          ctx.setTransform(...layer.m);
          ctx.globalAlpha = layer.alpha;
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(img, 0, 0);
        }
        out.push(canvas.toDataURL("image/jpeg", what === "idle" ? 0.95 : 0.92).split(",")[1]);
      }
      return out;
    },
    { jobs, size, what },
  );
const layer = (i, alpha = 1) => ({ name: names[i], m: compose(crop, made.align[i]), alpha });

// The resting loop. Its last frames fade into the frames just before its start, so the end runs on into the beginning.
const idleDir = mkdtempSync(join(tmpdir(), "film-idle-"));
const idleJobs = [];
for (let k = 0; k < loop.frames; k++) {
  const i = loop.start + k;
  const into = k - (loop.frames - loop.fade);
  if (into >= 0 && made.align[loop.start - loop.fade + into]) idleJobs.push([layer(i), layer(loop.start - loop.fade + into, (into + 1) / (loop.fade + 1))]);
  else idleJobs.push([layer(i)]);
}
for (let at = 0; at < idleJobs.length; at += 20) {
  const drawn = await draw(idleJobs.slice(at, at + 20), "idle");
  drawn.forEach((b64, k) => writeFileSync(join(idleDir, `i${String(at + k).padStart(5, "0")}.jpg`), Buffer.from(b64, "base64")));
}
run("ffmpeg", ["-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(idleDir, "i%05d.jpg"), "-an", "-c:v", "libx264", "-profile:v", "main", "-pix_fmt", "yuv420p", "-preset", "slow", "-crf", "25", "-g", "12", "-movflags", "+faststart", join(outDir, "idle.mp4")]);
// The same loop again as VP9, for the browsers that cannot play H.264 (some Linux builds). Phones use the mp4.
run("ffmpeg", ["-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(idleDir, "i%05d.jpg"), "-an", "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", "-b:v", "0", "-crf", "34", "-g", "12", "-row-mt", "1", join(outDir, "idle.webm")]);
rmSync(idleDir, { recursive: true, force: true });

// The mouth pictures, cut from full aligned frames, side by side on one sheet.
const [mx, my, mw, mh] = mouth.rect;
const cols = 5, rows = Math.ceil(SHAPE_ORDER.length / cols);
const whole = await draw([[layer(made.reference)], ...SHAPE_ORDER.map((n) => [layer(mouth.shapes[n].frame)])], "mouth");
const sheets = await page.evaluate(
  async ({ whole, rect, cols, rows, names, size }) => {
    const [mx, my, mw, mh] = rect;
    const all = await Promise.all(whole.map(async (b64) => { const i = new Image(); i.src = "data:image/jpeg;base64," + b64; await i.decode(); return i; }));
    const [rest, ...imgs] = all;
    // A phone's camera drifts in brightness as it films. The skin round the edge of the mouth box is the same
    // skin in every frame, so its colour there, against the resting frame's, says how far each picture has
    // drifted, and each is brought back before it is used.
    const edge = (img) => {
      const c = document.createElement("canvas");
      c.width = mw; c.height = mh;
      const g = c.getContext("2d", { willReadFrequently: true });
      g.drawImage(img, mx, my, mw, mh, 0, 0, mw, mh);
      const d = g.getImageData(0, 0, mw, mh).data;
      const band = Math.max(2, Math.round(Math.min(mw, mh) * 0.08));
      const sum = [0, 0, 0];
      let n = 0;
      for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
        if (x >= band && x < mw - band && y >= band && y < mh - band) continue;
        const i = (y * mw + x) * 4;
        sum[0] += d[i]; sum[1] += d[i + 1]; sum[2] += d[i + 2]; n++;
      }
      return sum.map((v) => v / n);
    };
    const want = edge(rest);
    const gains = [];
    const atlas = document.createElement("canvas");
    atlas.width = mw * cols; atlas.height = mh * rows;
    const a = atlas.getContext("2d", { willReadFrequently: true });
    imgs.forEach((img, k) => {
      const x = (k % cols) * mw, y = Math.floor(k / cols) * mh;
      a.drawImage(img, mx, my, mw, mh, x, y, mw, mh);
      const have = edge(img);
      const gain = want.map((v, c) => Math.min(1.25, Math.max(0.8, have[c] > 1 ? v / have[c] : 1)));
      gains.push(gain);
      if (gain.every((g) => Math.abs(g - 1) < 0.01)) return;
      const cell = a.getImageData(x, y, mw, mh);
      for (let i = 0; i < cell.data.length; i += 4) for (let c = 0; c < 3; c++) cell.data[i + c] = Math.min(255, cell.data[i + c] * gain[c]);
      a.putImageData(cell, x, y);
    });
    // The review sheet: each whole face with its shape's name, for a person to look over.
    const cell = 220, review = document.createElement("canvas");
    review.width = cell * cols; review.height = (cell + 26) * rows;
    const r = review.getContext("2d");
    r.fillStyle = "#fff"; r.fillRect(0, 0, review.width, review.height);
    r.font = "16px sans-serif"; r.fillStyle = "#111"; r.textAlign = "center";
    imgs.forEach((img, k) => {
      const x = (k % cols) * cell, y = Math.floor(k / cols) * (cell + 26);
      r.drawImage(img, 0, 0, size, size, x, y, cell, cell);
      r.strokeStyle = "#e33"; r.strokeRect(x + (mx / size) * cell, y + (my / size) * cell, (mw / size) * cell, (mh / size) * cell);
      r.fillText(names[k], x + cell / 2, y + cell + 19);
    });
    return { atlas: atlas.toDataURL("image/jpeg", 0.92).split(",")[1], review: review.toDataURL("image/jpeg", 0.88).split(",")[1], gains };
  },
  { whole, rect: mouth.rect, cols, rows, names: SHAPE_ORDER, size },
);
const drift = Math.max(...sheets.gains.flat().map((g) => Math.abs(g - 1)));
if (drift >= 0.01) console.log(`  brightness: the camera drifted by up to ${Math.round(drift * 100)}% between the mouth pictures; each was matched to the resting frame`);
if (drift >= 0.2) made.warnings.push("the brightness changed a great deal during filming; lock the camera's exposure (press and hold on the face before recording) and keep the light steady");
writeFileSync(join(outDir, "mouth.jpg"), Buffer.from(sheets.atlas, "base64"));
writeFileSync(join(outDir, "review.jpg"), Buffer.from(sheets.review, "base64"));
const [portrait] = await draw([[layer(made.reference)]], "idle");
writeFileSync(join(outDir, "portrait.jpg"), Buffer.from(portrait, "base64"));
await browser.close();
server.close();
if (!flag("--keep-frames")) rmSync(frameDir, { recursive: true, force: true });

// ---- 6. the description the player reads ----
const face = {
  v: 1,
  size,
  fps: FPS,
  idle: { file: "idle.mp4", alt: "idle.webm", frames: loop.frames, blinks: loop.blinks },
  mouth: { file: "mouth.jpg", rect: mouth.rect, cols, cell: [mw, mh], shapes: Object.fromEntries(SHAPE_ORDER.map((n, i) => [n, i])) },
  portrait: "portrait.jpg",
  notes: made.warnings,
};
writeFileSync(join(outDir, "face.json"), `${JSON.stringify(face, null, 2)}\n`);
const kb = (f) => `${Math.round(statSync(join(outDir, f)).size / 1024)} KB`;
console.log(`  written: idle.mp4 ${kb("idle.mp4")}, idle.webm ${kb("idle.webm")}, mouth.jpg ${kb("mouth.jpg")}, portrait.jpg ${kb("portrait.jpg")}, face.json, at ${size} px`);
for (const w of made.warnings) console.log(`  note: ${w}`);
console.log(`\nwrote ${outDir}\nlook at ${join(outDir, "review.jpg")}: every mouth picture, with the box the lesson page swaps`);
