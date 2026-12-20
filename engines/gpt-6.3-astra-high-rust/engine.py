"""In-process Rust engine. Build lazily, outside the per-move time limit."""
import ctypes as ct
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import weakref

from engines.base import Engine, register


_HOME = Path(__file__).resolve().parent
_BUILD_LOCK = threading.Lock()
_LIB = None


def _library():
    global _LIB
    with _BUILD_LOCK:
        if _LIB is not None:
            return _LIB
        sources = ('lib.rs', 'board.rs', 'eval.rs', 'search.rs', 'kpk.rs')
        digest = hashlib.sha256()
        for name in sources:
            digest.update((_HOME / name).read_bytes())
        target = _HOME / ('astra-' + digest.hexdigest()[:20] + '.so')
        if not target.exists():
            # Publish atomically so concurrent battles never load a partial build.
            with tempfile.TemporaryDirectory(dir=_HOME) as tmp:
                out = Path(tmp) / 'astra.so'
                subprocess.run(['rustc', '--edition=2021', '--crate-type=cdylib',
                                '-O', '-C', 'target-cpu=native', 'lib.rs', '-o', out],
                               cwd=_HOME, check=True)
                os.replace(out, target)
        lib = ct.CDLL(str(target))
        lib.astra_new.argtypes = [ct.c_uint64]
        lib.astra_new.restype = ct.c_void_p
        lib.astra_free.argtypes = [ct.c_void_p]
        lib.astra_free.restype = None
        lib.astra_choose.argtypes = [ct.c_void_p, ct.c_char_p, ct.c_char_p, ct.c_size_t]
        lib.astra_choose.restype = ct.c_size_t
        _LIB = lib
        return lib


@register('gpt-6.3-astra-high-rust')
class Astra(Engine):
    def __init__(self, seed=None):
        self._lib = _library()
        self._state = self._lib.astra_new(seed or 0)
        self._lock = threading.Lock()
        weakref.finalize(self, self._lib.astra_free, self._state)

    def choose(self, fen, turn, legal_moves, ply):
        with self._lock:
            i = self._lib.astra_choose(self._state, fen.encode('ascii'),
                                       ' '.join(legal_moves).encode('ascii'), ply)
        return {'san': legal_moves[i]}
