"""Python protocol adapter for the Java search engine."""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

from engines.base import Engine, register
from chess.verifier import legal_moves as verifier_legal_moves, parse_fen, to_san


ENGINE_DIR = Path(__file__).resolve().parent


def _square(index: int) -> str:
    return chr(ord("a") + index % 8) + str(8 - index // 8)


def _uci(move: tuple[int, int, str | None, str | None]) -> str:
    frm, to, promotion, _flag = move
    return _square(frm) + _square(to) + (promotion or "")


@register("gpt-6-luna-max-java")
class Gpt6LunaMaxJava(Engine):
    """Persistent Java process; Python only adapts the repository's SAN API."""

    def __init__(self, seed=None, depth=64, time_ms=700):
        self.depth = max(1, int(depth))
        self.time_ms = max(20, min(850, int(time_ms)))
        command = [
            os.environ.get("JAVA", "java"),
            "-XX:+UseSerialGC",
            "-Xms16m",
            "-Xmx192m",
            "Engine.java",
            str(self.time_ms),
            str(self.depth),
        ]
        self.process = subprocess.Popen(
            command,
            cwd=ENGINE_DIR,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        # Java's source launcher compiles on first input; warm it before the
        # runner starts the per-move alarm.
        self.process.stdin.write("warm\t\n")
        self.process.stdin.flush()
        self.process.stdout.readline()

    def choose(self, fen, turn, legal_moves, ply):
        if not legal_moves:
            raise ValueError("no legal moves")
        parts = fen.split()
        board = parse_fen(fen)
        castling = parts[2] if len(parts) > 2 else "-"
        ep = parts[3] if len(parts) > 3 and parts[3] != "-" else None
        generated = verifier_legal_moves(board, turn, castling, ep)

        san_to_uci = {}
        for move in generated:
            san = to_san(board, turn, move, castling, ep, generated)
            if san in legal_moves:
                san_to_uci[san] = _uci(move)
        allowed = [san_to_uci[san] for san in legal_moves if san in san_to_uci]
        if not allowed:
            # The verifier is the authority; retry mapping SAN through its parser.
            from chess.verifier import verify_move
            for san in legal_moves:
                try:
                    _result, canonical = verify_move(board, turn, {"san": san}, castling, ep)
                except Exception:
                    continue
                if canonical in san_to_uci:
                    allowed.append(san_to_uci[canonical])
        if not allowed:
            return {"san": legal_moves[0]}

        request = fen + "\t" + ",".join(allowed) + "\n"
        try:
            self.process.stdin.write(request)
            self.process.stdin.flush()
            answer = self.process.stdout.readline().strip()
        except (BrokenPipeError, OSError, AttributeError):
            answer = ""
        if answer not in allowed:
            answer = allowed[0]
        for san, uci in san_to_uci.items():
            if uci == answer:
                return {"san": san}
        return {"san": legal_moves[0]}

    def close(self):
        process = getattr(self, "process", None)
        if process is not None and process.poll() is None:
            try:
                process.stdin.close()
                process.terminate()
                process.wait(timeout=0.2)
            except Exception:
                process.kill()

    def __del__(self):
        self.close()
