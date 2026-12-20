"""Python protocol adapter; the chess search lives in the TypeScript engine."""
import json
import os
import subprocess
from engines.base import Engine, register


@register("gpt-6-luna-max-ts")
class Gpt6LunaMaxTs(Engine):
    def __init__(self, seed=None, depth=None):
        self._engine_dir = os.path.dirname(os.path.abspath(__file__))
        self._start_process()

    def _start_process(self):
        self._process = subprocess.Popen(
            ["node", "engine.ts"],
            cwd=self._engine_dir,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )

    def choose(self, fen, turn, legal_moves, ply):
        fallback = legal_moves[0]
        try:
            if self._process.poll() is not None:
                self._start_process()
            request = {
                "fen": fen,
                "turn": turn,
                "legal_moves": legal_moves,
                "ply": ply,
            }
            self._process.stdin.write(json.dumps(request, separators=(",", ":")) + "\n")
            self._process.stdin.flush()
            response = json.loads(self._process.stdout.readline())
            san = response.get("san")
            return {"san": san if san in legal_moves else fallback}
        except Exception:
            return {"san": fallback}

    def __del__(self):
        process = getattr(self, "_process", None)
        if process is not None and process.poll() is None:
            process.terminate()
