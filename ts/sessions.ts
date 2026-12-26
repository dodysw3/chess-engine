// Only expose ratings, never game records, tokens or arbitrary filesystem paths.
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { computeElo } from "./elo.ts";
import { computeGlicko, season4RatingPeriods, usesGlicko } from "./glicko.ts";

type Ratings = ReturnType<typeof computeElo> | ReturnType<typeof computeGlicko>;
const season = /^(archive-)?season-(\d+)((?:-[a-z0-9]+)*)$/i;
function label(name: string) {
  const match = season.exec(name);
  if (!match) return "Unnumbered games";
  const suffix = match[3].slice(1).replaceAll("-", " ");
  return `Season ${match[2]}` + (suffix ? ` · ${suffix[0].toUpperCase()}${suffix.slice(1)}` : "") + (match[1] ? " (archive)" : "");
}

// Parse large archives off the server event loop. Coalesce concurrent requests
// and invalidate results if another session's store is replaced.
if (parentPort && workerData?.ratingsFile) {
  const { games } = JSON.parse(readFileSync(workerData.ratingsFile, "utf8"));
  if (usesGlicko(workerData.ratingsFile)) {
    let manifest = null;
    try { manifest = JSON.parse(readFileSync(join(dirname(workerData.ratingsFile), "manifest.json"), "utf8")); } catch {}
    parentPort.postMessage(computeGlicko(Object.values(games), manifest ? season4RatingPeriods(manifest, games) : {}));
  } else parentPort.postMessage(computeElo(Object.values(games)));
}
function readRatings(file: string) {
  return new Promise<Ratings>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { ratingsFile: file } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => { if (code) reject(Error(`Ratings worker exited ${code}`)); });
  });
}
const cache = new Map<string, { version: string; result: Promise<Ratings> }>();
export function sessions(state: string) {
  const current = resolve(state), dir = dirname(current), event = basename(dir);
  const root = season.test(event) ? dirname(dir) : dir;
  const entries = [{ id: "current", label: label(event), file: current }];
  for (const item of readdirSync(root, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }))) {
    if (!item.isDirectory()) continue;
    const id = item.name;
    const recovery = /^recovery-pre-verifier-[a-z0-9]+$/i.test(id);
    if (!season.test(id) && !recovery) continue;
    const file = join(root, id, "games.json");
    if (file === current || !existsSync(file) || !lstatSync(file).isFile()) continue;
    entries.push({ id, label: recovery ? "Pre-verifier recovery (unofficial)" : label(id), file });
  }
  return entries;
}
export function archivedRatings(file: string) {
  const stat = lstatSync(file);
  const version = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  const cached = cache.get(file);
  if (cached?.version === version) return cached.result;
  const result = readRatings(file);
  cache.set(file, { version, result });
  result.catch(() => { if (cache.get(file)?.result === result) cache.delete(file); });
  return result;
}
