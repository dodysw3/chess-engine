import { copyFileSync, existsSync, mkdirSync, promises as fs, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Game = Record<string, any>;
type Store = { games: Record<string, Game>; tokens: Record<string, [string, string]> };
const mapping = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);

function decode(payload: Buffer): Store {
  const data: Store = JSON.parse(payload.toString());
  if (!mapping(data?.games) || !mapping(data?.tokens)) throw Error("invalid state mappings");
  for (const g of Object.values(data.games)) {
    if (!Array.isArray(g?.board) || g.board.length !== 64 || !["white", "black"].includes(g.turn) ||
        !["active", "check", "draw", "stalemate", "checkmate", "resigned"].includes(g.status) ||
        !g.fen || !Number.isInteger(g.plies) || !Array.isArray(g.history) || g.history.length !== g.plies ||
        !Number.isFinite(g.updated) || !("winner" in g)) throw Error("invalid game record");
  }
  for (const session of Object.values(data.tokens)) {
    if (!Array.isArray(session) || session.length !== 2 || typeof session[0] !== "string" ||
        !["white", "black"].includes(session[1])) throw Error("invalid session record");
  }
  return data;
}

function snapshots(dir: string) {
  return readdirSync(dir).filter(f => /^hour-\d+\.json$/.test(f)).sort().reverse().map(f => join(dir, f));
}

function hourPath(dir: string) {
  const hour = Math.floor(Date.now() / 3600000);
  return join(dir, `hour-${String(hour).padStart(10, "0")}.json`);
}

function copyAtomic(source: string, dest: string) {
  const tmp = `${dest}.${process.pid}.sync`;
  copyFileSync(source, tmp);
  renameSync(tmp, dest);
}

export function backupSync(path: string, nonempty: boolean) {
  const dir = path + ".backups";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  copyAtomic(path, join(dir, "latest.json"));
  const hour = hourPath(dir);
  if (nonempty && !existsSync(hour)) {
    copyAtomic(path, hour);
    for (const old of snapshots(dir).slice(24)) rmSync(old);
  }
}

// In normal play, no synchronous snapshot copying or rotation on the event loop.
export async function backup(path: string, nonempty: boolean) {
  const dir = path + ".backups";
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const publish = async (dest: string) => {
    const tmp = `${dest}.${process.pid}.tmp`;
    await fs.copyFile(path, tmp);
    await fs.rename(tmp, dest);
  };
  await publish(join(dir, "latest.json"));
  const hour = hourPath(dir);
  if (nonempty && !await fs.stat(hour).catch(() => null)) {
    await publish(hour);
    for (const old of snapshots(dir).slice(24)) await fs.rm(old);
  }
}

export function loadStore(path: string): Store {
  const dir = path + ".backups";
  if (!existsSync(path) && !existsSync(dir)) return { games: {}, tokens: {} };
  const candidates = [path, join(dir, "latest.json"), ...(existsSync(dir) ? snapshots(dir) : [])];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const payload = readFileSync(file);
    let data: Store;
    try { data = decode(payload); }
    catch (err) { console.error(`Invalid history ${file}: ${err}`); continue; }
    if (file !== path) {
      if (existsSync(path)) renameSync(path, `${path}.corrupt-${Date.now()}`);
      writeFileSync(path + ".restore", payload, { mode: 0o600 });
      renameSync(path + ".restore", path);
      console.warn(`Recovered ${path} from ${file}`);
    }
    backupSync(path, Object.keys(data.games).length > 0);
    return data;
  }
  throw Error(`No valid game history for ${path}; refusing to start empty`);
}
