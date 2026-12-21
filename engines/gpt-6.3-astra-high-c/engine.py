"""Repository adapter. All chess logic and search state live in C."""
import ctypes as ct
import functools
import os
from pathlib import Path
import subprocess
import tempfile
import weakref

from engines.base import Engine, register


@functools.lru_cache(maxsize=1)
def _load():
    root = Path(__file__).resolve().parent
    lib = root / '_astra.so'
    sources = ('astra.c', 'board.h', 'eval.h', 'book.h', 'kpk.h')
    if not lib.exists() or any((root / src).stat().st_mtime_ns > lib.stat().st_mtime_ns
                               for src in sources):
        # Multiple games may start simultaneously. Publish only complete builds.
        with tempfile.TemporaryDirectory(dir=root) as out:
            target = Path(out) / lib.name
            subprocess.run(['cc', '-std=c11', '-O3', '-march=native', '-fPIC',
                            '-shared', '-pthread', 'astra.c', '-lm', '-o', target], cwd=root, check=True)
            os.replace(target, lib)
    api = ct.CDLL(str(lib))
    api.astra_new.argtypes = []
    api.astra_new.restype = ct.c_void_p
    api.astra_free.argtypes = [ct.c_void_p]
    api.astra_free.restype = None
    api.astra_choose.argtypes = [ct.c_void_p, ct.c_char_p, ct.c_int, ct.c_char_p]
    api.astra_choose.restype = ct.c_int
    return api


@register('gpt-6.3-astra-high-c')
class Astra(Engine):
    def __init__(self, seed=None):
        self.api = _load()
        self.state = self.api.astra_new()
        if not self.state:
            raise MemoryError('Astra search state')
        weakref.finalize(self, self.api.astra_free, self.state)

    def choose(self, fen, turn, legal_moves, ply):
        moves = ' '.join(legal_moves).encode('ascii')
        idx = self.api.astra_choose(self.state, fen.encode('ascii'), ply, moves)
        return {'san': legal_moves[idx]}
