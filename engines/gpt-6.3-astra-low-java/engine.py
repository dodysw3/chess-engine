"""Registry adapter for the persistent Astra JVM."""
from pathlib import Path
import select
import subprocess
import tempfile
import threading
import weakref

from engines.base import Engine, register
from chess import verifier as rules

ROOT = Path(__file__).resolve().parent
_build = None
_lock = threading.Lock()


def classes():
    global _build
    with _lock:
        if _build is None:
            target = tempfile.TemporaryDirectory(dir=ROOT)
            subprocess.run(['javac', '-d', target.name, ROOT / 'Astra.java'], check=True)
            _build = target
    return _build.name


def stop(proc):
    if proc.poll() is None:
        proc.kill()
    proc.wait()
    proc.stdin.close()
    proc.stdout.close()


@register('gpt-6.3-astra-low-java')
class Astra(Engine):
    def __init__(self, seed=None, nodes=80000):
        self.nodes = int(nodes)
        self.proc = subprocess.Popen(
            ['java', '-Xmx64m', '-XX:+UseSerialGC', '-XX:ActiveProcessorCount=2',
             '-cp', classes(), 'Astra'], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            text=True, bufsize=1)
        self.close = weakref.finalize(self, stop, self.proc)
        if self.proc.stdout.readline().strip() != 'ready':
            raise RuntimeError('Astra JVM failed to start')

    def choose(self, fen, turn, legal_moves, ply):
        board, _, rights, ep = fen.split(' ')[:4]
        rights = rights or '-'
        if self.proc.poll() is not None:
            self.__init__(nodes=self.nodes)
        print(board, turn[0], rights, ep, self.nodes, file=self.proc.stdin, flush=True)
        if not select.select([self.proc.stdout], [], [], .82)[0]:
            self.close()
            return {'san': legal_moves[0]}
        uci = self.proc.stdout.readline().strip()
        position = rules.parse_fen(fen)
        moves = rules.legal_moves(position, turn, rights, ep)
        for move in moves:
            a, b, promo, _ = move
            if rules.sq_name(a) + rules.sq_name(b) + (promo or '').lower() == uci:
                san = rules.to_san(position, turn, move, rights, ep, moves)
                if san in legal_moves:
                    return {'san': san}
        return {'san': legal_moves[0]}
