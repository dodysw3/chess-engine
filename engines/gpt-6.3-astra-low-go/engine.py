"""Registry and SAN bridge; one Go search process per game."""
import os
from pathlib import Path
import subprocess
import tempfile
import weakref

from chess import verifier
from engines.base import Engine, register


ROOT = Path(__file__).resolve().parent


def executable():
    binary = ROOT / '.astra'
    if not binary.exists() or binary.stat().st_mtime < (ROOT / 'main.go').stat().st_mtime:
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            target = Path(tmp) / 'astra'
            subprocess.run(['go', 'build', '-o', target, 'main.go'], cwd=ROOT, check=True)
            os.replace(target, binary)
    return binary


def shutdown(proc):
    proc.stdin.close()
    proc.terminate()
    proc.wait()
    proc.stdout.close()


@register('gpt-6.3-astra-low-go')
class Astra(Engine):
    def __init__(self, seed=None):
        self.proc = subprocess.Popen([executable()], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, text=True, bufsize=1)
        self.close = weakref.finalize(self, shutdown, self.proc)

    def choose(self, fen, turn, legal_moves, ply):
        # The checker can serialize exhausted castling rights as an empty field.
        fields = fen.split(' ')
        fields[2] = fields[2] or '-'
        self.proc.stdin.write(' '.join(fields) + '\n')
        uci = self.proc.stdout.readline().strip()
        if not uci:
            raise RuntimeError('Astra worker exited')
        board = verifier.parse_fen(fen)
        rights, ep = fields[2:4]
        ep = None if ep == '-' else ep
        moves = verifier.legal_moves(board, turn, rights, ep)
        for mv in moves:
            f, t, promo, _ = mv
            if verifier.sq_name(f) + verifier.sq_name(t) + (promo or '').lower() == uci:
                san = verifier.to_san(board, turn, mv, rights, ep, moves)
                if san in legal_moves:
                    return {'san': san}
        return {'san': legal_moves[0]}
