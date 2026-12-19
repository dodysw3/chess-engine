"""Registration and persistent Node transport for Astra (Node 22.18+)."""
import json
from pathlib import Path
import select
import subprocess

from engines.base import Engine, register


@register('gpt-6.3-astra-low-ts')
class Astra(Engine):
    def __init__(self, seed=None):
        self.worker = None

    def close(self):
        p = self.worker
        if p is not None:
            self.worker = None
            p.kill()
            p.wait()
            p.stdin.close()
            p.stdout.close()

    __del__ = close

    def choose(self, fen, turn, legal_moves, ply):
        if self.worker is None or self.worker.poll() is not None:
            self.close()
            self.worker = subprocess.Popen(
                ['node', str(Path(__file__).with_name('astra.ts'))],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        p = self.worker
        request = dict(type='choose', fen=fen, turn=turn, legal_moves=legal_moves, ply=ply)
        try:
            p.stdin.write(json.dumps(request) + '\n')
            p.stdin.flush()
            if select.select([p.stdout], [], [], .8)[0]:
                san = json.loads(p.stdout.readline())['san']
                if san in legal_moves:
                    return {'san': san}
        except (OSError, ValueError, KeyError):
            pass
        self.close()
        return {'san': legal_moves[0]}
