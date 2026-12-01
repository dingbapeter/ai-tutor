import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Whatever an effect returns, React keeps and later CALLS as that effect's
 * clean-up. An effect written as a bare arrow, `useEffect(() => thing())`,
 * returns whatever `thing` returns. That was harmless for years with
 * `scrollIntoView`, which returned nothing, until browsers began handing
 * back a promise from it (Chromium 158 does). The lesson page then threw
 * "is not a function" the moment a second message arrived and the whole
 * conversation disappeared, on the live site, with no change of ours.
 *
 * So: an effect either has a body in braces, or it calls one of the few
 * functions known to hand back a real clean-up.
 */
const app = join(dirname(fileURLToPath(import.meta.url)), "..", "app");
/** Functions that return a clean-up function, so returning their result is the point. */
const RETURNS_CLEANUP = ["installAudioUnlock"];

function sources(): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  (function walk(d: string) {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(f)) out.push({ file: p.slice(app.length + 1), text: readFileSync(p, "utf8") });
    }
  })(app);
  return out;
}

describe("effects never hand React something that is not a clean-up", () => {
  it("every bare-arrow effect calls a function known to return a clean-up", () => {
    const found: string[] = [];
    for (const { file, text } of sources()) {
      for (const m of text.matchAll(/use(?:Layout)?Effect\(\s*(?:async\s*)?\(\)\s*=>\s*([^\s{(][^\n]*)/g)) {
        const body = m[1];
        if (RETURNS_CLEANUP.some((name) => body.startsWith(`${name}(`))) continue;
        found.push(`${file}: ${body.slice(0, 80)}`);
      }
    }
    expect(found, `put these effect bodies in braces:\n${found.join("\n")}`).toEqual([]);
  });

  it("no effect is async: a promise is not a clean-up either", () => {
    const found: string[] = [];
    for (const { file, text } of sources()) {
      for (const m of text.matchAll(/use(?:Layout)?Effect\(\s*async\b[^\n]*/g)) found.push(`${file}: ${m[0].slice(0, 80)}`);
    }
    expect(found, found.join("\n")).toEqual([]);
  });

  it("the rule catches the fault that took the lesson page down", () => {
    const bad = 'useEffect(() => bottom.current?.scrollIntoView({ behavior: "smooth" }), [messages]);';
    expect([...bad.matchAll(/use(?:Layout)?Effect\(\s*(?:async\s*)?\(\)\s*=>\s*([^\s{(][^\n]*)/g)]).toHaveLength(1);
    const good = "useEffect(() => {\n  bottom.current?.scrollIntoView();\n}, [messages]);";
    expect([...good.matchAll(/use(?:Layout)?Effect\(\s*(?:async\s*)?\(\)\s*=>\s*([^\s{(][^\n]*)/g)]).toHaveLength(0);
  });
});
