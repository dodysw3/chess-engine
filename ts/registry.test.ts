import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  configFingerprint, engineStatus, fingerprintsFor, initRegistry, loadRegistry,
  registryPath, retiredConflict, setEngineStatus, submissionFingerprint,
} from "./registry.ts";
import { writerLock } from "./lock.ts";

test("configuration fingerprints are stable across JavaScript and Python", () => {
  const meta = { model: "m", vendor: null, thinking: "high", language: "Python", prompt_sha256: "p" };
  assert.equal(configFingerprint(meta), "011a84fe0ba6c1d7fef947c1ae5c0b559e82709701555d8797c7d52fcbfa0876");
  assert.match(configFingerprint({ model: "m", vendor: null, thinking: "high", language: "Python" }) ?? "", /^[0-9a-f]{64}$/);
  assert.equal(configFingerprint({}), undefined);
  assert.notEqual(configFingerprint({ ...meta, prompt_sha256: "changed" }), configFingerprint(meta));
  assert.notEqual(configFingerprint({ ...meta, vendor: "other" }), configFingerprint(meta));
});

test("registry status changes are atomic, preserve history and keep last ratings", () => {
  const dir = mkdtempSync(join(tmpdir(), "registry-"));
  try {
    assert.equal(engineStatus(loadRegistry(dir), "engine-a"), "active");
    const record = setEngineStatus(dir, "engine-a", "retired", {
      reason: "weak benchmark", snapshot: { rating: 1425, rd: 245, games: 10 },
      config_fingerprint: "cfg", submission_fingerprint: "sub",
    });
    assert.equal(record.status, "retired");
    assert.equal(record.reason, "weak benchmark");
    assert.equal(record.last_rating?.rating, 1425);
    assert.equal(record.history.length, 1);
    assert.equal(existsSync(registryPath(dir)), true);
    assert.equal(existsSync(join(dir, "registry.lock")), true);
    writerLock(join(dir, "registry.lock"), 0)();
    const loaded = loadRegistry(dir);
    assert.equal(engineStatus(loaded, "engine-a"), "retired");
    const reactivated = setEngineStatus(dir, "engine-a", "active");
    assert.equal(reactivated.status, "active");
    assert.equal(reactivated.reason, "");
    assert.equal(reactivated.last_rating?.rating, 1425);
    assert.deepEqual(reactivated.history.map(h => h.status), ["retired", "active"]);
    assert.equal(JSON.parse(readFileSync(registryPath(dir), "utf8")).version, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("retired configuration collisions ignore names and allow changed prompts", () => {
  const dir = mkdtempSync(join(tmpdir(), "registry-"));
  try {
    mkdirSync(join(dir, "submissions"));
    const meta = { model: "m", vendor: null, thinking: "high", language: "Python", prompt_sha256: "p",
      sha256: { engine: "abc" } };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ engines: ["old-py"] }));
    writeFileSync(join(dir, "submissions", "old-py.json"), JSON.stringify(meta));
    const registry = initRegistry(dir);
    assert.equal(registry.engines["old-py"].status, "active");
    assert.equal(registry.engines["old-py"].config_fingerprint, configFingerprint(meta));
    assert.equal(registry.engines["old-py"].submission_fingerprint, submissionFingerprint(meta));
    const fp = fingerprintsFor(dir, "old-py").config_fingerprint!;
    assert.equal(retiredConflict(registry, fp), undefined);
    const retired = setEngineStatus(dir, "old-py", "retired", { reason: "old build", ...fingerprintsFor(dir, "old-py") });
    assert.equal(retired.status, "retired");
    const loaded = loadRegistry(dir);
    assert.equal(retiredConflict(loaded, fp, "old-py"), undefined);
    assert.equal(retiredConflict(loaded, fp, "new-name-py"), "old-py");
    assert.equal(retiredConflict(loaded, configFingerprint({ ...meta, prompt_sha256: "new" }), "new-name-py"), undefined);
    setEngineStatus(dir, "old-py", "rejected", { config_fingerprint: fp });
    assert.equal(retiredConflict(loadRegistry(dir), fp, "new-name-py"), "old-py");
    setEngineStatus(dir, "old-py", "active", { config_fingerprint: fp });
    assert.equal(retiredConflict(loadRegistry(dir), fp, "new-name-py"), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("initRegistry adds missing engines without overwriting status or history", () => {
  const dir = mkdtempSync(join(tmpdir(), "registry-"));
  try {
    setEngineStatus(dir, "a", "retired", { reason: "keep me" });
    initRegistry(dir, ["a", "b"]);
    const registry = loadRegistry(dir);
    assert.equal(registry.engines.a.status, "retired");
    assert.equal(registry.engines.a.reason, "keep me");
    assert.equal(registry.engines.a.history.length, 1);
    assert.equal(registry.engines.b.status, "active");
    assert.equal(registry.engines.b.history.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
