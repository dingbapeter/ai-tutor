/**
 * Reading a filmed clip: the decisions, with no camera, browser or file in
 * them, so each one can be tested on numbers.
 *
 * A clip arrives as a list of frames, each with a handful of points the
 * face model found (in pixels) and two eye-blink scores. From those this
 * works out:
 *   - how each frame's head sits compared with a reference, so every frame
 *     can be laid exactly over every other;
 *   - a stretch of rest that loops without a jump;
 *   - for every mouth shape the lip sync uses, the one frame that shows it
 *     best, taken only from frames where the head sits as it does at rest.
 *
 * Point numbers are the face model's own (MediaPipe face mesh).
 */

/** Points that stay put on the skull whatever the face does: eye corners and the bridge of the nose. */
export const STABLE = [33, 133, 362, 263, 168, 6];
/** Everything the analysis reads, so the reader need send nothing else. */
export const POINTS = [...STABLE, 13, 14, 61, 291, 0, 17, 1, 2, 152, 234, 454, 10];

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const median = (values) => {
  const v = [...values].sort((x, y) => x - y);
  return v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : 0;
};
const percentile = (values, p) => {
  const v = [...values].sort((x, y) => x - y);
  return v.length ? v[Math.min(v.length - 1, Math.max(0, Math.round((v.length - 1) * p)))] : 0;
};
const clamp01 = (x) => Math.min(1, Math.max(0, x));

/**
 * The turn, scale and shift that best lay one set of points over another
 * (least squares, no shear). Returned as the six numbers of a canvas
 * transform [a, b, c, d, e, f]: x' = a x + c y + e, y' = b x + d y + f.
 */
export function similarity(from, to) {
  const n = from.length;
  let fx = 0, fy = 0, tx = 0, ty = 0;
  for (let i = 0; i < n; i++) {
    fx += from[i][0]; fy += from[i][1]; tx += to[i][0]; ty += to[i][1];
  }
  fx /= n; fy /= n; tx /= n; ty /= n;
  let sxx = 0, sxy = 0, norm = 0;
  for (let i = 0; i < n; i++) {
    const ax = from[i][0] - fx, ay = from[i][1] - fy, bx = to[i][0] - tx, by = to[i][1] - ty;
    sxx += ax * bx + ay * by;
    sxy += ax * by - ay * bx;
    norm += ax * ax + ay * ay;
  }
  if (norm < 1e-12) return [1, 0, 0, 1, tx - fx, ty - fy];
  const a = sxx / norm, b = sxy / norm;
  return [a, b, -b, a, tx - (a * fx - b * fy), ty - (b * fx + a * fy)];
}

/** One transform after another: `second` applied to the result of `first`. */
export function compose(second, first) {
  const [a, b, c, d, e, f] = second, [A, B, C, D, E, F] = first;
  return [a * A + c * B, b * A + d * B, a * C + c * D, b * C + d * D, a * E + c * F + e, b * E + d * F + f];
}

export const apply = (m, p) => [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];

/**
 * What the mouth and head are doing in one frame, in units of the
 * distance between the outer eye corners, so a face near the camera and
 * one far from it read alike.
 */
export function measure(points) {
  const eye = dist(points[33], points[263]) || 1;
  const mid = [(points[33][0] + points[263][0]) / 2, (points[33][1] + points[263][1]) / 2];
  // Unit vectors along the eye line and down the face, so a tilted head measures the same.
  const ax = [(points[263][0] - points[33][0]) / eye, (points[263][1] - points[33][1]) / eye];
  const down = [-ax[1], ax[0]];
  const along = (p, axis) => ((p[0] - mid[0]) * axis[0] + (p[1] - mid[1]) * axis[1]) / eye;
  return {
    eye,
    /** Gap between the inner lips. */
    open: dist(points[13], points[14]) / eye,
    /** Corner to corner. */
    width: dist(points[61], points[291]) / eye,
    /** Top of the upper lip to the bottom of the lower: small when the lips are pressed. */
    lips: dist(points[0], points[17]) / eye,
    /** Head turned left or right: where the nose tip sits between the eyes. */
    yaw: along(points[1], ax),
    /** Head tipped up or down: how far below the eye line the nose tip sits. */
    pitch: along(points[1], down),
    /** Head tilted: the eye line's angle, in radians. */
    roll: Math.atan2(points[263][1] - points[33][1], points[263][0] - points[33][0]),
  };
}

/**
 * The face model's scores that say the face is doing something other than
 * resting: brows, where the eyes look, a smile or a frown. Pairs are read
 * together. The mouth's opening is measured from the points instead.
 */
export const LOOKS = [
  ["browInnerUp"], ["browOuterUpLeft", "browOuterUpRight"], ["browDownLeft", "browDownRight"],
  ["eyeLookUpLeft", "eyeLookUpRight"], ["eyeLookDownLeft", "eyeLookDownRight"],
  ["eyeLookInLeft", "eyeLookOutRight"], ["eyeLookOutLeft", "eyeLookInRight"],
  ["mouthSmileLeft", "mouthSmileRight"], ["mouthFrownLeft", "mouthFrownRight"], ["eyeWideLeft", "eyeWideRight"],
];
export const LOOK_NAMES = LOOKS.flat();

/**
 * The fifteen mouth shapes as three plain numbers each: how open, how
 * wide (lips drawn back), how round (lips brought in). They follow the
 * same table the 3D faces use (VISEME_TO_ARKIT), reduced to what a camera
 * can measure on any face.
 */
export const SHAPE_TARGETS = {
  PP: { open: 0, wide: 0, round: 0, pressed: true },
  FF: { open: 0.1, wide: 0.05, round: 0 },
  TH: { open: 0.2, wide: 0, round: 0 },
  DD: { open: 0.22, wide: 0.15, round: 0 },
  kk: { open: 0.3, wide: 0.1, round: 0 },
  CH: { open: 0.2, wide: 0, round: 0.5 },
  SS: { open: 0.1, wide: 0.4, round: 0 },
  nn: { open: 0.15, wide: 0.1, round: 0 },
  RR: { open: 0.22, wide: 0, round: 0.4 },
  aa: { open: 0.85, wide: 0, round: 0 },
  E: { open: 0.4, wide: 0.5, round: 0 },
  ih: { open: 0.27, wide: 0.4, round: 0 },
  oh: { open: 0.6, wide: 0, round: 0.6 },
  ou: { open: 0.3, wide: 0, round: 0.9 },
};

/**
 * Everything the clip is made into, decided from its frames.
 *
 * `frames`: [{ points: { [n]: [x, y] }, blink: 0..1, look?: { score: 0..1 } } | null]
 * in order, null where no face was found. `fps`: frames a second.
 */
export function plan(frames, fps, options = {}) {
  const minLoop = options.minLoopSeconds ?? 4, maxLoop = options.maxLoopSeconds ?? 9;
  const fade = options.fadeFrames ?? 8;
  const warnings = [];
  const seen = frames.map((f, i) => (f ? { i, ...measure(f.points), blink: f.blink ?? 0, points: f.points, look: LOOKS.map((pair) => pair.reduce((sum, n) => sum + (f.look?.[n] ?? 0), 0) / pair.length) } : null));
  const found = seen.filter(Boolean);
  if (found.length < fps * 3) throw new Error(`a face was found in only ${found.length} of ${frames.length} frames; the clip needs the face in view, well lit, for at least a few seconds`);
  if (found.length < frames.length * 0.9) warnings.push(`no face was found in ${frames.length - found.length} of ${frames.length} frames; they are not used`);

  // ---- how this person's mouth ranges ----
  const shut = percentile(found.map((x) => x.open), 0.3) + 1e-9;
  const restWidth = percentile(found.filter((m) => m.open < shut).map((m) => m.width), 0.5);
  const openMax = Math.max(percentile(found.map((m) => m.open), 0.985), 1e-6);
  const widest = Math.max(percentile(found.map((m) => m.width), 0.985), restWidth + 1e-6);
  const narrowest = Math.min(percentile(found.map((m) => m.width), 0.015), restWidth - 1e-6);
  const pressed = percentile(found.map((m) => m.lips), 0.03);
  for (const m of found) {
    m.o = clamp01(m.open / openMax);
    m.wide = clamp01((m.width - restWidth) / (widest - restWidth));
    m.round = clamp01((restWidth - m.width) / (restWidth - narrowest));
  }

  // ---- the head at rest ----
  const calm = found.filter((m) => m.o < 0.08 && m.wide < 0.25 && m.round < 0.25);
  if (calm.length < fps * 2) throw new Error("no stretch with the mouth closed and the face at rest was found; the clip must begin with a few seconds of looking at the camera, mouth closed");
  const rest = { yaw: median(calm.map((m) => m.yaw)), pitch: median(calm.map((m) => m.pitch)), roll: median(calm.map((m) => m.roll)), eye: median(calm.map((m) => m.eye)) };
  // A blink, for this face: some eyes rest half shut and some lids never score fully closed, so the line is
  // set between how this face's lids usually score and how they score at their most closed.
  const lidsUsual = median(calm.map((m) => m.blink));
  const lidsShut = percentile(found.map((m) => m.blink), 0.995);
  const blinkLine = lidsUsual + Math.max(0.12, (lidsShut - lidsUsual) * 0.35);
  const lidsDropping = lidsUsual + (blinkLine - lidsUsual) * 0.5;
  // Every face scores a little on brows and gaze even at rest, each face differently. What this face scores
  // with its mouth shut, typically, is its rest; how far a frame is from that is how much it is expressing.
  const usual = LOOKS.map((_, k) => median(calm.map((m) => m.look[k])));
  // A blink is rest, not a look: while the lids are down, what the eyes "look at" is not counted.
  const ofTheEyes = LOOKS.map((pair) => pair.some((n) => n.startsWith("eye")));
  for (const m of found) m.expressing = Math.max(0, ...m.look.map((v, k) => (m.blink > lidsDropping && ofTheEyes[k] ? 0 : Math.abs(v - usual[k]))));
  // How far the head is from that, as one number: turns matter most, then tips, tilts and moving nearer or further.
  for (const m of found) {
    m.off = Math.hypot((m.yaw - rest.yaw) / 0.035, (m.pitch - rest.pitch) / 0.05, (m.roll - rest.roll) / 0.05, (m.eye / rest.eye - 1) / 0.05);
  }
  const still = (m) => m.off <= 1;
  const reference = [...calm].filter((m) => m.blink < lidsDropping).sort((a, b) => a.off - b.off)[0] ?? calm[0];
  const refPoints = STABLE.map((n) => reference.points[n]);
  for (const m of found) m.align = similarity(STABLE.map((n) => m.points[n]), refPoints);
  const moved = found.filter((m) => !still(m)).length / found.length;
  if (moved > 0.35) warnings.push(`the head is away from its resting position in ${Math.round(moved * 100)}% of the clip; keep the head still and the eyes on the lens, or fewer frames are usable`);

  // ---- a stretch of rest that loops ----
  // Runs of true rest with a face in every frame: mouth shut, head where it rests, eyes on the lens, brows down.
  // A raised brow or a glance away with the mouth shut is an expression, not rest, and would loop as a tic.
  const runs = [];
  let run = null;
  for (let i = 0; i < seen.length; i++) {
    const m = seen[i];
    const ok = m && m.o < 0.1 && m.wide < 0.3 && m.round < 0.3 && m.off <= 0.8 && m.expressing < 0.22;
    if (ok) (run ??= { start: i, end: i }).end = i;
    if (!ok && run) { runs.push(run); run = null; }
  }
  if (run) runs.push(run);
  const minFrames = Math.round(minLoop * fps), maxFrames = Math.round(maxLoop * fps);
  // Of the stretches long enough, the quietest: the face nearest its usual self and the head nearest its place.
  // (A held look with the mouth shut can pass for rest on a face that shows little; real rest is quieter still.)
  const quiet = (r) => {
    let sum = 0;
    for (let i = r.start; i <= r.end; i++) sum += seen[i].expressing + seen[i].off * 0.1;
    return sum / (r.end - r.start + 1);
  };
  const longEnough = runs.filter((r) => r.end - r.start + 1 >= minFrames + fade);
  const longest = longEnough.sort((a, b) => quiet(a) - quiet(b) || a.start - b.start)[0] ?? runs.sort((a, b) => b.end - b.start - (a.end - a.start))[0];
  if (!longest || longest.end - longest.start + 1 < minFrames + fade) {
    throw new Error(`the longest stretch of rest is ${longest ? ((longest.end - longest.start + 1) / fps).toFixed(1) : 0} seconds; at least ${minLoop + 1} are needed. Begin the clip with ten seconds of rest: mouth closed, looking at the lens, blinking as you normally do`);
  }
  // Among starts and ends inside it, the pair that look most alike, neither in a blink.
  const gapOf = (a, b) => {
    let d = 0;
    for (const n of POINTS) d += dist(apply(seen[a].align, seen[a].points[n]), apply(seen[b].align, seen[b].points[n]));
    return d / POINTS.length / rest.eye + Math.abs(seen[a].blink - seen[b].blink) * 0.05;
  };
  let loop = null;
  const step = Math.max(1, Math.round(fps / 12));
  for (let a = longest.start + fade; a + minFrames <= longest.end; a += step) {
    if (seen[a].blink > lidsDropping) continue;
    for (let b = Math.min(longest.end, a + maxFrames); b >= a + minFrames; b -= step) {
      if (seen[b].blink > lidsDropping) continue;
      // A longer loop repeats less often, so length is worth a little likeness.
      const cost = gapOf(a, b) - ((b - a) / fps) * 0.0006;
      if (!loop || cost < loop.cost) loop = { start: a, end: b, cost, gap: gapOf(a, b) };
    }
  }
  if (!loop) throw new Error("no two moments of rest were found with the eyes open to join into a loop");
  const blinks = [];
  for (let i = loop.start + 1; i < loop.end; i++) if (seen[i].blink > blinkLine && seen[i - 1].blink <= blinkLine) blinks.push(i);
  if (blinks.length === 0) warnings.push("the resting loop has no blink in it; a face that never blinks looks stared. Blink naturally during the rest");

  // ---- one frame for each mouth shape ----
  // Only from frames where the head sits as at rest and the mouth is held, not passing through.
  const speed = (i) => {
    const a = seen[i - 1], b = seen[i + 1], m = seen[i];
    if (!a || !b) return 1;
    return Math.abs(b.o - a.o) + Math.abs(b.wide - a.wide) + Math.abs(b.round - a.round) + m.blink * 0.05;
  };
  const shapes = {};
  for (const [name, want] of Object.entries(SHAPE_TARGETS)) {
    let best = null;
    for (const m of found) {
      const miss = Math.hypot((m.o - want.open) * 1.4, m.wide - want.wide, m.round - want.round) + (want.pressed ? Math.max(0, m.lips - pressed) * 2 : 0);
      const cost = miss + speed(m.i) * 0.5 + Math.max(0, m.off - 0.5) * 0.25 + (still(m) ? 0 : 1);
      if (!best || cost < best.cost) best = { frame: m.i, cost, miss, still: still(m), open: m.o, wide: m.wide, round: m.round };
    }
    shapes[name] = best;
    if (best.miss > 0.3) warnings.push(`no good example of the mouth shape "${name}" was found (the nearest is ${best.miss.toFixed(2)} away); the script's words, said slowly, give one of each`);
    if (!best.still) warnings.push(`the best example of "${name}" has the head away from rest; it may sit a little off when shown`);
  }

  // ---- the picture and where the mouth is in it ----
  const p = reference.points;
  const mid = [(p[33][0] + p[263][0]) / 2, (p[33][1] + p[263][1]) / 2];
  const eye = reference.eye;
  // Head and shoulders: about three and a half eye-widths across, centred a little below the eyes.
  let half = eye * (options.framing ?? 1.75);
  const centre = [mid[0], mid[1] + eye * 0.5];
  const { width: W, height: H } = options.source ?? { width: Infinity, height: Infinity };
  const room = Math.min(centre[0], W - centre[0], centre[1], H - centre[1]);
  if (room < half) {
    if (room < eye * 1.2) warnings.push("the face is too near the edge of the picture to frame head and shoulders; stand back a little and keep the face in the middle");
    half = Math.max(eye * 1.05, room);
  }
  const size = options.size ?? Math.min(480, Math.max(160, 2 * Math.floor(half)));
  const k = size / (2 * half);
  /** Reference pixels to output pixels. */
  const crop = [k, 0, 0, k, -(centre[0] - half) * k, -(centre[1] - half) * k];
  const toOut = (q) => apply(crop, q);
  const corners = [toOut(p[61]), toOut(p[291])];
  const mouthMid = [(corners[0][0] + corners[1][0]) / 2, (corners[0][1] + corners[1][1]) / 2];
  const noseBase = toOut(p[2]), chin = toOut(p[152]);
  const unit = eye * k;
  const mw = Math.round(unit * 1.25), top = Math.round(noseBase[1] + unit * 0.02), bottom = Math.round(chin[1] + unit * 0.22);
  const rect = [Math.max(0, Math.round(mouthMid[0] - mw / 2)), Math.max(0, top), mw, Math.min(size, bottom) - Math.max(0, top)];
  if (rect[0] + rect[2] > size) rect[2] = size - rect[0];

  return {
    fps,
    size,
    crop,
    reference: reference.i,
    /** For every frame with a face: the transform that lays it over the reference. Null where no face was found. */
    align: seen.map((m) => (m ? m.align : null)),
    loop: { start: loop.start, end: loop.end, frames: loop.end - loop.start, fade, gap: loop.gap, blinks: blinks.map((i) => i - loop.start) },
    mouth: { rect, shapes },
    range: { restWidth, openMax, widest, narrowest },
    warnings,
  };
}
