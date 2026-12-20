"""Python protocol adapter for the native C search engine."""
from __future__ import annotations

import os
import select
import subprocess
import tempfile
from pathlib import Path

from engines.base import Engine, register

try:
    from chess.verifier import legal_moves as generate_legal_moves, parse_fen, to_san
except ImportError:  # The confined engine workspace exposes the same module here.
    from verify import legal_moves as generate_legal_moves, parse_fen, to_san


_SOURCE = Path(__file__).with_name("engine.c")


def _compile_engine() -> Path | None:
    try:
        stamp = _SOURCE.stat().st_mtime_ns
    except OSError:
        return None
    binary = Path(tempfile.gettempdir()) / f"gpt-6-luna-max-c-{os.getuid()}-{stamp}"
    if binary.is_file() and os.access(binary, os.X_OK):
        return binary
    temporary = binary.with_name(f"{binary.name}.{os.getpid()}.tmp")
    try:
        result = subprocess.run(
            ["cc", "-O3", "-std=c11", "-DNDEBUG", str(_SOURCE), "-o", str(temporary)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=30,
            check=False,
        )
        if result.returncode != 0:
            temporary.unlink(missing_ok=True)
            return None
        os.replace(temporary, binary)
        return binary
    except (OSError, subprocess.SubprocessError):
        temporary.unlink(missing_ok=True)
        return None


@register("gpt-6-luna-max-c")
class Gpt6LunaMaxC(Engine):
    """Iterative-deepening C engine, verified against the supplied legal list."""

    def __init__(self, seed=None, depth=20):
        self.depth = max(1, min(int(depth), 32))
        self._proc = None
        binary = _compile_engine()
        if binary is not None:
            try:
                self._proc = subprocess.Popen(
                    [str(binary)],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                    bufsize=1,
                )
            except OSError:
                self._proc = None

    def _restart(self):
        proc = self._proc
        if proc is not None:
            try:
                proc.kill()
                proc.wait(timeout=0.2)
            except (OSError, subprocess.SubprocessError):
                pass
        self._proc = None

    @staticmethod
    def _coord(square: int) -> str:
        return chr(ord("a") + square % 8) + str(8 - square // 8)

    def choose(self, fen, turn, legal_moves, ply):
        if not legal_moves:
            return {"san": ""}
        proc = self._proc
        if proc is None or proc.poll() is not None or proc.stdin is None or proc.stdout is None:
            return {"san": legal_moves[0]}

        try:
            # A few offline callers omit the empty castling field, yielding 5 tokens.
            fields = fen.split()
            if len(fields) == 5:
                fields = [fields[0], fields[1], "-", fields[2], fields[3], fields[4]]
                fen = " ".join(fields)
            # Keep headroom for Python/protocol overhead below the runner's 1 s alarm.
            proc.stdin.write(f"{fen}\t{self.depth}\t730\n")
            proc.stdin.flush()
            ready, _, _ = select.select([proc.stdout], [], [], 0.88)
            if not ready:
                self._restart()
                return {"san": legal_moves[0]}
            uci = proc.stdout.readline().strip().lower()
            if len(uci) not in (4, 5):
                return {"san": legal_moves[0]}
            frm = (8 - int(uci[1])) * 8 + ord(uci[0]) - ord("a")
            to = (8 - int(uci[3])) * 8 + ord(uci[2]) - ord("a")
            if not (0 <= frm < 64 and 0 <= to < 64):
                return {"san": legal_moves[0]}
            promotion = uci[4] if len(uci) == 5 else None
            if promotion not in (None, "q", "r", "b", "n"):
                return {"san": legal_moves[0]}

            board = parse_fen(fen)
            fields = fen.split()
            castling = fields[2] if len(fields) > 2 and fields[2] != "-" else ""
            ep = fields[3] if len(fields) > 3 and fields[3] != "-" else None
            legal = generate_legal_moves(board, turn, castling, ep)
            candidate = next(
                (move for move in legal if move[0] == frm and move[1] == to and move[2] == promotion),
                None,
            )
            if candidate is None:
                return {"san": legal_moves[0]}
            san = to_san(board, turn, candidate, castling, ep, legal)
            if san not in legal_moves:
                return {"san": legal_moves[0]}
            return {"san": san}
        except (BrokenPipeError, OSError, ValueError, IndexError, select.error):
            self._restart()
            return {"san": legal_moves[0]}

    def __del__(self):
        self._restart()
