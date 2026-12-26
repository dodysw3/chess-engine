// Run with: node --test ts/server.test.ts
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomInt } from "node:crypto";
import { on, once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { START_FEN, parseFen } from "./verify.ts";
import { computeElo } from "./elo.ts";
import { loadStore, backupSync } from "./store.ts";
import { writerLock } from "./lock.ts";
import { setEngineStatus } from "./registry.ts";

// Private server with deterministic engines and no tournament data.
async function setup(t: TestContext, games: Record<string, unknown>, limit = 8, event = "season-2") {
  const root = mkdtempSync(join(tmpdir(), "chess-server-"));
  mkdirSync(join(root, event));
  const state = join(root, event, "games.json");
  const port = randomInt(20000, 30000);
  for (const dir of ["ts", "openapi", "engines"]) mkdirSync(join(root, dir));
  for (const file of ["ts/server.ts", "ts/verify.ts", "ts/score.ts", "ts/piece-square.json", "ts/elo.ts", "ts/glicko.ts", "ts/formats.ts", "ts/qualification.ts", "ts/store.ts", "ts/lock.ts", "ts/sessions.ts", "ts/registry.ts",
                      "openapi/openapi.json", "watch.html", "leaderboard.html"])
    copyFileSync(new URL("../" + file, import.meta.url), join(root, file));
  const tokens = { private_session: ["old", "white"] };
  const records = Object.fromEntries(Object.entries(games).map(([id, game]) => [id, {
    board: parseFen(START_FEN), fen: START_FEN, turn: "white", winner: null, updated: 1, plies: 0, history: [], ...game as object,
  }]));
  writeFileSync(state, JSON.stringify({ games: records, tokens }));

  // Make sure the reply is written *during* a stall spanning the deadline.
  const engine = (code: string) => ({ cmd: [process.execPath, "-e", code], dir: ".", sandbox: false, timeout: 1 });
  writeFileSync(join(root, "external.json"), JSON.stringify({ engines: {
    ready: engine(`process.stdin.once('data', () => {
      const interval = setInterval(() => {
        if (!require('node:fs').existsSync('blocked')) return;
        clearInterval(interval);
        console.log(JSON.stringify({ type: 'move', san: 'e4' }));
      }, 10);
    });`),
    silent: engine("process.stdin.resume()"),
    broken: { dir: ".", sandbox: false, timeout: 5, cmd: ["python3", "-c", `
import os, sys, time
sys.stdin.readline()
os.close(0)
while not os.path.exists('release'): time.sleep(0.01)
print('{"type":"move","san":"e4"}', flush=True)
time.sleep(10)
`] },
    missing: { dir: ".", sandbox: false, cmd: ["./missing-executable"] },
    mate: engine(`process.stdin.on('data', d => {
      const san = ['f3', 'e5', 'g4', 'Qh4#'][JSON.parse(d).ply];
      console.log(JSON.stringify({ type: 'move', san }));
    })`),
  } }));
  writeFileSync(join(root, "run.mjs"), `
    import { writeFileSync } from 'node:fs';
    import './ts/server.ts';
    process.once('message', () => {
      writeFileSync('blocked', '');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
    });
  `);
  const server = fork(join(root, "run.mjs"), [String(port)], {
    cwd: root, silent: true, env: { ...process.env, CHESS_STATE_FILE: state, CHESS_MAX_CONCURRENT_GAMES: String(limit) },
  });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill();
      await once(server, "exit");
    }
    rmSync(root, { recursive: true, force: true });
  });
  let log = "";
  server.stderr!.on("data", d => log += d);
  await once(server.stdout!, "data");
  const url = `http://127.0.0.1:${port}`;
  const get = async (path: string) => (await fetch(url + path)).json();
  return { root, server, port, url, get, state, tokens, get log() { return log; } };
}

test("leaderboard uses the active tournament, and manual sessions enforce turns and deadlines", async t => {
  const { url, get } = await setup(t, {});
  const leaderboard = await (await fetch(url + "/leaderboard")).text();
  assert.match(leaderboard, /id="tournament">· Season 2</);
  // Filters (model/quant/effort/language) and ELO / Score% sorting are client-side.
  for (const id of ["f-model", "f-quant", "f-effort", "f-lang", "f-sort", "f-clear"])
    assert.match(leaderboard, new RegExp(`id="${id}"`), `leaderboard missing ${id}`);
  assert.match(leaderboard, /value="score-desc"/);
  assert.match(leaderboard, /function parseEngineName/);
  const post = (path: string, data: object, token = "") => fetch(url + path,
    { method: "POST", headers: { "X-Session-Token": token }, body: JSON.stringify(data) });
  for (const time_limit of [0, -1, "1", true]) assert.equal((await post("/games", { time_limit })).status, 400);
  const timed = await (await post("/games", { time_limit: .1 })).json();
  assert(timed.time_remaining > 0 && timed.time_remaining <= .1);
  await delay(150);
  const expired = await get(`/games/${timed.id}`);
  assert.equal(expired.time_remaining, 0);
  assert.equal(expired.status, "draw");
  assert.equal(expired.winner, null);
  assert.equal((await post(`/games/${timed.id}/moves`, { san: "e4" }, timed.sessions.white.token)).status, 409);
  const { id, sessions, deadline } = await (await post("/games", { white: "A", black: "B" })).json();
  assert.equal(deadline, null);
  const path = `/games/${id}`;
  assert(!("sessions" in await get(path)));
  assert((await get(path + "/legal-moves")).moves.includes("e4"));
  assert.equal((await post(path + "/moves", { san: "e4" }, timed.sessions.white.token)).status, 401);
  assert.equal((await post(path + "/moves", { san: "e4" }, sessions.black.token)).status, 403);
  assert.equal((await post(path + "/moves", { san: "e5" }, sessions.white.token)).status, 409);
  for (const [i, san] of ["f3", "e5", "g4", "Qh4#"].entries()) {
    const res = await post(path + "/moves", { san }, sessions[i % 2 ? "black" : "white"].token);
    assert.equal(res.status, 200);
    const game = await res.json();
    assert.equal(game.score.cp, game.history[i].cp);
  }
  assert.equal((await get(path)).status, "checkmate");
  assert.equal((await get(path + "/moves")).moves.length, 4);
  assert.deepEqual((await get("/elo")).ratings.map(r => r.rating), [1516, 1484]);
});

test("Season 4 rating endpoint uses Glicko-2 with uncertainty", async t => {
  const game = { players: { white: "A", black: "B" }, status: "checkmate", winner: "white", end_reason: "checkmate", created: 1 };
  const app = await setup(t, { g: game }, 8, "season-4");
  writeFileSync(join(app.root, "season-4", "manifest.json"), JSON.stringify({ engines: ["A", "B", "unplayed"] }));
  const ratings = (await app.get("/elo")).ratings;
  assert.equal(ratings.length, 3);
  const a = ratings.find(r => r.engine === "A");
  assert.equal(a.rating, 1662);
  assert.equal(a.rd, 290);
  assert.deepEqual(a.rating_95, [1093, 2231]);
  assert.equal("elo_95" in a, false);
  const unplayed = ratings.find(r => r.engine === "unplayed");
  assert.equal(unplayed.rating, 1500);
  assert.equal(unplayed.rd, 350);
  assert.deepEqual(unplayed.rating_95, [814, 2186]);
  assert.equal(unplayed.unplayed, true);
});

test("retiring an engine removes it from active ratings, health and duplicates while preserving its last snapshot", async t => {
  const games = {
    ab: { players: { white: "A", black: "B" }, status: "checkmate", winner: "white", end_reason: "checkmate", created: 1 },
    bc: { players: { white: "B", black: "C" }, status: "checkmate", winner: "white", end_reason: "checkmate", created: 2 },
    ca: { players: { white: "C", black: "A" }, status: "checkmate", winner: "white", end_reason: "checkmate", created: 3 },
  };
  const app = await setup(t, games, 8, "season-4");
  const dir = join(app.root, "season-4");
  mkdirSync(join(dir, "submissions"), { recursive: true });
  writeFileSync(join(dir, "submissions", "A.json"), JSON.stringify({
    model: "m", vendor: "v", thinking: "high", language: "Python", prompt_sha256: "p", sha256: { "engine.py": "abc" },
  }));
  const manifest = {
    event: "season-4", engines: ["A", "B", "C"],
    tasks: {
      ab: { white: "A", black: "B", quota: 1, gids: ["ab"], status: "done" },
      bc: { white: "B", black: "C", quota: 1, gids: ["bc"], status: "done" },
      ca: { white: "C", black: "A", quota: 1, gids: ["ca"], status: "done" },
      ab2: { white: "A", black: "B", quota: 1, gids: [], status: "pending" },
      bc2: { white: "B", black: "C", quota: 1, gids: [], status: "pending" },
    },
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  const post = (path: string, data: object) => fetch(app.url + path, { method: "POST", body: JSON.stringify(data) });
  const initial = await app.get("/elo");
  assert.equal(initial.ratings.length, 3);
  assert.deepEqual(initial.inactive, []);
  const beforeA = initial.ratings.find(r => r.engine === "A");
  assert(beforeA && beforeA.games === 2);
  assert.equal((await post("/engines/A/status", { status: "paused" })).status, 400);
  assert.equal((await post("/engines/Z/status", { status: "retired" })).status, 404);
  assert.equal((await post("/engines/A/status", { status: "retired", reason: 123 })).status, 400);

  const retired = await post("/engines/A/status", { status: "retired", reason: "weak benchmark" });
  assert.equal(retired.status, 200);
  const record: any = await retired.json();
  assert.equal(record.engine, "A");
  assert.equal(record.previous_status, "active");
  assert.equal(record.status, "retired");
  assert.equal(record.reason, "weak benchmark");
  assert.equal(record.last_rating.rating, beforeA.rating);
  assert.equal(record.history.length, 1);
  assert.match(record.config_fingerprint, /^[0-9a-f]{64}$/);
  assert.match(record.submission_fingerprint, /^[0-9a-f]{64}$/);
  const repeat: any = await (await post("/engines/A/status", { status: "retired" })).json();
  assert.equal(repeat.previous_status, "retired");
  assert.equal(repeat.history.length, 1);

  const afterRetire = await app.get("/elo");
  assert.deepEqual(afterRetire.ratings.map(r => r.engine).sort(), ["B", "C"]);
  assert.deepEqual(afterRetire.ratings.map(r => r.rating), [1662, 1338]);
  assert.equal(afterRetire.ratings.every(r => r.games === 1), true);
  assert.equal(afterRetire.inactive.length, 1);
  assert.equal(afterRetire.inactive[0].engine, "A");
  assert.equal(afterRetire.inactive[0].status, "retired");
  assert.equal(afterRetire.inactive[0].reason, "weak benchmark");
  assert.equal(afterRetire.inactive[0].rating, beforeA.rating);
  assert.equal(afterRetire.inactive[0].last_rating.rating, beforeA.rating);
  assert.deepEqual(afterRetire.inactive[0].rating_95, beforeA.rating_95);
  const health = await app.get("/health");
  assert.equal(health.left, 1);
  assert.deepEqual(health.per_engine_left, { B: 1, C: 1 });

  const activated: any = await (await post("/engines/A/status", { status: "active" })).json();
  assert.equal(activated.status, "active");
  assert.equal(activated.reason, "");
  assert.equal(activated.last_rating.rating, beforeA.rating);
  assert.equal(activated.history.length, 2);
  const restored = await app.get("/elo");
  assert.equal(restored.ratings.length, 3);
  assert.equal(restored.ratings.find(r => r.engine === "A").rating, beforeA.rating);
  assert.equal(restored.ratings.find(r => r.engine === "B").games, 2);
  assert.deepEqual(restored.inactive, []);

  // Direct registry edits (CLI or another process) also invalidate the server cache.
  setEngineStatus(dir, "B", "retired", { reason: "external edit", config_fingerprint: "x" });
  const external = await app.get("/elo");
  assert.deepEqual(external.ratings.map(r => r.engine).sort(), ["A", "C"]);
  assert.equal(external.inactive.some(r => r.engine === "B" && r.reason === "external edit"), true);
  await post("/engines/B/status", { status: "active" });
  const both = await app.get("/elo");
  assert.equal(both.ratings.length, 3);
  assert.deepEqual(both.inactive, []);
});

test("battle submission rejects inactive engines and engine listing hides them", async t => {
  const app = await setup(t, {}, 8, "season-2");
  const post = (path: string, data: object) => fetch(app.url + path, { method: "POST", body: JSON.stringify(data) });
  const body = { status: "retired", reason: "old build" };
  assert.equal((await post("/engines/ready/status", body)).status, 409);
  const dir = join(app.root, "season-2");
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ engines: ["ready", "mate"] }));
  setEngineStatus(dir, "ready", "retired", { reason: "old build", config_fingerprint: "cfg" });
  const listed = await app.get("/engines");
  assert.equal(listed.engines.includes("ready"), false);
  assert.equal(listed.engines.includes("mate"), true);
  const rejected = await post("/battles", { white: "ready", black: "mate", games: 1 });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error.code, "engine_inactive");
  const accepted = await post("/battles", { white: "mate", black: "missing", games: 1 });
  assert.equal(accepted.status, 201);
  assert.equal((await accepted.json()).games.length, 1);
});

test("session selector isolates historical ratings and never returns paths or tokens", async t => {
  const { root, get, url } = await setup(t, {});
  const id = "archive-season-1-pre-reset";
  const dir = join(root, id);
  mkdirSync(dir);
  const game = { players: { white: "A", black: "B" }, status: "checkmate", winner: "white" };
  const file = join(dir, "games.json");
  writeFileSync(file, JSON.stringify({ games: { g: game }, tokens: { private_session: ["g", "white"] } }));
  assert.deepEqual(await get("/elo/sessions"), [{ id: "current", label: "Season 2" }, { id, label: "Season 1 · Pre reset (archive)" }]);
  assert.deepEqual(await get(`/elo?session=${id}`), computeElo([game]));
  assert.deepEqual(await get("/elo"), { ratings: [], skipped: 0 });
  assert.equal((await fetch(url + "/elo?session=../season-2")).status, 404);
  writeFileSync(file, JSON.stringify({ games: {}, tokens: {} }));
  assert.deepEqual((await get(`/elo?session=${id}`)).ratings, []);
});

test("single writer, corrupted history and rotated recovery", t => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "games.json"), backups = path + ".backups";
  const unlock = writerLock(path + ".writer");
  assert.throws(() => writerLock(path + ".writer"));
  unlock();
  writerLock(path + ".writer")();
  for (const bad of ["{", "{}", '{"games":[],"tokens":{}}', '{"games":{"a":{}},"tokens":{}}']) {
    writeFileSync(path, bad);
    assert.throws(() => loadStore(path), /refusing/);
    assert.equal(readFileSync(path, "utf8"), bad);
  }
  const data = { games: {}, tokens: { test: ["old", "white"] } };
  writeFileSync(path, JSON.stringify(data));
  assert.deepEqual(loadStore(path), data);
  rmSync(path);
  assert.deepEqual(loadStore(path), data);
  for (let i = 0; i < 25; i++) writeFileSync(join(backups, `hour-${String(i).padStart(10, "0")}.json`), JSON.stringify(data));
  backupSync(path, true);
  assert(!existsSync(join(backups, "hour-0000000001.json")));
  for (const file of [path, join(backups, "latest.json")]) writeFileSync(file, "bad");
  assert.deepEqual(loadStore(path), data);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), data);
});

test("Elo skips unfinished, invalid and engine-error games", () => {
  const players = { white: "A", black: "B" };
  const { skipped, ratings } = computeElo([...["active", "check", "stalemate", "draw", "checkmate", "unknown"].map(status => ({ players, status })),
    { players, status: "draw", end_reason: "engine error" }]);
  assert.equal(skipped, 6);
  assert(ratings.every(r => r.rating === 1500 && r.games === 1 && r.draws === 1));
});

test("book moves and idempotent submissions survive restart", { timeout: 10000 }, async t => {
  const app = await setup(t, {});
  const payload = { match_id: "test:mate-a|mate-b:0", games: 2, white: "mate", black: "mate", opening: ["f3", "e5"] };
  const post = (overrides = {}) => fetch(app.url + "/battles", { method: "POST", body: JSON.stringify({ ...payload, ...overrides }) });
  assert.equal((await post({ event: "wrong-season" })).status, 409);
  assert.equal((await post({ opening: ["e5"] })).status, 400);
  assert.equal((await post({ opening: ["f3", "e5", "g4", "Qh4#"] })).status, 400);
  assert.equal((await app.get("/watch/history")).total, 0);
  const first = await post();
  assert.equal(first.status, 201);
  const ids = (await first.json()).games;
  assert.deepEqual((await (await post()).json()).games, ids);
  assert.equal((await post({ games: 1 })).status, 409);
  assert.equal((await post({ opening: [] })).status, 409);
  assert.equal((await post({ white: "ready" })).status, 409);
  while ((await app.get("/health")).running) await delay(25);
  for (const id of ids) {
    const game = await app.get("/games/" + id);
    assert.deepEqual(game.history.map(m => m.san), ["f3", "e5", "g4", "Qh4#"]);
    assert.equal(game.status, "checkmate");
    assert.equal(game.match_id, payload.match_id);
  }
  app.server.kill();
  await once(app.server, "exit");
  const restarted = fork(join(app.root, "run.mjs"), [String(app.port)], {
    cwd: app.root, silent: true, env: { ...process.env, CHESS_STATE_FILE: app.state },
  });
  try {
    await once(restarted.stdout!, "data");
    const repeat = await post();
    assert.equal(repeat.status, 200);
    assert.deepEqual((await repeat.json()).games, ids);
    assert.equal((await app.get("/watch/history")).total, 2);
  } finally {
    restarted.kill();
    await once(restarted, "exit");
  }
});

test("broken pipes and spawn failures release slots shared by restored and new games", { timeout: 10000 }, async t => {
  const game = { board: parseFen(START_FEN), fen: START_FEN, history: [], plies: 0, status: "active",
    castling: "KQkq", ep: null, halfmove: 0, turn: "white", reps: {}, players: { white: "broken", black: "mate" } };
  const app = await setup(t, { first: game, second: { ...game, players: { white: "missing", black: "mate" } } }, 1);
  const { get, url } = app;
  assert.partialDeepStrictEqual(await get("/health"), { running: 1, queued: 1, limit: 1 });
  const res = await fetch(url + "/battles", { method: "POST", body: JSON.stringify({ white: "mate", black: "mate", games: 2 }) });
  const [id, removed] = (await res.json()).games;
  assert.partialDeepStrictEqual(await get("/health"), { running: 1, queued: 3, limit: 1 });
  await fetch(url + "/games/" + removed, { method: "DELETE" });
  assert.equal((await get("/health")).queued, 2);
  writeFileSync(join(app.root, "release"), "");
  while ((await get("/health")).running) await delay(25);
  assert.equal((await get("/games/first")).end_reason, "engine error");
  assert.match(app.log, /broken game=first ply=2: .*EPIPE/);
  assert.match(app.log, /missing game=second ply=0: .*ENOENT/);
  assert.equal((await get("/games/" + id)).status, "checkmate");
  assert.partialDeepStrictEqual(await get("/health"), { running: 0, queued: 0, limit: 1 });
});

test("watch snapshots carry notation; only finished games count toward history pages", async t => {
  const live = { status: "active", players: {}, plies: 2,
    history: [{ ply: 1, san: "e4" }, { ply: 2, san: "e5" }] };
  const { get, url } = await setup(t, {
    old: { status: "draw", created: 1 },
    playing: { ...live, created: 2 },
    recent: { status: "checkmate", created: 3 },
    checking: { ...live, status: "check", created: 4 },
  });
  const snapshot = await get("/watch/updates");
  assert.deepEqual(snapshot.games.map(g => [g.id, g.notation]), [["playing", "e4 e5"], ["checking", "e4 e5"]]);
  assert(!snapshot.games.some(g => "history" in g));
  const first = await get("/watch/history?limit=1");
  assert.equal(first.total, 2);
  assert.deepEqual(first.games.map(g => g.id), ["recent"]);
  const last = await get("/watch/history?limit=1&page=2");
  assert.equal(last.page, 1);
  assert.deepEqual(last.games.map(g => g.id), ["old"]);
  await fetch(url + "/games/recent", { method: "DELETE" });
  await fetch(url + "/games/old", { method: "DELETE" });
  assert.deepEqual(await get("/watch/history"), { page: 0, total: 0, games: [] });
});

test("queued moves beat expired timers; silent engines still time out", { timeout: 15000 }, async t => {
  const old = { status: "draw", created: 1, players: { white: "a", black: "b" }, end_reason: "threefold repetition",
    history: [{ ply: 1, san: "e4" }], plies: 1 };
  const app = await setup(t, { old });
  const { server, port, url, get, state } = app;
  const ws = new WebSocket(`ws://127.0.0.1:${port + 1}`);
  const frames = on(ws, "message", { signal: t.signal });
  async function nextFrame() {
    const [event] = (await frames.next()).value;
    assert(!event.data.includes("private_session"));
    const frame = JSON.parse(event.data);
    assert(Array.isArray(frame.games));
    assert(frame.cursor);
    return frame;
  }
  const initial = await nextFrame();
  assert(initial.reset);
  assert.deepEqual(initial.games, []); // no archived games on connect
  assert.deepEqual(await get("/watch/updates?since=stale"), initial);
  assert.equal((await get("/elo")).ratings.length, 2);
  const res = await fetch(url + "/battles", { method: "POST", body: JSON.stringify({ white: "ready", black: "silent" }) });
  const [id] = (await res.json()).games;
  server.send("block");
  let game, last;
  const patches = [];
  do {
    last = await nextFrame();
    assert.deepEqual(last.games.map(g => g.id), [id]);
    game = last.games[0];
    assert(!("history" in game || "board" in game));
    patches.push(game);
  } while (!game.end_reason);
  assert.deepEqual(patches.flatMap(g => g.append.map(m => m.san)), ["e4"]);
  assert.deepEqual(await get(`/watch/updates?since=${initial.cursor}`), { cursor: last.cursor, games: patches });
  assert.deepEqual((await get(`/watch/updates?since=${last.cursor}`)).games, []);
  const resumed = new WebSocket(`ws://127.0.0.1:${port + 1}/?since=${initial.cursor}`);
  const [replay] = await once(resumed, "message");
  assert.deepEqual(JSON.parse(replay.data), { cursor: last.cursor, games: patches });
  resumed.close();
  const page = await get("/watch/history?limit=1");
  assert.equal(page.total, 2);
  assert.deepEqual(page.games.map(g => g.id), [id]);
  assert(!("history" in page.games[0] || "board" in page.games[0] || "fen" in page.games[0]));
  assert.equal((await get("/watch/history?limit=1&page=1")).games[0].id, "old");
  assert.equal((await fetch(url + "/watch/history?limit=101")).status, 400);
  assert.deepEqual((await get("/games/old")).history, old.history);
  assert.equal((await get("/elo")).skipped, 1);
  assert.equal(game.moves, 1, app.log);
  assert.equal(game.end_reason, "engine error");
  assert(app.log.includes(`silent game=${id} ply=1: no move within 1s`), app.log);

  await fetch(url + "/games/old", { method: "DELETE" });
  assert.deepEqual((await nextFrame()).games, [{ id: "old", deleted: true }]);
  assert.deepEqual(await get("/elo"), { ratings: [], skipped: 1 });
  assert.equal(JSON.parse(readFileSync(state, "utf8")).games[id].plies, 1);

  // A new game just before shutdown must be persisted between flushes.
  const created = await (await fetch(url + "/games", { method: "POST", body: "{}" })).json();
  const snapshot = await get("/watch/updates");
  assert.equal(snapshot.games.length, 1);
  assert.equal(snapshot.games[0].fen, created.fen);
  assert(!("history" in snapshot.games[0] || "board" in snapshot.games[0]));
  assert.equal((await get("/elo")).skipped, 2);
  server.kill("SIGTERM");
  assert.equal((await once(server, "exit"))[0], 0);
  assert(!existsSync(state + ".lock"));
  const data = JSON.parse(readFileSync(state, "utf8"));
  assert.deepEqual(Object.keys(data.games), [id, created.id]);
  assert.equal(data.games[id].plies, 1);
  assert.deepEqual(data.tokens, {
    [created.sessions.white.token]: [created.id, "white"], [created.sessions.black.token]: [created.id, "black"],
  });
  assert.deepEqual(JSON.parse(readFileSync(state + ".backups/latest.json", "utf8")), data);
});
