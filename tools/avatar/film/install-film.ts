#!/usr/bin/env node
/**
 * Put a filmed tutor live, in one step.
 *
 *   node tools/avatar/film/install-film.ts <personaId> <folder the clip tool wrote>
 *     [--repo /path/to/checkout]   (defaults to this one; for tests)
 *
 * Copies the resting loop, the mouth pictures, the portrait and the face
 * file to apps/web/public/tutors/<id>/ and names them on the tutor in
 * config/personas.json. After that, commit and deploy the web and API
 * services: the lesson page shows that person for that tutor, and the
 * tutor list shows their portrait.
 *
 * It refuses a folder the clip tool reported problems with only if a file
 * is missing or the face file does not read; warnings are printed again
 * so they are seen at the moment of going live.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFace } from "../../../apps/web/app/learn/avatar/film.ts";

const argv = process.argv.slice(2);
const repoFlag = argv.indexOf("--repo");
const repo = repoFlag >= 0 ? argv[repoFlag + 1] : join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const [id, folder] = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--repo");
if (!id || !folder) {
  console.error("usage: node tools/avatar/film/install-film.ts <personaId> <folder>");
  process.exit(2);
}
const personasPath = join(repo, "config", "personas.json");
const config = JSON.parse(readFileSync(personasPath, "utf8")) as { personas: Array<{ id: string; name: string; film?: string; portrait?: string }> };
const persona = config.personas.find((p) => p.id === id);
if (!persona) {
  console.error(`no tutor "${id}"; known: ${config.personas.map((p) => p.id).join(", ")}`);
  process.exit(2);
}
const from = resolve(folder);
let raw: unknown;
try {
  raw = JSON.parse(readFileSync(join(from, "face.json"), "utf8"));
} catch {
  console.error(`not installed: ${join(from, "face.json")} is missing or does not read. Run tools/avatar/film/ingest.mjs on the clip first`);
  process.exit(1);
}
const face = parseFace(raw);
if (!face) {
  console.error("not installed: face.json is not a face file this version of the lesson page can play");
  process.exit(1);
}
const names = [face.idle.file, face.idle.alt, face.mouth.file, face.portrait, "face.json"].filter((n): n is string => Boolean(n));
const missing = names.filter((n) => !existsSync(join(from, n)));
if (missing.length) {
  console.error(`not installed: missing from ${from}: ${missing.join(", ")}`);
  process.exit(1);
}
const dir = join(repo, "apps", "web", "public", "tutors", id);
mkdirSync(dir, { recursive: true });
for (const n of names) copyFileSync(join(from, n), join(dir, n));
persona.film = `/tutors/${id}/face.json`;
if (face.portrait) persona.portrait = `/tutors/${id}/${face.portrait}`;
writeFileSync(personasPath, `${JSON.stringify(config, null, 2)}\n`);
console.log(`installed ${names.length} files in apps/web/public/tutors/${id}/`);
console.log(`${persona.name} now shows the filmed face "${persona.film}"${persona.portrait ? ` and the portrait "${persona.portrait}"` : ""}`);
for (const note of (raw as { notes?: string[] }).notes ?? []) console.log(`note from the clip tool: ${note}`);
console.log(`\nnext: git add apps/web/public/tutors/${id} config/personas.json && git commit, then deploy web and api`);
