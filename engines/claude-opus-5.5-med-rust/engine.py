"""Python shim for claude-opus-5.5-med-rust.

The real engine is the Rust binary ./engine (source in src/main.rs), registered
in <repo>/external.json and driven by engines/sandboxed.py in battles and on
the server (that registration overrides this one). This shim exists so
`check_engine.py` can exercise the binary directly: it spawns ./engine with a
fixed node budget, so moves are fast and fully deterministic.

Env overrides: CLAUDE_MED_NODES (default 20000), CLAUDE_MED_BUDGET_MS (if set,
search by time instead of nodes; not deterministic).
"""
import json
import os
import subprocess

from engines.base import Engine, register

HERE = os.path.dirname(os.path.abspath(__file__))
BINARY = os.path.join(HERE, "engine")


@register("claude-opus-5.5-med-rust")
class ClaudeOpusMedRust(Engine):
    def __init__(self, seed=None):
        self.seed = seed
        self.proc = None

    def _spawn(self):
        budget = os.environ.get("CLAUDE_MED_BUDGET_MS")
        if budget:
            args = ["--budget-ms", budget]
        else:
            args = ["--nodes", os.environ.get("CLAUDE_MED_NODES", "20000")]
        self.proc = subprocess.Popen(
            [BINARY] + args, cwd=HERE, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, text=True, bufsize=1)

    def choose(self, fen, turn, legal_moves, ply, error=None):
        if self.proc is None or self.proc.poll() is not None:
            self._spawn()
        req = {"type": "choose", "fen": fen, "turn": turn,
               "legal_moves": list(legal_moves), "ply": ply, "error": error}
        self.proc.stdin.write(json.dumps(req) + "\n")
        self.proc.stdin.flush()
        while True:
            line = self.proc.stdout.readline()
            if not line:
                self.proc = None
                return {"san": legal_moves[0]}
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if msg.get("type") == "move":
                return {k: msg[k] for k in ("san", "from", "to", "promotion")
                        if k in msg}

    def close(self):
        if self.proc is not None:
            if self.proc.poll() is None:
                self.proc.kill()
            self.proc.wait()
            self.proc = None

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass
