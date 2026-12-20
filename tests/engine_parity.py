import json, random, sys
sys.path.insert(0, ".")
from chess.verifier import (START_FEN, parse_fen, board_to_fen, legal_moves,
                            to_san, verify_move, status_of)
_s = 12345
def rnd():
    global _s
    _s = (_s * 1103515245 + 12345) & 0xFFFFFFFF
    return _s / 4294967296
N = int(sys.argv[1] if len(sys.argv) > 1 else 200)
out = []
for game in range(N):
    board = parse_fen(START_FEN)
    turn, cas, ep, hm = "white", "KQkq", None, 0
    for ply in range(120):
        mv = legal_moves(board, turn, cas, ep)
        if not mv:
            out.append(json.dumps({"fen": board_to_fen(board, turn, cas, ep), "legal": [],
                                   "status": status_of(board, turn, cas, ep, hm)}))
            break
        pick = mv[int(rnd() * len(mv))]
        san = to_san(board, turn, pick, cas, ep, mv)
        res = verify_move(board, turn, {"san": san}, cas, ep)
        out.append(json.dumps({"fen": board_to_fen(board, turn, cas, ep),
                               "legal": sorted(to_san(board, turn, m, cas, ep, mv) for m in mv),
                               "status": status_of(board, turn, cas, ep, hm), "san": san}))
        board, turn, cas, ep = res[0]
        hm = 0 if (san[0].islower() or "x" in san or "=" in san) else hm + 1
print("\n".join(out))
