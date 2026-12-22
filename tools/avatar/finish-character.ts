#!/usr/bin/env node
/**
 * Finish a face-fitted character.
 *
 * One way to make a tutor from a scan is to fit a ready-made animated face
 * (with the 52 ARKit controls, eyes, teeth and a tongue) onto the scan's
 * head and let it show through a hole cut in the scan. Tools that do the
 * fitting hand back a working file, not a finished one: several copies of
 * the scan lying on top of each other and over the new face, the donor
 * figure's whole body still attached, no bones, textures at full size.
 * It looks right in the tool that made it and wrong everywhere else.
 *
 * This takes that file and writes the character the lesson engine wants:
 *
 *   node tools/avatar/finish-character.ts fitted.glb tutor.glb [--body NAME] [--keep-normals]
 *
 *   1. finds the animated parts (every mesh with face controls) and, among
 *      the still ones, the scan that has the hole for the face; the other
 *      copies and loose patches are dropped. --body names it by hand.
 *   2. cuts the donor figure down to the face: only what lies around the
 *      part the controls move is kept, and whatever of it pokes out in
 *      front of the scan's own surface is removed, so no donor skin shows
 *      at the hairline or under the jaw.
 *   3. adds the six bones the contract names, resting unturned, and
 *      weights everything to them: the face, eyes, teeth and tongue ride
 *      the head; the scan blends from head to shoulders through the neck.
 *   4. brings textures to 2048 px, keeps transparency only where a
 *      texture really has it, and turns cut-out transparency into a hard
 *      edge so teeth are not drawn see-through.
 *   5. writes one .glb with the controls stored compactly, and prints
 *      what it did. Check the result with validate-glb.ts or the Studio.
 *
 * Needs only Node 22.18 or newer and this repository's packages. No
 * Blender, no GPU, nothing uploaded.
 *
 * What it cannot do: improve the fit. If the fitted face does not look
 * like the person, or its edge does not meet the scan, that is decided in
 * the fitting, before this.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

// ---------------------------------------------------------------- reading

interface Gltf {
  asset?: unknown;
  scene?: number;
  scenes?: Array<{ nodes?: number[] }>;
  nodes?: Array<{ name?: string; mesh?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }>;
  meshes?: Array<{ name?: string; primitives: Array<{ attributes: Record<string, number>; indices?: number; material?: number; targets?: Array<Record<string, number>>; mode?: number }>; extras?: { targetNames?: string[] } }>;
  materials?: Array<Record<string, unknown> & { name?: string; alphaMode?: string; alphaCutoff?: number; pbrMetallicRoughness?: { baseColorTexture?: { index: number } } }>;
  textures?: Array<{ source?: number; sampler?: number }>;
  images?: Array<{ name?: string; mimeType?: string; bufferView?: number; uri?: string }>;
  samplers?: unknown[];
  accessors: Array<{ bufferView?: number; byteOffset?: number; componentType: number; normalized?: boolean; count: number; type: string; sparse?: { count: number; indices: { bufferView: number; byteOffset?: number; componentType: number }; values: { bufferView: number; byteOffset?: number } } }>;
  bufferViews: Array<{ byteOffset?: number; byteLength: number; byteStride?: number }>;
  extensionsUsed?: string[];
}

const WIDTH: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

function openGlb(bytes: Uint8Array): { json: Gltf; bin: Buffer } {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) throw new Error("not a glTF binary (.glb) file");
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString("utf8")) as Gltf;
  const binAt = 20 + jsonLen;
  const bin = binAt + 8 <= buf.length ? buf.subarray(binAt + 8, binAt + 8 + buf.readUInt32LE(binAt)) : Buffer.alloc(0);
  return { json, bin };
}

/** Any accessor as plain numbers, whatever it was stored as. */
function readAccessor(json: Gltf, bin: Buffer, index: number): Float32Array {
  const a = json.accessors[index];
  const width = WIDTH[a.type];
  const out = new Float32Array(a.count * width);
  const read = (at: number, type: number): number => {
    switch (type) {
      case 5120: return bin.readInt8(at);
      case 5121: return bin.readUInt8(at);
      case 5122: return bin.readInt16LE(at);
      case 5123: return bin.readUInt16LE(at);
      case 5125: return bin.readUInt32LE(at);
      default: return bin.readFloatLE(at);
    }
  };
  const scale = a.normalized ? ({ 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 } as Record<number, number>)[a.componentType] ?? 1 : 1;
  if (a.bufferView !== undefined) {
    const view = json.bufferViews[a.bufferView];
    const size = BYTES[a.componentType];
    const stride = view.byteStride ?? size * width;
    const base = (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
    for (let i = 0; i < a.count; i++) for (let c = 0; c < width; c++) out[i * width + c] = read(base + i * stride + c * size, a.componentType) / scale;
  }
  if (a.sparse) {
    const iv = json.bufferViews[a.sparse.indices.bufferView];
    const vv = json.bufferViews[a.sparse.values.bufferView];
    const ia = (iv.byteOffset ?? 0) + (a.sparse.indices.byteOffset ?? 0);
    const va = (vv.byteOffset ?? 0) + (a.sparse.values.byteOffset ?? 0);
    const isz = BYTES[a.sparse.indices.componentType];
    const vsz = BYTES[a.componentType];
    for (let k = 0; k < a.sparse.count; k++) {
      const i = read(ia + k * isz, a.sparse.indices.componentType);
      for (let c = 0; c < width; c++) out[i * width + c] = read(va + (k * width + c) * vsz, a.componentType) / scale;
    }
  }
  return out;
}

// ------------------------------------------------------------------ parts

export interface Part {
  name: string;
  material: number | undefined;
  pos: Float32Array;
  nrm: Float32Array | null;
  uv: Float32Array | null;
  idx: Uint32Array;
  targets: Array<{ name: string; dpos: Float32Array; dnrm: Float32Array | null }>;
  /** Filled in when the skeleton is built: how far each vertex follows the head, 0 to 1. */
  head?: Float32Array;
}

type Mat4 = number[];
const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function mul(a: Mat4, b: Mat4): Mat4 {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
function local(n: NonNullable<Gltf["nodes"]>[number]): Mat4 {
  if (n.matrix) return n.matrix;
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale ?? [1, 1, 1];
  const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

/** Every drawn piece of the file, in the file's world space, with nothing shared between them. */
function readParts(json: Gltf, bin: Buffer): Part[] {
  const parts: Part[] = [];
  const nodes = json.nodes ?? [];
  const visit = (index: number, parent: Mat4) => {
    const node = nodes[index];
    const world = mul(parent, local(node));
    if (node.mesh !== undefined) {
      const mesh = json.meshes![node.mesh];
      const names = mesh.extras?.targetNames ?? [];
      const still = world.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-9);
      mesh.primitives.forEach((prim, pi) => {
        if ((prim.mode ?? 4) !== 4 || prim.attributes.POSITION === undefined) return;
        const pos = readAccessor(json, bin, prim.attributes.POSITION);
        const nrm = prim.attributes.NORMAL !== undefined ? readAccessor(json, bin, prim.attributes.NORMAL) : null;
        const uv = prim.attributes.TEXCOORD_0 !== undefined ? readAccessor(json, bin, prim.attributes.TEXCOORD_0) : null;
        const count = pos.length / 3;
        const idx = prim.indices !== undefined ? Uint32Array.from(readAccessor(json, bin, prim.indices)) : Uint32Array.from({ length: count }, (_, i) => i);
        const targets = (prim.targets ?? []).map((t, ti) => ({
          name: names[ti] ?? `target_${ti}`,
          dpos: t.POSITION !== undefined ? readAccessor(json, bin, t.POSITION) : new Float32Array(count * 3),
          dnrm: t.NORMAL !== undefined ? readAccessor(json, bin, t.NORMAL) : null,
        }));
        if (!still) {
          // Bake the node's placement into the vertices, so every part ends up at the root, as a skin needs.
          const pt = (v: Float32Array, i: number, w: number) => {
            const x = v[i * 3], y = v[i * 3 + 1], z = v[i * 3 + 2];
            v[i * 3] = world[0] * x + world[4] * y + world[8] * z + world[12] * w;
            v[i * 3 + 1] = world[1] * x + world[5] * y + world[9] * z + world[13] * w;
            v[i * 3 + 2] = world[2] * x + world[6] * y + world[10] * z + world[14] * w;
          };
          for (let i = 0; i < count; i++) {
            pt(pos, i, 1);
            if (nrm) pt(nrm, i, 0);
            for (const t of targets) {
              pt(t.dpos, i, 0);
              if (t.dnrm) pt(t.dnrm, i, 0);
            }
          }
        }
        const base = mesh.name || node.name || `mesh_${node.mesh}`;
        parts.push({ name: mesh.primitives.length > 1 ? `${base}_${pi}` : base, material: prim.material, pos, nrm, uv, idx, targets });
      });
    }
    for (const child of node.children ?? []) visit(child, world);
  };
  for (const root of json.scenes?.[json.scene ?? 0]?.nodes ?? nodes.map((_, i) => i)) visit(root, IDENTITY);
  return parts;
}

// --------------------------------------------------------------- geometry

/** 0 at `lo`, 1 at `hi`, eased; `lo` may be the larger, for a fade the other way. */
function smooth(lo: number, hi: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
}

interface Box { min: number[]; max: number[] }
const emptyBox = (): Box => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
function grow(box: Box, v: Float32Array, i: number) {
  for (let c = 0; c < 3; c++) {
    if (v[i * 3 + c] < box.min[c]) box.min[c] = v[i * 3 + c];
    if (v[i * 3 + c] > box.max[c]) box.max[c] = v[i * 3 + c];
  }
}
const inside = (box: Box, x: number, y: number, z: number) => x >= box.min[0] && x <= box.max[0] && y >= box.min[1] && y <= box.max[1] && z >= box.min[2] && z <= box.max[2];

/** How far each vertex is moved by the controls at most: where the face is. */
function reach(part: Part): Float32Array {
  const out = new Float32Array(part.pos.length / 3);
  for (const t of part.targets) {
    for (let i = 0; i < out.length; i++) {
      const d = Math.hypot(t.dpos[i * 3], t.dpos[i * 3 + 1], t.dpos[i * 3 + 2]);
      if (d > out[i]) out[i] = d;
    }
  }
  return out;
}

/** Is there a triangle of this part in front of the point, looking at the face from the front (+z)? */
function coveredFromFront(part: Part, x: number, y: number, z: number): boolean {
  const p = part.pos;
  for (let t = 0; t < part.idx.length; t += 3) {
    const a = part.idx[t] * 3, b = part.idx[t + 1] * 3, c = part.idx[t + 2] * 3;
    const d = (p[b + 1] - p[c + 1]) * (p[a] - p[c]) + (p[c] - p[b]) * (p[a + 1] - p[c + 1]);
    if (Math.abs(d) < 1e-14) continue;
    const u = ((p[b + 1] - p[c + 1]) * (x - p[c]) + (p[c] - p[b]) * (y - p[c + 1])) / d;
    const v = ((p[c + 1] - p[a + 1]) * (x - p[c]) + (p[a] - p[c]) * (y - p[c + 1])) / d;
    const w = 1 - u - v;
    if (u < 0 || v < 0 || w < 0) continue;
    if (u * p[a + 2] + v * p[b + 2] + w * p[c + 2] > z) return true;
  }
  return false;
}

/**
 * Smooth shading normals worked out from the surface itself. Points that
 * share a place share a normal, so a seam in the picture layout does not
 * become a crease in the light. `guide` (the normals the file came with)
 * only settles which side is the outside.
 */
export function surfaceNormals(pos: Float32Array, idx: Uint32Array, guide: Float32Array | null): Float32Array {
  const count = pos.length / 3;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < pos.length; i++) {
    if (pos[i] < lo) lo = pos[i];
    if (pos[i] > hi) hi = pos[i];
  }
  const step = Math.max(1e-9, (hi - lo) * 1e-6);
  const slot = new Int32Array(count);
  const seen = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const key = `${Math.round(pos[i * 3] / step)},${Math.round(pos[i * 3 + 1] / step)},${Math.round(pos[i * 3 + 2] / step)}`;
    let at = seen.get(key);
    if (at === undefined) seen.set(key, (at = seen.size));
    slot[i] = at;
  }
  const sum = new Float64Array(seen.size * 3);
  let agree = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    // The cross product's length is twice the triangle's area, so big triangles count for more.
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    for (const v of [idx[t], idx[t + 1], idx[t + 2]]) for (let k = 0; k < 3; k++) sum[slot[v] * 3 + k] += n[k];
    if (guide) for (let k = 0; k < 3; k++) agree += n[k] * (guide[a + k] + guide[b + k] + guide[c + k]);
  }
  const sign = agree < 0 ? -1 : 1;
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const x = sum[slot[i] * 3], y = sum[slot[i] * 3 + 1], z = sum[slot[i] * 3 + 2];
    const len = Math.hypot(x, y, z);
    if (len > 0) out.set([(sign * x) / len, (sign * y) / len, (sign * z) / len], i * 3);
    else if (guide) out.set(guide.subarray(i * 3, i * 3 + 3), i * 3);
    else out[i * 3 + 2] = 1;
  }
  return out;
}

/** How well a part's stored normals match its own surface: 1 is exactly, 0 is at right angles on average. */
export function normalsAgreement(part: Part): number {
  if (!part.nrm) return 0;
  const real = surfaceNormals(part.pos, part.idx, part.nrm);
  let dot = 0;
  for (let i = 0; i < real.length; i += 3) dot += real[i] * part.nrm[i] + real[i + 1] * part.nrm[i + 1] + real[i + 2] * part.nrm[i + 2];
  return dot / (real.length / 3);
}

/** Drop the triangles a rule rejects, then the vertices nothing uses any more. */
function keepTriangles(part: Part, keep: (a: number, b: number, c: number) => boolean): number {
  const kept: number[] = [];
  for (let t = 0; t < part.idx.length; t += 3) if (keep(part.idx[t], part.idx[t + 1], part.idx[t + 2])) kept.push(part.idx[t], part.idx[t + 1], part.idx[t + 2]);
  const removed = (part.idx.length - kept.length) / 3;
  if (!removed) return 0;
  const map = new Int32Array(part.pos.length / 3).fill(-1);
  let n = 0;
  for (const i of kept) if (map[i] < 0) map[i] = n++;
  const pick = (src: Float32Array, width: number) => {
    const out = new Float32Array(n * width);
    for (let i = 0; i < map.length; i++) if (map[i] >= 0) for (let c = 0; c < width; c++) out[map[i] * width + c] = src[i * width + c];
    return out;
  };
  part.pos = pick(part.pos, 3);
  part.nrm = part.nrm && pick(part.nrm, 3);
  part.uv = part.uv && pick(part.uv, 2);
  for (const t of part.targets) {
    t.dpos = pick(t.dpos, 3);
    t.dnrm = t.dnrm && pick(t.dnrm, 3);
  }
  part.idx = Uint32Array.from(kept, (i) => map[i]);
  return removed;
}

/**
 * The donor's triangles that stick out in front of the scan's own surface:
 * a point counts as sticking out when it sits squarely over one of the
 * scan's triangles, on the outer side, within `depth`. Points over the
 * hole sit over no triangle, so the face itself is never touched.
 */
function pokingThrough(face: Part, body: Part, region: Box, depth: number): { poke: Uint8Array; out: Float32Array } {
  const cell = depth * 2;
  const key = (x: number, y: number, z: number) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  const grid = new Map<string, number[]>();
  const p = body.pos;
  const tris: Array<{ a: number; b: number; c: number; n: number[] }> = [];
  for (let t = 0; t < body.idx.length; t += 3) {
    const a = body.idx[t] * 3, b = body.idx[t + 1] * 3, c = body.idx[t + 2] * 3;
    const cx = (p[a] + p[b] + p[c]) / 3, cy = (p[a + 1] + p[b + 1] + p[c + 1]) / 3, cz = (p[a + 2] + p[b + 2] + p[c + 2]) / 3;
    if (!inside(region, cx, cy, cz)) continue;
    const e1 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const e2 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    let n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const len = Math.hypot(n[0], n[1], n[2]);
    if (len < 1e-14) continue;
    n = n.map((v) => v / len);
    // Outward is whichever way the scan's own shading normals point.
    if (body.nrm) {
      const m = [0, 1, 2].map((k) => body.nrm![a + k] + body.nrm![b + k] + body.nrm![c + k]);
      if (n[0] * m[0] + n[1] * m[1] + n[2] * m[2] < 0) n = n.map((v) => -v);
    }
    const id = tris.push({ a, b, c, n }) - 1;
    const lo = [0, 1, 2].map((k) => Math.floor((Math.min(p[a + k], p[b + k], p[c + k]) - depth) / cell));
    const hi = [0, 1, 2].map((k) => Math.floor((Math.max(p[a + k], p[b + k], p[c + k]) + depth) / cell));
    for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) {
      const k = `${x},${y},${z}`;
      (grid.get(k) ?? grid.set(k, []).get(k)!).push(id);
    }
  }
  const poke = new Uint8Array(face.pos.length / 3);
  // For each such vertex: the way out of the scan (x, y, z) and how far out it is.
  const out = new Float32Array(poke.length * 4);
  const q = face.pos;
  for (let i = 0; i < poke.length; i++) {
    const x = q[i * 3], y = q[i * 3 + 1], z = q[i * 3 + 2];
    let best = Infinity;
    for (const id of grid.get(key(x, y, z)) ?? []) {
      const { a, b, c, n } = tris[id];
      const d = (x - p[a]) * n[0] + (y - p[a + 1]) * n[1] + (z - p[a + 2]) * n[2];
      if (d < -depth * 0.04 || d > depth) continue;
      // The foot of the perpendicular, tested against the triangle.
      const fx = x - d * n[0], fy = y - d * n[1], fz = z - d * n[2];
      const v0 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const v1 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
      const v2 = [fx - p[a], fy - p[a + 1], fz - p[a + 2]];
      const d00 = v0[0] * v0[0] + v0[1] * v0[1] + v0[2] * v0[2], d01 = v0[0] * v1[0] + v0[1] * v1[1] + v0[2] * v1[2], d11 = v1[0] * v1[0] + v1[1] * v1[1] + v1[2] * v1[2];
      const d20 = v2[0] * v0[0] + v2[1] * v0[1] + v2[2] * v0[2], d21 = v2[0] * v1[0] + v2[1] * v1[1] + v2[2] * v1[2];
      const den = d00 * d11 - d01 * d01;
      if (Math.abs(den) < 1e-20) continue;
      const v = (d11 * d20 - d01 * d21) / den, w = (d00 * d21 - d01 * d20) / den;
      if (v >= -0.02 && w >= -0.02 && v + w <= 1.02 && Math.abs(d) < best) {
        best = Math.abs(d);
        poke[i] = 1;
        out.set([n[0], n[1], n[2], d], i * 4);
      }
    }
  }
  return { poke, out };
}

/**
 * A baked skin picture is black wherever the bake did not reach. Left so,
 * any donor skin that shows at the edge of the face shows black. This
 * spreads the nearest real colour into the unbaked background, as a bake
 * is normally finished. Only large black areas count as background: dark
 * details such as brows and lashes are small and are left alone.
 * Returns null when the picture has no such background.
 */
export function fillBakeBackground(rgb: Buffer, width: number, height: number, channels: number): { filled: number } | null {
  const background = findBakeBackground(rgb, width, height, channels);
  return background ? { filled: spreadInto(rgb, width, height, channels, background) } : null;
}

/** The unbaked part of a baked picture: its large black areas, one flag per point. Null when there is none. */
export function findBakeBackground(rgb: Buffer, width: number, height: number, channels: number): Uint8Array | null {
  const n = width * height;
  const dark = new Uint8Array(n);
  let darkCount = 0;
  for (let i = 0; i < n; i++) {
    const o = i * channels;
    if (Math.max(rgb[o], rgb[o + 1], rgb[o + 2]) <= 10) {
      dark[i] = 1;
      darkCount++;
    }
  }
  if (darkCount < n * 0.15) return null;
  // Background is the dark area connected to itself in big pieces; label pieces by flood fill.
  const label = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  const background = new Uint8Array(n);
  for (let start = 0; start < n; start++) {
    if (!dark[start] || label[start] >= 0) continue;
    let top = 0, count = 0;
    stack[top++] = start;
    label[start] = start;
    const members: number[] = [];
    while (top) {
      const i = stack[--top];
      count++;
      if (members.length < n) members.push(i);
      const x = i % width;
      if (x > 0 && dark[i - 1] && label[i - 1] < 0) { label[i - 1] = start; stack[top++] = i - 1; }
      if (x < width - 1 && dark[i + 1] && label[i + 1] < 0) { label[i + 1] = start; stack[top++] = i + 1; }
      if (i >= width && dark[i - width] && label[i - width] < 0) { label[i - width] = start; stack[top++] = i - width; }
      if (i < n - width && dark[i + width] && label[i + width] < 0) { label[i + width] = start; stack[top++] = i + width; }
    }
    if (count >= n * 0.005) for (const i of members) background[i] = 1;
  }
  let any = 0;
  for (let i = 0; i < n; i++) any += background[i];
  return any > 0 && any < n ? background : null;
}

/** Spread colour outwards from the real picture into the flagged points, nearest first. Returns how many it filled. */
export function spreadInto(rgb: Buffer, width: number, height: number, channels: number, background: Uint8Array): number {
  const n = width * height;
  let filled = 0;
  const queue = new Int32Array(n);
  let head = 0, tail = 0;
  for (let i = 0; i < n; i++) if (!background[i]) queue[tail++] = i;
  if (tail === 0 || tail === n) return 0;
  const take = (to: number, from: number) => {
    background[to] = 0;
    for (let c = 0; c < 3; c++) rgb[to * channels + c] = rgb[from * channels + c];
    queue[tail++] = to;
    filled++;
  };
  while (head < tail) {
    const i = queue[head++];
    const x = i % width;
    if (x > 0 && background[i - 1]) take(i - 1, i);
    if (x < width - 1 && background[i + 1]) take(i + 1, i);
    if (i >= width && background[i - width]) take(i - width, i);
    if (i < n - width && background[i + width]) take(i + width, i);
  }
  return filled;
}

/** The point of triangle (a, b, c) nearest to p, as weights of the three corners. */
function nearestOnTriangle(p: number[], a: number[], b: number[], c: number[]): number[] {
  const sub = (u: number[], v: number[]) => [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
  const dot = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return [1, 0, 0];
  const bp = sub(p, b);
  const d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return [0, 1, 0];
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return [1 - v, v, 0];
  }
  const cp = sub(p, c);
  const d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return [0, 0, 1];
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return [1 - w, 0, w];
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return [0, 1 - w, w];
  }
  const den = 1 / (va + vb + vc);
  return [1 - vb * den - vc * den, vb * den, vc * den];
}

interface Picture { data: Buffer; width: number; height: number; channels: number }

/** A way to ask a mesh for its surface point nearest to p, within `reach`. Null when nothing is that near. */
function nearestFinder(part: Part, reach: number): (p: number[]) => { distance: number; a: number; b: number; c: number; k: number[] } | null {
  const cell = reach * 2;
  const grid = new Map<string, number[]>();
  const sp = part.pos;
  for (let t = 0; t < part.idx.length; t += 3) {
    const a = part.idx[t] * 3, b = part.idx[t + 1] * 3, c = part.idx[t + 2] * 3;
    const lo = [0, 1, 2].map((k) => Math.floor((Math.min(sp[a + k], sp[b + k], sp[c + k]) - reach) / cell));
    const hi = [0, 1, 2].map((k) => Math.floor((Math.max(sp[a + k], sp[b + k], sp[c + k]) + reach) / cell));
    if ((hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1) > 512) continue; // a huge triangle is not skin detail
    for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) {
      const k = `${x},${y},${z}`;
      (grid.get(k) ?? grid.set(k, []).get(k)!).push(t);
    }
  }
  return (p) => {
    let best = reach * reach;
    let found: { distance: number; a: number; b: number; c: number; k: number[] } | null = null;
    for (const t of grid.get(`${Math.floor(p[0] / cell)},${Math.floor(p[1] / cell)},${Math.floor(p[2] / cell)}`) ?? []) {
      const a = part.idx[t], b = part.idx[t + 1], c = part.idx[t + 2];
      const A = [sp[a * 3], sp[a * 3 + 1], sp[a * 3 + 2]], B = [sp[b * 3], sp[b * 3 + 1], sp[b * 3 + 2]], C = [sp[c * 3], sp[c * 3 + 1], sp[c * 3 + 2]];
      const k = nearestOnTriangle(p, A, B, C);
      const d = (k[0] * A[0] + k[1] * B[0] + k[2] * C[0] - p[0]) ** 2 + (k[0] * A[1] + k[1] * B[1] + k[2] * C[1] - p[1]) ** 2 + (k[0] * A[2] + k[1] * B[2] + k[2] * C[2] - p[2]) ** 2;
      if (d < best) {
        best = d;
        found = { distance: Math.sqrt(d), a, b, c, k };
      }
    }
    return found;
  };
}

/**
 * Colour the face's skin picture from the scan itself where the two must agree.
 *
 * Each point of the picture belongs to a point on the face's surface, and
 * the scan's surface nearest to that point, within `reach`, has a colour.
 * That colour is used:
 *   - in full wherever the picture was never baked (its black background);
 *   - blended in around the edge of the face, strongest at the rim of the
 *     hole in the body and fading out over `band`, so that at the join the
 *     face shows exactly what the scan shows (skin, hairline, neck) and
 *     the middle of the face keeps the bake it came with.
 * Returns how many points were coloured or blended.
 */
export function bakeFromScan(target: Picture, background: Uint8Array, face: Part, scan: Part, source: Picture, reach: number, rim?: { body: Part; band: number }): { filled: number; blended: number; tone: number[] | null } {
  if (!face.uv || !scan.uv) return { filled: 0, blended: 0, tone: null };
  const onScan = nearestFinder(scan, reach);
  const onBody = rim ? nearestFinder(rim.body, rim.band) : null;
  const { width, height, channels } = target;
  let tone: number[] | null = null;
  const sample = (u: number, v: number, out: number[]) => {
    const x = Math.min(source.width - 1, Math.max(0, (u - Math.floor(u)) * source.width - 0.5));
    const y = Math.min(source.height - 1, Math.max(0, (v - Math.floor(v)) * source.height - 0.5));
    const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(source.width - 1, x0 + 1), y1 = Math.min(source.height - 1, y0 + 1);
    const fx = x - x0, fy = y - y0;
    for (let c = 0; c < 3; c++) {
      const at = (xx: number, yy: number) => source.data[(yy * source.width + xx) * source.channels + c];
      out[c] = (at(x0, y0) * (1 - fx) + at(x1, y0) * fx) * (1 - fy) + (at(x0, y1) * (1 - fx) + at(x1, y1) * fx) * fy;
    }
  };
  let filled = 0, blended = 0;
  const done = new Uint8Array(width * height);
  const fp = face.pos, fuv = face.uv, suv = scan.uv, rgb = [0, 0, 0];

  // First, the tone. A bake often comes out darker or duller than the scan it was taken from, and then the
  // face reads as a patch however well its edge is hidden. Where the two surfaces lie together, the baked
  // colour and the scan's colour are the same skin: the typical ratio between them, colour by colour, is
  // how far the bake is off, and the whole bake is brought back by it.
  const close = nearestFinder(scan, reach * 0.12);
  const ratios: number[][] = [[], [], []];
  for (let t = 0; t < face.idx.length; t += 3) {
    const ia = face.idx[t], ib = face.idx[t + 1], ic = face.idx[t + 2];
    const mx = ((fuv[ia * 2] + fuv[ib * 2] + fuv[ic * 2]) / 3) * width, my = ((fuv[ia * 2 + 1] + fuv[ib * 2 + 1] + fuv[ic * 2 + 1]) / 3) * height;
    const i = Math.min(height - 1, Math.max(0, Math.floor(my))) * width + Math.min(width - 1, Math.max(0, Math.floor(mx)));
    if (background[i]) continue;
    const mine = [0, 1, 2].map((c) => target.data[i * channels + c]);
    if (Math.max(...mine) < 60) continue; // brows, lashes, nostrils: not skin tone
    const hit = close([0, 1, 2].map((k) => (fp[ia * 3 + k] + fp[ib * 3 + k] + fp[ic * 3 + k]) / 3));
    if (!hit) continue;
    sample(hit.k[0] * suv[hit.a * 2] + hit.k[1] * suv[hit.b * 2] + hit.k[2] * suv[hit.c * 2], hit.k[0] * suv[hit.a * 2 + 1] + hit.k[1] * suv[hit.b * 2 + 1] + hit.k[2] * suv[hit.c * 2 + 1], rgb);
    if (Math.max(...rgb) < 60) continue;
    for (let c = 0; c < 3; c++) if (mine[c] > 8) ratios[c].push(rgb[c] / mine[c]);
  }
  if (ratios[0].length >= 200) {
    const gain = ratios.map((r) => r.sort((x, y) => x - y)[Math.floor(r.length / 2)]).map((g) => Math.max(0.6, Math.min(1.8, g)));
    if (gain.some((g) => Math.abs(g - 1) > 0.03)) {
      for (let i = 0; i < width * height; i++) {
        if (background[i]) continue;
        for (let c = 0; c < 3; c++) target.data[i * channels + c] = Math.min(255, Math.round(target.data[i * channels + c] * gain[c]));
      }
      tone = gain;
    }
  }

  for (let t = 0; t < face.idx.length; t += 3) {
    const ia = face.idx[t], ib = face.idx[t + 1], ic = face.idx[t + 2];
    const ax = fuv[ia * 2] * width, ay = fuv[ia * 2 + 1] * height;
    const bx = fuv[ib * 2] * width, by = fuv[ib * 2 + 1] * height;
    const cx = fuv[ic * 2] * width, cy = fuv[ic * 2 + 1] * height;
    const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(den) < 1e-9) continue;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx))), x1 = Math.min(width - 1, Math.ceil(Math.max(ax, bx, cx)));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy))), y1 = Math.min(height - 1, Math.ceil(Math.max(ay, by, cy)));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = y * width + x;
        if (done[i]) continue;
        const u = ((by - cy) * (x + 0.5 - cx) + (cx - bx) * (y + 0.5 - cy)) / den;
        const v = ((cy - ay) * (x + 0.5 - cx) + (ax - cx) * (y + 0.5 - cy)) / den;
        const w = 1 - u - v;
        if (u < -0.01 || v < -0.01 || w < -0.01) continue;
        const p = [0, 1, 2].map((k) => u * fp[ia * 3 + k] + v * fp[ib * 3 + k] + w * fp[ic * 3 + k]);
        // How much of the scan's colour this point takes: all of it where nothing was baked, a share near the rim.
        let share = background[i] ? 1 : 0;
        if (!share && onBody) {
          const near = onBody(p);
          if (near) share = smooth(rim!.band, rim!.band * 0.35, near.distance);
        }
        if (share <= 0) continue;
        const hit = onScan(p);
        if (!hit) continue;
        sample(hit.k[0] * suv[hit.a * 2] + hit.k[1] * suv[hit.b * 2] + hit.k[2] * suv[hit.c * 2], hit.k[0] * suv[hit.a * 2 + 1] + hit.k[1] * suv[hit.b * 2 + 1] + hit.k[2] * suv[hit.c * 2 + 1], rgb);
        for (let c = 0; c < 3; c++) target.data[i * channels + c] = Math.round(rgb[c] * share + target.data[i * channels + c] * (1 - share));
        done[i] = 1;
        if (background[i]) {
          background[i] = 0;
          filled++;
        } else blended++;
      }
    }
  }
  return { filled, blended, tone };
}

// ---------------------------------------------------------------- writing

const align4 = (n: number) => (n + 3) & ~3;

class Writer {
  chunks: Buffer[] = [];
  views: Array<Record<string, number>> = [];
  accessors: Array<Record<string, unknown>> = [];
  length = 0;
  view(bytes: Buffer, target?: number): number {
    const padded = Buffer.alloc(align4(bytes.length));
    bytes.copy(padded);
    this.chunks.push(padded);
    this.views.push({ buffer: 0, byteOffset: this.length, byteLength: bytes.length, ...(target ? { target } : {}) });
    this.length += padded.length;
    return this.views.length - 1;
  }
  floats(data: Float32Array, type: string, bounds = false, target?: number): number {
    const width = WIDTH[type];
    const acc: Record<string, unknown> = { bufferView: this.view(Buffer.from(data.buffer, data.byteOffset, data.byteLength), target), componentType: 5126, count: data.length / width, type };
    if (bounds) {
      const min = new Array<number>(width).fill(Infinity), max = new Array<number>(width).fill(-Infinity);
      for (let i = 0; i < data.length; i++) {
        if (data[i] < min[i % width]) min[i % width] = data[i];
        if (data[i] > max[i % width]) max[i % width] = data[i];
      }
      acc.min = min;
      acc.max = max;
    }
    return this.accessors.push(acc) - 1;
  }
  /** A control's movement, stored only where it is not zero when that is the smaller way. */
  delta(pos: Float32Array, nrm: Float32Array | null): { POSITION: number; NORMAL?: number } {
    const count = pos.length / 3;
    const moved: number[] = [];
    for (let i = 0; i < count; i++) {
      if (Math.abs(pos[i * 3]) + Math.abs(pos[i * 3 + 1]) + Math.abs(pos[i * 3 + 2]) > 1e-7) moved.push(i);
    }
    const bounds = (data: Float32Array) => {
      const min = [0, 0, 0], max = [0, 0, 0];
      for (let i = 0; i < data.length; i++) {
        if (data[i] < min[i % 3]) min[i % 3] = data[i];
        if (data[i] > max[i % 3]) max[i % 3] = data[i];
      }
      return { min, max };
    };
    if (moved.length > count * 0.6) {
      const out: { POSITION: number; NORMAL?: number } = { POSITION: this.floats(pos, "VEC3", true) };
      if (nrm) out.NORMAL = this.floats(nrm, "VEC3");
      return out;
    }
    const sparse = (data: Float32Array, withBounds: boolean) => {
      const acc: Record<string, unknown> = { componentType: 5126, count, type: "VEC3", ...(withBounds ? bounds(data) : {}) };
      if (moved.length) {
        const wide = count > 65535;
        const indices = wide ? Buffer.from(Uint32Array.from(moved).buffer) : Buffer.from(Uint16Array.from(moved).buffer);
        const values = new Float32Array(moved.length * 3);
        moved.forEach((i, k) => values.set(data.subarray(i * 3, i * 3 + 3), k * 3));
        acc.sparse = {
          count: moved.length,
          indices: { bufferView: this.view(indices), componentType: wide ? 5125 : 5123 },
          values: { bufferView: this.view(Buffer.from(values.buffer)) },
        };
      }
      return this.accessors.push(acc) - 1;
    };
    const out: { POSITION: number; NORMAL?: number } = { POSITION: sparse(pos, true) };
    if (nrm) out.NORMAL = sparse(nrm, false);
    return out;
  }
}

// ------------------------------------------------------------- the finish

export interface FinishOptions {
  /** Name (or part of the name) of the still mesh to keep as the body. Found automatically when left out. */
  body?: string;
  /** Largest texture side, in pixels. */
  maxTexture?: number;
}

export interface FinishResult {
  bytes: Uint8Array;
  log: string[];
}

const BONES = ["Hips", "Spine", "Neck", "Head", "LeftEye", "RightEye"] as const;

export async function finishCharacter(input: Uint8Array, options: FinishOptions = {}): Promise<FinishResult> {
  const log: string[] = [];
  const say = (line: string) => log.push(line);
  const { json, bin } = openGlb(input);
  const parts = readParts(json, bin);
  if (!parts.length) throw new Error("no meshes in this file");

  // ---- 1. which parts are the face, and which still mesh is the body ----
  const animated = parts.filter((p) => p.targets.length > 0);
  const still = parts.filter((p) => p.targets.length === 0);
  if (!animated.length) throw new Error("no mesh carries face controls: this file has nothing to animate, so there is nothing to finish. A scan with no controls goes through tools/avatar/rig/rig-scan.ts instead");
  const face = [...animated].sort((a, b) => b.targets.length - a.targets.length || b.pos.length - a.pos.length)[0];
  const moved = reach(face);
  const most = moved.reduce((m, v) => Math.max(m, v), 0);
  if (most <= 0) throw new Error(`the controls on ${face.name} move nothing`);
  // Where the face is: everything the controls move by more than a sliver.
  const core = emptyBox();
  for (let i = 0; i < moved.length; i++) if (moved[i] > most * 0.02) grow(core, face.pos, i);
  const size = [0, 1, 2].map((k) => core.max[k] - core.min[k]);
  const span = Math.max(size[0], size[1]);
  say(`animated parts: ${animated.map((p) => `${p.name} (${p.targets.length} controls)`).join(", ")}`);

  // The middle of the face, as seen from the front: the eyes and the mouth.
  const probes: number[][] = [];
  const others = animated.filter((p) => p !== face);
  for (const p of others) {
    const b = emptyBox();
    for (let i = 0; i < p.pos.length / 3; i++) grow(b, p.pos, i);
    if (b.max[0] - b.min[0] < span * 0.9) probes.push([(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, b.max[2]]);
  }
  if (!probes.length) probes.push([(core.min[0] + core.max[0]) / 2, (core.min[1] + core.max[1]) / 2, core.max[2]]);

  let body: Part | undefined;
  if (options.body) {
    body = still.find((p) => p.name === options.body) ?? still.find((p) => p.name.includes(options.body!));
    if (!body) throw new Error(`no still mesh named "${options.body}"; the still meshes are: ${still.map((p) => p.name).join(", ") || "none"}`);
  } else {
    // The body is the scan with the hole: nothing of it stands in front of the eyes or the mouth.
    const open = still.filter((p) => !probes.some(([x, y, z]) => coveredFromFront(p, x, y, z)));
    body = open.sort((a, b) => b.idx.length - a.idx.length)[0];
    if (!body && still.length) {
      throw new Error(
        `every still mesh covers the animated face (${still.map((p) => p.name).join(", ")}), so the face would be hidden behind a scan that cannot move. ` +
          "One of them must have the face cut out of it. Cut the hole, or name the right mesh with --body",
      );
    }
  }
  const dropped = still.filter((p) => p !== body);
  if (body) say(`body: ${body.name} (${(body.idx.length / 3).toLocaleString()} triangles), the scan with the face cut out`);
  else say("no still mesh: the animated parts are the whole character");
  if (dropped.length) say(`dropped ${dropped.length} leftover mesh(es) lying over the face or the body: ${dropped.map((p) => `${p.name} (${(p.idx.length / 3).toLocaleString()})`).join(", ")}`);

  // ---- 2. cut the donor figure down to the face ----
  const before = face.idx.length / 3;
  /** The face as it was fitted, before anything is tucked: where its skin picture is read from. */
  let fitted: Part | null = null;
  // The whole scan, face included: the fullest of the dropped copies that covers the face and has a picture.
  const wholeScan = dropped
    .filter((p) => p.uv && p.material !== undefined && probes.every(([x, y, z]) => coveredFromFront(p, x, y, z - span)))
    .sort((a, b) => b.idx.length - a.idx.length)[0];
  if (body) {
    const margin = span * 0.18;
    const head: Box = { min: core.min.map((v, k) => v - (k === 2 ? span * 0.1 : margin)), max: core.max.map((v) => v + margin) };
    const far = keepTriangles(face, (a, b, c) => {
      const x = (face.pos[a * 3] + face.pos[b * 3] + face.pos[c * 3]) / 3;
      const y = (face.pos[a * 3 + 1] + face.pos[b * 3 + 1] + face.pos[c * 3 + 1]) / 3;
      const z = (face.pos[a * 3 + 2] + face.pos[b * 3 + 2] + face.pos[c * 3 + 2]) / 3;
      return inside(head, x, y, z);
    });
    fitted = { ...face, pos: Float32Array.from(face.pos) };
    const { poke, out } = pokingThrough(face, body, { min: head.min.map((v) => v - span), max: head.max.map((v) => v + span) }, span * 0.12);
    const strength = reach(face);
    const top = strength.reduce((m, v) => Math.max(m, v), 0);
    // Where the donor's skin stands out in front of the scan's own surface it is tucked just under it.
    // Nothing is cut, so no gap can open at the edge of the face; the surface simply dives under the scan there.
    // What the controls move in earnest (lips, lids) is never touched, whatever lies behind it.
    const under = span * 0.006;
    let tucked = 0;
    for (let i = 0; i < poke.length; i++) {
      if (!poke[i] || strength[i] > top * 0.25) continue;
      const d = out[i * 4 + 3] + under;
      for (let k = 0; k < 3; k++) face.pos[i * 3 + k] -= out[i * 4 + k] * d;
      tucked++;
    }
    say(`face: ${face.name} cut from ${before.toLocaleString()} to ${(face.idx.length / 3).toLocaleString()} triangles (${far.toLocaleString()} of the donor figure lay away from the face); ${tucked.toLocaleString()} points that stood out in front of the scan tucked under its surface`);
  }

  // ---- 2b. the light ----
  // A surface is lit by its normals. A face reshaped to fit a scan and saved with the normals it had before
  // catches the light as the old shape would, and reads as a darker or lighter patch beside the scan however
  // well its colours match. Where a part's normals do not belong to its surface they are worked out again,
  // and so is the way each control turns them.
  const kept = [...animated, ...(body ? [body] : [])];
  for (const p of kept) {
    const agreement = normalsAgreement(p);
    if (p.nrm && agreement >= 0.8) continue;
    const had = Boolean(p.nrm);
    const base = surfaceNormals(p.pos, p.idx, p.nrm);
    const moved = new Float32Array(p.pos.length);
    for (const t of p.targets) {
      for (let i = 0; i < moved.length; i++) moved[i] = p.pos[i] + t.dpos[i];
      const shaped = surfaceNormals(moved, p.idx, base);
      t.dnrm = new Float32Array(base.length);
      for (let i = 0; i < base.length; i++) t.dnrm[i] = shaped[i] - base[i];
    }
    p.nrm = base;
    say(
      had
        ? `${p.name}: its shading normals did not match its surface (agreement ${agreement.toFixed(2)} out of 1), so they were worked out again from the surface, for the rest pose and for every control`
        : `${p.name}: it came with no shading normals, so they were worked out from the surface, for the rest pose and for every control`,
    );
  }

  // At the join the face must be lit exactly as the scan beside it is, or the eye finds the edge at once.
  // Near the rim of the hole the face takes the scan's own normals, in full at the rim and fading out
  // towards the middle of the face, which keeps its own shape in the light.
  if (body && wholeScan?.nrm && face.nrm) {
    const reachN = span * 0.3, bandN = span * 0.32;
    const onBody = nearestFinder(body, bandN);
    const onScan = nearestFinder(wholeScan, reachN);
    const sn = wholeScan.nrm;
    let turned = 0;
    for (let i = 0; i < face.pos.length / 3; i++) {
      const p = [face.pos[i * 3], face.pos[i * 3 + 1], face.pos[i * 3 + 2]];
      const near = onBody(p);
      if (!near) continue;
      const share = smooth(bandN, bandN * 0.25, near.distance);
      const hit = share > 0 ? onScan(p) : null;
      if (!hit) continue;
      const n = [0, 1, 2].map((k) => hit.k[0] * sn[hit.a * 3 + k] + hit.k[1] * sn[hit.b * 3 + k] + hit.k[2] * sn[hit.c * 3 + k]);
      const mixed = [0, 1, 2].map((k) => n[k] * share + face.nrm![i * 3 + k] * (1 - share));
      const len = Math.hypot(mixed[0], mixed[1], mixed[2]);
      if (len < 1e-6) continue;
      face.nrm.set(mixed.map((v) => v / len), i * 3);
      turned++;
    }
    say(`${face.name}: ${turned.toLocaleString()} points near the edge of the face now catch the light as the scan beside them does`);
  }

  // ---- 3. bones, and who follows them ----
  const mid = (core.min[0] + core.max[0]) / 2;
  // The eyes: the animated part that sits in two lumps either side of the middle, else two points on the face.
  let eyeL = [mid + size[0] * 0.2, core.min[1] + size[1] * 0.72, core.max[2] - size[2] * 0.35];
  let eyeR = [mid - size[0] * 0.2, eyeL[1], eyeL[2]];
  const eyes = others.find((p) => /eye/i.test(p.name)) ?? others.find((p) => p.targets.every((t) => /^eyeLook/.test(t.name)));
  if (eyes) {
    const sum = { l: [0, 0, 0, 0], r: [0, 0, 0, 0] };
    for (let i = 0; i < eyes.pos.length / 3; i++) {
      const side = eyes.pos[i * 3] > mid ? sum.l : sum.r;
      for (let k = 0; k < 3; k++) side[k] += eyes.pos[i * 3 + k];
      side[3]++;
    }
    if (sum.l[3] && sum.r[3]) {
      eyeL = sum.l.slice(0, 3).map((v) => v / sum.l[3]);
      eyeR = sum.r.slice(0, 3).map((v) => v / sum.r[3]);
    }
  }
  const iod = Math.hypot(eyeL[0] - eyeR[0], eyeL[1] - eyeR[1], eyeL[2] - eyeR[2]) || span * 0.4;
  const eyeY = (eyeL[1] + eyeR[1]) / 2, eyeZ = (eyeL[2] + eyeR[2]) / 2;
  const chin = core.min[1];
  let floor = Infinity;
  for (const p of kept) for (let i = 1; i < p.pos.length; i += 3) if (p.pos[i] < floor) floor = p.pos[i];
  // Left is the character's own left, which is +x when it faces +z.
  const headAt = [mid, eyeY - iod * 1.15, eyeZ - iod * 1.45];
  const neckAt = [mid, Math.min(headAt[1] - iod * 0.5, chin - iod * 0.6), headAt[2]];
  const spineAt = [mid, Math.max(floor, neckAt[1] - iod * 1.6), headAt[2]];
  const hipsAt = [mid, Math.max(floor, spineAt[1] - iod * 1.6), headAt[2]];
  const world: Record<string, number[]> = { Hips: hipsAt, Spine: spineAt, Neck: neckAt, Head: headAt, LeftEye: eyeL, RightEye: eyeR };
  const parent: Record<string, string | null> = { Hips: null, Spine: "Hips", Neck: "Spine", Head: "Neck", LeftEye: "Head", RightEye: "Head" };
  for (const p of kept) {
    const w = new Float32Array(p.pos.length / 3);
    if (p === body) {
      // The scan follows the head above the chin and stays with the shoulders below the neck, blending between.
      for (let i = 0; i < w.length; i++) w[i] = smooth(neckAt[1] - iod * 0.2, chin + iod * 0.25, p.pos[i * 3 + 1]);
    } else {
      // Face, eyes, teeth and tongue ride the head. The eyeballs too: their own controls turn them, so the eye bones must not turn them again.
      w.fill(1);
    }
    p.head = w;
  }
  say(`bones added: ${BONES.join(", ")}; eyes ${iod.toFixed(3)} apart; the scan follows the head above the chin and the shoulders below the neck`);

  // ---- 4. textures ----
  const maxTexture = options.maxTexture ?? 2048;
  const usedMaterials = [...new Set(kept.map((p) => p.material).filter((m): m is number => m !== undefined))];
  const materials = usedMaterials.map((m) => structuredClone(json.materials![m]));
  const materialAt = new Map(usedMaterials.map((m, i) => [m, i]));
  // Every texture reference in a material, wherever it sits.
  const refs: Array<{ index: number }> = [];
  const walk = (o: unknown) => {
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (v && typeof v === "object" && typeof (v as { index?: unknown }).index === "number" && /texture$/i.test(k)) refs.push(v as { index: number });
      else walk(v);
    }
  };
  materials.forEach(walk);
  const usedTextures = [...new Set(refs.map((r) => r.index))];
  const usedImages = [...new Set(usedTextures.map((t) => json.textures![t].source).filter((s): s is number => s !== undefined))];
  const faceTexture = face.material !== undefined ? json.materials?.[face.material]?.pbrMetallicRoughness?.baseColorTexture?.index : undefined;
  const faceImage = body && faceTexture !== undefined ? json.textures?.[faceTexture]?.source : undefined;
  const writer = new Writer();
  const images: Array<Record<string, unknown>> = [];
  const imageAt = new Map<number, number>();
  const cutOut = new Map<number, "opaque" | "cutout" | "soft">();
  for (const index of usedImages) {
    const image = json.images![index];
    if (image.bufferView === undefined) throw new Error(`texture "${image.name ?? image.uri}" is a separate file; embed it in the .glb first`);
    const view = json.bufferViews[image.bufferView];
    const data = bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
    const meta = await sharp(data).metadata();
    const side = Math.max(meta.width ?? 0, meta.height ?? 0);
    let kind: "opaque" | "cutout" | "soft" = "opaque";
    if (meta.hasAlpha) {
      const { data: alpha } = await sharp(data).extractChannel(3).raw().toBuffer({ resolveWithObject: true });
      let clear = 0, partial = 0;
      for (let i = 0; i < alpha.length; i++) {
        if (alpha[i] < 250) clear++;
        if (alpha[i] > 20 && alpha[i] < 235) partial++;
      }
      if (clear > alpha.length * 0.001) kind = partial > alpha.length * 0.03 ? "soft" : "cutout";
    }
    cutOut.set(index, kind);
    let pipeline = sharp(data);
    let note = "";
    if (index === faceImage && kind === "opaque") {
      const raw = await sharp(data).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const { width, height, channels } = raw.info;
      const background = findBakeBackground(raw.data, width, height, channels);
      if (background) {
        // First from the scan itself, wherever the scan's surface is near; then outwards from what is there.
        let fromScan: { filled: number; blended: number; tone: number[] | null } = { filled: 0, blended: 0, tone: null };
        const scanTexture = wholeScan ? json.materials?.[wholeScan.material!]?.pbrMetallicRoughness?.baseColorTexture?.index : undefined;
        const scanImage = scanTexture !== undefined ? json.images?.[json.textures![scanTexture].source!] : undefined;
        if (wholeScan && fitted && scanImage?.bufferView !== undefined) {
          const sv = json.bufferViews[scanImage.bufferView];
          const src = await sharp(bin.subarray(sv.byteOffset ?? 0, (sv.byteOffset ?? 0) + sv.byteLength)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
          fromScan = bakeFromScan({ data: raw.data, width, height, channels }, background, fitted, wholeScan, { data: src.data, width: src.info.width, height: src.info.height, channels: src.info.channels }, span * 0.3, body ? { body, band: span * 0.09 } : undefined);
        }
        const spread = spreadInto(raw.data, width, height, channels, background);
        pipeline = sharp(raw.data, { raw: { width, height, channels } });
        const pct = (v: number) => `${Math.round((v / (width * height)) * 100)}%`;
        note = fromScan.filled + fromScan.blended
          ? `, ${fromScan.tone ? `its tone brought to the scan's (red x${fromScan.tone[0].toFixed(2)}, green x${fromScan.tone[1].toFixed(2)}, blue x${fromScan.tone[2].toFixed(2)}), ` : ""}coloured from the scan (${wholeScan!.name}): its unbaked background where the scan is near (${pct(fromScan.filled)} of the picture) and a band around the edge of the face blended in (${pct(fromScan.blended)}); the rest of the background spread from the skin around it (${pct(spread)})`
          : `, its unbaked black background spread from the skin around it (${pct(spread)})`;
      }
    }
    if (side > maxTexture) pipeline = pipeline.resize({ width: maxTexture, height: maxTexture, fit: "inside" });
    // A picture that already fits and must stay a png is kept byte for byte: writing it again only makes it larger.
    const asIs = kind !== "opaque" && side <= maxTexture && meta.format === "png" && !note;
    const out = asIs
      ? Buffer.from(data)
      : kind === "opaque"
        ? await pipeline.flatten({ background: "#000" }).jpeg({ quality: 88, mozjpeg: true }).toBuffer()
        : await pipeline.png({ compressionLevel: 9, palette: false }).toBuffer();
    imageAt.set(index, images.push({ name: image.name, mimeType: kind === "opaque" ? "image/jpeg" : "image/png", bufferView: writer.view(out) }) - 1);
    say(`texture ${image.name ?? index}: ${meta.width}x${meta.height} ${meta.format}, ${(data.length / 1e6).toFixed(2)} MB -> ${side > maxTexture ? `${maxTexture} px ` : ""}${kind === "opaque" ? "jpeg" : `png (${kind === "cutout" ? "cut-out" : "soft"} transparency kept)`}, ${(out.length / 1e6).toFixed(2)} MB${note}`);
  }
  const textureAt = new Map(usedTextures.map((t, i) => [t, i]));
  const textures = usedTextures.map((t) => ({ ...json.textures![t], source: imageAt.get(json.textures![t].source!) }));
  for (const r of refs) r.index = textureAt.get(r.index)!;
  // Transparency only where the texture has it; a cut-out is drawn with a hard edge, which sorts correctly.
  materials.forEach((m, i) => {
    const base = m.pbrMetallicRoughness?.baseColorTexture;
    const source = base ? json.textures![usedTextures[base.index]].source : undefined;
    const kind = source !== undefined ? cutOut.get(source) : "opaque";
    const was = m.alphaMode ?? "OPAQUE";
    if (was === "BLEND" && kind === "opaque") delete m.alphaMode;
    if (was === "BLEND" && kind === "cutout") {
      m.alphaMode = "MASK";
      m.alphaCutoff = 0.5;
    }
    if ((m.alphaMode ?? "OPAQUE") !== was) say(`material ${m.name ?? i}: transparency ${was} -> ${m.alphaMode ?? "OPAQUE"} (its texture ${kind === "opaque" ? "has none" : "is a cut-out"})`);
  });

  // ---- 5. write ----
  const nodes: Array<Record<string, unknown>> = [];
  const boneAt: Record<string, number> = {};
  for (const name of BONES) {
    const up = parent[name];
    boneAt[name] = nodes.push({ name, translation: world[name].map((v, k) => v - (up ? world[up][k] : 0)) }) - 1;
    if (up) (nodes[boneAt[up]].children ??= [] as number[], nodes[boneAt[up]].children as number[]).push(boneAt[name]);
  }
  const joints = BONES.map((n) => boneAt[n]);
  const inverse = new Float32Array(BONES.length * 16);
  BONES.forEach((name, j) => {
    inverse.set(IDENTITY, j * 16);
    for (let k = 0; k < 3; k++) inverse[j * 16 + 12 + k] = -world[name][k];
  });
  const skin = { joints, skeleton: boneAt.Hips, inverseBindMatrices: writer.floats(inverse, "MAT4") };

  const meshes: Array<Record<string, unknown>> = [];
  const roots = [boneAt.Hips];
  let triangles = 0;
  for (const p of kept) {
    const count = p.pos.length / 3;
    const attributes: Record<string, number> = { POSITION: writer.floats(p.pos, "VEC3", true, 34962) };
    if (p.nrm) attributes.NORMAL = writer.floats(p.nrm, "VEC3", false, 34962);
    if (p.uv) attributes.TEXCOORD_0 = writer.floats(p.uv, "VEC2", false, 34962);
    const jointData = new Uint8Array(count * 4);
    const weightData = new Float32Array(count * 4);
    const headJoint = BONES.indexOf("Head"), restJoint = BONES.indexOf("Spine");
    for (let i = 0; i < count; i++) {
      const h = p.head![i];
      jointData[i * 4] = headJoint;
      weightData[i * 4] = h;
      if (h < 1) {
        jointData[i * 4 + 1] = restJoint;
        weightData[i * 4 + 1] = 1 - h;
      }
    }
    writer.accessors.push({ bufferView: writer.view(Buffer.from(jointData.buffer), 34962), componentType: 5121, count, type: "VEC4" });
    attributes.JOINTS_0 = writer.accessors.length - 1;
    attributes.WEIGHTS_0 = writer.floats(weightData, "VEC4", false, 34962);
    const wide = count > 65535;
    const indexBytes = wide ? Buffer.from(p.idx.buffer, p.idx.byteOffset, p.idx.byteLength) : Buffer.from(Uint16Array.from(p.idx).buffer);
    writer.accessors.push({ bufferView: writer.view(indexBytes, 34963), componentType: wide ? 5125 : 5123, count: p.idx.length, type: "SCALAR" });
    const indices = writer.accessors.length - 1;
    const targets = p.targets.map((t) => writer.delta(t.dpos, t.dnrm));
    triangles += p.idx.length / 3;
    const mesh = meshes.push({
      name: p.name,
      primitives: [{ attributes, indices, ...(p.material !== undefined ? { material: materialAt.get(p.material) } : {}), ...(targets.length ? { targets } : {}) }],
      ...(targets.length ? { weights: targets.map(() => 0), extras: { targetNames: p.targets.map((t) => t.name) } } : {}),
    }) - 1;
    roots.push(nodes.push({ name: p.name, mesh, skin: 0 }) - 1);
  }

  const used = new Set<string>();
  JSON.stringify(materials, (k, v) => {
    if (k === "extensions" && v && typeof v === "object") for (const name of Object.keys(v)) used.add(name);
    return v;
  });
  const out: Record<string, unknown> = {
    asset: { version: "2.0", generator: "dingba finish-character" },
    scene: 0,
    scenes: [{ nodes: roots }],
    nodes,
    meshes,
    skins: [skin],
    materials,
    ...(textures.length ? { textures, images } : {}),
    ...(json.samplers && textures.some((t) => t.sampler !== undefined) ? { samplers: json.samplers } : {}),
    accessors: writer.accessors,
    bufferViews: writer.views,
    buffers: [{ byteLength: writer.length }],
    ...(used.size ? { extensionsUsed: [...used] } : {}),
  };
  const jsonBytes = Buffer.from(JSON.stringify(out), "utf8");
  const jsonPadded = Buffer.alloc(align4(jsonBytes.length), 0x20);
  jsonBytes.copy(jsonPadded);
  const total = 12 + 8 + jsonPadded.length + 8 + writer.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);
  const jsonHead = Buffer.alloc(8);
  jsonHead.writeUInt32LE(jsonPadded.length, 0);
  jsonHead.writeUInt32LE(0x4e4f534a, 4);
  const binHead = Buffer.alloc(8);
  binHead.writeUInt32LE(writer.length, 0);
  binHead.writeUInt32LE(0x004e4942, 4);
  const bytes = Buffer.concat([header, jsonHead, jsonPadded, binHead, ...writer.chunks]);
  say(`written: ${triangles.toLocaleString()} triangles in ${kept.length} parts, ${(bytes.length / 1e6).toFixed(2)} MB (was ${(input.byteLength / 1e6).toFixed(2)} MB)`);
  return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), log };
}

// ------------------------------------------------------- the command line

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  const flag = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const files = argv.filter((a, i) => !a.startsWith("--") && !["--body", "--max-texture"].includes(argv[i - 1]));
  if (files.length !== 2) {
    console.error("usage: node tools/avatar/finish-character.ts <fitted.glb> <out.glb> [--body NAME] [--max-texture 2048]");
    process.exit(2);
  }
  try {
    const result = await finishCharacter(new Uint8Array(readFileSync(files[0])), { body: flag("--body"), maxTexture: flag("--max-texture") ? Number(flag("--max-texture")) : undefined });
    writeFileSync(files[1], result.bytes);
    for (const line of result.log) console.log(`  ${line}`);
    console.log(`\nwrote ${files[1]}\nnext: node tools/avatar/validate-glb.ts ${files[1]}`);
  } catch (e) {
    console.error(`could not finish this file: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
}
