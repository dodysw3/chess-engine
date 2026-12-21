"""Run from this directory: python3 test_positions.py"""
import unittest

import check_engine
import verify


def position(fen):
    board = verify.parse_fen(fen)
    _, side, rights, ep = fen.split()
    turn = 'white' if side == 'w' else 'black'
    legal = verify.legal_moves(board, turn, rights, ep)
    sans = [verify.to_san(board, turn, m, rights, ep, legal) for m in legal]
    return turn, sans


class Positions(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine, _ = check_engine.load_engine('.')

    def test_tactics(self):
        cases = [
            # The Opera Game: deflect the knight before giving mate.
            ('4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k -', 'Qb8+'),
            # Saavedra: promoting to a queen allows a stalemate trick.
            ('8/2P5/8/8/3r4/8/2K5/k7 w - -', 'c8=R'),
            ('r1bqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq g3', 'Qh4#'),
            ('8/8/8/8/8/8/1p6/5K1k b - -', 'b1=Q+'),
        ]
        for fen, expected in cases:
            with self.subTest(fen=fen):
                turn, moves = position(fen)
                original = moves.copy()
                result = self.engine().choose(fen, turn, moves, 0)
                self.assertEqual(moves, original)
                self.assertEqual(result, {'san': expected})

    def test_root_filter(self):
        # Deliberately put the allowed move second, behind a nonmatching SAN,
        # to catch missing mappings hidden by a first-entry fallback.
        cases = [
            ('4k3/8/8/8/8/8/8/R3K2R w KQ -', ['O-O', 'O-O-O']),
            ('k7/8/8/1pP5/8/8/8/7K w - b6', ['cxb6']),
            ('7k/8/8/8/8/8/p7/7K b - -', ['a1=R+', 'a1=N']),
            ('7k/8/8/8/8/8/8/1N2KN2 w - -', ['Nbd2', 'Nfd2']),
        ]
        engine = self.engine()
        for fen, choices in cases:
            turn, legal = position(fen)
            for san in choices:
                with self.subTest(fen=fen, move=san):
                    self.assertIn(san, legal)
                    result = engine.choose(fen, turn, ['--', san], 0)
                    self.assertEqual(result, {'san': san})

    def test_book_is_filtered(self):
        fen = verify.START_FEN
        result = self.engine().choose(fen, 'white', ['Nf3', 'd4'], 0)
        self.assertIn(result['san'], ['Nf3', 'd4'])


if __name__ == '__main__':
    unittest.main()
