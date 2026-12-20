import assert from "node:assert/strict";
import test from "node:test";
import { ENGINES, OPENINGS, SEED, advance, newEvent, official, standings, type Game, type Games, type Manifest, type Task } from "./formats.ts";
import { reconcile, step } from "./tournament.ts";
import { START_FEN, parseFen, verifyMove } from "./verify.ts";

function result(t: Task, winner: string | null = "white", created = 1): Game {
  return { players: { white: t.white, black: t.black }, opening: OPENINGS[t.opening ?? "standard"], created, winner,
    status: winner ? "checkmate" : "draw", end_reason: winner ? "checkmate" : "stalemate" };
}
function finish(m: Manifest, games: Games, winner: (t: Task) => string | null) {
  let i = Object.keys(games).length;
  for (const [key, t] of Object.entries(m.tasks)) {
    if (t.status === "done") continue;
    games[key] = result(t, winner(t), i++);
    t.status = "done";
    t.gids = [key];
  }
}

test("opening lines are canonical; benchmark is balanced and reports ignore exhibitions", () => {
  for (const line of Object.values(OPENINGS)) {
    let board = parseFen(START_FEN), turn = "white", castling = "KQkq", ep: string | null = null;
    for (const san of line) {
      const [position, canonical] = verifyMove(board, turn, { san }, castling, ep);
      assert.equal(san, canonical);
      [board, turn, castling, ep] = position;
    }
  }
  const m = newEvent("season-3");
  assert.equal(Object.keys(m.tasks).length, 1860);
  for (const a of ENGINES) for (const b of ENGINES) if (a !== b)
    for (const line of ["standard", "italian"]) assert(m.tasks[`${a}|${b}|${line}`]);
  const small = newEvent("season-3", [..."abcd"]), games: Games = {};
  finish(small, games, () => "white");
  games.outside = Object.values(games)[0];
  const rows = standings(small, games, 30);
  assert.deepEqual(rows, standings(small, games, 30));
  assert(rows.every(r => r.games === 12 && r.points === 6 && r.elo_95?.length === 2));
  assert(!advance(small, games));
});

test("only close finals advance, and only after both colors finish", () => {
  const m = newEvent("season-3-finals", [..."abcdefgh"]), games: Games = {};
  function winner(t: Task) {
    const [a, b] = [t.white, t.black].sort();
    if (a + b === "ab") return "white";
    if (a + b === "ac" && t.white === "c" && t.round === 1) return null;
    return t.white === a ? "white" : "black";
  }
  for (const size of [56, 60, 64]) {
    assert.equal(Object.keys(m.tasks).length, size);
    assert(!advance(m, games));
    finish(m, games, winner);
    assert.equal(advance(m, games), size < 64);
  }
  assert.equal(standings(m, games).reduce((n, r) => n + r.match_points, 0), 28);
});

test("balanced Swiss without rematches or repeat byes", () => {
  for (const n of [8, 31, 64]) {
    const m = newEvent("season-3-swiss", Array.from({ length: n }, (_, i) => String(i))), games: Games = {};
    do { finish(m, games, t => t.white < t.black ? "white" : "black"); } while (advance(m, games));
    const tasks = Object.values(m.tasks), pairs = new Set(tasks.map(t => `${t.white}|${t.black}`));
    assert.equal(tasks.length, Math.floor(n / 2) * 2 * m.rounds!);
    assert.equal(pairs.size, tasks.length);
    assert(tasks.every(t => pairs.has(`${t.black}|${t.white}`)));
    assert.equal(new Set(m.byes).size, (n % 2) * m.rounds!);
  }
});

test("repair only proven unplayed attempts, adopting earliest same-color results", async () => {
  const t: Task = { white: "a", black: "b", quota: 4, status: "pending", gids: ["ok", "x", "y", "z"], retries: 1, started: null };
  const m: Manifest = { seed: SEED, created: 10, tasks: { block: t } };
  const games = { ok: result(t), prior: result(t, "white", 5), new: result(t, "white", 11),
    reverse: result({ ...t, white: "b", black: "a" }, "white", 12), other: { ...result(t, "white", 12), match_id: "other" } };
  const backup = Object.fromEntries([..."xyz"].map(id => [id, { status: "active", players: games.ok.players, created: 1, plies: 0, history: [] }]));
  assert.throws(() => reconcile(structuredClone(m), games, { ...backup, x: { ...backup.x, plies: 1 } }));
  assert.deepEqual(reconcile(m, games, backup), { blocks: 1, unplayed: 3, adopted: 1, remaining: 2 });
  assert.deepEqual(t.gids, ["ok", "new"]);
  assert.equal(reconcile(m, games, backup).blocks, 0);
  assert.equal(Object.keys(official(m, games)).length, 2);
  await step(m, games, async () => ["1", "2"], () => {});
  assert.equal(t.retries, 1);
  assert.equal(t.gids.length, 4);
});

test("lost acknowledgements, delayed snapshots and bounded engine retries", async () => {
  const m = newEvent("season-3", ["a", "b"]), games: Games = {}, keys: string[] = [];
  const tick = () => step(m, games, async (_, n, key) => {
    assert.equal(n, 1);
    keys.push(key);
    if (keys.length === 1) throw Error("lost ack");
    return [key];
  }, () => {}, 1);
  await assert.rejects(tick, /lost ack/);
  await tick(); await tick();
  assert.deepEqual(keys, [keys[0], keys[0]]);
  const first = Object.values(m.tasks)[0];
  first.started = 0;
  await tick();
  assert.deepEqual(keys, [keys[0], keys[0], keys[0]]);
  assert.equal(first.gids.length, 1);
  for (let i = 0; i < 3; i++) {
    games[keys.at(-1)!] = { ...result(first), status: "draw", end_reason: "engine error" };
    await tick();
  }
  assert.equal(first.status, "failed");
  assert.equal(first.retries, 2);
  assert.equal(new Set(first.gids).size, 3);
  assert.equal(keys.length, 6);
});

test("missing legacy IDs prevent submissions", async () => {
  const m = newEvent("season-3", ["a", "b"]);
  Object.values(m.tasks)[0].gids = ["unknown"];
  await assert.rejects(step(m, {}, async () => assert.fail(), () => {}), /missing historical/);
});
