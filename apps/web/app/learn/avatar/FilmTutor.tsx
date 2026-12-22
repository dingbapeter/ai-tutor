"use client";

/**
 * A filmed tutor, live: a real person's resting video, with their own
 * mouth laid over it in time with the tutor's voice.
 *
 * Everything shown is footage of that person, filmed once (see
 * docs/REAL-TUTORS.md). Nothing is generated and nothing runs on a server:
 * the phone plays a short loop and swaps small pictures. The lip sync is
 * the one the 3D faces use, so the mouth says these words, hit as hard as
 * the voice is loud at that instant. Eyes, blinks and breath are the
 * person's own, from the loop.
 *
 * If the files cannot be loaded or the video cannot play, it says so
 * through onFallback and the caller shows the drawn face.
 */
import { useEffect, useRef } from "react";
import { cellOf, closedMouth, folderOf, mouthFor, mouthForLevel, parseFace, stepMouth, type FilmFace, type MouthFade } from "./film";
import { buildTimeline, intensityFromLevel, shapeAt, type Viseme, type VisemeCue } from "./visemes";
import type { Speech } from "./Avatar3D";

interface FilmTutorProps {
  /** The face file the clip tool wrote, e.g. /tutors/ada/face.json. */
  faceUrl: string;
  speaking: boolean;
  /** Live loudness 0..1, or null when the voice cannot be analysed here. */
  getLevel?: () => number | null;
  getSpeech?: () => Speech | null;
  size?: number;
  color?: string;
  onFallback?: (reason: string) => void;
  /** The first frame is on screen. Until then the caller keeps the drawn face up. */
  onReady?: () => void;
}

export default function FilmTutor({ faceUrl, speaking, getLevel, getSpeech, size = 96, color = "#6C5CE7", onFallback, onReady }: FilmTutorProps) {
  const host = useRef<HTMLDivElement>(null);
  const live = useRef({ speaking, getLevel, getSpeech });
  live.current = { speaking, getLevel, getSpeech };

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let disposed = false;
    let raf = 0;
    const folder = folderOf(faceUrl);
    const canvas = document.createElement("canvas");
    canvas.style.width = canvas.style.height = `${size}px`;
    canvas.style.borderRadius = "50%";
    canvas.setAttribute("aria-hidden", "true");
    const video = document.createElement("video");
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = "auto";
    video.setAttribute("playsinline", "");
    video.setAttribute("muted", "");
    const give = (reason: string) => {
      if (!disposed) onFallback?.(reason);
    };

    (async () => {
      let face: FilmFace | null = null;
      try {
        const res = await fetch(faceUrl);
        face = res.ok ? parseFace(await res.json()) : null;
      } catch {
        face = null;
      }
      if (disposed) return;
      if (!face) return give("the face file could not be read");

      // The mouth pictures, each cut out with a soft edge once, so drawing one is a single copy.
      const sheet = new Image();
      sheet.decoding = "async";
      sheet.src = folder + face.mouth.file;
      try {
        await sheet.decode();
      } catch {
        return give("the mouth pictures could not be loaded");
      }
      if (disposed) return;
      const [mx, my, mw, mh] = face.mouth.rect;
      const [cw, ch] = face.mouth.cell;
      const soft = new Map<Viseme, HTMLCanvasElement>();
      for (const v of Object.keys(face.mouth.shapes) as Viseme[]) {
        const at = cellOf(face, v);
        if (!at) continue;
        const c = document.createElement("canvas");
        c.width = cw;
        c.height = ch;
        const g = c.getContext("2d");
        if (!g) continue;
        g.drawImage(sheet, at[0], at[1], cw, ch, 0, 0, cw, ch);
        // Solid in the middle, fading to nothing at the edge, so the picture melts into the face under it.
        g.globalCompositeOperation = "destination-in";
        g.translate(cw / 2, ch / 2);
        g.scale(cw / 2, ch / 2);
        const fade = g.createRadialGradient(0, 0, 0.58, 0, 0, 1);
        fade.addColorStop(0, "rgba(0,0,0,1)");
        fade.addColorStop(1, "rgba(0,0,0,0)");
        g.fillStyle = fade;
        g.fillRect(-1, -1, 2, 2);
        soft.set(v, c);
      }

      // The resting loop. H.264 where the browser plays it (every phone), the other copy where it does not.
      const mp4 = video.canPlayType('video/mp4; codecs="avc1.4D401E"') !== "";
      const file = mp4 || !face.idle.alt ? face.idle.file : face.idle.alt;
      video.src = folder + file;
      const started = new Promise<boolean>((resolve) => {
        video.addEventListener("loadeddata", () => resolve(true), { once: true });
        video.addEventListener("error", () => resolve(false), { once: true });
      });
      video.play().catch(() => {
        /* a phone saving power may refuse to play: the first frame still shows, and the mouth still moves */
      });
      if (!(await started)) return give("the resting video could not be played");
      if (disposed) return;

      const px = Math.min(face.size, Math.round(size * Math.min(window.devicePixelRatio || 1, 3)));
      canvas.width = canvas.height = px;
      const ctx = canvas.getContext("2d");
      if (!ctx) return give("this browser cannot draw the picture");
      el.appendChild(canvas);
      const k = px / face.size;

      let mouth: MouthFade = closedMouth;
      let timeline: VisemeCue[] = [];
      let timelineFor = "";
      let last = performance.now();
      let ready = false;
      const draw = (v: Viseme, alpha: number) => {
        const c = soft.get(v);
        if (!c || alpha <= 0) return;
        ctx.globalAlpha = Math.min(1, alpha);
        ctx.drawImage(c, mx * k, my * k, mw * k, mh * k);
        ctx.globalAlpha = 1;
      };
      const frame = (now: number) => {
        if (disposed) return;
        raf = requestAnimationFrame(frame);
        const dt = Math.min(100, now - last);
        last = now;
        const p = live.current;

        let want: Viseme | null = null;
        let level = 0;
        if (p.speaking) {
          const sp = p.getSpeech?.() ?? null;
          const raw = p.getLevel?.();
          const analysed = typeof raw === "number";
          level = analysed ? (raw as number) : 0;
          if (sp && sp.text && sp.duration > 0) {
            const key = `${sp.text}|${sp.duration.toFixed(2)}`;
            if (key !== timelineFor) {
              timeline = buildTimeline(sp.text, sp.duration);
              timelineFor = key;
            }
            // Where the voice cannot be measured, the plan is followed at a steady, moderate strength.
            const intensity = analysed ? intensityFromLevel(level) : 0.6;
            want = mouthFor(shapeAt(timeline, sp.time), intensity, face!.mouth.shapes);
          } else {
            want = mouthForLevel(analysed ? intensityFromLevel(level) : 0, face!.mouth.shapes);
          }
        }
        mouth = stepMouth(mouth, want, dt);

        ctx.drawImage(video, 0, 0, px, px);
        if (mouth.shown === null) {
          // Closing: the last picture fades off the resting mouth.
          if (mouth.prev !== null && mouth.mix < 1) draw(mouth.prev, 1 - mouth.mix);
        } else {
          if (mouth.prev !== null && mouth.mix < 1) draw(mouth.prev, 1);
          draw(mouth.shown, mouth.mix);
        }
        el.dataset.state = `film=1 mouth=${mouth.shown ?? "rest"} mix=${mouth.mix.toFixed(2)} level=${level.toFixed(2)} playing=${video.paused ? 0 : 1} t=${video.currentTime.toFixed(2)}`;
        if (!ready) {
          ready = true;
          onReady?.();
        }
      };
      raf = requestAnimationFrame(frame);
    })();

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      video.pause();
      video.removeAttribute("src");
      video.load();
      canvas.remove();
    };
    // The face file is the identity of this tutor; the callbacks are read live.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [faceUrl, size]);

  return <div ref={host} className="avatar3d film-tutor" style={{ width: size, height: size, borderRadius: "50%", background: `radial-gradient(circle at 50% 35%, ${color}22, ${color}08)`, overflow: "hidden" }} />;
}
