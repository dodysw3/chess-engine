"""Battle runner: two engines play N games, colors alternated.

Usage: python3 -m engines.battle --white random --black greedy --games 10
"""
import argparse
import inspect
import os
import signal

from .base import discover, get, load_engine_file, _REGISTRY
from chess.verifier import (START_FEN, IllegalMove, parse_fen, board_to_fen,
                            verify_move, status_of)

MAX_PLY = 400
MAX_MOVE_TIME = 1.0  # seconds; hard cap per choose() call, all engines


def _on_alarm(*_):
    raise TimeoutError("move time limit exceeded")


from chess.score import evaluate, win_probs


def _fallback_move(moves):
    """Used when an engine exceeds MAX_MOVE_TIME: first capture, else first."""
    for s in moves:
        if "x" in s:
            return {"san": s}
    return {"san": moves[0]}


def play_game(white, black, max_ply=MAX_PLY, show_score=False):
    board = parse_fen(START_FEN)
    turn, cas, ep = "white", "KQkq", None
    ply = 0
    hm = 0  # halfmove clock for the 50-move rule
    reps = {board_to_fen(board, turn, cas, ep): 1}
    sans = []
    while ply < max_ply:
        eng = white if turn == "white" else black
        moves = _san_list(board, turn, cas, ep)
        signal.signal(signal.SIGALRM, _on_alarm)
        signal.setitimer(signal.ITIMER_REAL, MAX_MOVE_TIME)
        try:
            mv = eng.choose(board_to_fen(board, turn, cas, ep), turn, moves, ply)
        except TimeoutError:
            mv = _fallback_move(moves)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
        try:
            (board, turn, cas, ep), san = verify_move(board, turn, mv, cas, ep)
        except IllegalMove as e:
            return "error", f"illegal move by {eng.name}: {e}", sans
        if show_score:
            cp = evaluate(board)
            pw, pb = win_probs(cp)
            print(f"  ply {ply:3d}  {san:<8s} W {pw * 100:5.1f}%  B {pb * 100:5.1f}%"
                  f"  ({cp:+d} cp)", flush=True)
        sans.append(san)
        ply += 1
        # 50-move rule: pawn moves and captures reset the halfmove clock
        hm = 0 if (san[0].islower() or "x" in san or "=" in san) else hm + 1
        st = status_of(board, turn, cas, ep, hm)
        reps[board_to_fen(board, turn, cas, ep)] = \
            reps.get(board_to_fen(board, turn, cas, ep), 0) + 1
        if st in ("active", "check") and reps[board_to_fen(board, turn, cas, ep)] >= 3:
            st = "draw"  # threefold repetition (FIDE 9.5)
        if st == "checkmate":
            return ("white" if turn == "black" else "black"), "checkmate", sans
        if st in ("stalemate", "draw"):
            return "draw", st, sans
    return "draw", "max_ply", sans


def _san_list(board, turn, cas, ep):
    from chess.verifier import to_san, legal_moves
    mv = legal_moves(board, turn, cas, ep)
    return [to_san(board, turn, m, cas, ep, mv) for m in mv]


def main():
    ap = argparse.ArgumentParser(description="Engine battle")
    ap.add_argument("--white", default="random")
    ap.add_argument("--black", default="greedy")
    ap.add_argument("--games", type=int, default=10)
    ap.add_argument("--seed", type=int, default=None)
    ap.add_argument("--depth", type=int, default=2, help="minimax depth")
    ap.add_argument("--white-dir", help="sealed dir for white engine (contains engine.py)")
    ap.add_argument("--black-dir", help="sealed dir for black engine (contains engine.py)")
    ap.add_argument("--record", nargs="?",
                    default=os.path.join(os.path.dirname(os.path.dirname(
                        os.path.abspath(__file__))), "records"),
                    help="where to write game records (file, or dir -> game<N>.pgn; "
                         "default: <repo>/records). Use --no-record to skip.")
    ap.add_argument("--no-record", action="store_true", help="don't log games")
    ap.add_argument("--score", action="store_true",
                    help="print per-move score (win probs + centipawns) for both sides")
    args = ap.parse_args()

    discover()
    for side in ("white", "black"):
        d = getattr(args, f"{side}_dir")
        if d:
            path = os.path.join(d, "engine.py")
            load_engine_file(path, f"sealed_{side}")
    score = {"white": 0, "black": 0, "draw": 0, "error": 0}
    def make(name, i):
        cls = _REGISTRY[name]
        opts = {}
        params = inspect.signature(cls.__init__).parameters
        if "depth" in params:
            opts["depth"] = args.depth
        if "seed" in params and args.seed is not None:
            opts["seed"] = args.seed + i
        return get(name, **opts)

    for i in range(args.games):
        white = make(args.white, i)
        black = make(args.black, i)
        if i % 2:
            white, black = black, white  # alternate colors
            wname, bname = args.black, args.white
        else:
            wname, bname = args.white, args.black
        result, reason, sans = play_game(white, black, show_score=args.score)
        score[result] += 1
        print(f"game {i + 1}: {wname} vs {bname} -> {result} ({reason})")
        if args.record and not args.no_record:
            path = args.record
            if os.path.isdir(path) or not os.path.splitext(path)[1]:
                path = os.path.join(path, f"game{i + 1}.pgn")
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
            res = {"white": "1-0", "black": "0-1", "draw": "1/2-1/2",
                   "error": "*"}[result]
            with open(path, "w") as f:
                f.write(f'[White "{wname}"]\n[Black "{bname}"]\n'
                        f'[Result "{res}"]\n[Termination "{reason}"]\n\n')
                for j in range(0, len(sans), 2):
                    num = j // 2 + 1
                    b = sans[j]
                    w = sans[j + 1] if j + 1 < len(sans) else None
                    f.write(f"{num}. {b}" + (f" {w}" if w else "") + "\n")
            print(f"  record: {path}")
    print(f"score: white {score['white']} / black {score['black']} / draw {score['draw']}")


if __name__ == "__main__":
    main()
