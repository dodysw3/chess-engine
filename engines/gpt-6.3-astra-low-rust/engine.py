"""Registration and SAN adapter for the native Astra search."""
import ctypes
from pathlib import Path
import os
import subprocess
import tempfile

from chess.verifier import legal_moves as generate, parse_fen, to_san
from engines.base import Engine, register


def _load():
    directory = Path(__file__).resolve().parent
    src = directory / 'astra.rs'
    lib = directory / 'astra.so'
    if not lib.exists() or lib.stat().st_mtime_ns < src.stat().st_mtime_ns:
        with tempfile.TemporaryDirectory(dir=directory) as tmp:
            out = Path(tmp) / lib.name
            subprocess.run(['rustc', '--edition=2021', '--crate-type=cdylib', '-O',
                            '-Ctarget-cpu=native', src, '-o', out], check=True)
            os.replace(out, lib)
    search = ctypes.CDLL(str(lib)).choose
    search.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p]
    search.restype = ctypes.c_uint32
    return search


@register('gpt-6.3-astra-low-rust')
class Astra(Engine):
    def __init__(self, seed=None):
        self.search = _load()
        self.history = b''

    def choose(self, fen, turn, legal_moves, ply):
        if ply < 2:
            self.history = b''
        board = parse_fen(fen)
        # The verifier may emit an empty castling field after both kings move.
        fields = fen.split(' ')
        rights = fields[2] if len(fields) > 2 and fields[2] else '-'
        ep = fields[3] if len(fields) > 3 and fields[3] != '-' else None
        position = f'{fields[0]} {rights} {ep or "-"}'.encode()
        code = self.search(position, turn == 'black', self.history)
        self.history += position + b'\n'
        moves = generate(board, turn, rights, ep)
        for move in moves:
            f, t, p, _ = move
            if (f ^ 56, t ^ 56, p or '-') == (code & 63, code >> 6 & 63, '-nbrq'[code >> 12]):
                san = to_san(board, turn, move, rights, ep, moves)
                for candidate in legal_moves:
                    if candidate.rstrip('+#') == san.rstrip('+#'):
                        return {'san': candidate}
        return {'san': legal_moves[0]}
