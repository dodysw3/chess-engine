"""Builds the cross-check fixture used by xcheck_test.go.

Usage: python3 xcheck_fixture.py /tmp/fixture.jsonl [games]
Then:  HGO_SAN_FIXTURE=/tmp/fixture.jsonl go test -run TestAgainstVerifier .

Each JSONL line: {"fen", "turn", "legal": [exact SAN strings the runner would send]}.
The lists come from verify.py's own to_san(), built the same way check_engine.py builds them.
"""
import json
import random
import sys

import os

# verify.py (a symlink to the repo verifier) lives next to this script.
VERIFY_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, VERIFY_DIR)
from verify import (START_FEN, _play_move, board_to_fen, legal_moves,  # noqa: E402
                    parse_fen, to_san)

OUT = sys.argv[1]
GAMES = int(sys.argv[2]) if len(sys.argv) > 2 else 200
MAX_PLY = 220

HAND_PICKED = [
    # castling both sides, promotions
    "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
    # en passant available
    "rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3",
    "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
    # mate in one, check suffixes
    "6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1",
    # disambiguation by file (rooks on one rank), by file (knights), by rank
    "4k3/8/8/8/R6R/8/8/4K3 w - - 0 1",
    "4k3/8/8/8/8/2N1N3/8/4K3 w - - 0 1",
    "4k3/8/8/3N4/8/8/N7/4K3 w - - 0 1",
    # promotions with capture and check
    "1n2k3/P6P/8/8/8/8/8/4K3 w - - 0 1",
    "4k2r/6P1/8/8/8/8/8/4K3 w - - 0 1",
    # in check: no castling allowed
    "r3k2r/8/8/8/4r3/8/8/R3K2R w KQkq - 0 1",
    # kiwipete, both sides to move
    "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
    "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R b KQkq - 0 1",
]


def fen_of(board, turn, castling, ep, halfmove, fullmove):
    # verify.board_to_fen writes "white"/"black"; real FEN needs "w"/"b".
    fields = board_to_fen(board, turn, castling, ep).split(" ")
    fields[1] = "w" if turn == "white" else "b"
    return " ".join(fields) + f" {halfmove} {fullmove}"


def emit(fh, board, turn, castling, ep, halfmove, fullmove):
    legal = legal_moves(board, turn, castling, ep)
    sans = [to_san(board, turn, mv, castling, ep, legal) for mv in legal]
    fh.write(json.dumps({
        "fen": fen_of(board, turn, castling, ep, halfmove, fullmove),
        "turn": turn,
        "legal": sans,
    }) + "\n")
    return legal


def main():
    count = 0
    with open(OUT, "w") as fh:
        for fen in HAND_PICKED:
            f = fen.split()
            board = parse_fen(f[0])
            turn = "white" if f[1] == "w" else "black"
            castling = "" if f[2] == "-" else f[2]
            ep = None if f[3] == "-" else f[3]
            emit(fh, board, turn, castling, ep, int(f[4]), int(f[5]))
            count += 1

        for g in range(GAMES):
            rng = random.Random(1000 + g)
            board = parse_fen(START_FEN)
            turn, castling, ep = "white", "KQkq", None
            halfmove, fullmove = 0, 1
            for _ply in range(MAX_PLY):
                legal = emit(fh, board, turn, castling, ep, halfmove, fullmove)
                count += 1
                if not legal:
                    break
                # Occasionally stop early so checkmates/stalemates are sampled too.
                mv = rng.choice(legal)
                was_capture = board[mv[1]] is not None or mv[3] == "ep"
                was_pawn = board[mv[0]] is not None and board[mv[0]].upper() == "P"
                (board, turn, castling, ep), _san = _play_move(board, turn, mv, castling, legal)
                halfmove = 0 if (was_capture or was_pawn) else halfmove + 1
                if turn == "white":
                    fullmove += 1
    print(f"wrote {count} positions to {OUT}")


if __name__ == "__main__":
    main()
