import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

// flock operates on the inherited open file description. The lock remains
// held by Node until close/exit, including across crashes of a previous owner.
// Never unlink a lock file: all writers must contend on the same inode.
export function writerLock(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a", 0o600);
  const result = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "inherit", fd] });
  if (result.status !== 0) {
    closeSync(fd);
    throw result.error ?? new Error(`Cannot acquire ${path}; another writer may own this event`);
  }
  return () => closeSync(fd);
}
