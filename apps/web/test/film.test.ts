import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cellOf, closedMouth, folderOf, mouthFor, mouthForLevel, parseFace, stepMouth, type FilmFace } from "../app/learn/avatar/film";
import { OCULUS_VISEMES } from "../app/learn/avatar/blendshapes";
import { wordToVisemes } from "../app/learn/avatar/visemes";
import { apply, compose, measure, plan as planClip, POINTS, SHAPE_TARGETS, similarity, STABLE } from "../../../tools/avatar/film/analyse.mjs";
import { SCRIPT_WORDS } from "../../../tools/avatar/film/script.mjs";

/** What the clip tool decides, as this test reads it (the tool itself is plain JavaScript). */
interface Made {
  size: number;
  crop: number[];
  reference: number;
  align: Array<number[] | null>;
  loop: { start: number; end: number; frames: number; fade: number; gap: number; blinks: number[] };
  mouth: { rect: number[]; shapes: Record<string, { frame: number; miss: number; still: boolean }> };
  warnings: string[];
}
const plan = (frames: unknown, fps: number, options?: unknown) => (planClip as (f: unknown, n: number, o?: unknown) => unknown)(frames, fps, options) as Made;

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const fixture = join(here, "fixtures", "film");
const face = JSON.parse(readFileSync(join(fixture, "face.json"), "utf8"));

describe("a filmed tutor: the player's rules", () => {
  it("reads the face file the clip tool wrote, and refuses anything else", () => {
    expect(parseFace(face)).not.toBeNull();
    for (const name of [face.idle.file, face.idle.alt, face.mouth.file, face.portrait]) expect(existsSync(join(fixture, name)), name).toBe(true);
    const bad = (change: (f: FilmFace) => void) => {
      const f = structuredClone(face) as FilmFace;
      change(f);
      return parseFace(f);
    };
    expect(parseFace(null)).toBeNull();
    expect(parseFace("face")).toBeNull();
    expect(bad((f) => ((f as { v: number }).v = 2))).toBeNull();
    expect(bad((f) => ((f as { size: unknown }).size = "big"))).toBeNull();
    expect(bad((f) => (f.mouth.rect = [400, 400, 200, 200]))).toBeNull(); // off the picture
    expect(bad((f) => (f.mouth.shapes = {}))).toBeNull();
    // A face file names files beside it. It cannot point the page anywhere else.
    expect(bad((f) => (f.mouth.file = "https://elsewhere.example/mouth.jpg"))).toBeNull();
    expect(bad((f) => (f.idle.file = "../../secrets.mp4"))).toBeNull();
    expect(bad((f) => (f.portrait = "a/b.jpg"))).toBeNull();
    expect(folderOf("/tutors/ada/face.json")).toBe("/tutors/ada/");
    expect(folderOf("face.json")).toBe("");
  });

  it("the stand-in was filmed with every shape, and the sheet has a place for each", () => {
    const parsed = parseFace(face)!;
    const shapes = OCULUS_VISEMES.filter((v) => v !== "sil");
    expect(Object.keys(parsed.mouth.shapes).sort()).toEqual([...shapes].sort());
    expect(cellOf(parsed, "PP")).toEqual([0, 0]);
    const [cw, ch] = parsed.mouth.cell;
    expect(cellOf(parsed, "kk")).toEqual([4 * cw, 0]);
    expect(cellOf(parsed, "CH")).toEqual([0, ch]);
    expect(cellOf(parsed, "sil")).toBeNull();
    // The words a tutor is asked to say pass through every shape, which is why those words.
    const said = new Set(SCRIPT_WORDS.flatMap((w: string) => wordToVisemes(w)));
    for (const v of shapes) expect(said.has(v), `no script word makes the shape ${v}`).toBe(true);
    expect(Object.keys(SHAPE_TARGETS).sort()).toEqual([...shapes].sort());
  });

  it("picks the mouth picture from the lip sync and the voice: closed in a pause, smaller when quiet", () => {
    const all = parseFace(face)!.mouth.shapes;
    const at = (from: string, to: string, blend: number) => ({ from, to, blend }) as Parameters<typeof mouthFor>[0];
    expect(mouthFor(at("aa", "E", 0.2), 0.9, all)).toBe("aa");
    expect(mouthFor(at("aa", "E", 0.5), 0.9, all)).toBe("E");
    // The voice is the truth: a pause closes the mouth whatever the plan says.
    expect(mouthFor(at("aa", "E", 0.2), 0.05, all)).toBeNull();
    expect(mouthFor(at("sil", "aa", 0.1), 0.9, all)).toBeNull();
    // Spoken softly, a wide shape is its smaller self.
    expect(mouthFor(at("aa", "E", 0), 0.3, all)).toBe("kk");
    expect(mouthFor(at("oh", "E", 0), 0.3, all)).toBe("RR");
    expect(mouthFor(at("PP", "E", 0), 0.3, all)).toBe("PP");
    // A shape that was never filmed falls to the nearest that was; with none, the resting mouth.
    expect(mouthFor(at("aa", "E", 0), 0.9, { kk: 0, E: 1 })).toBe("kk");
    expect(mouthFor(at("TH", "E", 0), 0.9, { nn: 0 })).toBe("nn");
    expect(mouthFor(at("TH", "E", 0), 0.9, { ou: 0 })).toBeNull();
    // With no words to go by, loudness alone: closed, a little, half, wide.
    expect([0.05, 0.2, 0.5, 0.9].map((k) => mouthForLevel(k, all))).toEqual([null, "nn", "kk", "aa"]);
    expect(mouthForLevel(0.9, { E: 0 })).toBe("E");
  });

  it("changes from one mouth picture to the next over about two frames of film, never with a cut", () => {
    let m = stepMouth(closedMouth, "aa", 16);
    expect(m).toEqual({ shown: "aa", prev: null, mix: 0 });
    m = stepMouth(m, "aa", 35);
    expect(m.mix).toBeCloseTo(0.5, 5);
    m = stepMouth(m, "aa", 35);
    expect(m).toEqual({ shown: "aa", prev: null, mix: 1 });
    expect(stepMouth(m, "aa", 100)).toBe(m); // settled: nothing to do
    // A new shape arrives: the one on screen becomes the one leaving.
    m = stepMouth(m, "E", 16);
    expect(m).toEqual({ shown: "E", prev: "aa", mix: 0 });
    // Interrupted before it is half way, the change starts again from the picture still mostly showing.
    m = stepMouth(stepMouth(m, "E", 14), "oh", 16);
    expect(m).toEqual({ shown: "oh", prev: "aa", mix: 0 });
    // Interrupted past half way, from the newer one.
    m = stepMouth(stepMouth({ shown: "E", prev: "aa", mix: 0 }, "E", 50), "oh", 16);
    expect(m).toEqual({ shown: "oh", prev: "E", mix: 0 });
    // Closing fades the last picture off the resting mouth.
    m = stepMouth({ shown: "aa", prev: null, mix: 1 }, null, 16);
    expect(m).toEqual({ shown: null, prev: "aa", mix: 0 });
    // Asked back for the picture it was leaving, there is nothing to fade.
    expect(stepMouth({ shown: "E", prev: "aa", mix: 0.2 }, "aa", 16)).toEqual({ shown: "aa", prev: "aa", mix: 1 });
    expect(stepMouth({ shown: "aa", prev: null, mix: 0.3 }, "aa", -50).mix).toBe(0.3);
  });
});

/**
 * A made-up clip, as numbers: a face the size and tilt we say, doing what
 * we say, frame by frame. The clip tool's decisions are checked on it.
 */
const EYE = 100;
function frameOf(o: { open?: number; width?: number; lips?: number; blink?: number; yaw?: number; lift?: number; shift?: [number, number]; scale?: number; roll?: number; brow?: number } = {}) {
  const open = o.open ?? 0, width = o.width ?? 0.5, yaw = o.yaw ?? 0;
  // A face in its own units (eye corners one apart), then placed in the picture.
  const local: Record<number, [number, number]> = {
    33: [-0.5, 0], 263: [0.5, 0], 133: [-0.18, 0], 362: [0.18, 0], 168: [0, -0.02], 6: [0, 0.1],
    1: [yaw, 0.42 + (o.lift ?? 0)], 2: [yaw * 0.6, 0.55],
    61: [-width / 2, 0.85], 291: [width / 2, 0.85],
    13: [0, 0.85 - open / 2], 14: [0, 0.85 + open / 2],
    0: [0, 0.85 - open / 2 - (o.lips ?? 0.09)], 17: [0, 0.85 + open / 2 + (o.lips ?? 0.09)],
    152: [0, 1.35 + open * 0.7], 234: [-0.75, 0.3], 454: [0.75, 0.3], 10: [0, -0.75],
  };
  const s = EYE * (o.scale ?? 1), r = o.roll ?? 0, [tx, ty] = o.shift ?? [0, 0];
  const points: Record<number, [number, number]> = {};
  for (const n of POINTS as number[]) {
    const [x, y] = local[n];
    points[n] = [360 + tx + s * (x * Math.cos(r) - y * Math.sin(r)), 400 + ty + s * (x * Math.sin(r) + y * Math.cos(r))];
  }
  return { points, blink: o.blink ?? 0.08, look: { browInnerUp: 0.3 + (o.brow ?? 0), mouthSmileLeft: 0.02, mouthSmileRight: 0.02 } };
}
const FPS = 25;
function clip(parts: Array<{ seconds: number; at: (t: number, i: number) => ReturnType<typeof frameOf> | null }>) {
  const frames: Array<ReturnType<typeof frameOf> | null> = [];
  for (const p of parts) for (let i = 0; i < Math.round(p.seconds * FPS); i++) frames.push(p.at(i / FPS, frames.length));
  return frames;
}
const drift = (t: number): [number, number] => [1.5 * Math.sin(t * 0.8), 1.0 * Math.sin(t * 0.5)];
const rest = (seconds: number, blinks: number[] = []) => ({ seconds, at: (t: number) => frameOf({ shift: drift(t), blink: blinks.some((b) => Math.abs(t - b) < 0.08) ? 0.85 : 0.08 }) });
const holding = (seconds: number, o: Parameters<typeof frameOf>[0]) => ({ seconds, at: () => frameOf(o) });
/** A clip that follows the script: rest, shapes held, an expression with the mouth shut, a wide mouth with the head turned. */
const good = () =>
  clip([
    rest(8, [2, 5]),
    holding(1, { open: 0.5, width: 0.5 }), // wide open, head straight
    holding(1, { open: 0.62, width: 0.5, yaw: 0.09 }), // wider still, but the head has turned
    holding(1, { open: 0.02, width: 0.5, lips: 0.05 }), // lips pressed
    holding(1, { open: 0.25, width: 0.65 }), // half open and drawn half wide: "E"
    holding(1, { open: 0.19, width: 0.32 }), // rounded and nearly closed: "ou"
    holding(1, { open: 0.37, width: 0.38 }), // rounded and open: "oh"
    holding(1, { open: 0.06, width: 0.8 }), // as wide as this mouth goes
    holding(1, { open: 0.1, width: 0.3 }), // as narrow as it goes
    holding(10, { brow: 0.5 }), // a long held look, mouth shut: not rest
    rest(2),
  ]);

describe("a filmed tutor: reading the clip", () => {
  it("lays one frame over another whatever the head did between them", () => {
    const from: Array<[number, number]> = [[0, 0], [2, 0], [0, 1], [3, 4]];
    const want = [1.2 * Math.cos(0.3), 1.2 * Math.sin(0.3), -1.2 * Math.sin(0.3), 1.2 * Math.cos(0.3), 7, -5];
    const to = from.map((p) => apply(want, p));
    const got = similarity(from, to) as number[];
    got.forEach((v, i) => expect(v).toBeCloseTo(want[i], 9));
    // One after another is the same as doing both.
    const second = [0.5, 0, 0, 0.5, 10, 20];
    expect(apply(compose(second, want), [3, 4])).toEqual(apply(second, apply(want, [3, 4])));
    // The same face nearer, tilted and elsewhere in the picture measures the same.
    const a = measure(frameOf({ open: 0.3, width: 0.6 }).points);
    const b = measure(frameOf({ open: 0.3, width: 0.6, scale: 1.7, roll: 0.2, shift: [80, -40] }).points);
    expect(b.open).toBeCloseTo(a.open, 9);
    expect(b.width).toBeCloseTo(a.width, 9);
    expect(b.yaw).toBeCloseTo(a.yaw, 9);
    expect(b.pitch).toBeCloseTo(a.pitch, 9);
    expect(b.roll - a.roll).toBeCloseTo(0.2, 9);
    expect(a.open).toBeCloseTo(0.3, 9);
  });

  it("finds the rest, loops it with its blinks, and never loops a held look", () => {
    const frames = good();
    const made = plan(frames, FPS, { source: { width: 720, height: 960 } });
    // The first eight seconds are the rest; the ten seconds of raised brows are longer, and are not it.
    expect(made.loop.start).toBeGreaterThanOrEqual(made.loop.fade);
    expect(made.loop.end).toBeLessThan(8 * FPS);
    expect(made.loop.frames).toBeGreaterThanOrEqual(4 * FPS);
    expect(made.loop.blinks.length).toBeGreaterThanOrEqual(1);
    // It starts and ends with the eyes open, on frames that look alike.
    expect(frames[made.loop.start]!.blink).toBeLessThan(0.2);
    expect(frames[made.loop.end]!.blink).toBeLessThan(0.2);
    expect(made.loop.gap).toBeLessThan(0.02);
    expect(made.reference).toBeLessThan(8 * FPS);
    // Nothing to say about the rest or the head. (This made-up clip holds only a few mouth shapes, and that is said.)
    expect(made.warnings.filter((w: string) => !/no good example of the mouth shape/.test(w))).toEqual([]);
    // Every frame is laid exactly over the reference: its skull points land on the reference's.
    const ref = frames[made.reference]!.points;
    for (const i of [0, 60, 230, 300, made.loop.end]) {
      for (const n of STABLE as number[]) {
        const [x, y] = apply(made.align[i]!, frames[i]!.points[n]);
        expect(Math.hypot(x - ref[n][0], y - ref[n][1])).toBeLessThan(1e-6);
      }
    }
  });

  it("takes each mouth shape from a frame where the head sits as at rest, and the mouth is held", () => {
    const frames = good();
    const made = plan(frames, FPS, { source: { width: 720, height: 960 } });
    const second = (name: string) => Math.floor(made.mouth.shapes[name].frame / FPS);
    // The widest mouth in the clip was filmed with the head turned. The straight one is used.
    expect(second("aa")).toBe(8);
    expect(made.mouth.shapes.aa.still).toBe(true);
    expect(second("PP")).toBe(10); // lips pressed, not merely shut
    expect(second("E")).toBe(11); // half open, drawn half wide
    expect(second("ou")).toBe(12); // rounded and nearly closed
    expect(second("oh")).toBe(13); // rounded and open
    // How good each is, is recorded: a held shape that matches is near zero.
    for (const name of ["E", "ou", "oh"]) expect(made.mouth.shapes[name].miss, name).toBeLessThan(0.08);
    // Not the first or last frame of a hold, where the mouth is still arriving or leaving.
    for (const name of ["aa", "E", "ou", "oh"]) {
      const at = made.mouth.shapes[name].frame % FPS;
      expect(at, name).toBeGreaterThan(0);
      expect(at, name).toBeLessThan(FPS - 1);
    }
  });

  it("frames head and shoulders, and puts the mouth box from under the nose to under the chin", () => {
    const frames = good();
    const made = plan(frames, FPS, { source: { width: 720, height: 960 } });
    expect(made.size).toBe(350); // 3.5 eye-widths of a 100 px eye: never enlarged beyond the footage
    const out = (n: number) => apply(compose(made.crop, made.align[made.reference]!), frames[made.reference]!.points[n]) as [number, number];
    const [x, y, w, h] = made.mouth.rect;
    for (const n of [61, 291, 13, 14, 152]) {
      const [px, py] = out(n);
      expect(px, `point ${n}`).toBeGreaterThan(x);
      expect(px).toBeLessThan(x + w);
      expect(py).toBeGreaterThan(y);
      expect(py).toBeLessThan(y + h);
    }
    expect(out(2)[1]).toBeLessThanOrEqual(y + 3); // the nose itself stays the video's
    expect(out(33)[1]).toBeLessThan(y); // and the eyes are well above the box
    expect(x + w).toBeLessThanOrEqual(made.size);
    expect(y + h).toBeLessThanOrEqual(made.size);
    // A face too near the edge is framed tighter, and said.
    const edged = plan(good().map((f) => (f ? { ...f, points: Object.fromEntries(Object.entries(f.points).map(([n, p]) => [n, [p[0] - 250, p[1]]])) } : f)), FPS, { source: { width: 720, height: 960 } });
    expect(edged.size).toBeLessThan(made.size);
    expect(edged.warnings.join(" ")).toMatch(/too near the edge/);
  });

  it("says what is wrong with a clip it cannot use, in words the person filming can act on", () => {
    expect(() => plan(clip([{ seconds: 30, at: () => null }]), FPS)).toThrow(/a face was found in only 0 of 750 frames/);
    // Talking from the first frame: no rest at all.
    expect(() => plan(clip([{ seconds: 30, at: (t) => frameOf({ open: 0.3 + 0.25 * Math.sin(t * 9) }) }]), FPS)).toThrow(/must begin with a few seconds of looking at the camera, mouth closed/);
    // Three seconds of rest is not enough to loop.
    expect(() => plan(clip([rest(3, [1]), holding(20, { open: 0.4 })]), FPS)).toThrow(/the longest stretch of rest is 3\.0 seconds; at least 5 are needed/);
    // Usable, with things the person should know.
    const stared = plan(clip([rest(8), holding(2, { open: 0.5 }), holding(2, { open: 0.1, width: 0.7 }), holding(2, { open: 0.2, width: 0.3 })]), FPS);
    expect(stared.warnings.join(" ")).toMatch(/no blink in it/);
    const restless = plan(clip([rest(8, [3]), { seconds: 30, at: (t) => frameOf({ open: 0.3, yaw: 0.2 * Math.sin(t) }) }]), FPS);
    expect(restless.warnings.join(" ")).toMatch(/keep the head still and the eyes on the lens/);
    // A frame or two with no face is passed over.
    const gappy = good();
    gappy[40] = null;
    gappy[300] = null;
    expect(plan(gappy, FPS).align[40]).toBeNull();
  });

  it("the blink line fits the face: lids that never score fully shut still blink", () => {
    // A face whose blinks only reach 0.3, as painted or heavy-lidded eyes do.
    const faint = clip([{ seconds: 8, at: (t) => frameOf({ shift: drift(t), blink: Math.abs(t - 3) < 0.08 ? 0.3 : 0.07 }) }, holding(2, { open: 0.5 }), holding(2, { open: 0.15, width: 0.7 }), holding(2, { open: 0.2, width: 0.3 })]);
    const made = plan(faint, FPS);
    expect(made.loop.blinks.length).toBe(1);
    expect(made.warnings.join(" ")).not.toMatch(/no blink/);
  });
});

describe("putting a filmed tutor live", () => {
  const tool = join(repo, "tools", "avatar", "film", "install-film.ts");
  const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), "install-film-"));
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config", "personas.json"), JSON.stringify({ personas: [{ id: "peter", name: "Peter", style: "founder" }] }, null, 2));
    return dir;
  };
  it("copies the files beside the site and names them on the tutor", () => {
    const dir = scratch();
    const out = execFileSync("node", [tool, "peter", fixture, "--repo", dir], { encoding: "utf8", stdio: "pipe" });
    expect(out).toMatch(/installed 5 files in apps\/web\/public\/tutors\/peter\//);
    for (const name of ["face.json", "idle.mp4", "idle.webm", "mouth.jpg", "portrait.jpg"]) expect(existsSync(join(dir, "apps", "web", "public", "tutors", "peter", name)), name).toBe(true);
    const persona = JSON.parse(readFileSync(join(dir, "config", "personas.json"), "utf8")).personas[0];
    expect(persona).toMatchObject({ id: "peter", name: "Peter", film: "/tutors/peter/face.json", portrait: "/tutors/peter/portrait.jpg" });
    rmSync(dir, { recursive: true, force: true });
  });
  it("refuses a folder with a file missing, a face file that does not read, and a tutor it does not know", () => {
    const dir = scratch();
    const partial = mkdtempSync(join(tmpdir(), "film-partial-"));
    cpSync(fixture, partial, { recursive: true });
    rmSync(join(partial, "mouth.jpg"));
    const run = (args: string[]) => spawnSync("node", [tool, ...args, "--repo", dir], { encoding: "utf8" });
    expect(run(["peter", partial]).stderr).toMatch(/not installed: missing from .*: mouth\.jpg/);
    writeFileSync(join(partial, "face.json"), "{}");
    expect(run(["peter", partial]).stderr).toMatch(/not a face file this version of the lesson page can play/);
    expect(run(["peter", join(partial, "nowhere")]).stderr).toMatch(/face\.json is missing or does not read/);
    expect(run(["nobody", fixture]).stderr).toMatch(/no tutor "nobody"; known: peter/);
    expect(JSON.parse(readFileSync(join(dir, "config", "personas.json"), "utf8")).personas[0].film).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
    rmSync(partial, { recursive: true, force: true });
  });
});
