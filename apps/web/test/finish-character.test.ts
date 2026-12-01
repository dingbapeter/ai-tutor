import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { ARKIT, checkGlb } from "../app/studio/check";
import { bakeFromScan, fillBakeBackground, findBakeBackground, finishCharacter, normalsAgreement, surfaceNormals, type Part } from "../../../tools/avatar/finish-character";

/**
 * The finishing tool, on a stand-in for what a face-fitting tool hands
 * back: an animated face on a donor figure, eyes, the scan with the face
 * cut out of it, the cut-out patch, and two whole copies of the scan left
 * lying over everything, with a half-baked skin picture. Flat shapes with
 * known coordinates, so every rule can be checked to the number.
 */
interface Mesh {
  name: string;
  pos: number[];
  uv: number[];
  idx: number[];
  material: number;
  targets?: Array<{ name: string; dpos: number[] }>;
}

/** A flat sheet of squares facing +z, with a rule for which squares exist. */
function sheet(x0: number, x1: number, y0: number, y1: number, z: number, cells: number, keep: (cx: number, cy: number) => boolean = () => true) {
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  const n = cells + 1;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    pos.push(x0 + ((x1 - x0) * i) / cells, y0 + ((y1 - y0) * j) / cells, z);
    uv.push(i / cells, 1 - j / cells);
  }
  for (let j = 0; j < cells; j++) for (let i = 0; i < cells; i++) {
    const cx = x0 + ((x1 - x0) * (i + 0.5)) / cells, cy = y0 + ((y1 - y0) * (j + 0.5)) / cells;
    if (!keep(cx, cy)) continue;
    const a = j * n + i;
    idx.push(a, a + 1, a + n, a + 1, a + n + 1, a + n);
  }
  return { pos, uv, idx };
}

function glb(meshes: Mesh[], materials: Array<Record<string, unknown>>, images: Buffer[]): Uint8Array {
  const chunks: Buffer[] = [];
  const views: Array<Record<string, number>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  let length = 0;
  const view = (b: Buffer) => {
    const padded = Buffer.alloc((b.length + 3) & ~3);
    b.copy(padded);
    chunks.push(padded);
    views.push({ buffer: 0, byteOffset: length, byteLength: b.length });
    length += padded.length;
    return views.length - 1;
  };
  const floats = (data: number[], type: string) => {
    const f = Float32Array.from(data);
    const width = type === "VEC3" ? 3 : 2;
    const min = Array.from({ length: width }, (_, c) => Math.min(...data.filter((_, i) => i % width === c)));
    const max = Array.from({ length: width }, (_, c) => Math.max(...data.filter((_, i) => i % width === c)));
    return accessors.push({ bufferView: view(Buffer.from(f.buffer)), componentType: 5126, count: data.length / width, type, min, max }) - 1;
  };
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: meshes.map((_, i) => i) }],
    nodes: meshes.map((m, i) => ({ name: m.name, mesh: i })),
    meshes: meshes.map((m) => ({
      name: m.name,
      primitives: [{
        attributes: { POSITION: floats(m.pos, "VEC3"), TEXCOORD_0: floats(m.uv, "VEC2") },
        indices: accessors.push({ bufferView: view(Buffer.from(Uint16Array.from(m.idx).buffer)), componentType: 5123, count: m.idx.length, type: "SCALAR" }) - 1,
        material: m.material,
        ...(m.targets ? { targets: m.targets.map((t) => ({ POSITION: floats(t.dpos, "VEC3") })) } : {}),
      }],
      ...(m.targets ? { extras: { targetNames: m.targets.map((t) => t.name) } } : {}),
    })),
    materials,
    textures: images.map((_, i) => ({ source: i })),
    images: images.map((b, i) => ({ name: `image${i}`, mimeType: b[0] === 0x89 ? "image/png" : "image/jpeg", bufferView: view(b) })),
    accessors,
    bufferViews: views,
    buffers: [{ byteLength: length }],
  };
  const text = Buffer.from(JSON.stringify(json));
  const jsonPadded = Buffer.alloc((text.length + 3) & ~3, 0x20);
  text.copy(jsonPadded);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(28 + jsonPadded.length + length, 8);
  head.writeUInt32LE(jsonPadded.length, 12);
  head.writeUInt32LE(0x4e4f534a, 16);
  const binHead = Buffer.alloc(8);
  binHead.writeUInt32LE(length, 0);
  binHead.writeUInt32LE(0x004e4942, 4);
  return new Uint8Array(Buffer.concat([head, jsonPadded, binHead, ...chunks]));
}

function open(bytes: Uint8Array) {
  const buf = Buffer.from(bytes);
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString("utf8"));
  const bin = buf.subarray(20 + jsonLen + 8);
  const floats = (index: number): number[] => {
    const a = json.accessors[index];
    const width = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[a.type as string]!;
    const out = new Array<number>(a.count * width).fill(0);
    if (a.bufferView !== undefined) {
      const at = json.bufferViews[a.bufferView].byteOffset;
      for (let i = 0; i < out.length; i++) out[i] = a.componentType === 5121 ? bin.readUInt8(at + i) : bin.readFloatLE(at + i * 4);
    }
    if (a.sparse) {
      const ia = json.bufferViews[a.sparse.indices.bufferView].byteOffset, va = json.bufferViews[a.sparse.values.bufferView].byteOffset;
      for (let k = 0; k < a.sparse.count; k++) for (let c = 0; c < width; c++) out[bin.readUInt16LE(ia + k * 2) * width + c] = bin.readFloatLE(va + (k * width + c) * 4);
    }
    return out;
  };
  const image = (index: number) => {
    const v = json.bufferViews[json.images[index].bufferView];
    return bin.subarray(v.byteOffset, v.byteOffset + v.byteLength);
  };
  return { json, floats, image };
}

/** The window the face shows through: the hole in the body, and the patch that was cut from it. */
const inWindow = (x: number, y: number) => Math.abs(x) < 0.1 && y > 0.6 && y < 0.9;

async function fitted(options: { bodyHasHole?: boolean } = {}) {
  // The donor figure: a face sheet standing 0.01 in front of the scan, wider than the hole, with a body hanging far below.
  const faceSheet = sheet(-0.16, 0.16, 0.54, 0.96, 0.12, 16);
  const donorBody = sheet(-0.5, 0.5, -1.5, 0.1, 0.0, 6);
  const base = faceSheet.pos.length / 3;
  const face = {
    pos: [...faceSheet.pos, ...donorBody.pos],
    // The face is laid out in the top-left quarter of the skin picture; only the middle of that was ever baked.
    uv: [...faceSheet.uv.map((v) => v * 0.5), ...donorBody.uv.map((v, i) => (i % 2 ? 0.75 + v * 0.2 : 0.75 + v * 0.2))],
    idx: [...faceSheet.idx, ...donorBody.idx.map((i) => i + base)],
  };
  const count = face.pos.length / 3;
  const targets = ARKIT.map((name, t) => {
    const dpos = new Array<number>(count * 3).fill(0);
    for (let i = 0; i < base; i++) {
      const x = face.pos[i * 3], y = face.pos[i * 3 + 1];
      if (!inWindow(x, y)) continue;
      // jawOpen drops the lower third; every other control nudges one row of the face a little (rows 3 to 13 lie in the window).
      const row = Math.floor(i / 17);
      if (name === "jawOpen" ? y < 0.7 : row === 3 + (t % 11)) dpos[i * 3 + 1] = name === "jawOpen" ? -0.05 : 0.004;
    }
    return { name, dpos };
  });
  const eye = (cx: number) => sheet(cx - 0.015, cx + 0.015, 0.785, 0.815, 0.1, 1);
  const l = eye(0.04), r = eye(-0.04);
  const eyes = { pos: [...l.pos, ...r.pos], uv: [...l.uv, ...r.uv], idx: [...l.idx, ...r.idx.map((i) => i + 4)] };
  const look = ["eyeLookInLeft", "eyeLookOutLeft"].map((name) => ({ name, dpos: eyes.pos.map((_, i) => (i % 3 === 0 ? 0.002 : 0)) }));
  const scan = (keep?: (x: number, y: number) => boolean) => sheet(-0.3, 0.3, 0, 1, 0.11, 20, keep);

  const skin = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#000000" } })
    .composite([{ input: await sharp({ create: { width: 16, height: 16, channels: 3, background: "#a05030" } }).png().toBuffer(), left: 8, top: 8 }])
    .png()
    .toBuffer();
  const scanPicture = await sharp({ create: { width: 512, height: 512, channels: 3, background: "#c87850" } }).jpeg({ quality: 95 }).toBuffer();
  const lash = Buffer.alloc(16 * 16 * 4, 255);
  for (let i = 0; i < 16 * 8; i++) lash[i * 4 + 3] = 0; // half of it fully clear: a cut-out
  const eyePicture = await sharp(lash, { raw: { width: 16, height: 16, channels: 4 } }).png().toBuffer();

  const hole = options.bodyHasHole ?? true;
  return glb(
    [
      { name: "FIT_eyes", ...eyes, material: 2, targets: look },
      { name: "FIT_face", ...face, material: 0, targets },
      { name: "FULL_WELDED", ...scan(), material: 1 },
      { name: "HEAD_ZONE", ...scan((x, y) => inWindow(x, y)), material: 1 },
      { name: "scan_original", ...scan(), material: 1 },
      { name: "STATIC_BODY", ...scan(hole ? (x, y) => !inWindow(x, y) : undefined), material: 1 },
    ],
    [
      { name: "FIT_skin", pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 } },
      { name: "scan", pbrMetallicRoughness: { baseColorTexture: { index: 1 }, metallicFactor: 0 } },
      { name: "eye", alphaMode: "BLEND", pbrMetallicRoughness: { baseColorTexture: { index: 2 }, metallicFactor: 0 } },
    ],
    [skin, scanPicture, eyePicture],
  );
}

describe("finishing a face-fitted character", () => {
  it("turns a fitting tool's working file into a character that meets every rig line of the contract", async () => {
    const input = await fitted();
    // As delivered it has the controls and nothing else a tutor needs.
    const before = checkGlb(input);
    expect(before.pass).toBe(false);
    expect(before.lines.filter((l) => l.level === "fail").map((l) => l.text).join("\n")).toMatch(/missing nodes: Hips, Spine, Neck, Head, LeftEye, RightEye/);

    const { bytes, log } = await finishCharacter(input, { maxTexture: 256 });
    const said = log.join("\n");
    expect(said).toMatch(/animated parts: FIT_eyes \(2 controls\), FIT_face \(52 controls\)/);
    expect(said).toMatch(/body: STATIC_BODY \(\d+ triangles\), the scan with the face cut out/);
    // The two whole copies and the cut-out patch lay over the face; all three go.
    expect(said).toMatch(/dropped 3 leftover mesh\(es\).*FULL_WELDED.*HEAD_ZONE.*scan_original/);
    // 72 triangles of the donor's body far below, and the 148 of its face sheet that lie beyond the face itself.
    expect(said).toMatch(/FIT_face cut from 584 to 364 triangles \(220 of the donor figure lay away from the face\); 124 points that stood out in front of the scan tucked under its surface/);
    expect(said).toMatch(/FIT_face: it came with no shading normals, so they were worked out from the surface/);
    expect(said).toMatch(/bones added: Hips, Spine, Neck, Head, LeftEye, RightEye/);

    const after = checkGlb(bytes, { lenient: true });
    expect(after.lines.filter((l) => l.level === "fail").map((l) => l.text)).toEqual([]);
    expect(after.pass).toBe(true);
    expect([...after.facts.targets].sort()).toEqual([...ARKIT].sort());

    const { json, floats, image } = open(bytes);
    expect(json.meshes.map((m: { name: string }) => m.name)).toEqual(["FIT_eyes", "FIT_face", "STATIC_BODY"]);
    // Six bones resting unturned, the eyes under the head, one skin every part hangs from.
    const node = (name: string) => json.nodes.find((n: { name: string }) => n.name === name);
    for (const name of ["Hips", "Spine", "Neck", "Head", "LeftEye", "RightEye"]) expect(node(name).rotation, name).toBeUndefined();
    expect(node("Head").children.map((i: number) => json.nodes[i].name).sort()).toEqual(["LeftEye", "RightEye"]);
    expect(json.skins).toHaveLength(1);
    expect(json.nodes.filter((n: { mesh?: number }) => n.mesh !== undefined).every((n: { skin?: number }) => n.skin === 0)).toBe(true);
    // Left is the character's own left: +x when it faces +z. The eyes are where the eye parts are.
    const world = (name: string) => {
      let at = [0, 0, 0];
      for (let n = node(name); n; n = json.nodes.find((p: { children?: number[] }) => p.children?.includes(json.nodes.indexOf(n)))) at = at.map((v, k) => v + n.translation[k]);
      return at;
    };
    expect(world("LeftEye")[0]).toBeCloseTo(0.04, 4);
    expect(world("RightEye")[0]).toBeCloseTo(-0.04, 4);
    expect(world("LeftEye")[1]).toBeCloseTo(0.8, 4);
    expect(world("Head")[1]).toBeLessThan(0.8);

    // The donor figure's body is gone: nothing of the face part is left below the neck.
    const facePrim = json.meshes[1].primitives[0];
    const pos = floats(facePrim.attributes.POSITION);
    expect(Math.min(...pos.filter((_, i) => i % 3 === 1))).toBeGreaterThan(0.5);
    // Where the donor's skin stood in front of the scan it now lies just under it; in the window it is untouched.
    for (let i = 0; i < pos.length; i += 3) {
      const [x, y, z] = pos.slice(i, i + 3);
      if (inWindow(x, y) && Math.abs(x) < 0.08 && y > 0.62 && y < 0.88) expect(z).toBeCloseTo(0.12, 5);
      if (Math.abs(x) > 0.13 || y < 0.57 || y > 0.93) expect(z, `${x},${y}`).toBeLessThan(0.11);
    }
    // A control still does what it did: jawOpen drops the lower face by the same amount, stored only where it moves.
    const names: string[] = json.meshes[1].extras.targetNames;
    const jawAcc = json.accessors[facePrim.targets[names.indexOf("jawOpen")].POSITION];
    expect(jawAcc.sparse).toBeDefined();
    const jaw = floats(facePrim.targets[names.indexOf("jawOpen")].POSITION);
    for (let i = 0; i < pos.length; i += 3) {
      const lower = inWindow(pos[i], pos[i + 1]) && pos[i + 1] < 0.7;
      expect(jaw[i + 1]).toBeCloseTo(lower ? -0.05 : 0, 6);
    }

    // Skin weights: the face rides the head; the scan follows the head at the top and the shoulders at the bottom.
    const headJoint = json.skins[0].joints.map((j: number) => json.nodes[j].name).indexOf("Head");
    const weightsOf = (mesh: number) => {
      const p = json.meshes[mesh].primitives[0];
      const j = floats(p.attributes.JOINTS_0), w = floats(p.attributes.WEIGHTS_0), at = floats(p.attributes.POSITION);
      return Array.from({ length: at.length / 3 }, (_, i) => ({ y: at[i * 3 + 1], head: j[i * 4] === headJoint ? w[i * 4] : 0, total: w[i * 4] + w[i * 4 + 1] }));
    };
    expect(weightsOf(1).every((v) => v.head === 1)).toBe(true);
    const bodyWeights = weightsOf(2);
    expect(bodyWeights.every((v) => Math.abs(v.total - 1) < 1e-6)).toBe(true);
    expect(bodyWeights.filter((v) => v.y > 0.95).every((v) => v.head === 1)).toBe(true);
    expect(bodyWeights.filter((v) => v.y < 0.2).every((v) => v.head === 0)).toBe(true);

    // Pictures: the big one brought down, the opaque ones stored as jpeg, the cut-out kept and drawn with a hard edge.
    const sizes = await Promise.all(json.images.map(async (_: unknown, i: number) => sharp(image(i)).metadata()));
    expect(Math.max(...sizes.map((m) => Math.max(m.width!, m.height!)))).toBe(256);
    expect(said).toMatch(/material eye: transparency BLEND -> MASK \(its texture is a cut-out\)/);
    expect(json.materials.find((m: { name: string }) => m.name === "eye")).toMatchObject({ alphaMode: "MASK", alphaCutoff: 0.5 });
    // The skin picture's black background took the scan's colour where the face meets the scan.
    const skinIndex = json.textures[json.materials.find((m: { name: string }) => m.name === "FIT_skin").pbrMetallicRoughness.baseColorTexture.index].source;
    const skin = await sharp(image(skinIndex)).raw().toBuffer({ resolveWithObject: true });
    const pixel = (x: number, y: number) => [...skin.data.subarray((y * skin.info.width + x) * 3, (y * skin.info.width + x) * 3 + 3)];
    expect(said).toMatch(/coloured from the scan \(FULL_WELDED\)/);
    const edge = pixel(2, 2); // a corner of the face's layout, never baked, right over the scan
    expect(edge[0]).toBeGreaterThan(170);
    expect(edge[0]).toBeGreaterThan(edge[2] + 60); // the scan's orange, not black
    const middle = pixel(15, 15); // the baked middle is the artist's own colour still
    expect(Math.abs(middle[0] - 0xa0)).toBeLessThan(12);
    expect(Math.abs(middle[2] - 0x30)).toBeLessThan(12);
  }, 60_000);

  it("says what is wrong when the file cannot be finished", async () => {
    // A scan with no controls is a different job.
    const statue = glb([{ name: "scan", ...sheet(-0.3, 0.3, 0, 1, 0.1, 4), material: 0 }], [{ name: "scan" }], []);
    await expect(finishCharacter(statue)).rejects.toThrow(/no mesh carries face controls.*rig-scan\.ts/);
    // Every copy of the scan still has its face: the animated one would be hidden behind them.
    await expect(finishCharacter(await fitted({ bodyHasHole: false }))).rejects.toThrow(/every still mesh covers the animated face.*Cut the hole, or name the right mesh with --body/);
    await expect(finishCharacter(await fitted(), { body: "nothing by that name" })).rejects.toThrow(/no still mesh named "nothing by that name"; the still meshes are: FULL_WELDED, HEAD_ZONE, scan_original, STATIC_BODY/);
    await expect(finishCharacter(new TextEncoder().encode("hello, this is not a character file"))).rejects.toThrow(/not a glTF binary/);
    // Naming the body by hand is honoured even when it would have been found.
    const named = await finishCharacter(await fitted(), { body: "STATIC" });
    expect(named.log.join("\n")).toMatch(/body: STATIC_BODY/);
  }, 60_000);
});

describe("the rules the finish is built from", () => {
  it("works a surface's normals out from the surface, shared across a seam, pointing the way the guide says", () => {
    // Two triangles forming a square in the plane z = 0, the diagonal's two points stored twice (a picture seam).
    const pos = Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
    const idx = Uint32Array.from([0, 1, 2, 3, 4, 5]);
    const up = surfaceNormals(pos, idx, null);
    for (let i = 0; i < 6; i++) expect([...up.subarray(i * 3, i * 3 + 3)]).toEqual([0, 0, 1]);
    const down = surfaceNormals(pos, idx, Float32Array.from(Array(6).fill([0, 0, -1]).flat()));
    expect([...down.subarray(0, 3)]).toEqual([-0, -0, -1]);
    // A roof: the ridge is shared, so both of its copies get the same in-between normal.
    const roof = Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1, 1, /* other slope */ 0, 2, 0, 1, 2, 0, 0, 1, 1, 1, 1, 1]);
    const roofIdx = Uint32Array.from([0, 1, 2, 1, 3, 2, 6, 7, 4, 7, 5, 4]);
    const n = surfaceNormals(roof, roofIdx, null);
    expect([...n.subarray(2 * 3, 2 * 3 + 3)]).toEqual([...n.subarray(6 * 3, 6 * 3 + 3)]);
    expect([...n.subarray(3 * 3, 3 * 3 + 3)]).toEqual([...n.subarray(7 * 3, 7 * 3 + 3)]);
    // In between the two slopes: upwards, leaning to neither as far as either slope does.
    expect(n[2 * 3 + 2]).toBeGreaterThan(0.85);
    expect(Math.abs(n[2 * 3 + 1])).toBeLessThan(0.5);
    // Away from the ridge each slope keeps its own.
    expect(n[0 * 3 + 1]).toBeCloseTo(-Math.SQRT1_2, 5);
    expect(n[4 * 3 + 1]).toBeCloseTo(Math.SQRT1_2, 5);
    const part: Part = { name: "p", material: 0, pos, nrm: up, uv: null, idx, targets: [] };
    expect(normalsAgreement(part)).toBeCloseTo(1, 6);
    expect(normalsAgreement({ ...part, nrm: Float32Array.from(Array(6).fill([1, 0, 0]).flat()) })).toBeCloseTo(0, 6);
  });

  it("tells a bake's unfinished background from dark detail, and fills only the background", () => {
    const w = 40, h = 40;
    const rgb = Buffer.alloc(w * h * 3, 0);
    const set = (x: number, y: number, c: number[]) => rgb.set(c, (y * w + x) * 3);
    for (let y = 10; y < 30; y++) for (let x = 10; x < 30; x++) set(x, y, [200, 120, 90]);
    set(20, 20, [0, 0, 0]); // a lash: dark, tiny, inside the skin
    const background = findBakeBackground(Buffer.from(rgb), w, h, 3)!;
    expect(background[0]).toBe(1);
    expect(background[20 * w + 20]).toBe(0);
    expect(background[15 * w + 15]).toBe(0);
    const done = fillBakeBackground(rgb, w, h, 3)!;
    expect(done.filled).toBe(w * h - 400);
    expect([...rgb.subarray(0, 3)]).toEqual([200, 120, 90]);
    expect([...rgb.subarray((20 * w + 20) * 3, (20 * w + 20) * 3 + 3)]).toEqual([0, 0, 0]);
    // A picture with no unfinished background is left alone.
    expect(findBakeBackground(Buffer.alloc(w * h * 3, 120), w, h, 3)).toBeNull();
    const dark = Buffer.alloc(w * h * 3, 120);
    for (let i = 0; i < 30; i++) dark.set([0, 0, 0], i * 3);
    expect(findBakeBackground(dark, w, h, 3)).toBeNull(); // too little black to be a background
  });

  it("colours an unbaked point from the scan's surface nearest to it, and nothing out of reach", () => {
    const square = (z: number): Part => ({
      name: "s", material: 0, nrm: null, targets: [],
      pos: Float32Array.from([0, 0, z, 1, 0, z, 0, 1, z, 1, 1, z]),
      uv: Float32Array.from([0, 0, 1, 0, 0, 1, 1, 1]),
      idx: Uint32Array.from([0, 1, 2, 1, 3, 2]),
    });
    const source = { data: Buffer.alloc(2 * 2 * 3), width: 2, height: 2, channels: 3 };
    source.data.set([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]); // red, green / blue, yellow
    const target = { data: Buffer.alloc(8 * 8 * 3, 0), width: 8, height: 8, channels: 3 };
    const background = new Uint8Array(64).fill(1);
    const done = bakeFromScan(target, background, square(0.02), square(0), source, 0.05);
    expect(done.filled).toBe(64);
    expect([...target.data.subarray(0, 3)]).toEqual([255, 0, 0]); // the corner over the scan's red corner
    expect([...target.data.subarray((7 * 8 + 7) * 3, (7 * 8 + 7) * 3 + 3)]).toEqual([255, 255, 0]);
    expect(background.every((v) => v === 0)).toBe(true);
    // Too far from the scan: left for the spread to fill.
    const far = { data: Buffer.alloc(8 * 8 * 3, 0), width: 8, height: 8, channels: 3 };
    expect(bakeFromScan(far, new Uint8Array(64).fill(1), square(0.5), square(0), source, 0.05).filled).toBe(0);
  });
});
