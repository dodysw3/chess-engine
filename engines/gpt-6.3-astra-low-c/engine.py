"""Registry and SAN adapter for the native search engine."""
import ctypes as ct
from functools import lru_cache
from pathlib import Path
import subprocess
import tempfile

from chess import verifier
from engines.base import Engine, register


@lru_cache(maxsize=1)
def native():
    directory = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory(dir=directory) as build:
        library = Path(build) / 'astra.so'
        subprocess.run(['cc', '-std=c11', '-O3', '-march=native', '-fPIC',
                        '-shared', directory / 'engine.c', '-o', library], check=True)
        lib = ct.CDLL(str(library))
    lib.init.restype = None
    lib.init()
    lib.storage.restype = ct.c_size_t
    lib.choose_move.argtypes = [ct.c_void_p, ct.c_char_p] + [ct.c_int] * 4
    return lib


@register('gpt-6.3-astra-low-c')
class Astra(Engine):
    def __init__(self, seed=None):
        self.lib = native()
        self.context = ct.create_string_buffer(self.lib.storage())

    def choose(self, fen, turn, legal_moves, ply):
        board = verifier.parse_fen(fen)
        # The checker can leave the castling field empty instead of '-'.
        fields = fen.split()
        rights, ep = ('-', fields[2]) if len(fields) == 5 else fields[2:4]
        pieces = ' PNBRQK  pnbrqk'
        data = bytes(pieces.index(board[i ^ 56] or ' ') for i in range(64))
        flags = sum(1 << i for i, symbol in enumerate('KQkq') if symbol in rights)
        target = 0 if ep == '-' else verifier.sq_index(ep) ^ 56
        move = self.lib.choose_move(self.context, data, turn == 'black', flags, target, ply)
        squares = ((move & 63) ^ 56, ((move >> 6) & 63) ^ 56)
        options = verifier.legal_moves(board, turn, rights, ep)
        for candidate in options:
            if candidate[:2] != squares:
                continue
            if (candidate[2] or '').lower() != '  nbrq'[move >> 12].strip():
                continue
            san = verifier.to_san(board, turn, candidate, rights, ep, options)
            if san in legal_moves:
                return {'san': san}
        return {'san': legal_moves[0]}
