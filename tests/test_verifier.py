"""Chess verifier test suite. Run: python3 tests/test_verifier.py"""
import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent.parent))
from chess.verifier import *

b = parse_fen(START_FEN)
assert verify_move(b, "white", {"san": "e4"})[1] == "e4"
assert verify_move(b, "white", {"from": "e2", "to": "e4"})[1] == "e4"

for mv in [{"san": "e5"}, {"from": "a1", "to": "a4"}, {"san": "Qh5"}, {"from": "e2", "to": "e5"}]:
    try:
        verify_move(b, "white", mv); raise AssertionError(mv)
    except IllegalMove as e:
        assert e.code == "illegal_move", (mv, e.code)

# fool's mate
board, turn, cas, ep = b, "white", "KQkq", None
for mv in [{"san":"f3"},{"san":"e5"},{"san":"g4"},{"san":"Qh4#"}]:
    (board, turn, cas, ep), san = verify_move(board, turn, mv, cas, ep)
assert status_of(board, turn, cas, ep) == "checkmate"

# castling
b2 = parse_fen("r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1")
assert verify_move(b2, "white", {"san": "O-O"})[1] == "O-O"
assert verify_move(b2, "white", {"san": "O-O-O"})[1] == "O-O-O"

# en passant
b3 = parse_fen("rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3")
assert verify_move(b3, "white", {"san": "exf6"}, "KQkq", "f6")[1] == "exf6"

# promotion incl. underpromotion
b4 = parse_fen("8/P6k/8/8/8/8/8/4K3 w - - 0 1")
assert verify_move(b4, "white", {"from": "a7", "to": "a8", "promotion": "n"})[1] == "a8=N"
assert verify_move(b4, "white", {"san": "a8=Q"})[1] == "a8=Q"

# SAN disambiguation
b5 = parse_fen("4k3/8/8/8/8/8/8/N3N2K w - - 0 1")
assert verify_move(b5, "white", {"san": "Nec2"})[1] == "Nec2"
assert verify_move(b5, "white", {"san": "Nac2"})[1] == "Nac2"

# pinned rook: sideways illegal, along file legal
b6 = parse_fen("4r2k/8/8/8/8/8/4R3/4K3 w - - 0 1")
try:
    verify_move(b6, "white", {"from": "e2", "to": "d2"}); raise AssertionError("pin")
except IllegalMove: pass
assert verify_move(b6, "white", {"from": "e2", "to": "e5"})[1] == "Re5"

# scholar's mate
board, turn, cas, ep = b, "white", "KQkq", None
for mv in [{"san":"e4"},{"san":"e5"},{"san":"Bc4"},{"san":"Nc6"},{"san":"Qh5"},{"san":"Nf6"},{"san":"Qxf7#"}]:
    (board, turn, cas, ep), san = verify_move(board, turn, mv, cas, ep)
assert san == "Qxf7#" and status_of(board, turn, cas, ep) == "checkmate"

# stalemate
assert status_of(parse_fen("7k/5Q2/6K1/8/8/8/8/8 b - - 0 1"), "black") == "stalemate"


class SpecialMoves(unittest.TestCase):
    def play(self, moves):
        state = parse_fen(START_FEN), "white", "KQkq", None
        for san in moves.split():
            board, turn, rights, ep = state
            state, _ = verify_move(board, turn, {"san": san}, rights, ep)
        return state

    def test_en_passant_both_colors(self):
        for moves, origin, captured, dest, pawn in [
            ("e4 a6 e5 d5 exd6", "e5", "d5", "d6", "P"),
            ("a3 e5 a4 e4 d4 exd3", "e4", "d4", "d3", "p"),
        ]:
            with self.subTest(moves=moves):
                board, _, _, ep = self.play(moves)
                self.assertIsNone(board[sq_index(origin)])
                self.assertIsNone(board[sq_index(captured)])
                self.assertEqual(board[sq_index(dest)], pawn)
                self.assertEqual(sum(p is not None for p in board), 31)
                self.assertIsNone(ep)

    def test_en_passant_only_check_escape(self):
        board = parse_fen("8/8/3ppp2/3pkp2/4pp2/2K5/3P4/8")
        state, san = verify_move(board, "white", {"san": "d4"}, "")
        self.assertEqual(san, "d4+")  # Not mate: Black can play exd3.
        self.assertEqual([m[3] for m in legal_moves(*state)], ["ep"])

    def test_en_passant_exposing_king_is_illegal(self):
        board = parse_fen("k7/8/8/r4pPK/8/8/8/8")
        with self.assertRaises(IllegalMove):
            verify_move(board, "white", {"san": "gxf6"}, "", "f6")

    def test_castling_through_check(self):
        for fen, turn, san in [
            ("k4r2/8/8/8/8/8/8/4K2R", "white", "O-O"),
            ("3r3k/8/8/8/8/8/8/R3K3", "white", "O-O-O"),
            ("4k2r/8/8/8/8/8/8/K4R2", "black", "O-O"),
            ("r3k3/8/8/8/8/8/8/3R3K", "black", "O-O-O"),
        ]:
            with self.subTest(turn=turn, san=san):
                with self.assertRaises(IllegalMove) as exc:
                    verify_move(parse_fen(fen), turn, {"san": san})
                self.assertEqual(exc.exception.code, "illegal_move")

    def test_castling_requires_rook_and_clear_path(self):
        for fen in (START_FEN, "4k3/8/8/8/8/8/8/4K3"):
            for san in ("O-O", "O-O-O"):
                with self.assertRaises(IllegalMove) as exc:
                    verify_move(parse_fen(fen), "white", {"san": san})
                self.assertEqual(exc.exception.code, "illegal_move")

    def test_castling_san_round_trip(self):
        for fen, san in [("5k2/8/8/8/8/8/8/4K2R", "O-O+"),
                         ("2rkr3/2p1p3/8/8/8/8/8/R3K3", "O-O-O#")]:
            state, rendered = verify_move(parse_fen(fen), "white", {"san": san}, "KQ")
            self.assertEqual(rendered, san)
            self.assertEqual(state[2], "")

    def test_castling_rights(self):
        self.assertEqual(self.play("d4")[2], "KQkq")
        self.assertEqual(self.play("e4 e5 Qh5")[2], "KQkq")
        self.assertEqual(self.play("e4 e5 Ke2 Ke7 Ke1 Ke8")[2], "")
        board = parse_fen("r3k2r/8/8/8/8/8/8/R3K2R")
        for san, rights in [("Rxa8+", "Kk"), ("Rxh8+", "Qq")]:
            state, _ = verify_move(board, "white", {"san": san})
            self.assertEqual(state[2], rights)

    def test_bishop_square_colors(self):
        same = parse_fen("2b1k3/8/8/8/8/8/8/4KB2")
        opposite = parse_fen("3bk3/8/8/8/8/8/8/4KB2")
        self.assertEqual(status_of(same, "white", ""), "draw")
        self.assertEqual(status_of(opposite, "white", ""), "active")


if __name__ == "__main__":
    unittest.main()
