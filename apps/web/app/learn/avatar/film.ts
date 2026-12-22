/**
 * A filmed tutor: the rules, with no browser in them.
 *
 * A person is filmed once and the clip is cut into a resting loop and one
 * picture of their mouth for each shape speech uses (tools/avatar/film).
 * While the tutor speaks, the lip sync that drives the 3D faces says which
 * shape the mouth is in at each instant; here that becomes which picture
 * to lay over the resting video, and how to change from one to the next
 * without a jump.
 */
import type { Viseme } from "./visemes";

/** The file the clip tool writes beside the video and the mouth sheet. */
export interface FilmFace {
  v: 1;
  /** The picture is square, this many pixels a side. */
  size: number;
  fps: number;
  idle: { file: string; alt?: string; frames: number };
  mouth: {
    file: string;
    /** Where the mouth pictures go on the face: x, y, width, height. */
    rect: [number, number, number, number];
    cols: number;
    cell: [number, number];
    /** Which picture on the sheet is which shape. */
    shapes: Partial<Record<Viseme, number>>;
  };
  portrait?: string;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** A face file read from the network: usable as it stands, or null. Never trusted further than its shape. */
export function parseFace(raw: unknown): FilmFace | null {
  const f = raw as Partial<FilmFace> | null;
  if (!f || f.v !== 1 || !isCount(f.size) || !isCount(f.fps)) return null;
  if (!f.idle || typeof f.idle.file !== "string" || !isCount(f.idle.frames)) return null;
  const m = f.mouth;
  if (!m || typeof m.file !== "string" || !Array.isArray(m.rect) || m.rect.length !== 4 || !m.rect.every((v) => typeof v === "number" && v >= 0)) return null;
  if (!isCount(m.cols) || !Array.isArray(m.cell) || !isCount(m.cell[0]) || !isCount(m.cell[1])) return null;
  if (m.rect[0] + m.rect[2] > f.size || m.rect[1] + m.rect[3] > f.size || m.rect[2] <= 0 || m.rect[3] <= 0) return null;
  if (!m.shapes || typeof m.shapes !== "object" || Object.keys(m.shapes).length === 0) return null;
  // File names only: a face file cannot point the page at another site or up out of its folder.
  for (const name of [f.idle.file, f.idle.alt, m.file, f.portrait]) {
    if (name !== undefined && !/^[\w.-]+$/.test(name)) return null;
  }
  return f as FilmFace;
}

/** Shapes that ask for a wide mouth, and the smaller shape of the same kind to use when the voice is quiet. */
const QUIETER: Partial<Record<Viseme, Viseme>> = { aa: "kk", oh: "RR", E: "ih", ou: "RR" };
/** When a shape was never filmed, the nearest one that usually is. */
const NEAREST: Partial<Record<Viseme, Viseme[]>> = {
  PP: ["nn"], FF: ["nn", "SS"], TH: ["DD", "nn"], DD: ["nn", "kk"], kk: ["DD"], CH: ["RR", "ou"], SS: ["ih", "nn"], nn: ["DD"],
  RR: ["CH", "ou"], aa: ["kk", "E"], E: ["ih", "aa"], ih: ["E", "SS"], oh: ["ou", "aa"], ou: ["oh", "RR"],
};

/**
 * The mouth picture for this instant, or null for the resting video's own
 * closed mouth.
 *
 * The lip sync gives the shape being left, the shape being reached and how
 * far along that is; the voice's loudness says how hard the shape is hit.
 * A pause in the voice closes the mouth whatever the plan says, and a
 * quiet voice gets the smaller version of an open shape, as a person
 * speaking softly barely opens theirs.
 */
export function mouthFor(shape: { from: Viseme; to: Viseme; blend: number }, intensity: number, has: Partial<Record<Viseme, number>>): Viseme | null {
  if (intensity < 0.12) return null;
  let v = shape.blend < 0.5 ? shape.from : shape.to;
  if (v === "sil") return null;
  if (intensity < 0.42 && QUIETER[v]) v = QUIETER[v]!;
  if (has[v] !== undefined) return v;
  for (const near of NEAREST[v] ?? []) if (has[near] !== undefined) return near;
  return null;
}

/** With no words to go by, only how loud the voice is: closed, a little, half, wide. */
export function mouthForLevel(intensity: number, has: Partial<Record<Viseme, number>>): Viseme | null {
  const v: Viseme | null = intensity < 0.12 ? null : intensity < 0.35 ? "nn" : intensity < 0.65 ? "kk" : "aa";
  if (v === null) return null;
  if (has[v] !== undefined) return v;
  for (const near of NEAREST[v] ?? []) if (has[near] !== undefined) return near;
  return null;
}

/** What is on the mouth right now: the picture arriving, the one leaving, and how far the change has got (0 to 1). */
export interface MouthFade {
  shown: Viseme | null;
  prev: Viseme | null;
  mix: number;
}

export const closedMouth: MouthFade = { shown: null, prev: null, mix: 1 };

/**
 * Move towards the wanted picture. A change takes `fadeMs`, about two
 * frames of film, which reads as the lips moving rather than a cut. A new
 * change that starts before the last one finished starts from whichever
 * picture is the more visible.
 */
export function stepMouth(state: MouthFade, want: Viseme | null, dtMs: number, fadeMs = 70): MouthFade {
  if (want !== state.shown) {
    const from = state.mix >= 0.5 ? state.shown : state.prev;
    return { shown: want, prev: from, mix: from === want ? 1 : 0 };
  }
  if (state.mix >= 1) return state;
  return { ...state, mix: Math.min(1, state.mix + Math.max(0, dtMs) / fadeMs) };
}

/** Where a shape's picture sits on the sheet: the corner of its cell. */
export function cellOf(face: FilmFace, v: Viseme): [number, number] | null {
  const i = face.mouth.shapes[v];
  if (i === undefined) return null;
  return [(i % face.mouth.cols) * face.mouth.cell[0], Math.floor(i / face.mouth.cols) * face.mouth.cell[1]];
}

/** The folder a face file lives in, so its neighbours can be fetched: "/tutors/ada/face.json" gives "/tutors/ada/". */
export function folderOf(faceUrl: string): string {
  return faceUrl.slice(0, faceUrl.lastIndexOf("/") + 1);
}
