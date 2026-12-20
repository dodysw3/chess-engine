"""Registry and SAN adapter for the native Astra search."""
import ctypes as ct
from functools import lru_cache
from pathlib import Path
import subprocess
import tempfile
import weakref

from chess import verifier
from engines.base import Engine, register


@lru_cache(maxsize=1)
def _native():
    directory = Path(__file__).resolve().parent
    source = directory / 'engine.cpp'
    library = directory / 'engine.so'
    if not library.exists() or library.stat().st_mtime_ns < source.stat().st_mtime_ns:
        with tempfile.TemporaryDirectory(dir=directory) as tmp:
            output = Path(tmp) / library.name
            subprocess.run(['g++', '-O3', '-march=native', '-std=c++17', '-fPIC',
                            '-shared', str(source), '-o', str(output)], check=True)
            output.replace(library)
    lib = ct.CDLL(str(library))
    lib.create.restype = ct.c_void_p
    lib.release.argtypes = [ct.c_void_p]
    lib.release.restype = None
    lib.choose.argtypes = [ct.c_void_p, ct.c_char_p]
    lib.choose.restype = ct.c_int
    return lib


@register('gpt-6.3-astra-low-cpp')
class Astra(Engine):
    def __init__(self, seed=None):
        self.lib = _native()
        self.state = self.lib.create()
        weakref.finalize(self, self.lib.release, self.state)

    def choose(self, fen, turn, legal_moves, ply):
        for san in legal_moves:
            if san.endswith('#'):
                return {'san': san}
        # The checker emits an empty field when all castling rights expire.
        fields = fen.split()
        if len(fields) in (3, 5):
            fields.insert(2, '-')
        rights, ep = fields[2:4]
        code = self.lib.choose(self.state, ' '.join(fields[:4]).encode('ascii'))
        origin = (code & 63) ^ 56
        target = ((code >> 6) & 63) ^ 56
        promotion = '  nbrq'[code >> 12].strip()
        board = verifier.parse_fen(fen)
        moves = verifier.legal_moves(board, turn, rights, ep)
        for move in moves:
            if move[:2] == (origin, target) and (move[2] or '').lower() == promotion:
                san = verifier.to_san(board, turn, move, rights, ep, moves)
                if san in legal_moves:
                    return {'san': san}
        return {'san': legal_moves[0]}
