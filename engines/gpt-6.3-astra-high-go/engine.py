"""Registry adapter. All chess logic lives in the persistent Go process."""

import json
from pathlib import Path
import subprocess
import tempfile
import weakref

from engines.base import Engine, register


_DIR = Path(__file__).resolve().parent


def _executable():
    binary = _DIR / ".astra"
    sources = [*_DIR.glob("*.go"), _DIR / "go.mod"]
    if not binary.exists() or any(
        src.stat().st_mtime_ns > binary.stat().st_mtime_ns for src in sources
    ):
        # Build before choose's timer starts. Concurrent games may initialize
        # together, so publish only a fully linked executable, atomically.
        with tempfile.TemporaryDirectory(dir=_DIR) as temp:
            target = Path(temp) / "astra"
            subprocess.run(
                ["go", "build", "-buildvcs=false", "-o", target, "."],
                cwd=_DIR, check=True,
            )
            target.replace(binary)
    return binary


def _close(process):
    process.stdin.close()
    try:
        process.wait(timeout=0.3)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
    process.stdout.close()


@register("gpt-6.3-astra-high-go")
class AstraGo(Engine):
    def __init__(self, seed=None):
        self._process = subprocess.Popen(
            [_executable()], cwd=_DIR, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, text=True, bufsize=1,
        )
        weakref.finalize(self, _close, self._process)

    def choose(self, fen, turn, legal_moves, ply):
        request = dict(type="choose", fen=fen, turn=turn, legal_moves=legal_moves, ply=ply)
        self._process.stdin.write(json.dumps(request) + "\n")
        reply = json.loads(self._process.stdout.readline())
        if reply["type"] != "move" or reply["san"] not in legal_moves:
            raise ValueError("invalid result from Go search")
        return {"san": reply["san"]}
