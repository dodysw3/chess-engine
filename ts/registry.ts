// Persistent engine registry for active/retired/rejected status and duplicate
// submission fingerprints. Missing records remain active for older stores.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { writerLock } from "./lock.ts";

export type EngineStatus = "active" | "retired" | "rejected";

export interface RatingSnapshot {
  rating: number;
  rd?: number;
  games?: number;
  [key: string]: unknown;
}

export interface RegistryEvent {
  status: EngineStatus;
  at: number;
  reason?: string;
  rating?: RatingSnapshot;
}

export interface EngineRecord {
  status: EngineStatus;
  reason?: string;
  updated_at: number;
  config_fingerprint?: string;
  submission_fingerprint?: string;
  last_rating?: RatingSnapshot | null;
  history: RegistryEvent[];
}

export interface Registry {
  version: 1;
  engines: Record<string, EngineRecord>;
}

export const registryPath = (eventDir: string) => join(eventDir, "registry.json");
export const emptyRegistry = (): Registry => ({ version: 1, engines: {} });

export function loadRegistry(eventDir: string): Registry {
  const file = registryPath(eventDir);
  if (!existsSync(file)) return emptyRegistry();
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (!parsed || parsed.version !== 1 || !parsed.engines || typeof parsed.engines !== "object" || Array.isArray(parsed.engines))
    throw Error(`Invalid registry: ${file}`);
  return parsed as Registry;
}

function writeRegistry(eventDir: string, registry: Registry) {
  mkdirSync(eventDir, { recursive: true });
  const file = registryPath(eventDir), tmp = `${file}.tmp${process.pid}`;
  writeFileSync(tmp, JSON.stringify(registry, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

function updateRegistry<T>(eventDir: string, mutate: (registry: Registry) => T): T {
  const release = writerLock(join(eventDir, "registry.lock"), 5);
  try {
    const registry = loadRegistry(eventDir);
    const result = mutate(registry);
    writeRegistry(eventDir, registry);
    return result;
  } finally { release(); }
}

export const engineStatus = (registry: Registry, name: string): EngineStatus =>
  registry.engines[name]?.status ?? "active";
export const isEngineActive = (registry: Registry, name: string) => engineStatus(registry, name) === "active";
export function activeNames(registry: Registry, names: Iterable<string>): string[] {
  return [...names].filter(name => isEngineActive(registry, name));
}

export function submissionMeta(eventDir: string, name: string): any | null {
  const file = join(eventDir, "submissions", name + ".json");
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

// The configuration fingerprint deliberately excludes the engine name so a
// retired configuration cannot be relaunched under a different name. Changing
// the model, vendor, effort, language, or prompt produces a new fingerprint.
export function configFingerprint(meta: any): string | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const values = [meta.model ?? null, meta.vendor ?? null, meta.thinking ?? null,
    meta.language ?? null, meta.prompt_sha256 ?? null];
  if (values.every(v => v == null)) return undefined;
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

export function submissionFingerprint(meta: any): string | undefined {
  const config = configFingerprint(meta);
  if (!config) return undefined;
  const hashes = meta.sha256 && typeof meta.sha256 === "object" && !Array.isArray(meta.sha256)
    ? Object.keys(meta.sha256).sort().map(file => [file, meta.sha256[file]]) : [];
  return createHash("sha256").update(JSON.stringify([config, hashes])).digest("hex");
}

export function fingerprintsFor(eventDir: string, name: string) {
  const meta = submissionMeta(eventDir, name);
  return { config_fingerprint: configFingerprint(meta), submission_fingerprint: submissionFingerprint(meta) };
}

export function retiredConflict(registry: Registry, fingerprint: string | undefined, ignoreName?: string): string | undefined {
  if (!fingerprint) return undefined;
  for (const [name, record] of Object.entries(registry.engines)) {
    if (name === ignoreName) continue;
    if ((record.status === "retired" || record.status === "rejected") && record.config_fingerprint === fingerprint)
      return name;
  }
  return undefined;
}

export interface SetEngineStatusOptions {
  reason?: string;
  snapshot?: RatingSnapshot | null;
  config_fingerprint?: string;
  submission_fingerprint?: string;
}

export function setEngineStatus(eventDir: string, name: string, status: EngineStatus,
  options: SetEngineStatusOptions = {}): EngineRecord {
  return updateRegistry(eventDir, registry => {
    const now = Date.now() / 1000;
    const previous = registry.engines[name];
    const record: EngineRecord = previous ?? {
      status: "active", updated_at: now, history: [],
    };
    record.history ??= [];
    record.status = status;
    record.updated_at = now;
    if (options.reason !== undefined) record.reason = options.reason;
    else if (status === "active") record.reason = "";
    if (options.config_fingerprint) record.config_fingerprint = options.config_fingerprint;
    if (options.submission_fingerprint) record.submission_fingerprint = options.submission_fingerprint;
    if (options.snapshot) record.last_rating = options.snapshot;
    record.history.push({ status, at: now, ...(record.reason ? { reason: record.reason } : {}),
      ...(options.snapshot ? { rating: options.snapshot } : {}) });
    registry.engines[name] = record;
    return record;
  });
}

// Create active records for current manifest engines without overwriting any
// status or history that already exists.
export function initRegistry(eventDir: string, names?: string[]): Registry {
  return updateRegistry(eventDir, registry => {
    let field = names;
    if (!field) {
      const manifestFile = join(eventDir, "manifest.json");
      if (!existsSync(manifestFile)) throw Error(`Missing manifest: ${manifestFile}`);
      field = JSON.parse(readFileSync(manifestFile, "utf8")).engines ?? [];
    }
    const now = Date.now() / 1000;
    for (const name of field) {
      if (registry.engines[name]) continue;
      const meta = submissionMeta(eventDir, name);
      registry.engines[name] = {
        status: "active", reason: "", updated_at: now,
        ...fingerprintsFor(eventDir, name),
        ...(meta ? {} : { config_fingerprint: undefined, submission_fingerprint: undefined }),
        last_rating: null, history: [],
      };
    }
    return registry;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, dir, ...rest] = process.argv.slice(2);
  if (!command || !dir || !["init", "show", "set"].includes(command)) {
    console.error("Usage: node ts/registry.ts init|show|set EVENT_DIR [NAME active|retired|rejected] [REASON]");
    process.exitCode = 2;
  } else if (command === "init") {
    const registry = initRegistry(dir);
    console.log(JSON.stringify({ file: registryPath(dir), engines: Object.keys(registry.engines).length }, null, 2));
  } else if (command === "set") {
    const [name, status, ...reason] = rest;
    if (!name || !["active", "retired", "rejected"].includes(status ?? "")) {
      console.error("set requires NAME and active|retired|rejected");
      process.exitCode = 2;
    } else {
      const record = setEngineStatus(dir, name, status as EngineStatus,
        { reason: reason.join(" ") || undefined, ...fingerprintsFor(dir, name) });
      console.log(JSON.stringify(record, null, 2));
    }
  } else {
    const registry = loadRegistry(dir);
    console.log(JSON.stringify({ file: registryPath(dir), engines: registry.engines }, null, 2));
  }
}
