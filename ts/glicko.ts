// Glicko-2 ratings with rating deviation (RD) and volatility.
// Season 4 uses these ratings; earlier seasons retain chronological Elo.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Result } from "./elo.ts";

const SCALE = 173.7178;
const DEFAULT_RATING = 1500;
const DEFAULT_RD = 350;
const DEFAULT_VOLATILITY = 0.06;
export const DEFAULT_TAU = 0.5;

export interface GlickoState {
  rating: number;
  rd: number;
  volatility: number;
}
export interface GlickoOpponent {
  rating: number;
  rd: number;
  score: number;
}
export interface GlickoOptions {
  rating?: number;
  rd?: number;
  volatility?: number;
  tau?: number;
  // Return the rating-period key for a game; undefined keeps it as its own period.
  periodOf?: (game: Result) => string | number | undefined;
}

export interface RatingPeriodManifest {
  event?: string;
  rounds?: number;
  placement_games?: number;
  tasks?: Record<string, { round?: number; gids?: string[] }>;
}

// Season 4 placement slates are processed together as rating periods. Fresh
// Swiss batches each round; inherited all-pairs manifests keep their legacy
// single-game periods for rounds 1-2 and batch later placement rounds.
export function season4RatingPeriods(
  manifest: RatingPeriodManifest,
  games: Record<string, Result | undefined>,
): Pick<GlickoOptions, "periodOf"> {
  const periods = new WeakMap<object, number>();
  if (manifest.event === "season-4" && manifest.placement_games) {
    for (const task of Object.values(manifest.tasks ?? {})) {
      if (task.round == null || !(manifest.rounds || task.round > 2)) continue;
      for (const id of task.gids ?? []) {
        const game = games[id];
        if (game) periods.set(game, task.round);
      }
    }
  }
  return { periodOf: (game: Result) => periods.get(game) };
}

const g = (phi: number) => 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));

// Solve the Glicko-2 volatility equation with the Illinois algorithm.
function nextVolatility(delta: number, phi: number, v: number, sigma: number, tau: number) {
  const a = Math.log(sigma * sigma);
  const f = (x: number) => {
    const ex = Math.exp(x);
    return (ex * (delta * delta - phi * phi - v - ex)) /
      (2 * (phi * phi + v + ex) ** 2) - (x - a) / (tau * tau);
  };
  let A = a, B: number;
  if (delta * delta > phi * phi + v) {
    B = Math.log(delta * delta - phi * phi - v);
  } else {
    let k = 1;
    while (f(a - k * tau) < 0 && k < 1000) k++;
    B = a - k * tau;
  }
  let fA = f(A), fB = f(B);
  for (let i = 0; i < 100 && Math.abs(B - A) > 1e-6; i++) {
    const C = A + (A - B) * fA / (fB - fA);
    const fC = f(C);
    if (fC * fB <= 0) { A = B; fA = fB; }
    else fA /= 2;
    B = C; fB = fC;
  }
  return Math.exp(A / 2);
}

// One Glicko-2 rating period for a player against one or more opponents.
export function glickoPeriod(player: GlickoState, opponents: GlickoOpponent[], tau = DEFAULT_TAU): GlickoState {
  const mu = (player.rating - 1500) / SCALE, phi = player.rd / SCALE, sigma = player.volatility;
  if (!opponents.length) {
    return { rating: player.rating, rd: SCALE * Math.sqrt(phi * phi + sigma * sigma), volatility: sigma };
  }
  let info = 0, deltaSum = 0;
  for (const opponent of opponents) {
    const phiJ = opponent.rd / SCALE, muJ = (opponent.rating - 1500) / SCALE;
    const gj = g(phiJ), expected = 1 / (1 + Math.exp(-gj * (mu - muJ)));
    info += gj * gj * expected * (1 - expected);
    deltaSum += gj * (opponent.score - expected);
  }
  const v = 1 / info;
  const delta = v * deltaSum;
  const volatility = nextVolatility(delta, phi, v, sigma, tau);
  const phiStar = Math.sqrt(phi * phi + volatility * volatility);
  const phiPrime = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
  const muPrime = mu + phiPrime * phiPrime * deltaSum;
  return { rating: SCALE * muPrime + 1500, rd: SCALE * phiPrime, volatility };
}

export function computeGlicko(input: Result[], options: GlickoOptions = {}) {
  const initial: GlickoState = {
    rating: options.rating ?? DEFAULT_RATING,
    rd: options.rd ?? DEFAULT_RD,
    volatility: options.volatility ?? DEFAULT_VOLATILITY,
  };
  const tau = options.tau ?? DEFAULT_TAU;
  type RatingRow = GlickoState & { games: number; wins: number; draws: number; losses: number };
  const table = new Map<string, RatingRow>();
  const player = (name: string) => {
    if (!table.has(name)) table.set(name, { ...initial, games: 0, wins: 0, draws: 0, losses: 0 });
    return table.get(name)!;
  };
  let skipped = 0, fallback = 0;
  const groups = new Map<string | number, { key: string; order: number; games: Result[] }>();
  for (const game of input.toSorted((a, b) => (a.created ?? 0) - (b.created ?? 0))) {
    const whiteName = game.players?.white, blackName = game.players?.black;
    const draw = game.status === "stalemate" || (game.status === "draw" && !!game.end_reason);
    const decisive = (game.status === "checkmate" || game.status === "resigned") &&
      (game.winner === "white" || game.winner === "black");
    if (!whiteName || !blackName || game.end_reason === "engine error" || !(draw || decisive)) {
      skipped++;
      continue;
    }
    const period = options.periodOf?.(game);
    const key = period ?? `game:${fallback++}`;
    const group = groups.get(key);
    if (group) group.games.push(game);
    else groups.set(key, { key: String(key), order: game.created ?? 0, games: [game] });
  }
  const ordered = [...groups.values()].sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
  for (const { games: periodGames } of ordered) {
    const opponents = new Map<string, GlickoOpponent[]>();
    // All games in a period use each player's pre-period rating. Counters are
    // updated per game, then each player receives one combined rating update.
    for (const game of periodGames) {
      const whiteName = game.players.white, blackName = game.players.black;
      const draw = game.status === "stalemate" || (game.status === "draw" && !!game.end_reason);
      const whiteScore = draw ? 0.5 : game.winner === "white" ? 1 : 0;
      const white = player(whiteName), black = player(blackName);
      const add = (name: string, opponent: GlickoState, score: number) => {
        if (!opponents.has(name)) opponents.set(name, []);
        opponents.get(name)!.push({ rating: opponent.rating, rd: opponent.rd, score });
      };
      add(whiteName, black, whiteScore);
      add(blackName, white, 1 - whiteScore);
      white.games++; black.games++;
      if (draw) { white.draws++; black.draws++; }
      else if (whiteScore) { white.wins++; black.losses++; }
      else { white.losses++; black.wins++; }
    }
    const updates: [RatingRow, GlickoState][] = [];
    for (const [name, list] of opponents) {
      const row = player(name);
      const before: GlickoState = { rating: row.rating, rd: row.rd, volatility: row.volatility };
      updates.push([row, glickoPeriod(before, list, tau)]);
    }
    for (const [row, next] of updates) {
      row.rating = next.rating; row.rd = next.rd; row.volatility = next.volatility;
    }
  }
  const ratings = Array.from(table, ([engine, row]) => ({
    engine,
    rating: Math.round(row.rating),
    rd: Math.round(row.rd),
    rating_95: [Math.round(row.rating - 1.96 * row.rd), Math.round(row.rating + 1.96 * row.rd)],
    volatility: Math.round(row.volatility * 10000) / 10000,
    games: row.games,
    wins: row.wins,
    draws: row.draws,
    losses: row.losses,
    score_pct: Math.round(1000 * (row.wins + 0.5 * row.draws) / row.games) / 10,
  })).sort((a, b) => table.get(b.engine)!.rating - table.get(a.engine)!.rating ||
    table.get(a.engine)!.rd - table.get(b.engine)!.rd || a.engine.localeCompare(b.engine));
  return { ratings, skipped };
}

// Only Season 4 stores and archives use Glicko-2 in the shared rating endpoints.
export function usesGlicko(path: string) {
  return /^(?:archive-)?season-4(?:-|$)/i.test(basename(dirname(path)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2] || process.env.CHESS_STATE_FILE || join(import.meta.dirname, "../records/games.json");
  const games = JSON.parse(readFileSync(file, "utf8")).games;
  let options: Pick<GlickoOptions, "periodOf"> = {};
  const manifestFile = join(dirname(file), "manifest.json");
  if (usesGlicko(file) && existsSync(manifestFile))
    options = season4RatingPeriods(JSON.parse(readFileSync(manifestFile, "utf8")), games);
  const { ratings, skipped } = computeGlicko(Object.values(games), options);
  console.table(ratings);
  console.log(`Skipped ${skipped} unfinished/invalid games`);
}
