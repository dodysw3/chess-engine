"""Sandboxed external engines: any language, run under bubblewrap.

An external engine is a process that speaks JSON-lines on stdin/stdout:

  -> {"type": "choose", "fen": "...", "turn": "white",
      "legal_moves": ["e4", ...], "ply": 12, "error": null}
  <- {"type": "move", "san": "e4"}
     or {"type": "move", "from": "e2", "to": "e4", "promotion": "q"}

Register engines in <repo>/external.json:

  {"engines": {
     "my_engine": {"cmd": ["python3", "engine.py"],
                   "dir": "engines/my_engine", "timeout": 1,
                   "sandbox": true}
  }}

`dir` is relative to the repo root and is bind-mounted read-write at
/engine (the only writable path); `cmd` runs with cwd=/engine. With
sandbox: true (default) the process runs under bwrap with: read-only /usr,
/bin, /lib, /lib64; private /tmp; no network; no other processes; no
capabilities; plus rlimits (CPU, address space, file size, procs).
"""
import json
import os
import resource
import select
import subprocess
import sys
from pathlib import Path

from .base import Engine, _REGISTRY

REPO = Path(__file__).resolve().parent.parent
MANIFEST = REPO / "external.json"

# hard caps for every sandboxed engine (per process)
RLIMIT_CPU_SEC = 120      # total CPU time
RLIMIT_AS_BYTES = 1 << 30  # 1 GiB address space
RLIMIT_FSIZE_BYTES = 1 << 20  # 1 MiB files


def _limits(as_bytes=RLIMIT_AS_BYTES, nproc=256):
    def set_limits():
        resource.setrlimit(resource.RLIMIT_CPU, (RLIMIT_CPU_SEC, RLIMIT_CPU_SEC))
        resource.setrlimit(resource.RLIMIT_AS, (as_bytes, as_bytes))
        resource.setrlimit(resource.RLIMIT_FSIZE,
                           (RLIMIT_FSIZE_BYTES, RLIMIT_FSIZE_BYTES))
        resource.setrlimit(resource.RLIMIT_NPROC, (nproc, nproc))
    return set_limits


def bwrap_argv(engine_dir, cmd):
    """Build the bwrap command line for one engine."""
    argv = ["bwrap",
            "--ro-bind", "/usr", "/usr",
            "--ro-bind", "/bin", "/bin",
            "--ro-bind", "/lib", "/lib"]
    if os.path.exists("/lib64"):
        argv += ["--ro-bind", "/lib64", "/lib64"]
    argv += ["--bind", str(engine_dir), "/engine",
             "--tmpfs", "/tmp",
             "--dev", "/dev",
             "--proc", "/proc",
             "--unshare-net",
             "--unshare-pid",
             "--die-with-parent",
             "--clearenv", "--setenv", "PATH", "/usr/bin:/bin",
             "--chdir", "/engine"]
    return argv + list(cmd)


class SandboxedEngine(Engine):
    """Drives one external engine process for the lifetime of a game."""

    _cmd = None
    _dir = None
    _timeout = 1.0
    _sandbox = True
    _as = RLIMIT_AS_BYTES
    _nproc = 256

    def __init__(self, **opts):  # accepts (and ignores) depth/seed/etc.
        self.proc = None

    # -- process management ------------------------------------------------
    def _spawn(self):
        cmd = list(self._cmd)
        if self._sandbox:
            argv = bwrap_argv(self._dir, cmd)
        else:
            argv = cmd
        self.proc = subprocess.Popen(
            argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            text=True, bufsize=1, cwd=None if self._sandbox else self._dir,
            preexec_fn=None if self._sandbox else _limits(self._as, self._nproc))

    def _alive(self):
        return self.proc is not None and self.proc.poll() is None

    def close(self):
        """Release the engine process when its game is over."""
        self._kill()

    def _kill(self):
        if self.proc is not None:
            if self.proc.poll() is None:
                self.proc.kill()
            self.proc.wait()  # reap: avoid zombie children
        self.proc = None

    # -- protocol ----------------------------------------------------------
    def choose(self, fen, turn, legal_moves, ply, error=None):
        if not self._alive():
            self._spawn()
        req = {"type": "choose", "fen": fen, "turn": turn,
               "legal_moves": legal_moves, "ply": ply, "error": error}
        self.proc.stdin.write(json.dumps(req) + "\n")
        self.proc.stdin.flush()
        deadline = self._timeout
        while True:
            r, _, _ = select.select([self.proc.stdout], [], [], deadline)
            if not r:
                self._kill()
                raise TimeoutError(f"{self.name}: no move within {deadline}s")
            line = self.proc.stdout.readline()
            if not line:  # engine died
                rc = self.proc.poll()
                self.proc = None
                raise RuntimeError(f"{self.name}: engine exited (rc={rc})")
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                print(f"[{self.name}] non-JSON on stdout: {line!r}",
                      file=sys.stderr)
                continue
            if msg.get("type") != "move":
                print(f"[{self.name}] unexpected: {msg!r}", file=sys.stderr)
                continue
            mv = {k: msg[k] for k in ("san", "from", "to", "promotion")
                  if k in msg}
            if not mv:
                raise RuntimeError(f"{self.name}: move message without move: {msg!r}")
            return mv


def load_external(path=MANIFEST):
    """Register every engine in external.json (idempotent)."""
    path = Path(path)
    if not path.exists():
        return
    cfg = json.loads(path.read_text())
    for name, spec in cfg.get("engines", {}).items():
        d = REPO / spec.get("dir", ".")
        cls = type(f"Ext_{name}", (SandboxedEngine,), {
            "name": name,
            "_cmd": list(spec["cmd"]),
            "_dir": d,
            "_timeout": float(spec.get("timeout", 1)),
            "_sandbox": bool(spec.get("sandbox", True)),
            "_as": int(spec.get("as_bytes", RLIMIT_AS_BYTES)),
            "_nproc": int(spec.get("nproc", 256)),
        })
        _REGISTRY[name] = cls
