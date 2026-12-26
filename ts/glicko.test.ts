import assert from "node:assert/strict";
import test from "node:test";
import { computeGlicko, glickoPeriod, season4RatingPeriods, usesGlicko } from "./glicko.ts";

const close = (actual: number, expected: number, tolerance: number) =>
  assert(Math.abs(actual - expected) <= tolerance, `${actual} not within ${tolerance} of ${expected}`);

test("Glicko-2 reference rating period matches Glickman's example", () => {
  const result = glickoPeriod({ rating: 1500, rd: 200, volatility: 0.06 }, [
    { rating: 1400, rd: 30, score: 1 },
    { rating: 1550, rd: 100, score: 0 },
    { rating: 1700, rd: 300, score: 0 },
  ]);
  close(result.rating, 1464.06, 0.02);
  close(result.rd, 151.52, 0.02);
  close(result.volatility, 0.059996, 0.00001);
});

test("Glicko-2 exposes rating deviation and a 95 percent interval", () => {
  const game = { players: { white: "A", black: "B" }, status: "checkmate", winner: "white", end_reason: "checkmate", created: 1 };
  const { ratings, skipped } = computeGlicko([game]);
  assert.equal(skipped, 0);
  assert.equal(ratings.length, 2);
  assert.equal(ratings[0].engine, "A");
  assert.equal(ratings[0].rating, 1662);
  assert.equal(ratings[0].rd, 290);
  assert.deepEqual(ratings[0].rating_95, [1093, 2231]);
  assert.equal(ratings[0].volatility, 0.06);
  assert.equal(ratings[1].rating, 1338);
  assert.equal(ratings[1].rd, 290);
  assert.equal(ratings[0].score_pct, 100);
  assert.equal(ratings[1].score_pct, 0);
});

test("Glicko-2 skips unfinished, invalid and engine-error games", () => {
  const players = { white: "A", black: "B" };
  const { skipped, ratings } = computeGlicko([
    ...["active", "check", "stalemate", "draw", "checkmate", "unknown"].map(status => ({ players, status })),
    { players, status: "draw", end_reason: "engine error" },
  ]);
  assert.equal(skipped, 6);
  assert(ratings.every(r => r.rating === 1500 && r.rd === 290 && r.rating_95[0] === 931 && r.rating_95[1] === 2069));
  assert(ratings.every(r => r.games === 1 && r.draws === 1 && r.score_pct === 50));
});

test("only Season 4 stores select Glicko in shared APIs", () => {
  assert.equal(usesGlicko("/records/season-4/games.json"), true);
  assert.equal(usesGlicko("/records/archive-season-4/games.json"), true);
  assert.equal(usesGlicko("/records/season-4-swiss/games.json"), true);
  assert.equal(usesGlicko("/records/season-3/games.json"), false);
  assert.equal(usesGlicko("/records/season-2/games.json"), false);
});

test("batched rating periods combine games against pre-period ratings", () => {
  const game = (created: number) => ({
    players: { white: "A", black: "B" }, status: "checkmate", winner: "white", end_reason: "checkmate", created,
  });
  const sequential = computeGlicko([game(1), game(2)]);
  const batched = computeGlicko([game(1), game(2)], { periodOf: () => 1 });
  assert.equal(sequential.ratings[0].rating, 1720);
  assert.equal(sequential.ratings[0].rd, 260);
  assert.equal(batched.ratings[0].rating, 1747);
  assert.equal(batched.ratings[0].rd, 253);
  assert.equal(batched.ratings[0].games, 2);
  assert.equal(batched.ratings[1].rating, 1253);
  assert.equal(batched.ratings[1].rd, 253);
});

test("Season 4 placement rounds select rating periods", () => {
  const game = (created: number) => ({
    players: { white: "A", black: "B" }, status: "checkmate", winner: "white", end_reason: "checkmate", created,
  });
  const games = { a: game(1), b: game(2), unlisted: game(3) };
  const legacy = season4RatingPeriods({
    event: "season-4", placement_games: 10,
    tasks: { legacy: { round: 1, gids: ["a"] }, placement: { round: 3, gids: ["b"] } },
  }, games);
  assert.equal(legacy.periodOf!(games.a), undefined);
  assert.equal(legacy.periodOf!(games.b), 3);
  assert.equal(legacy.periodOf!(games.unlisted), undefined);
  const fresh = season4RatingPeriods({
    event: "season-4", placement_games: 10, rounds: 5,
    tasks: { swiss: { round: 1, gids: ["a"] }, placement: { round: 3, gids: ["b"] } },
  }, games);
  assert.equal(fresh.periodOf!(games.a), 1);
  assert.equal(fresh.periodOf!(games.b), 3);
  assert.equal(fresh.periodOf!(games.unlisted), undefined);
});
