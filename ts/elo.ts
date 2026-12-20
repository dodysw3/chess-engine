// Shared by the live leaderboard, the offline CLI and tournament reports.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export interface Result {
  created?: number;
  players?: { white: string | null; black: string | null };
  status?: string;
  winner?: string | null;
  end_reason?: string | null;
}

export function computeElo(input: Result[]) {
  const table = new Map<string, { rating: number; games: number; wins: number; draws: number; losses: number }>();
  const player = (name: string) => {
    if (!table.has(name)) table.set(name, { rating: 1500, games: 0, wins: 0, draws: 0, losses: 0 });
    return table.get(name)!;
  };
  let skipped = 0;
  for (const g of input.toSorted((a, b) => (a.created ?? 0) - (b.created ?? 0))) {
    const w = g.players?.white, b = g.players?.black;
    const draw = g.status === "stalemate" || (g.status === "draw" && !!g.end_reason);
    const decisive = (g.status === "checkmate" || g.status === "resigned") && (g.winner === "white" || g.winner === "black");
    if (!w || !b || g.end_reason === "engine error" || !(draw || decisive)) { skipped++; continue; }
    const white = player(w), black = player(b);
    const score = draw ? .5 : g.winner === "white" ? 1 : 0;
    const delta = 32 * (score - 1 / (1 + 10 ** ((black.rating - white.rating) / 400)));
    white.rating += delta;
    black.rating -= delta;
    white.games++; black.games++;
    if (draw) { white.draws++; black.draws++; }
    else if (score) { white.wins++; black.losses++; }
    else { white.losses++; black.wins++; }
  }
  const ratings = Array.from(table, ([engine, row]) => ({ engine, ...row, rating: Math.round(row.rating),
    score_pct: Math.round(1000 * (row.wins + .5 * row.draws) / row.games) / 10,
  })).sort((a, b) => b.rating - a.rating);
  return { ratings, skipped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2] || process.env.CHESS_STATE_FILE || join(import.meta.dirname, "../records/games.json");
  const { ratings, skipped } = computeElo(Object.values(JSON.parse(readFileSync(file, "utf8")).games));
  console.table(ratings);
  console.log(`Skipped ${skipped} unfinished/invalid games`);
}
