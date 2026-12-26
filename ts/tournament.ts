// Resumable scheduler and read-only tournament reports. See TOURNAMENT.md.
import { constants, copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { EVENTS, OPENINGS, advance, extendSeason4, newEvent, now, official, samePlayers, standings, valid,
  type Games, type Manifest, type Task } from "./formats.ts";
import { writerLock } from "./lock.ts";
import { engineStatus, initRegistry, loadRegistry, type Registry } from "./registry.ts";

const BASE = process.env.CHESS_BASE || "http://127.0.0.1:8080";
const records = join(import.meta.dirname, "../records");
const MAX_RETRIES = 2;
const terminal = (g: Games[string]) => g.end_reason != null && g.status !== "active" && g.status !== "check";
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const gamesAt = (path: string): Games => read(path).games;
function activeField(m: Manifest, registry: Registry) {
  return new Set((m.engines ?? []).filter(name => engineStatus(registry, name) === "active"));
}
function qualifiers() {
  const dir = join(records, "season-3");
  const m: Manifest = read(join(dir, "manifest.json")), games = gamesAt(join(dir, "games.json"));
  const n = m.engines!.length;
  if (m.event !== "season-3" || Object.values(m.tasks).some(t => t.status !== "done") ||
      Object.keys(official(m, games)).length !== 2 * n * (n - 1)) throw Error("Finish the benchmark before selecting finalists");
  return standings(m, games).slice(0, 8).map(r => r.engine);
}

// Legacy repair requires positive proof of an unplayed slot. Never select by winner.
export function reconcile(m: Manifest, games: Games, backup: Games) {
  if ((m.event ?? "season-2") !== "season-2") throw Error("Recovery only applies to Season 2");
  official(m, games);
  const claimed = new Set(Object.values(m.tasks).flatMap(t => t.gids));
  const pool = Object.keys(games).filter(id => {
    const g = games[id];
    return !claimed.has(id) && valid(g) && g.created >= m.created && !g.opening?.length && !g.match_id;
  }).sort((a, b) => games[a].created - games[b].created || a.localeCompare(b));
  const summary = { blocks: 0, unplayed: 0, adopted: 0, remaining: 0 };
  for (const [key, t] of Object.entries(m.tasks)) {
    const missing = t.gids.filter(id => !games[id]);
    if (!missing.length) continue;
    const kept = t.gids.filter(id => games[id]);
    if (t.status !== "pending" || t.submission || kept.some(id => !terminal(games[id])) ||
        t.quota - kept.filter(id => valid(games[id])).length !== missing.length)
      throw Error(`${key}: unsafe to repair this block`);
    for (const id of missing) {
      const g = backup[id];
      if (!samePlayers(t, g) || g.status !== "active" || g.plies !== 0 || !Array.isArray(g.history) ||
          g.history.length || g.end_reason || g.match_id) throw Error(`${id}: not proven unplayed in backup`);
    }
    const adopted = pool.filter(id => !claimed.has(id) && samePlayers(t, games[id])).slice(0, missing.length);
    adopted.forEach(id => claimed.add(id));
    t.gids = kept.concat(adopted);
    t.recovery = { unplayed: missing, adopted };
    if (adopted.length === missing.length) t.status = "done";
    else t.replace_unplayed = true;
    summary.blocks++;
    summary.unplayed += missing.length;
    summary.adopted += adopted.length;
    summary.remaining += missing.length - adopted.length;
  }
  official(m, games);
  return summary;
}

class TransportError extends Error {}
async function request(path: string, data?: object) {
  let res: Response, text: string;
  try {
    res = await fetch(BASE + path, { signal: AbortSignal.timeout(15000), ...(data && {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    }) });
    text = await res.text();
  } catch (err) { throw new TransportError(String(err)); }
  if (!res.ok) throw Error(`${path}: HTTP ${res.status} ${text}`);
  return JSON.parse(text);
}
async function postBattles(t: Task, games: number, match_id: string): Promise<string[]> {
  const res = await request("/battles", { white: t.white, black: t.black, games, match_id,
    event: match_id.split(":")[0], opening: OPENINGS[t.opening ?? "standard"] });
  if (!Array.isArray(res.games) || res.games.length !== games || new Set(res.games).size !== games ||
      res.games.some((id: unknown) => typeof id !== "string")) throw Error(`Invalid IDs for ${match_id}`);
  return res.games;
}

export async function step(m: Manifest, games: Games, submit: typeof postBattles, checkpoint: () => void,
  capacity = 8, active?: ReadonlySet<string>) {
  const allowed = (name: string) => !active || active.has(name);
  const pending: { key: string; t: Task; n: number; attempt: number }[] = [];
  for (const [id, t] of Object.entries(m.tasks)) {
    if (!allowed(t.white) || !allowed(t.black)) continue;
    if (t.status === "done" || t.status === "failed") continue;
    const previous = t.submission, missing = t.gids.filter(i => !games[i]);
    if (missing.length) {
      if (!previous || missing.some(i => !previous.ids.includes(i)))
        throw Error(`${id}: missing historical IDs; review --reconcile before resuming`);
      // Allow the server's state snapshot to catch up; replay only the exact key.
      capacity -= previous.ids.length;
      if (now() - t.started! > 10) {
        const ids = await submit(t, previous.ids.length, previous.key);
        if (JSON.stringify(ids) !== JSON.stringify(previous.ids)) throw Error(`Inconsistent replay: ${previous.key}`);
        t.started = now();
        checkpoint();
      }
      continue;
    }
    const inFlight = t.gids.filter(i => !terminal(games[i])).length;
    if (inFlight) { capacity -= inFlight; continue; }
    const n = t.quota - t.gids.filter(i => valid(games[i])).length;
    let attempt = t.retries + Number(t.gids.length > 0 && !t.replace_unplayed);
    // Skip batch indices whose game slots already exist, so a partial
    // remainder never replays into a full, conflicting batch.
    while (attempt <= MAX_RETRIES &&
           Array.from({ length: n }, (_, i) => "g_" + createHash("sha256")
             .update(`${m.event ?? "season-2"}:${id}:${attempt}:${i}`).digest("hex").slice(0, 32))
             .some(gid => games[gid])) attempt++;
    if (n <= 0) t.status = "done";
    else if (attempt > MAX_RETRIES) t.status = "failed";
    else pending.push({ key: `${m.event ?? "season-2"}:${id}:${attempt}`, t, n, attempt });
  }
  // Fair scheduling: shuffle the pending queue each iteration so recently
  // entered engines are not stuck behind a FIFO backlog.
  {
    let s = (m.seed ^ pending.length ^ Date.now()) >>> 0;
    const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
    for (let i = pending.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [pending[i], pending[j]] = [pending[j], pending[i]];
    }
  }
  // Newly entered engines (manifest.priority_engines) go first, after shuffling.
  const prio = new Set(m.priority_engines ?? []);
  const pr = (t: { white: string; black: string }) => prio.has(t.white) || prio.has(t.black) ? 1 : 0;
  pending.sort((a, b) => pr(b.t) - pr(a.t));
  console.log("PENDING0", pending[0]?.key, "prio", pr(pending[0]?.t ?? {white:"",black:""}));
  for (const { key, t, n, attempt } of pending) {
    if (n > capacity) continue;
    const ids = await submit(t, n, key);
    if (ids.some(i => t.gids.includes(i))) throw Error(`Repeated game in ${key}`);
    delete t.replace_unplayed;
    t.gids.push(...ids);
    Object.assign(t, { status: "running", retries: attempt, started: now(), submission: { key, ids } });
    capacity -= n;
    checkpoint();
    console.log(`submitted ${key} (+${n})`);
  }
  const activeTasks = Object.values(m.tasks).filter(t => allowed(t.white) && allowed(t.black));
  return activeTasks.every(t => t.status === "done" || t.status === "failed") && !advance(m, games, active);
}

export function statusLine(m: Manifest, games: Games, active?: ReadonlySet<string>) {
  const allowed = (name: string) => !active || active.has(name);
  const tasks = Object.values(m.tasks).filter(t => allowed(t.white) && allowed(t.black)), ids = tasks.flatMap(t => t.gids);
  const count = (status: string) => tasks.filter(t => t.status === status).length;
  return `blocks ${count("done")}/${tasks.length} done, ${count("failed")} failed | ` +
    `valid games ${ids.filter(i => valid(games[i])).length}/${tasks.reduce((n, t) => n + t.quota, 0)} | ` +
    `${ids.filter(i => !games[i]).length} IDs not in snapshot`;
}

async function main() {
  const { values: args } = parseArgs({ options: {
    event: { type: "string", default: "season-2" }, rounds: { type: "string" }, samples: { type: "string", default: "500" },
    follow: { type: 'boolean' }, status: { type: "boolean" }, plan: { type: "boolean" }, report: { type: "boolean" }, reconcile: { type: "string" },
    commit: { type: "boolean" }, preview: { type: "string" }, help: { type: "boolean" },
  }});
  if (args.help) {
    console.log(`node ts/tournament.ts [--event ${EVENTS.join("|")}] [--rounds N]\n` +
      "  [--plan | --status | --report [--samples N] | --reconcile BACKUP [--preview FILE | --commit]]");
    return 0;
  }
  const event = args.event, samples = Number(args.samples), rounds = args.rounds === undefined ? undefined : Number(args.rounds);
  if (!EVENTS.includes(event) || !Number.isSafeInteger(samples) || samples < 0 ||
      (rounds !== undefined && (event !== "season-3-swiss" || !Number.isSafeInteger(rounds) || rounds < 1)) ||
      [args.status, args.plan, args.report, args.reconcile].filter(Boolean).length > 1 ||
      (args.commit && args.preview) || ((args.commit || args.preview) && !args.reconcile) ||
      args.reconcile === "" || args.preview === "") throw Error("Invalid options; see --help");
  const dir = join(records, event), path = join(dir, "manifest.json"), state = join(dir, "games.json");
  if (args.reconcile && (event !== "season-2" || !existsSync(path) || !existsSync(state)))
    throw Error("Reconciliation requires an existing Season 2 manifest and games");
  const readOnly = args.status || args.plan || args.report || (args.reconcile && !args.commit);
  if (args.follow && (event !== 'season-4' || readOnly)) throw Error('--follow requires a live season-4 runner');
  const release = readOnly ? null : writerLock(join(dir, "manifest.lock"));
  try {
    const existing = existsSync(path);
    const gate = event === 'season-4' && (!existing || !readOnly) ? await import('./qualification.ts') : null;
    const field = gate?.qualifiedField();
    const m: Manifest = existing ? read(path) : newEvent(event, event === "season-3-finals" ? qualifiers() : field, rounds);
    let games = existsSync(state) ? gamesAt(state) : {};
    if (field) {
      const entrants = new Set(m.engines);
      for (const t of Object.values(m.tasks)) { entrants.add(t.white); entrants.add(t.black); }
      const missing = [...entrants].filter(name => !field.includes(name));
      if (missing.length) throw Error('Qualification required: ' + missing.join(', '));
      extendSeason4(m, field, games);
    }
    if ((m.event ?? "season-2") !== event || (rounds !== undefined && rounds !== m.rounds))
      throw Error("Event configuration does not match existing manifest");
    const checkpoint = () => {
      writeFileSync(path + ".tmp", JSON.stringify(m, null, 1));
      renameSync(path + ".tmp", path);
    };
    const initialActive = activeField(m, loadRegistry(dir));
    if (args.report) {
      console.log(JSON.stringify({ status: statusLine(m, games, initialActive), ratings: standings(m, games, samples, initialActive) }, null, 2));
      return 0;
    }
    if (args.status || args.plan) {
      console.log(statusLine(m, games, initialActive));
      if (args.plan) {
        const counts: Record<string, number> = {};
        for (const { white, black, opening = "standard" } of Object.values(m.tasks))
          if (initialActive.has(white) && initialActive.has(black))
            counts[opening] = (counts[opening] ?? 0) + 1;
        console.log("openings:", counts);
      }
      return 0;
    }
    if (args.reconcile) {
      const summary = reconcile(m, games, gamesAt(args.reconcile));
      console.log("reconciliation:", summary, statusLine(m, games));
      if (args.commit && summary.blocks) {
        copyFileSync(path, join(dir, `manifest-before-repair-${Date.now()}.json`), constants.COPYFILE_EXCL);
        checkpoint();
      } else if (args.preview) writeFileSync(args.preview, JSON.stringify(m, null, 1), { flag: "wx" });
      return 0;
    }
    const server = await request("/tournament");
    if (server.version !== 1 || server.event !== event || server.file !== "games.json") throw Error(`Wrong server for ${event}`);
    official(m, games);
    checkpoint();
    while (true) {
      let registry = loadRegistry(dir);
      if (!readOnly && (m.engines ?? []).some(name => !registry.engines[name])) {
        initRegistry(dir, m.engines);
        registry = loadRegistry(dir);
      }
      let active = activeField(m, registry);
      if (args.follow && gate) {
        const entryNames = gate.entryNames();
        const candidates = new Set([...(m.engines ?? []), ...entryNames]);
        active = new Set([...candidates].filter(name => engineStatus(registry, name) === "active"));
        if (entryNames.some(name => active.has(name) && !m.engines?.includes(name)) &&
            extendSeason4(m, gate.qualifiedField(), games, active)) checkpoint();
        const tasks = Object.values(m.tasks).filter(t => active.has(t.white) && active.has(t.black));
        if (tasks.every(t => t.status === 'done' || t.status === 'failed')) {
          if (advance(m, games, active)) checkpoint();
          else { await delay(1500); continue; }
        }
      }
      let finished = false;
      try { finished = await step(m, games, postBattles, checkpoint, 8, active); }
      catch (err) {
        if (!(err instanceof TransportError)) throw err;
        console.warn(`Transport failure, retrying same key: ${err}`);
      }
      console.log(statusLine(m, games, active));
      if (finished) {
        official(m, games);
        checkpoint();
        if (args.follow) continue;
        return Number(Object.values(m.tasks).some(t => active.has(t.white) && active.has(t.black) && t.status === "failed"));
      }
      await delay(4000);
      games = existsSync(state) ? gamesAt(state) : {};
    }
  } finally { release?.(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { process.exitCode = code; }).catch(e => { console.error(e.message); process.exitCode = 1; });
}
