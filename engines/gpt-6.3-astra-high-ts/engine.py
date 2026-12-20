"""Discovery adapter. All chess and move selection live in engine.ts."""

import json
from pathlib import Path
import select
import subprocess

from engines.base import Engine, register


@register("gpt-6.3-astra-high-ts")
class Astra(Engine):
    def __init__(self, seed=None, nodes=34000):
        self.worker = None
        self.nodes = nodes

    def close(self):
        worker, self.worker = self.worker, None
        if worker is not None:
            worker.kill()
            worker.wait()
            worker.stdin.close()
            worker.stdout.close()

    def __del__(self):
        self.close()

    def choose(self, fen, turn, legal_moves, ply):
        if self.worker is None:
            self.worker = subprocess.Popen(
                ["node", str(Path(__file__).with_name("engine.ts")), f"--nodes={self.nodes}"],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            )
        worker = self.worker
        try:
            request = dict(type="choose", fen=fen, turn=turn, legal_moves=legal_moves, ply=ply)
            worker.stdin.write(json.dumps(request) + "\n")
            worker.stdin.flush()
            if select.select([worker.stdout], [], [], 0.82)[0]:
                response = json.loads(worker.stdout.readline())
                if response.get("san") in legal_moves:
                    return {"san": response["san"]}
        except (BrokenPipeError, json.JSONDecodeError):
            pass
        self.close()
        return {"san": legal_moves[0]}
