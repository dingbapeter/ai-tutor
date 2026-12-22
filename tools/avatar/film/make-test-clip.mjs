#!/usr/bin/env node
/**
 * A stand-in for a filmed clip, so the film pipeline can be built and
 * tested before (and without) a real person's footage.
 *
 * It "films" the 3D tutor already in the repository performing the same
 * script a real tutor is asked to follow (docs/REAL-TUTORS.md): a rest with
 * natural blinks, each word said slowly twice with the mouth closing in
 * between, the expressions, then a sentence of natural speech. The head is
 * never perfectly still, as a person's is not. The result is an ordinary
 * phone-shaped H.264 video.
 *
 *   node tools/avatar/film/make-test-clip.mjs out.mp4 [--model apps/web/public/tutors/adaugo.glb] [--seconds-of-rest 7]
 *
 * Needs ffmpeg on the PATH and the repository's packages (the browser
 * comes from Playwright; CHROMIUM_PATH points at another one).
 * A rendered face is not a filmed one: this proves the pipeline, never
 * the look. Only real footage can show how real it looks.
 */
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { VISEME_TO_ARKIT } from "../../../apps/web/app/learn/avatar/blendshapes.ts";
import { buildTimeline, shapeAt, wordToVisemes } from "../../../apps/web/app/learn/avatar/visemes.ts";
import { SCRIPT_WORDS } from "./script.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const argv = process.argv.slice(2);
const flag = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const out = argv.find((a, i) => !a.startsWith("--") && !(argv[i - 1] ?? "").startsWith("--"));
if (!out) {
  console.error("usage: node tools/avatar/film/make-test-clip.mjs out.mp4 [--model character.glb] [--seconds-of-rest 7]");
  process.exit(2);
}
const model = resolve(flag("--model", join(repo, "apps", "web", "public", "tutors", "adaugo.glb")));
const FPS = 25;
const REST = Number(flag("--seconds-of-rest", "7"));

// ---- the performance: for every frame, what the face is doing ----
const frames = [];
const add = (seconds, at) => {
  const n = Math.round(seconds * FPS);
  for (let i = 0; i < n; i++) frames.push(at(i / FPS, i / n));
};
const blinkAt = (t, moments) => moments.reduce((lid, m) => Math.max(lid, Math.max(0, 1 - Math.abs(t - m) / 0.09)), 0);
const withBlink = (weights, lid) => ({ ...weights, eyeBlinkLeft: lid, eyeBlinkRight: lid });
const mix = (a, b, k) => {
  const w = {};
  for (const [n, v] of Object.entries(a)) w[n] = (w[n] ?? 0) + v * (1 - k);
  for (const [n, v] of Object.entries(b)) w[n] = (w[n] ?? 0) + v * k;
  return w;
};
// 1. rest
add(REST, (t) => ({ weights: withBlink({}, blinkAt(t, [1.4, 4.1, 6.2])), nod: 0 }));
// 2. each word, slowly, twice, the mouth closing between
for (const word of SCRIPT_WORDS) {
  for (let again = 0; again < 2; again++) {
    const shapes = wordToVisemes(word);
    shapes.forEach((v, i) => {
      const prev = i ? VISEME_TO_ARKIT[shapes[i - 1]] : {};
      add(0.34, (_, k) => ({ weights: mix(prev, VISEME_TO_ARKIT[v], Math.min(1, k * 2.5)), nod: 0 }));
    });
    const last = VISEME_TO_ARKIT[shapes.at(-1)];
    add(0.5, (t, k) => ({ weights: withBlink(mix(last, {}, Math.min(1, k * 3)), blinkAt(t, again ? [0.3] : [])), nod: 0 }));
  }
}
// 3. expressions, three seconds each
const hold = (weights, nod = 0) => add(3, (t, k) => {
  const ease = Math.min(1, k * 5, (1 - k) * 5);
  return { weights: withBlink(mix({}, weights, ease), blinkAt(t, [1.6])), nod: nod * Math.sin(k * Math.PI * 2) };
});
hold({ mouthSmileLeft: 0.45, mouthSmileRight: 0.45 });
hold({ mouthSmileLeft: 0.9, mouthSmileRight: 0.9, cheekSquintLeft: 0.5, cheekSquintRight: 0.5, jawOpen: 0.15 });
hold({ browInnerUp: 0.8, mouthFrownLeft: 0.4, mouthFrownRight: 0.4 });
hold({ eyeLookUpLeft: 0.8, eyeLookUpRight: 0.8, browOuterUpLeft: 0.3, browOuterUpRight: 0.3 });
hold({}, 0.12);
// 4. natural speech
const line = "A fraction is a part of a whole. If you cut a pizza into four slices and eat one, you have eaten one quarter.";
const timeline = buildTimeline(line, 8);
add(8, (t) => {
  const s = shapeAt(timeline, t);
  return { weights: withBlink(mix(VISEME_TO_ARKIT[s.from], VISEME_TO_ARKIT[s.to], s.blend), blinkAt(t, [2.2, 5.6])), nod: 0.02 * Math.sin(t * 2.1) };
});
// A person holding still still moves: a slow drift of the head, a little breath.
frames.forEach((f, i) => {
  const t = i / FPS;
  f.yaw = 0.012 * Math.sin(t * 0.7) + 0.006 * Math.sin(t * 1.9 + 1);
  f.pitch = 0.008 * Math.sin(t * 0.5 + 2) + (f.nod ?? 0);
  f.lift = 0.0015 * Math.sin(t * 1.5);
});

// ---- the camera ----
const three = realpathSync(join(repo, "apps", "web", "node_modules", "three"));
const W = 720, H = 960;
const html = `<!doctype html><meta charset=utf-8><style>html,body{margin:0;background:#cfd6dc}canvas{display:block}</style>
<script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/addons/":"/three/examples/jsm/"}}</script>
<script type="module">
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setSize(${W}, ${H}); renderer.outputColorSpace = THREE.SRGBColorSpace; document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene(); scene.background = new THREE.Color(0xcfd6dc);
scene.add(new THREE.HemisphereLight(0xffffff, 0x9a9aa8, 1.5));
const key = new THREE.DirectionalLight(0xfff4e6, 1.3); key.position.set(-1, 1.5, 3); scene.add(key);
const gltf = await new GLTFLoader().loadAsync("/model.glb");
scene.add(gltf.scene);
const meshes = []; let head = null;
gltf.scene.traverse((o) => { if (o.isMesh) { o.frustumCulled = false; meshes.push(o); } if (o.name === "Head") head = o; });
const box = new THREE.Box3().setFromObject(gltf.scene);
const size = box.getSize(new THREE.Vector3()), centre = box.getCenter(new THREE.Vector3());
const camera = new THREE.PerspectiveCamera(24, ${W} / ${H}, 0.01, 50);
const top = box.max.y, lookY = top - size.y * 0.42;
const dist = (size.x * 0.62) / Math.tan(THREE.MathUtils.degToRad(12)) / (${W} / ${H});
camera.position.set(centre.x, lookY, box.max.z + dist); camera.lookAt(centre.x, lookY, centre.z);
const rest = head ? head.rotation.clone() : null;
window.frame = (f) => {
  for (const m of meshes) if (m.morphTargetDictionary) for (const [n, i] of Object.entries(m.morphTargetDictionary)) m.morphTargetInfluences[i] = Math.max(0, Math.min(1, f.weights[n] ?? 0));
  if (head) head.rotation.set(rest.x + f.pitch, rest.y + f.yaw, rest.z);
  gltf.scene.position.y = f.lift;
  renderer.render(scene, camera);
};
window.ready = true;
</script>`;
const server = createServer((req, res) => {
  const path = decodeURIComponent((req.url ?? "/").split("?")[0]);
  try {
    let body;
    if (path === "/") body = Buffer.from(html);
    else if (path === "/model.glb") body = readFileSync(model);
    else if (path.startsWith("/three/") && !path.includes("..")) body = readFileSync(join(three, path.slice(7)));
    else throw new Error("no");
    res.writeHead(200, { "content-type": path === "/" ? "text/html" : { ".js": "text/javascript", ".glb": "model/gltf-binary" }[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
const page = await browser.newPage({ viewport: { width: W, height: H } });
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.waitForFunction(() => window.ready, null, { timeout: 60_000 });
const dir = mkdtempSync(join(tmpdir(), "test-clip-"));
for (let i = 0; i < frames.length; i++) {
  await page.evaluate((f) => window.frame(f), frames[i]);
  writeFileSync(join(dir, `f${String(i).padStart(5, "0")}.jpg`), await page.screenshot({ type: "jpeg", quality: 92 }));
  if (i % 250 === 0) console.log(`  filmed ${i} of ${frames.length} frames`);
}
await browser.close();
server.close();
const enc = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(dir, "f%05d.jpg"), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20", "-movflags", "+faststart", out], { encoding: "utf8" });
rmSync(dir, { recursive: true, force: true });
if (enc.status !== 0) {
  console.error(`ffmpeg could not write the clip: ${enc.stderr}`);
  process.exit(1);
}
console.log(`wrote ${out}: ${(frames.length / FPS).toFixed(1)} seconds, ${frames.length} frames at ${FPS} a second, ${W}x${H}`);
