import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

// flock operates on the inherited open file description. The lock remains
// held by Node until close/exit, including across crashes of a previous owner.
// Never unlink a lock file: all writers must contend on the same inode.
// waitSeconds > 0 waits for the current holder (used by qualification, which may
// overlap with a build that started before the queue existed).
export function writerLock(path: string, waitSeconds = 0) {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a", 0o600);
  let result = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "inherit", fd] });
  if (result.status !== 0 && waitSeconds > 0) {
    process.stderr.write(`waiting up to ${waitSeconds}s for ${path}\n`);
    result = spawnSync("flock", ["-w", String(waitSeconds), "3"], { stdio: ["ignore", "ignore", "inherit", fd] });
  }
  if (result.status !== 0) {
    closeSync(fd);
    throw result.error ?? new Error(`Cannot acquire ${path}; another writer may own this event`);
  }
  return () => closeSync(fd);
}
