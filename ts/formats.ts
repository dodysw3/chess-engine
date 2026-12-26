import { computeElo, type Result } from "./elo.ts";
import { computeGlicko, season4RatingPeriods } from "./glicko.ts";

export const ENGINES = [
  "claude-haiku-5.5-max-ts", "claude-haiku-5.5-xhigh-rust", "claude-haiku-5.5-xhigh-ts",
  "claude-opus-5.5-med-rust", "claude-opus-5.5-med-ts", "ember-1.1-max-rust",
  "gpt-6.3-astra-high-rust",
  "qwen4-ub-iq4_xs-high-c", "qwen4-ub-iq4_xs-high-cpp", "qwen4-ub-iq4_xs-high-cs",
  "glm-5.4-low-c", "glm-5.4-low-go", "glm-5.4-low-java", "glm-5.4-low-py", "glm-5.4-low-rust", "glm-5.4-low-ts",
  "gpt-6.3-astra-low-c", "gpt-6.3-astra-low-cpp", "gpt-6.3-astra-low-go", "gpt-6.3-astra-low-java",
  "gpt-6.3-astra-low-py", "gpt-6.3-astra-low-rust", "gpt-6.3-astra-low-ts",
  "qwen4-ub-iq4_xs-high-go", "qwen4-ub-iq4_xs-high-java", "qwen4-ub-iq4_xs-high-py",
  "qwen4-ub-iq4_xs-high-rust", "qwen4-ub-iq4_xs-high-ts",
  "qwen4-ub-iq4_xs-low-go", "qwen4-ub-iq4_xs-low-js", "qwen4-ub-iq4_xs-low-py", "qwen4-ub-iq4_xs-low-ts",
  "qwen4-ub-iq4_xs-xhigh-js", "qwen4-ub-iq4_xs-xhigh-py", "qwen4-ub-iq4_xs-xhigh-ts", "qwen4-ub-iq4_xs-xhigh-rust",
];
export const OPENINGS: Record<string, string[]> = {
  standard: [], italian: "e4 e5 Nf3 Nc6 Bc4 Bc5".split(" "),
  sicilian: "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6".split(" "),
  "queens-gambit": "d4 d5 c4 e6 Nc3 Nf6".split(" "),
  "kings-indian": "d4 Nf6 c4 g6 Nc3 Bg7 e4 d6".split(" "),
  french: "e4 e6 d4 d5 Nc3 Nf6".split(" "),
  "caro-kann": "e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5".split(" "),
  english: "c4 e5 Nc3 Nf6 g3 d5".split(" "),
};
const FINALS = ["sicilian", "queens-gambit", "kings-indian", "french"];
export const EVENTS = ["season-2", "season-3", "season-3-finals", "season-3-swiss", "season-4"];
export const SEED = 20261219;
export const MAX_SEASON4_GAMES = 10;
export interface Task {
  white: string; black: string; opening?: string; round?: number; quota: number;
  gids: string[]; retries: number; status: "pending" | "running" | "done" | "failed"; started: number | null;
  submission?: { key: string; ids: string[] };
  recovery?: { unplayed: string[]; adopted: string[] }; replace_unplayed?: boolean;
}
export interface Manifest {
  event?: string; seed: number; created: number; engines?: string[];
  tasks: Record<string, Task>; rounds?: number; byes?: string[]; priority_engines?: string[];
  placement_games?: number;
}
export interface Game extends Result {
  players: { white: string; black: string }; created: number; opening?: string[];
  match_id?: string; plies?: number; history?: { san: string }[];
}
export type Games = Record<string, Game>;
export const now = () => Date.now() / 1000;

// Seeded Fisher-Yates. Once a manifest exists its exact task order is retained.
function random(seed: number) {
  return () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32);
}
function shuffle<T>(items: T[], rng: () => number) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}
function addPair(m: Manifest, a: string, b: string, opening: string, round: number) {
  const legacy = m.event === "season-2";
  for (const [white, black] of [[a, b], [b, a]]) {
    const key = `${white}|${black}|${legacy ? (white === a ? "W" : "B") : opening}`;
    if (m.tasks[key]) throw Error(`repeated fixture ${key}`);
    m.tasks[key] = { white, black, ...(legacy ? {} : { opening, round }), quota: legacy ? 4 : 1,
      gids: [], retries: 0, started: null, status: "pending" };
  }
}
const activeFilter = (active?: ReadonlySet<string>) => (name: string) => !active || active.has(name);
function activeResults(results: Games, allowed: (name: string) => boolean): Games {
  return Object.fromEntries(Object.entries(results).filter(([, g]) =>
    allowed(g.players.white) && allowed(g.players.black)));
}
function placementAnchors(m: Manifest, existing: string[], games: Games, active?: ReadonlySet<string>) {
  if (!existing.length) return [];
  const allowed = activeFilter(active);
  const eligible = activeResults(official(m, games), allowed);
  const ratings = new Map(computeGlicko(Object.values(eligible), season4RatingPeriods(m, eligible)).ratings.map(r => [r.engine, r.rating]));
  const ranked = [...existing].sort((a, b) =>
    (ratings.get(b) ?? 1500) - (ratings.get(a) ?? 1500) || a.localeCompare(b));
  const count = Math.min(MAX_SEASON4_GAMES / 2, ranked.length);
  if (count === 1) return [ranked[0]];
  return [...new Set(Array.from({ length: count }, (_, i) => ranked[Math.round(i * (ranked.length - 1) / (count - 1))] ))];
}
function addPlacement(m: Manifest, added: string[], anchors: string[]) {
  const round = Math.max(0, ...Object.values(m.tasks).map(t => t.round ?? 0)) + 1;
  const lines = ["standard", "italian"];
  for (const name of added)
    for (const [i, anchor] of anchors.entries()) addPair(m, name, anchor, lines[i % lines.length], round);
}
export function extendSeason4(m: Manifest, field: string[], games: Games = {}, active?: ReadonlySet<string>) {
  if (m.event !== 'season-4' || !m.engines) throw Error('Expected Season 4 manifest');
  const allowed = activeFilter(active);
  const existing = [...m.engines].filter(allowed), added = field.filter(name => allowed(name) && !m.engines!.includes(name));
  if (!added.length) return false;
  m.priority_engines = added;
  // A fresh open field starts as a five-round, color-reversed Swiss: ten games each.
  if (!m.rounds && existing.length < 2 && Object.keys(m.tasks).length === 0) {
    m.engines = [...m.engines, ...added];
    m.placement_games = MAX_SEASON4_GAMES;
    const rounds = Math.min(MAX_SEASON4_GAMES / 2, Math.floor([...m.engines].filter(allowed).length / 2));
    if (rounds >= 1) { m.rounds = rounds; m.byes = []; nextSwiss(m, games, active); }
    return true;
  }
  if (m.rounds) {
    m.engines = [...m.engines, ...added];
    const tasks = Object.values(m.tasks).filter(t => allowed(t.white) && allowed(t.black));
    const maxRound = Math.max(0, ...tasks.map(t => t.round ?? 0));
    const finished = maxRound >= m.rounds && tasks.every(t => t.status === 'done' || t.status === 'failed');
    if (!finished) return true; // Entrants join any remaining Swiss rounds.
    m.placement_games ??= MAX_SEASON4_GAMES;
    addPlacement(m, added, placementAnchors(m, existing, games, active));
    return true;
  }
  // Legacy all-pairs Season 4 manifests keep their completed history. New
  // entrants get a bounded placement slate instead of another full round robin.
  m.engines = [...m.engines, ...added];
  m.placement_games = MAX_SEASON4_GAMES;
  addPlacement(m, added, placementAnchors(m, existing, games, active));
  return true;
}
export function newEvent(event: string, engines = event === 'season-4' ? [] : ENGINES, rounds?: number): Manifest {
  const n = engines.length;
  if (!EVENTS.includes(event) || (n < 2 && event !== 'season-4') || new Set(engines).size !== n) throw Error("Invalid event or field");
  const m: Manifest = { event, seed: SEED, created: now(), engines: [...engines], tasks: {} };
  if (event === "season-4") m.placement_games = MAX_SEASON4_GAMES;
  if (event === "season-3-swiss" || (event === "season-4" && n >= 2)) {
    const limit = event === "season-4" ? MAX_SEASON4_GAMES / 2 : Infinity;
    m.rounds = rounds ?? (event === "season-4"
      ? Math.min(limit, Math.floor(n / 2))
      : Math.min(Math.ceil(Math.log2(n)) + 1, Math.floor(n / 2)));
    if (!Number.isInteger(m.rounds) || m.rounds < 1 || m.rounds > n / 2 || m.rounds > limit) throw Error("Invalid Swiss round count");
    m.byes = [];
    nextSwiss(m, {});
    return m;
  }
  if (event === "season-4") return m;
  if (event === "season-3-finals" && n !== 8) throw Error("Championship requires eight qualifiers");
  const rng = random(SEED);
  const lines = event === "season-3" ? ["standard", "italian"] : [event === "season-2" ? "standard" : FINALS[0]];
  for (const [stage, opening] of lines.entries()) {
    const pairs = engines.flatMap((a, i) => engines.slice(i + 1).map(b => [a, b]));
    for (const [a, b] of shuffle(pairs, rng)) addPair(m, a, b, opening, stage + 1);
  }
  if (event === "season-2") m.tasks = Object.fromEntries(shuffle(Object.entries(m.tasks), rng));
  return m;
}

export function valid(g?: Game) {
  return !!g?.end_reason && g.end_reason !== "engine error" && (g.status === "draw" || g.status === "stalemate" ||
    ((g.status === "resigned" || g.status === "checkmate") && (g.winner === "white" || g.winner === "black")));
}
export function samePlayers(t: Task, g: Game) {
  return g?.players?.white === t.white && g.players.black === t.black;
}
export function official(m: Manifest, games: Games) {
  const selected: Games = {}, seen = new Set<string>();
  for (const t of Object.values(m.tasks)) {
    let count = 0;
    for (const id of t.gids) {
      if (seen.has(id)) throw Error(`Duplicate game ID: ${id}`);
      seen.add(id);
      const g = games[id];
      if (!valid(g)) continue;
      if (++count > t.quota) throw Error(`Surplus result: ${id}`);
      if (!samePlayers(t, g) || JSON.stringify(g.opening ?? []) !== JSON.stringify(OPENINGS[t.opening ?? "standard"]))
        throw Error(`Wrong players or opening: ${id}`);
      selected[id] = g;
    }
  }
  return selected;
}

const pairKey = (a: string, b: string) => [a, b].sort().join("|");
function blocks(results: Games) {
  return Object.groupBy(Object.values(results), g => pairKey(g.players.white, g.players.black));
}
function margin(pair: Game[], a: string) {
  return pair.reduce((sum, g) => sum + (!g.winner ? 0 : g.players[g.winner as "white" | "black"] === a ? 1 : -1), 0);
}
function matchPoints(results: Games, byes: string[] = []) {
  const points = new Map<string, number>();
  const add = (name: string, n: number) => points.set(name, (points.get(name) ?? 0) + n);
  for (const name of byes) add(name, 1);
  for (const [key, games] of Object.entries(blocks(results))) {
    const [a, b] = key.split("|"), score = Math.sign(margin(games!, a));
    add(a, (1 + score) / 2); add(b, (1 - score) / 2);
  }
  return points;
}
function nextSwiss(m: Manifest, games: Games, active?: ReadonlySet<string>) {
  const round = Math.max(0, ...Object.values(m.tasks).map(t => t.round!)) + 1;
  if (round > m.rounds!) return false;
  const eligible = activeFilter(active);
  const results = activeResults(official(m, games), eligible), played = blocks(results), points = matchPoints(results, m.byes);
  const order = shuffle([...m.engines!].filter(eligible), random(m.seed + round));
  order.sort((a, b) => (points.get(b) ?? 0) - (points.get(a) ?? 0));
  if (order.length % 2) {
    const i = order.findLastIndex(e => !m.byes!.includes(e));
    if (i >= 0) m.byes!.push(...order.splice(i, 1));
  }
  const pairs: string[][] = [];
  const allowed = (a: string, b: string) => !played[pairKey(a, b)];
  while (order.length) {
    const a = order.shift()!;
    const j = order.findIndex(b => allowed(a, b));
    if (j >= 0) { pairs.push([a, order.splice(j, 1)[0]]); continue; }
    // Swap partners with a previous pairing if all remaining opponents are blocked.
    const b = order.shift()!;
    let i = pairs.length - 1;
    for (; i >= 0; i--) {
      let [c, d] = pairs[i];
      if (!allowed(a, c) || !allowed(b, d)) [c, d] = [d, c];
      if (allowed(a, c) && allowed(b, d)) { pairs[i] = [a, c]; pairs.push([b, d]); break; }
    }
    if (i < 0) throw Error("No non-repeating Swiss pairing available");
  }
  const lines = Object.keys(OPENINGS);
  for (const [a, b] of pairs) addPair(m, a, b, lines[(round - 1) % lines.length], round);
  return true;
}
export function advance(m: Manifest, games: Games, active?: ReadonlySet<string>) {
  const allowed = activeFilter(active);
  if (Object.values(m.tasks).some(t => allowed(t.white) && allowed(t.black) && t.status !== "done")) return false;
  if (m.event === "season-3-swiss" || (m.event === "season-4" && m.rounds)) return nextSwiss(m, games, active);
  if (m.event !== "season-3-finals") return false;
  let added = false;
  for (const [key, pair] of Object.entries(blocks(official(m, games)))) {
    const [a, b] = key.split("|"), lead = Math.abs(margin(pair!, a));
    if (pair!.length === 2 && lead < 2) {
      addPair(m, a, b, FINALS[1], 2); added = true;
    } else if (pair!.length === 4 && lead <= 1) {
      for (const i of [2, 3]) addPair(m, a, b, FINALS[i], i + 1);
      added = true;
    }
  }
  return added;
}

// Resample opponent pairs together, retaining chronological order within each draw.
function intervals(results: Games, seed: number, samples: number) {
  const pairs = Object.values(blocks(results)), rng = random(seed);
  const estimates = new Map<string, number[]>();
  for (let i = 0; i < samples; i++) {
    const draw = pairs.flatMap(() => pairs[Math.floor(rng() * pairs.length)]!);
    for (const row of computeElo(draw).ratings) {
      if (!estimates.has(row.engine)) estimates.set(row.engine, []);
      estimates.get(row.engine)!.push(row.rating);
    }
  }
  return new Map([...estimates].map(([name, values]) => {
    values.sort((a, b) => a - b);
    return [name, [.025, .975].map(q => values[Math.floor(q * values.length)])];
  }));
}
export function standings(m: Manifest, games: Games, samples = 0, active?: ReadonlySet<string>) {
  const allowed = activeFilter(active);
  const results = activeResults(official(m, games), allowed), points = matchPoints(results, m.byes);
  const glicko = m.event === "season-4" && !!m.placement_games;
  const bounds = glicko ? new Map<string, number[]>() : intervals(results, m.seed, samples);
  const ratings = glicko ? computeGlicko(Object.values(results), season4RatingPeriods(m, games)).ratings :
    computeElo(Object.values(results)).ratings;
  const rows = ratings.filter(r => allowed(r.engine)).map(r => ({ ...r, points: r.wins + r.draws / 2,
    match_points: points.get(r.engine) ?? 0, ...(!glicko && samples ? { elo_95: bounds.get(r.engine) ?? null } : {}) }));
  if (m.event && m.event !== "season-2") {
    const primary = (m.event === "season-3" || (m.event === "season-4" && !m.placement_games)) ? "points" :
      m.event === "season-4" ? "rating" : "match_points";
    rows.sort((a, b) => b[primary] - a[primary] ||
      (glicko && "rd" in a && "rd" in b ? a.rd - b.rd : 0) ||
      (primary !== "rating" ? b.rating - a.rating : 0) || a.engine.localeCompare(b.engine));
  }
  return rows;
}
