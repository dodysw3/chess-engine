// TypeScript HTTP and WebSocket server. Only engine plugins run out of process.
import { computeElo } from "./elo.ts";
import { computeGlicko, season4RatingPeriods, usesGlicko } from "./glicko.ts";
import { sessions, archivedRatings } from "./sessions.ts";
import { evaluate, score } from "./score.ts";
import { writerLock } from "./lock.ts";
import { engineStatus, fingerprintsFor, loadRegistry, setEngineStatus, type RatingSnapshot } from "./registry.ts";
import { loadStore, backup, backupSync, type Game } from "./store.ts";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { promises as fs, readdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  START_FEN, IllegalMove, parseFen, boardToFen, verifyMove, statusOf,
  legalMoves, toSan, insufficientMaterial,
} from "./verify.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.argv[2] || 8080);
const MAX_GAMES = Number(process.env.CHESS_MAX_CONCURRENT_GAMES ?? 8);
if (!Number.isSafeInteger(MAX_GAMES) || MAX_GAMES < 1) throw new Error("CHESS_MAX_CONCURRENT_GAMES must be a positive integer");
const STATE = process.env.CHESS_STATE_FILE || join(ROOT, "records", "games.json");
const EXTERNAL = JSON.parse(readFileSync(join(ROOT, "external.json"), "utf8")).engines;

const SAN_CACHE = new Map<string, string[]>();
const resetsClock = (san: string) => san[0] === san[0].toLowerCase() || san.includes("x") || san.includes("=");
const cleanCheck = process.argv[2] === '--qualify-entry';
const event = basename(dirname(STATE));
const gate = event === 'season-4' || cleanCheck ? await import('./qualification.ts') : null;
if (process.argv[2] === '--qualify' || cleanCheck) {
  const { qualify } = await import('./qualification.ts');
  const name = process.argv[3];
  if (!name || process.argv.length !== 4) throw Error('Usage: node ts/server.ts --qualify NAME');
  process.exit(await qualify(name, gate ? gate.entrySpec(name) : EXTERNAL[name], {initialGame, applyMove, sanList, makeEngine}));
}

// Keep the PID marker for compatibility with older deployments.
const release = writerLock(STATE + ".writer");
const lockPath = STATE + ".lock";
if (existsSync(lockPath)) {
  const old = Number(readFileSync(lockPath, "utf8").trim());
  if (old && existsSync("/proc/" + old)) { console.error("Another server is using " + STATE); process.exit(1); }
}
const { games: GAMES, tokens: TOKENS } = loadStore(STATE);
writeFileSync(lockPath, String(process.pid));
const tmp = STATE + ".tmp" + process.pid;
// First unpublished history index per game; null means a new game.
const changed = new Map<string, number | null>();
let eloCache: ReturnType<typeof computeElo> | ReturnType<typeof computeGlicko> | undefined;
let eloCacheKey = "";
let dirty = false, flushing = false;

function save(gid: string, from: number | null = GAMES[gid]?.plies ?? 0) {
  dirty = true;
  if (!changed.has(gid)) changed.set(gid, from);
  if (isActive(gid)) activeIds.add(gid);
  else activeIds.delete(gid);
  // Live moves don't change ratings or the number of skipped games.
  if (from === null || !activeIds.has(gid)) eloCache = undefined;
}

async function flush() {
  if (!dirty || flushing) return;
  flushing = true;
  dirty = false; // Changes made during the write belong to the next snapshot.
  try {
    const payload = JSON.stringify({ games: GAMES, tokens: TOKENS });
    await fs.writeFile(tmp, payload, { mode: 0o600 });
    await fs.rename(tmp, STATE);
    await backup(STATE, gameIds.length > 0);
  } catch (e) {
    dirty = true;
    console.error("save failed", e);
  } finally {
    flushing = false;
  }
}
setInterval(flush, 3000);

function flushSync() {
  // Unlink any in-flight snapshot before publishing the final one. An open
  // async file descriptor must never write into the shutdown snapshot.
  if (flushing) rmSync(tmp, { force: true });
  const payload = JSON.stringify({ games: GAMES, tokens: TOKENS });
  writeFileSync(tmp + ".exit", payload, { mode: 0o600 });
  renameSync(tmp + ".exit", STATE);
  backupSync(STATE, gameIds.length > 0);
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(0));
process.on("exit", () => {
  try {
    if (dirty || flushing) flushSync();
  } finally {
    rmSync(lockPath, { force: true });
    release();
  }
});

// Keep chronological order for Elo and newest-first page slices. Games are
// only appended or deleted; moves never change the order.
const gameIds = Object.keys(GAMES).sort((a, b) => (GAMES[a].created ?? 0) - (GAMES[b].created ?? 0));
function isActive(id: string) {
  const status = GAMES[id]?.status;
  return status === "active" || status === "check";
}
const activeIds = new Set(gameIds.filter(isActive));

function expire(id: string) {
  const g = GAMES[id], now = Date.now() / 1000;
  if (g.deadline && g.deadline <= now && isActive(id)) {
    Object.assign(g, { status: "draw", winner: null, end_reason: "time", updated: now });
    save(id);
  }
}
setInterval(() => { for (const id of activeIds) expire(id); }, 1000);

// ---- engines ----
type Engine = { choose(fen: string, turn: string, legal: string[], ply: number, error: string | null): Promise<Record<string, unknown>>; close(): void };

function makeEngine(name: string, strict = false, referenceSeed?: number): Engine {
  if (gate && referenceSeed === undefined) {
    const dir = join(ROOT, gate.entrySpec(name).dir);
    // Qualification pins the candidate alone on its lane CPU; the driver stays on the other CPU.
    const pin = process.env.CHESS_QUAL_CANDIDATE_CPU;
    if (pin !== undefined && !/^\d+$/.test(pin)) throw Error('CHESS_QUAL_CANDIDATE_CPU must be a CPU number');
    const sandbox = [join(ROOT, 'tools/season4-sandbox'), 'play', dir, './engine'];
    return processEngine(pin !== undefined ? ['taskset', '-c', pin, ...sandbox] : sandbox, 1, undefined, true);
  }
  const spec = EXTERNAL[name];
  if (!spec || referenceSeed !== undefined) {
    const args = ["python3", join(ROOT, "engines", "py_worker.py"), name];
    if (referenceSeed !== undefined) args.push(String(referenceSeed));
    return processEngine(args, strict ? 1 : 30, undefined, strict);
  }
  const dir = join(ROOT, spec.dir);
  const argv = spec.sandbox === false
    ? spec.cmd
    : ["bwrap", "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib",
       "--ro-bind", "/lib64", "/lib64", "--bind", dir, "/engine", "--tmpfs", "/tmp", "--dev", "/dev",
       "--proc", "/proc", "--unshare-net", "--unshare-pid", "--die-with-parent", "--clearenv",
       "--setenv", "PATH", "/usr/bin:/bin", "--chdir", "/engine", ...spec.cmd];
  return processEngine(argv, strict ? Math.min(1, Number(spec.timeout || 1)) : Number(spec.timeout || 1), spec.sandbox === false ? dir : undefined, strict);
}

// Both engine protocols are JSON lines, with one outstanding choose per worker.
function processEngine(argv: string[], timeout: number, cwd?: string, strict = false): Engine {
  function start() {
    const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "inherit"], cwd });
    const worker = { child, pending: null as null | ((err: Error) => void) };
    // EPIPE is an asynchronous stream error, not a throw from write(). Keep
    // handlers installed even between turns and during shutdown. A late error
    // from a retired worker must never reject its replacement's move.
    const fail = (err: Error) => worker.pending?.(err);
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    // 'close' follows stdio draining, so a final valid reply still wins.
    child.once("close", (code, signal) => fail(new Error(`engine closed (${signal ?? code}) before replying`)));
    return worker;
  }
  let worker: ReturnType<typeof start> | undefined;
  return {
    async choose(fen, turn, legal, ply, error) {
      if (strict && worker && (worker.child.exitCode !== null || worker.child.signalCode !== null)) throw Error('worker exited');
      if (!worker || worker.child.exitCode !== null || worker.child.signalCode !== null) worker = start();
      const current = worker;
      const { stdin, stdout } = current.child;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => {
          // Poll first: a reply may already be waiting in the pipe.
          setImmediate(() => fail(new Error(`no move within ${timeout}s`)));
        }, timeout * 1000);
        function settle() {
          if (current.pending !== fail) return false;
          current.pending = null;
          clearTimeout(timer);
          stdout.off("data", onData);
          return true;
        }
        function fail(err: Error) {
          if (settle()) reject(err);
        }
        function onData(d: Buffer) {
          buf += d.toString();
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            let msg;
            try { msg = JSON.parse(line); } catch { if (strict) return fail(Error('malformed reply')); continue; }
            if (strict && (msg?.type !== 'move' || buf.trim())) return fail(Error('expected one move reply'));
            if (msg?.type === "error") return fail(new Error(String(msg.error)));
            if (msg?.type === "move" && settle()) return resolve(msg);
          }
        }
        current.pending = fail;
        stdout.on("data", onData);
        if (!stdin.writable) return fail(new Error("engine stdin closed"));
        try {
          stdin.write(JSON.stringify({ type: "choose", fen, turn, legal_moves: legal, ply, error }) + "\n");
        } catch (e) { fail(e as Error); }
      });
    },
    close() { worker?.child.kill(); },
  };
}

const BUILTIN = new Set<string>();
for (const d of readdirSync(join(ROOT, "engines"), { withFileTypes: true }))
  if (d.isDirectory() && existsSync(join(ROOT, "engines", d.name, "engine.py"))) BUILTIN.add(d.name);

// ---- SAN cache ----
function sanList(g: Game): string[] {
  const key = g.fen + "|" + g.turn + "|" + g.castling + "|" + g.ep;
  const hit = SAN_CACHE.get(key);
  if (hit) return hit;
  const mv = legalMoves(g.board, g.turn, g.castling, g.ep);
  const out = mv.map((m) => toSan(g.board, g.turn, m, g.castling, g.ep, mv));
  if (SAN_CACHE.size > 50000) SAN_CACHE.clear();
  SAN_CACHE.set(key, out);
  return out;
}

// Restored games and fresh battles share one FIFO. Queued games stay active
// on disk and acquire no engine processes or move timers until a slot opens.
const queued = new Set<string>();
let running = 0;
function drainQueue() {
  while (running < MAX_GAMES && queued.size) {
    const id = queued.values().next().value!;
    queued.delete(id);
    if (!isActive(id)) continue;
    running++;
    void playGame(id).catch(e => {
      console.error("playGame", id, e);
      if (isActive(id)) {
        GAMES[id].status = "draw";
        GAMES[id].end_reason = "engine error";
        save(id);
      }
    }).finally(() => {
      running--;
      drainQueue();
    });
  }
}

async function playGame(gid: string) {
  const g = GAMES[gid];
  const w = makeEngine(g.players.white), b = makeEngine(g.players.black);
  try {
    while ((g.status === "active" || g.status === "check") && g.plies < 400) {
      const color = g.turn;
      const eng = color === "white" ? w : b;
      let err: string | null = null;
      let res: any = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const mv = await eng.choose(g.fen, color, sanList(g), g.plies, err);
          if (!GAMES[gid]) return; // deleted while the engine was thinking
          res = verifyMove(g.board, color, mv, g.castling, g.ep);
          break;
        } catch (e: any) {
          if (!GAMES[gid]) return;
          console.error(`[engine error] ${g.players[color]} game=${gid} ply=${g.plies}: ${e.message ?? e}`);
          if (e instanceof IllegalMove) { err = `illegal move ${JSON.stringify(e)}: ${e.message}`; continue; }
          break;
        }
      }
      if (!res) { g.status = "draw"; g.end_reason = "engine error"; save(gid); return; }
      applyMove(g, res);
      save(gid, g.history.length - 1);
    }
    if (g.status === "active" || g.status === "check") { g.status = "draw"; g.end_reason = "move cap"; save(gid); }
  } finally { w.close(); b.close(); }
}

// Book plies and engine plies must update exactly the same rule state.
function applyMove(g: Game, [[board, turn, castling, ep], san]: ReturnType<typeof verifyMove>) {
  g.board = board; g.turn = turn; g.castling = castling; g.ep = ep;
  g.plies++;
  g.updated = Date.now() / 1000;
  g.halfmove = resetsClock(san) ? 0 : g.halfmove + 1;
  g.fen = boardToFen(board, turn, castling, ep);
  g.history.push({ ply: g.plies, san, fen: g.fen, cp: evaluate(board) });
  g.status = statusOf(board, turn, castling, ep, g.halfmove);
  g.reps[g.fen] = (g.reps[g.fen] || 0) + 1;
  if ((g.status === "active" || g.status === "check") && g.reps[g.fen] >= 3) { g.status = "draw"; g.end_reason = "threefold repetition"; }
  if (g.status === "checkmate") { g.winner = turn === "white" ? "black" : "white"; g.end_reason = "checkmate"; }
  else if (g.status === "stalemate") g.end_reason = "stalemate";
  else if (g.status === "draw" && !g.end_reason) g.end_reason = insufficientMaterial(board) ? "insufficient material" : "50-move rule";
}

function initialGame(timeLimit: number | null, white: string | null, black: string | null): Game {
  const board = parseFen(START_FEN);
  const now = Date.now() / 1000;
  const fen = boardToFen(board, "white", "KQkq", null);
  const g: Game = { board, fen, reps: { [fen]: 1 }, turn: "white", castling: "KQkq", ep: null,
    plies: 0, status: "active", winner: null, end_reason: null, history: [], time_limit: timeLimit,
    deadline: timeLimit ? now + timeLimit : null, players: { white, black }, halfmove: 0,
    created: now, updated: now };
  return g;
}

function addGame(g: Game, gid = "g_" + randomBytes(8).toString("hex")) {
  GAMES[gid] = g;
  gameIds.push(gid);
  save(gid, null);
  return gid;
}

function gameScore(g: Game) {
  return score(g.history.at(-1)?.cp ?? evaluate(g.board));
}

function currentElo() {
  const dir = dirname(STATE), glicko = usesGlicko(STATE);
  let m: any = null;
  try { m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")); } catch {}
  const registry = loadRegistry(dir);
  const manifestEngines: string[] = Array.isArray(m?.engines) ? m.engines : [];
  const allowed = new Set(manifestEngines.filter(name => engineStatus(registry, name) === "active"));
  const signature = Object.entries(registry.engines).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, record]) => `${name}:${record.status}:${record.updated_at}`).join("|");
  const cacheKey = `${glicko}|${manifestEngines.join("\u0000")}|${signature}`;
  if (!eloCache || eloCacheKey !== cacheKey) {
    const eligible = m
      ? Object.fromEntries(Object.entries(GAMES).filter(([, g]) =>
          allowed.has(g.players?.white) && allowed.has(g.players?.black)))
      : GAMES;
    eloCache = glicko
      ? computeGlicko(Object.values(eligible), m ? season4RatingPeriods(m, eligible) : {})
      : computeElo(Object.values(eligible));
    eloCacheKey = cacheKey;
  }
  const base = eloCache;
  if (!m) return base;
  const ratings = [...base.ratings] as Array<Record<string, any>>;
  const inactive: Array<Record<string, any>> = [];
  const seen = new Set(ratings.map(r => r.engine));
  for (const name of manifestEngines) {
    const record = registry.engines[name];
    if (record && record.status !== "active") {
      const snap = (record.last_rating ?? {}) as RatingSnapshot;
      inactive.push({
        engine: name, status: record.status, reason: record.reason ?? "",
        updated_at: record.updated_at, rating: typeof snap.rating === "number" ? snap.rating : 1500,
        ...(glicko
          ? { rd: snap.rd ?? 350, rating_95: snap.rating_95 ?? [814, 2186], volatility: snap.volatility ?? 0.06 }
          : { elo_95: snap.elo_95 ?? [1500, 1500] }),
        games: snap.games ?? 0, wins: snap.wins ?? 0, draws: snap.draws ?? 0, losses: snap.losses ?? 0,
        score_pct: snap.score_pct ?? 0, points: snap.points ?? 0, match_points: snap.match_points ?? 0,
        ...(snap.unplayed ? { unplayed: true } : {}),
        last_rating: record.last_rating ?? null,
      });
      continue;
    }
    if (allowed.has(name) && !seen.has(name)) {
      seen.add(name);
      ratings.push(glicko ? {
        engine: name, rating: 1500, rd: 350, rating_95: [814, 2186], volatility: 0.06,
        games: 0, wins: 0, draws: 0, losses: 0, score_pct: 0, points: 0, match_points: 0, unplayed: true,
      } : {
        engine: name, rating: 1500, games: 0, wins: 0, draws: 0, losses: 0,
        score_pct: 0, points: 0, match_points: 0, elo_95: [1500, 1500], unplayed: true,
      });
    }
  }
  return { ...base, ratings, inactive };
}

function gameSummary(id: string) {
  const g = GAMES[id];
  return { id, status: g.status, end_reason: g.end_reason, moves: g.plies, winner: g.winner,
    players: g.players, created: g.created, updated: g.updated, opening: g.opening };
}

function gameView(id: string) {
  const g = GAMES[id];
  expire(id);
  return { ...gameSummary(id), fen: g.fen, board: g.board, turn: g.turn, score: gameScore(g),
    time_remaining: g.deadline ? Math.max(0, g.deadline - Date.now() / 1000) : null,
    match_id: g.match_id, opening: g.opening,
    time_limit: g.time_limit, deadline: g.deadline, history: g.history };
}

// The watch feed carries positions, not replays. Fetch /games/:id only
// when the user wants earlier board positions.
function position(id: string) {
  return { ...gameSummary(id), fen: GAMES[id].fen, turn: GAMES[id].turn, score: gameScore(GAMES[id]) };
}

function update(id: string, from: number | null) {
  const g = GAMES[id];
  if (!g) return { id, deleted: true };
  const append = g.history.slice(from ?? 0);
  if (from === null) return { ...position(id), append };
  return { id, moves: g.plies, status: g.status, turn: g.turn, updated: g.updated, score: gameScore(g),
    ...(isActive(id) ? {} : { winner: g.winner, end_reason: g.end_reason }), append };
}

// One bounded catch-up stream shared by WS and HTTP. A stale cursor (including
// after a restart) falls back to current positions, never the full archive.
let cursor = randomBytes(8).toString("hex");
const recent: { from: string; games: ReturnType<typeof update>[] }[] = [];
function watchFeed(since: string | null) {
  if (since === cursor) return { cursor, games: [] };
  const index = recent.findIndex(batch => batch.from === since);
  if (index >= 0) return { cursor, games: recent.slice(index).flatMap(batch => batch.games) };
  // Include just the notation before the join position for list viewers.
  const games = Array.from(activeIds, id => ({ ...position(id),
    notation: GAMES[id].history.map((m: { san: string }) => m.san).join(" ") }));
  return { cursor, reset: true, games };
}

const WATCH_HTML = readFileSync(join(ROOT, "watch.html"), "utf8");
const tournamentLabel = sessions(STATE)[0].label;

const SPEC = readFileSync(join(ROOT, "openapi", "openapi.json"), "utf8");
const DOCS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Chess API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="swagger"></div><script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:"/openapi.json",dom_id:"#swagger"});</script></body></html>`;

function wsFrame(payload: string): Buffer {
  const b = Buffer.from(payload, "utf8");
  const n = b.length;
  let head: Buffer;
  if (n < 126) { head = Buffer.from([0x81, n]); }
  else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, b]);
}
const WS_CLIENTS = new Set<any>();
setInterval(() => {
  if (!changed.size) return;
  const games = Array.from(changed, ([id, from]) => update(id, from));
  changed.clear();
  recent.push({ from: cursor, games });
  if (recent.length > 30) recent.shift();
  cursor = randomBytes(8).toString("hex");
  if (!WS_CLIENTS.size) return;
  const frame = wsFrame(JSON.stringify({ cursor, games }));
  for (const c of WS_CLIENTS) {
    if (c.writableLength > 1024 * 1024) c.destroy(); // reconnect with the last received cursor
    else c.write(frame);
  }
}, 1000);
const wsServer = createServer((_, res) => res.end());
wsServer.on("upgrade", (req, sock) => {
  const key = req.headers["sec-websocket-key"];
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  WS_CLIENTS.add(sock);
  const since = new URLSearchParams(req.url?.split("?")[1]).get("since");
  sock.write(wsFrame(JSON.stringify(watchFeed(since))));
  // This is a push-only socket. Reading the close frame lets a browser leave
  // cleanly instead of keeping a disconnected watcher in the broadcast set.
  sock.on("data", data => {
    if ((data[0] & 0x0f) === 8) {
      WS_CLIENTS.delete(sock);
      sock.end(Buffer.from([0x88, 0]));
    }
  });
  sock.on("close", () => WS_CLIENTS.delete(sock));
  sock.on("error", () => WS_CLIENTS.delete(sock));
});
const WS_PORT = Number(process.env.CHESS_WS_PORT ?? PORT + 1);
wsServer.listen(WS_PORT);

const server = createServer((req, res) => {
  const send = (code: number, body: unknown) => {
    const raw = JSON.stringify(body);
    res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(raw) });
    res.end(raw);
  };
  const body = () => new Promise((r) => {
    let d = "";
    req.on("data", (c) => d += c);
    req.on("end", () => { try { r(d ? JSON.parse(d) : {}); } catch { r(null); } });
  });
  (async () => {
    const [u, query] = req.url!.split("?");
    if (req.method === "GET" && u === "/tournament") {
      return send(200, { version: 1, event, file: basename(STATE) });
    }
    if (req.method === "GET" && u === "/health") {
      let left = 0;
      const perEngine: Record<string, number> = {};
      try {
        const m = JSON.parse(readFileSync(join(dirname(STATE), "manifest.json"), "utf8"));
        const registry = loadRegistry(dirname(STATE));
        for (const t of Object.values(m.tasks) as { quota: number; gids: string[]; white: string; black: string }[]) {
          if (engineStatus(registry, t.white) !== "active" || engineStatus(registry, t.black) !== "active") continue;
          const done = t.gids.filter(id => {
            const g = GAMES[id];
            return !!g?.end_reason && g.end_reason !== "engine error" &&
              (g.status === "draw" || g.status === "stalemate" ||
               ((g.status === "resigned" || g.status === "checkmate") && (g.winner === "white" || g.winner === "black")));
          }).length;
          const rem = Math.max(0, (t.quota ?? 1) - done);
          left += rem;
          perEngine[t.white] = (perEngine[t.white] ?? 0) + rem;
          perEngine[t.black] = (perEngine[t.black] ?? 0) + rem;
        }
      } catch { /* manifest optional for health */ }
      // Recent completion rate over the last 5 minutes drives the ETA.
      const cutoff = Date.now() / 1000 - 300;
      const recent = Object.values(GAMES).filter(g => g.end_reason && g.updated >= cutoff).length;
      const rate = recent / 300;
      return send(200, { running, queued: queued.size, limit: MAX_GAMES, left, per_engine_left: perEngine,
        rate_per_min: +(rate * 60).toFixed(2),
        eta_minutes: rate > 0 ? Math.ceil(left / (rate * 60)) : null });
    }
    if (req.method === "GET" && u === "/watch/updates") {
      res.setHeader("Cache-Control", "no-store");
      return send(200, watchFeed(new URLSearchParams(query).get("since")));
    }
    if (req.method === "GET" && u === "/watch/history") {
      const params = new URLSearchParams(query);
      const page = Number(params.get("page") ?? 0), limit = Number(params.get("limit") ?? 10);
      if (!Number.isSafeInteger(page) || page < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100)
        return send(400, { error: { code: "bad_request", message: "page must be >= 0 and limit 1-100" } });
      const total = gameIds.length - activeIds.size;
      const current = Math.min(page, Math.max(0, Math.ceil(total / limit) - 1));
      // Skip live games before counting page offsets, without copying the archive.
      let skip = current * limit;
      const games = [];
      for (let i = gameIds.length - 1; i >= 0 && games.length < limit; i--) {
        const id = gameIds[i];
        if (activeIds.has(id)) continue;
        if (skip > 0) { skip--; continue; }
        games.push(gameSummary(id));
      }
      return send(200, { page: current, total, games });
    }
    if (req.method === "GET" && u === "/watch") {
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      return res.end(WATCH_HTML.replace("{{WS_PORT}}", String(WS_PORT)));
    }
    if (req.method === "GET" && u === "/leaderboard") {
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      // Read per request so leaderboard.html edits apply without restarting the tournament.
      return res.end(readFileSync(join(ROOT, "leaderboard.html"), "utf8").replaceAll("{{TOURNAMENT}}", tournamentLabel));
    }
    if (req.method === "GET" && u === "/openapi.json") return send(200, JSON.parse(SPEC));
    if (req.method === "GET" && u === "/docs") {
      res.writeHead(200, { "Content-Type": "text/html" }); return res.end(DOCS_HTML);
    }
    if (req.method === "GET" && u === "/elo/sessions")
      return send(200, sessions(STATE).map(({ id, label }) => ({ id, label })));
    if (req.method === "GET" && u === "/elo") {
      const id = new URLSearchParams(query).get("session") ?? "current";
      if (id === "current") return send(200, currentElo());
      const archive = sessions(STATE).find(s => s.id === id);
      if (!archive) return send(404, { error: { code: "not_found", message: "unknown session" } });
      return send(200, await archivedRatings(archive.file));
    }
    if (req.method === "GET" && u === "/engines") {
      const registry = loadRegistry(dirname(STATE));
      const field: string[] = gate ? gate.qualifiedField() : [...BUILTIN, ...Object.keys(EXTERNAL)].sort();
      return send(200, { engines: field.filter(name => engineStatus(registry, name) === "active") });
    }
    const statusMatch = u.match(/^\/engines\/([^/]+)\/status$/);
    if (req.method === "POST" && statusMatch) {
      let name: string;
      try { name = decodeURIComponent(statusMatch[1]); } catch {
        return send(400, { error: { code: "bad_request", message: "invalid engine name" } });
      }
      const b: any = await body();
      if (!b || typeof b !== "object" || Array.isArray(b) ||
          !["active", "retired", "rejected"].includes(b.status) ||
          (b.reason != null && (typeof b.reason !== "string" || b.reason.length > 500)))
        return send(400, { error: { code: "bad_request", message: "status must be active, retired, or rejected; reason must be up to 500 characters" } });
      const dir = dirname(STATE);
      let m: any;
      try { m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")); } catch {
        return send(409, { error: { code: "no_manifest", message: "no tournament manifest for this store" } });
      }
      if (!Array.isArray(m.engines) || !m.engines.includes(name))
        return send(404, { error: { code: "not_found", message: "unknown engine in this tournament" } });
      const registry = loadRegistry(dir);
      const previous = engineStatus(registry, name);
      if (previous === b.status) return send(200, { engine: name, previous_status: previous, ...(registry.engines[name] ?? { status: previous }) });
      const snapshot = b.status === "active" ? undefined
        : (currentElo() as { ratings: Array<Record<string, any>> }).ratings.find(r => r.engine === name) ?? null;
      const record = setEngineStatus(dir, name, b.status, {
        ...(typeof b.reason === "string" ? { reason: b.reason.trim() } : {}),
        ...(snapshot ? { snapshot } : {}),
        ...fingerprintsFor(dir, name),
      });
      eloCache = undefined;
      return send(200, { engine: name, previous_status: previous, ...record });
    }
    if (req.method === "GET" && u === "/games")
      return send(200, Object.keys(GAMES).map(new URLSearchParams(query).get("summary") === "1" ? gameSummary : gameView));
    const fail = (status: number, code: string, message: string) => send(status, { error: { code, message } });
    if (req.method === "POST" && u === "/games") {
      const b: any = await body();
      if (!b || typeof b !== "object" || Array.isArray(b) ||
          [b.white, b.black].some(p => p != null && typeof p !== "string") ||
          (b.time_limit != null && (!Number.isFinite(b.time_limit) || b.time_limit <= 0)))
        return fail(400, "bad_request", "expected player names and an optional positive time_limit");
      const g = initialGame(b.time_limit ?? null, b.white ?? null, b.black ?? null);
      g.manual = true;
      const gid = addGame(g);
      const sessions = Object.fromEntries(["white", "black"].map(color => {
        const token = color[0] + "_" + randomBytes(24).toString("hex");
        TOKENS[token] = [gid, color];
        return [color, { token, url: `/play/${gid}?color=${color}&token=${token}` }];
      }));
      return send(201, { ...gameView(gid), sessions });
    }
    if (u.startsWith("/games/") && (req.method === "GET" || req.method === "POST")) {
      const [, , id, action, extra] = u.split("/");
      if (!Object.hasOwn(GAMES, id) || extra !== undefined) return fail(404, "not_found", "no such game");
      const g = GAMES[id];
      expire(id);
      if (action === "legal-moves") return send(200, { moves: sanList(g) });
      if (req.method === "GET") {
        if (!action) return send(200, gameView(id));
        if (action === "moves") return send(200, { moves: g.history });
        return fail(404, "not_found", "unknown action");
      }
      const token = req.headers["x-session-token"];
      const session = typeof token === "string" ? TOKENS[token] : undefined;
      if (!session || session[0] !== id) return fail(401, "bad_token", "unknown session token");
      const move = await body();
      if (!Object.hasOwn(GAMES, id)) return fail(404, "not_found", "no such game");
      expire(id);
      if (!isActive(id)) return fail(409, "game_over", "game is over");
      if (session[1] !== g.turn) return fail(403, "not_your_color", `${g.turn} to move`);
      if (action === "draw" || action === "resign") {
        const draw = action === "draw";
        g.status = draw ? "draw" : "resigned";
        g.end_reason = draw ? "agreement" : "resignation";
        g.winner = draw ? null : g.turn === "white" ? "black" : "white";
        g.updated = Date.now() / 1000;
        save(id);
      } else if (action === "moves") {
        if (!move || typeof move !== "object" || Array.isArray(move)) return fail(400, "bad_request", "invalid move body");
        try { applyMove(g, verifyMove(g.board, g.turn, move as Record<string, unknown>, g.castling, g.ep)); }
        catch (e) {
          if (e instanceof IllegalMove) return fail(e.code === "illegal_move" ? 409 : 400, e.code, e.message);
          throw e;
        }
        save(id, g.history.length - 1);
      } else return fail(501, "not_implemented", "unknown action");
      return send(200, gameView(id));
    }
    if (req.method === "POST" && u === "/battles") {
      const b: any = await body();
      const known = new Set(gate ? gate.entryNames() : [...BUILTIN, ...Object.keys(EXTERNAL)]);
      if (!known.has(b?.white) || !known.has(b?.black))
        return send(400, { error: { code: "bad_request", message: "unknown engine" } });
      const registry = loadRegistry(dirname(STATE));
      if (engineStatus(registry, b.white) !== "active" || engineStatus(registry, b.black) !== "active")
        return send(409, { error: { code: "engine_inactive", message: "engine is not active" } });
      const n = b.games ?? 1;
      if (!Number.isInteger(n) || n < 1 || n > 8) return send(400, { error: { code: "bad_request", message: "games must be 1-8" } });
      if (b.event !== undefined && (b.event !== event || basename(STATE) !== "games.json"))
        return send(409, { error: { code: "event_mismatch", message: "wrong tournament store" } });
      const key = b.match_id;
      if (key !== undefined && (typeof key !== "string" || !/^[A-Za-z0-9_.:|~\-]{1,220}$/.test(key)))
        return send(400, { error: { code: "bad_request", message: "invalid match_id" } });
      const opening = b.opening ?? [];
      if (!Array.isArray(opening) || opening.length > 16 || opening.some(s => typeof s !== "string" || s.length > 10))
        return send(400, { error: { code: "bad_request", message: "expected up to 16 SAN moves" } });
      // A replayed POST, even after restart, addresses the same game slots.
      // Check the whole batch before creating anything; never silently replace
      // a missing member of a partially deleted batch.
      const ids = key ? Array.from({ length: n }, (_, i) => "g_" + createHash("sha256")
        .update(`${key}:${i}`).digest("hex").slice(0, 32)) : [];
      if (ids.some(id => GAMES[id])) {
        const matches = ids.every(id => {
          const g = GAMES[id];
          return g?.match_id === key && g.match_size === n && g.players.white === b.white &&
            g.players.black === b.black && JSON.stringify(g.opening ?? []) === JSON.stringify(opening);
        });
        if (!matches) { console.error("MATCH_CONFLICT", key, ids.filter(i => GAMES[i]), n, b.white, b.black); return send(409, { error: { code: "match_conflict", message: "match_id already used with a different or incomplete batch" } }); }
        return send(200, { games: ids });
      }
      if (gate && (b.white === b.black || ![b.white,b.black].every(name => gate.qualifiedEntry(name))))
        return send(403, { error: { code: 'qualification_required', message: 'Two distinct qualified builds required' } });
      const template = initialGame(null, b.white, b.black);
      try {
        for (const san of opening) {
          const move = verifyMove(template.board, template.turn, { san }, template.castling, template.ep);
          if (move[1] !== san) throw new Error("noncanonical SAN");
          applyMove(template, move);
          if (template.end_reason) throw new Error("terminal opening");
        }
      } catch {
        return send(400, { error: { code: "bad_opening", message: "expected a legal, nonterminal SAN line" } });
      }
      if (opening.length) template.opening = opening;
      if (key) { template.match_id = key; template.match_size = n; }
      const made: string[] = [];
      for (let i = 0; i < n; i++) {
        const gid = addGame(structuredClone(template), ids[i]);
        made.push(gid);
        queued.add(gid);
      }
      drainQueue();
      return send(201, { games: made });
    }
    if (req.method === "DELETE" && /^\/games\/[^/]+$/.test(u)) {
      const gid = u.split("/")[2];
      if (!Object.hasOwn(GAMES, gid)) return send(404, { error: { code: "not_found", message: "no such game" } });
      queued.delete(gid);
      for (const [token, [id]] of Object.entries(TOKENS)) if (id === gid) delete TOKENS[token];
      delete GAMES[gid];
      gameIds.splice(gameIds.indexOf(gid), 1);
      save(gid);
      res.writeHead(204); return res.end();
    }
    return send(501, { error: { code: "not_implemented", message: "see docs" } });
  })().catch(err => {
    console.error("request error", err);
    if (!res.headersSent) send(500, { error: { code: "internal_error", message: "request failed" } });
  });
});

// resume interrupted engine games
for (const gid of activeIds) {
  const g = GAMES[gid];
  if (!g.manual && g.players?.white && g.players.black) {
    if (gate && ![g.players.white, g.players.black].every(name => gate.qualifiedEntry(name)))
      throw Error(`Cannot resume ${gid}: qualification required`);
    queued.add(gid);
  }
}
server.listen(PORT, () => {
  console.log(`TS chess API on :${PORT} (${gameIds.length} games restored, ${queued.size} to resume, limit ${MAX_GAMES})`);
  drainQueue();
});
