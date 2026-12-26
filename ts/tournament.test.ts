import assert from "node:assert/strict";
import test from "node:test";
import { ENGINES, OPENINGS, SEED, advance, extendSeason4, newEvent, official, standings, type Game, type Games, type Manifest, type Task } from "./formats.ts";
import { reconcile, statusLine, step } from "./tournament.ts";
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
  assert.equal(Object.keys(m.tasks).length, 2 * ENGINES.length * (ENGINES.length - 1));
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

test("Season 4 caps fresh Swiss fields and late placements at ten games each", () => {
  const field = Array.from({ length: 12 }, (_, i) => `e${i}`), m = newEvent("season-4", field), games: Games = {};
  assert.equal(m.rounds, 5);
  assert.equal(m.placement_games, 10);
  do { finish(m, games, t => t.white < t.black ? "white" : "black"); } while (advance(m, games));
  const tasks = Object.values(m.tasks);
  assert.equal(tasks.length, Math.floor(field.length / 2) * 2 * 5);
  for (const name of field)
    assert.equal(tasks.filter(t => t.white === name || t.black === name).length, 2 * 5);
  const before = tasks.length;
  assert.equal(extendSeason4(m, [...field, "late"], games), true);
  const slate = Object.values(m.tasks).slice(before).filter(t => t.white === "late" || t.black === "late");
  assert.equal(slate.length, 10);
  assert.equal(new Set(slate.flatMap(t => [t.white, t.black]).filter(x => x !== "late")).size, 5);
  assert(slate.every(t => OPENINGS[t.opening!].length >= 0 && t.quota === 1));
  assert.equal(Object.values(m.tasks).filter(t => t.white === "late" || t.black === "late").length, 10);
  const rows = standings(m, games);
  assert(rows.every(r => Number.isInteger(r.rd) && r.rating_95.length === 2 && !("elo_95" in r)));
});

test("legacy Season 4 entrants use bounded quantile placement instead of all pairs", () => {
  const m = newEvent("season-3", [..."abcdefgh"]), games: Games = {};
  m.event = "season-4";
  m.engines = [..."abcdefgh"];
  delete m.placement_games;
  finish(m, games, t => t.white < t.black ? "white" : "black");
  assert.equal(extendSeason4(m, [..."abcdefgh", "late"], games), true);
  const slate = Object.values(m.tasks).filter(t => t.white === "late" || t.black === "late");
  assert.equal(slate.length, 10);
  assert.equal(new Set(slate.flatMap(t => [t.white, t.black]).filter(x => x !== "late")).size, 5);
  assert.equal(m.placement_games, 10);
  assert(standings(m, games).every(r => Number.isInteger(r.rd) && r.rating_95.length === 2));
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

test("lost acknowledgements, delayed snapshots and bounded engine retries", async t => {
  // Freeze the scheduling shuffle while simulating lost replies to the same task.
  t.mock.method(Date, 'now', () => 1700000000000);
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
  const first = Object.values(m.tasks).find(t => t.gids.includes(keys[0]))!;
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

test("Season 4 standings process placement games in manifest-round periods", () => {
  const m: Manifest = {
    event: "season-4", seed: SEED, created: 1, engines: ["A", "B"], placement_games: 10, rounds: 5,
    tasks: {
      "A|B": { white: "A", black: "B", opening: "standard", round: 1, quota: 1, gids: ["g1"], retries: 0, status: "done", started: null },
      "B|A": { white: "B", black: "A", opening: "standard", round: 1, quota: 1, gids: ["g2"], retries: 0, status: "done", started: null },
    },
  };
  const game = (id: string, white: string, black: string, winner: string, created: number): Game => ({
    players: { white, black }, opening: [], status: "checkmate", winner, end_reason: "checkmate", created,
  });
  const games: Games = {
    g1: game("g1", "A", "B", "white", 1),
    g2: game("g2", "B", "A", "black", 2),
  };
  const rows = standings(m, games);
  assert.equal(rows.find(r => r.engine === "A")!.rd, 253);
  assert.equal(rows.find(r => r.engine === "B")!.rd, 253);
});


test("active filtering excludes inactive engines from standings and games", () => {
  const m = newEvent("season-3", [..."abcd"]), games: Games = {};
  finish(m, games, () => "white");
  const all = standings(m, games);
  assert.equal(all.length, 4);
  const active = new Set([..."abc"]);
  const rows = standings(m, games, 0, active);
  assert.deepEqual(rows.map(r => r.engine).sort(), [...active].sort());
  assert(rows.every(r => r.games === 8 && r.points === 4));
});

test("active filtering keeps inactive engines out of placement slates", () => {
  const field = Array.from({ length: 8 }, (_, i) => `e${i}`), m = newEvent("season-4", field), games: Games = {};
  do { finish(m, games, t => t.white < t.black ? "white" : "black"); } while (advance(m, games));
  const active = new Set([...field.filter(n => n !== "e7"), "new1"]);
  assert.equal(extendSeason4(m, [...field, "new1", "new2"], games, active), true);
  const tasks = Object.values(m.tasks);
  assert(!tasks.some(t => t.white === "new2" || t.black === "new2"));
  const slate = tasks.filter(t => t.white === "new1" || t.black === "new1");
  assert.equal(slate.length, 10);
  const opponents = new Set(slate.flatMap(t => [t.white, t.black]).filter(n => n !== "new1"));
  assert.equal(opponents.size, 5);
  assert(!opponents.has("e7"));
  assert([...opponents].every(n => active.has(n)));
});

test("active filtering ignores inactive pending tasks when advancing Swiss rounds", () => {
  const field = [..."abcdef"], m = newEvent("season-3-swiss", field, 2), games: Games = {};
  const active = new Set([..."abcd"]);
  for (const [key, t] of Object.entries(m.tasks)) {
    if (active.has(t.white) && active.has(t.black)) {
      games[key] = result(t, "white", 1);
      t.gids = [key]; t.status = "done";
    }
  }
  assert.equal(Object.values(m.tasks).some(t => t.status === "pending"), true);
  assert.equal(advance(m, games, active), true);
  const round2 = Object.values(m.tasks).filter(t => t.round === 2);
  assert.equal(round2.length, 4);
  assert(round2.every(t => active.has(t.white) && active.has(t.black)));
});

test("step and status only schedule and count active engines", async () => {
  const m = newEvent("season-3", [..."abc"]), games: Games = {};
  const active = new Set([..."ab"]);
  for (const [key, t] of Object.entries(m.tasks)) {
    if (active.has(t.white) && active.has(t.black)) {
      games[key] = result(t, "white", 1);
      t.gids = [key]; t.status = "done";
    }
  }
  const calls: string[] = [];
  const finished = await step(m, games, async (_t, _n, key) => { calls.push(key); return []; }, () => {}, 8, active);
  assert.equal(finished, true);
  assert.deepEqual(calls, []);
  assert.match(statusLine(m, games, active), /^blocks 4\/4 done, 0 failed \| valid games 4\/4/);
});
