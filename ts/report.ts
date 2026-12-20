// Read-only Season 2 validation. --markdown emits tables to stdout instead.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computeElo } from "./elo.ts";
import { ENGINES, official, type Games, type Manifest } from "./formats.ts";

const dir = join(import.meta.dirname, "../records/season-2");
const manifest: Manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
const games: Games = JSON.parse(readFileSync(join(dir, "games.json"), "utf8")).games;
const tasks = Object.values(manifest.tasks);
const scheduled = new Set(tasks.flatMap(t => t.gids));
const selected = official(manifest, games);
const results = Object.values(selected);
const { ratings } = computeElo(results);
const participants = manifest.engines ?? ENGINES;
const fixtures = new Set(tasks.map(t => `${t.white}|${t.black}`));
const h2h: Record<string, Record<string, number[]>> = {};
const white = [0, 0, 0], endings: Record<string, number> = {}, errors: Record<string, number> = {};
const duplicates: Record<string, number> = {}, seen = new Set<string>();
for (const id of scheduled) {
  const game = games[id];
  if (game?.end_reason === "engine error") {
    for (const p of Object.values(game.players)) errors[p] = (errors[p] ?? 0) + 1;
  }
}
for (const g of results) {
  const { white: w, black: b } = g.players;
  const score = g.winner === "white" ? 0 : g.winner === "black" ? 2 : 1;
  white[score]++;
  for (const [a, opponent, index] of [[w, b, score], [b, w, 2 - score]] as const) {
    h2h[a] ??= {};
    (h2h[a][opponent] ??= [0, 0, 0])[index]++;
  }
  const reason = g.end_reason!;
  endings[reason] = (endings[reason] ?? 0) + 1;
  const key = `${w} vs ${b}`, line = `${key}: ${g.history?.map(h => h.san).join(" ")}`;
  if (seen.has(line)) duplicates[key] = (duplicates[key] ?? 0) + 1;
  seen.add(line);
}
const failures = tasks.filter(t => t.status === "failed").map(t => `${t.white} vs ${t.black}`);
const expected = participants.length * (participants.length - 1);
const checks: Record<string, boolean> = {
  all_pairs_scheduled: tasks.length === expected && participants.every(a => participants.every(b => a === b || fixtures.has(`${a}|${b}`))),
  every_pair_done: tasks.every(t => t.status === "done"),
  four_games_per_color: tasks.every(t => t.quota === 4 && t.gids.filter(i => selected[i]).length === 4),
  no_duplicate_submissions: scheduled.size === tasks.reduce((n, t) => n + t.gids.length, 0),
  no_missing_or_unfinished: [...scheduled].every(id => games[id]?.end_reason && !["active", "check"].includes(games[id].status!)),
  equal_games_per_engine: ratings.length === participants.length && ratings.every(r => r.games === 8 * (participants.length - 1)),
};
if (process.argv.includes("--markdown")) {
  console.log("## Season 2 Elo\n\n| # | Engine | Rating | Games | W | D | L | Score |\n|---|---|---|---|---|---|---|---|");
  for (const [i, r] of ratings.entries())
    console.log(`| ${i + 1} | ${r.engine} | ${r.rating} | ${r.games} | ${r.wins} | ${r.draws} | ${r.losses} | ${r.score_pct}% |`);
  console.log("\n## Head-to-head (W-D-L, both colors)\n\n| Engine | " + participants.join(" | ") + " |\n|" + "---|".repeat(participants.length + 1));
  for (const a of participants) console.log(`| ${a} | ${participants.map(b => h2h[a]?.[b]?.join("-") ?? "—").join(" | ")} |`);
  console.log(`\n- Seed: ${manifest.seed}; ${results.length} rated games, ${scheduled.size - results.length} skipped`);
  console.log(`- White W-D-L: ${white.join("-")}; Black W-D-L: ${[...white].reverse().join("-")}`);
  console.log(`- Retried blocks: ${tasks.filter(t => t.retries).length}; failed: ${failures.join(", ") || "none"}`);
  for (const [label, counts] of Object.entries({ "End reasons": endings, "Engine-error appearances": errors, "Repeated lines": duplicates })) {
    console.log(`\n### ${label}\n`);
    for (const [key, value] of Object.entries(counts).sort((a, b) => b[1] - a[1])) console.log(`- ${key}: ${value}`);
  }
} else {
  // The web endpoint is store-wide, unlike the manifest-only tournament report.
  const res = await fetch((process.env.CHESS_BASE || "http://127.0.0.1:8080") + "/elo", { signal: AbortSignal.timeout(30000) });
  const web = await res.json();
  const raw = computeElo(Object.values(games));
  checks.cli_matches_web = web.skipped === raw.skipped && raw.ratings.length === web.ratings.length && raw.ratings.every((r, i) =>
    Object.entries(r).every(([key, value]) => web.ratings[i][key] === value));
  console.log(JSON.stringify({ checks, ratings, stats: { valid: results.length, scheduled: scheduled.size,
    failures, errors, endings, duplicates, white, h2h } }, null, 2));
  if (!Object.values(checks).every(Boolean)) process.exitCode = 1;
}
