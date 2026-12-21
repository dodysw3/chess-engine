"""A compact, deterministic chess searcher using iterative-deepening PVS.

The game runner supplies the legal root SAN moves; all deeper move generation
is implemented locally so the engine stays self-contained and fast.
"""
from __future__ import annotations

import importlib.util
import os
import random
import time

from engines.base import Engine, register

try:
    from chess.verifier import legal_moves as reference_legal_moves
    from chess.verifier import parse_fen, to_san
except ImportError:  # sealed engine workspace: use the mounted verifier symlink
    _spec = importlib.util.spec_from_file_location(
        "gpt_luna_verifier", os.path.join(os.path.dirname(__file__), "verify.py")
    )
    _verifier = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_verifier)
    reference_legal_moves = _verifier.legal_moves
    parse_fen = _verifier.parse_fen
    to_san = _verifier.to_san

# Piece codes are signed: positive is White, negative is Black.
P, N, B, R, Q, K = 1, 2, 3, 4, 5, 6
VALUES = (0, 100, 325, 335, 500, 975, 0)
PROMOTIONS = (Q, R, B, N)
INF = 32000
MATE = 30000
MATE_BOUND = 29000
# Move = (from, to, promotion-code-or-zero, flag)
NORMAL, EN_PASSANT, CASTLE_K, CASTLE_Q = 0, 1, 2, 3

_CHAR_TO_PIECE = {
    "P": P, "N": N, "B": B, "R": R, "Q": Q, "K": K,
    "p": -P, "n": -N, "b": -B, "r": -R, "q": -Q, "k": -K,
}
_PIECE_TO_CHAR = {v: k for k, v in _CHAR_TO_PIECE.items()}
_KNIGHT_STEPS = ((-2, -1), (-2, 1), (-1, -2), (-1, 2),
                 (1, -2), (1, 2), (2, -1), (2, 1))
_KING_STEPS = ((-1, -1), (-1, 0), (-1, 1), (0, -1),
               (0, 1), (1, -1), (1, 0), (1, 1))
_DIAGONALS = ((-1, -1), (-1, 1), (1, -1), (1, 1))
_STRAIGHTS = ((-1, 0), (1, 0), (0, -1), (0, 1))
_CASTLE_K, _CASTLE_Q, _CASTLE_k, _CASTLE_q = 1, 2, 4, 8

# Fixed Zobrist keys keep runs reproducible and make the transposition table
# usable across consecutive choose() calls in one game.
_zrng = random.Random(0x6C756E61)
_Z_PIECES = [[_zrng.getrandbits(64) for _ in range(64)] for _ in range(12)]
_Z_SIDE = _zrng.getrandbits(64)
_Z_CASTLE = [_zrng.getrandbits(64) for _ in range(16)]
_Z_EP = [_zrng.getrandbits(64) for _ in range(8)]


def _piece_key_index(piece):
    return (0 if piece > 0 else 6) + abs(piece) - 1


def _square(row, col):
    return row * 8 + col


def _read_board(fen):
    fields = fen.split()
    board = [0] * 64
    for row, text in enumerate(fields[0].split("/")):
        col = 0
        for ch in text:
            if ch.isdigit():
                col += int(ch)
            else:
                board[row * 8 + col] = _CHAR_TO_PIECE[ch]
                col += 1
    rights_text, ep_field, halfmove_field = "", "-", "0"
    # Standard FEN has six fields. Battle positions may omit the clocks, and
    # an empty castling field may disappear when whitespace is split.
    if len(fields) == 5 and fields[3].isdigit() and fields[4].isdigit():
        # Empty castling field: board, turn, ep, halfmove, fullmove.
        ep_field, halfmove_field = fields[2], fields[3]
    elif len(fields) > 2:
        token = fields[2]
        has_castling_field = token == "-" or all(ch in "KQkq" for ch in token)
        if has_castling_field:
            rights_text = token
            if len(fields) > 3 and not fields[3].isdigit():
                ep_field = fields[3]
            if len(fields) > 4 and fields[4].isdigit():
                halfmove_field = fields[4]
            elif len(fields) > 3 and fields[3].isdigit():
                halfmove_field = fields[3]
        else:
            # Some runners emit board/turn/ep when castling rights are empty.
            ep_field = token
            if len(fields) > 3 and fields[3].isdigit():
                halfmove_field = fields[3]
    rights = ((_CASTLE_K if "K" in rights_text else 0)
              | (_CASTLE_Q if "Q" in rights_text else 0)
              | (_CASTLE_k if "k" in rights_text else 0)
              | (_CASTLE_q if "q" in rights_text else 0))
    ep_text = ep_field if ep_field != "-" else None
    if ep_text and len(ep_text) == 2 and ep_text[0] in "abcdefgh" and ep_text[1] in "12345678":
        ep = (8 - int(ep_text[1])) * 8 + ord(ep_text[0]) - 97
    else:
        ep = -1
    halfmove = int(halfmove_field)
    return board, rights, ep, halfmove


class Position:
    __slots__ = ("board", "turn", "rights", "ep", "halfmove", "kings", "key")

    def __init__(self, board, turn, rights, ep, halfmove):
        self.board = board
        self.turn = turn
        self.rights = rights
        self.ep = ep
        self.halfmove = halfmove
        self.kings = [board.index(K), board.index(-K)]
        key = _Z_CASTLE[rights]
        for sq, piece in enumerate(board):
            if piece:
                key ^= _Z_PIECES[_piece_key_index(piece)][sq]
        if turn < 0:
            key ^= _Z_SIDE
        if ep >= 0:
            key ^= _Z_EP[ep & 7]
        self.key = key

    def attacked(self, target, by_side, board=None):
        """Whether target is attacked, with no dependence on legal pins."""
        if board is None:
            board = self.board
        row, col = divmod(target, 8)
        pawn_row = row + (1 if by_side > 0 else -1)
        if 0 <= pawn_row < 8:
            for dc in (-1, 1):
                cc = col + dc
                if 0 <= cc < 8 and board[pawn_row * 8 + cc] == by_side * P:
                    return True
        for dr, dc in _KNIGHT_STEPS:
            rr, cc = row + dr, col + dc
            if 0 <= rr < 8 and 0 <= cc < 8 and board[rr * 8 + cc] == by_side * N:
                return True
        for dr, dc in _KING_STEPS:
            rr, cc = row + dr, col + dc
            if 0 <= rr < 8 and 0 <= cc < 8 and board[rr * 8 + cc] == by_side * K:
                return True
        for dirs, sliders in ((_DIAGONALS, (B, Q)), (_STRAIGHTS, (R, Q))):
            for dr, dc in dirs:
                rr, cc = row + dr, col + dc
                while 0 <= rr < 8 and 0 <= cc < 8:
                    piece = board[rr * 8 + cc]
                    if piece:
                        if (piece > 0) == (by_side > 0) and abs(piece) in sliders:
                            return True
                        break
                    rr += dr
                    cc += dc
        return False

    def in_check(self, side=None):
        if side is None:
            side = self.turn
        return self.attacked(self.kings[0 if side > 0 else 1], -side)

    def _pseudo_moves(self):
        board, side, ep = self.board, self.turn, self.ep
        for frm, piece in enumerate(board):
            if not piece or (piece > 0) != (side > 0):
                continue
            row, col = divmod(frm, 8)
            kind = abs(piece)
            if kind == P:
                step = -1 if side > 0 else 1
                last = 0 if side > 0 else 7
                start = 6 if side > 0 else 1
                rr = row + step
                if 0 <= rr < 8:
                    to = rr * 8 + col
                    if not board[to]:
                        if rr == last:
                            for promo in PROMOTIONS:
                                yield (frm, to, promo, NORMAL)
                        else:
                            yield (frm, to, 0, NORMAL)
                            rr2 = row + 2 * step
                            to2 = rr2 * 8 + col
                            if row == start and not board[to2]:
                                yield (frm, to2, 0, NORMAL)
                    for dc in (-1, 1):
                        cc = col + dc
                        if not 0 <= cc < 8:
                            continue
                        to = rr * 8 + cc
                        target = board[to]
                        if target and (target > 0) != (side > 0):
                            if rr == last:
                                for promo in PROMOTIONS:
                                    yield (frm, to, promo, NORMAL)
                            else:
                                yield (frm, to, 0, NORMAL)
                        elif to == ep and not target:
                            yield (frm, to, 0, EN_PASSANT)
            elif kind == N or kind == K:
                steps = _KNIGHT_STEPS if kind == N else _KING_STEPS
                for dr, dc in steps:
                    rr, cc = row + dr, col + dc
                    if 0 <= rr < 8 and 0 <= cc < 8:
                        target = board[rr * 8 + cc]
                        if not target or (target > 0) != (side > 0):
                            yield (frm, rr * 8 + cc, 0, NORMAL)
                if kind == K:
                    home = 60 if side > 0 else 4
                    kright = _CASTLE_K if side > 0 else _CASTLE_k
                    qright = _CASTLE_Q if side > 0 else _CASTLE_q
                    rook = side * R
                    if frm == home and not self.in_check(side):
                        if (self.rights & kright and board[home + 3] == rook
                                and not board[home + 1] and not board[home + 2]):
                            probe = board[:]
                            probe[home] = 0
                            probe[home + 1] = side * K
                            if not self.attacked(home + 1, -side, probe):
                                yield (frm, home + 2, 0, CASTLE_K)
                        if (self.rights & qright and board[home - 4] == rook
                                and not board[home - 1] and not board[home - 2]
                                and not board[home - 3]):
                            probe = board[:]
                            probe[home] = 0
                            probe[home - 1] = side * K
                            if not self.attacked(home - 1, -side, probe):
                                yield (frm, home - 2, 0, CASTLE_Q)
            else:
                if kind == B:
                    dirs = _DIAGONALS
                elif kind == R:
                    dirs = _STRAIGHTS
                else:
                    dirs = _DIAGONALS + _STRAIGHTS
                for dr, dc in dirs:
                    rr, cc = row + dr, col + dc
                    while 0 <= rr < 8 and 0 <= cc < 8:
                        to = rr * 8 + cc
                        target = board[to]
                        if not target:
                            yield (frm, to, 0, NORMAL)
                        else:
                            if (target > 0) != (side > 0):
                                yield (frm, to, 0, NORMAL)
                            break
                        rr += dr
                        cc += dc

    def legal_moves(self):
        side = self.turn
        out = []
        for move in self._pseudo_moves():
            undo = self.make(move)
            okay = not self.in_check(side)
            self.unmake(move, undo)
            if okay:
                out.append(move)
        return out

    def make(self, move):
        frm, to, promo, flag = move
        board = self.board
        moved = board[frm]
        captured_sq = frm // 8 * 8 + to % 8 if flag == EN_PASSANT else to
        captured = board[captured_sq]
        rook_from = rook_to = -1
        old_kingside = self.kings[0 if self.turn > 0 else 1]
        undo = (moved, captured, captured_sq, self.turn, self.rights,
                self.ep, self.halfmove, self.key, old_kingside, rook_from, rook_to)

        h = self.key ^ _Z_CASTLE[self.rights]
        if self.ep >= 0:
            h ^= _Z_EP[self.ep & 7]
        h ^= _Z_PIECES[_piece_key_index(moved)][frm]
        if captured:
            h ^= _Z_PIECES[_piece_key_index(captured)][captured_sq]
        board[frm] = 0
        if flag == EN_PASSANT:
            board[captured_sq] = 0
        placed = self.turn * promo if promo else moved
        board[to] = placed
        h ^= _Z_PIECES[_piece_key_index(placed)][to]

        if abs(moved) == K:
            self.kings[0 if self.turn > 0 else 1] = to
        if flag == CASTLE_K:
            rook_from, rook_to = to + 1, to - 1
            rook = board[rook_from]
            board[rook_from] = 0
            board[rook_to] = rook
            h ^= _Z_PIECES[_piece_key_index(rook)][rook_from]
            h ^= _Z_PIECES[_piece_key_index(rook)][rook_to]
        elif flag == CASTLE_Q:
            rook_from, rook_to = to - 2, to + 1
            rook = board[rook_from]
            board[rook_from] = 0
            board[rook_to] = rook
            h ^= _Z_PIECES[_piece_key_index(rook)][rook_from]
            h ^= _Z_PIECES[_piece_key_index(rook)][rook_to]

        rights = self.rights
        if abs(moved) == K:
            rights &= ~(_CASTLE_K | _CASTLE_Q) if self.turn > 0 else ~(_CASTLE_k | _CASTLE_q)
        if frm == 63 or to == 63:
            rights &= ~_CASTLE_K
        if frm == 56 or to == 56:
            rights &= ~_CASTLE_Q
        if frm == 7 or to == 7:
            rights &= ~_CASTLE_k
        if frm == 0 or to == 0:
            rights &= ~_CASTLE_q
        self.rights = rights
        self.ep = (frm + to) // 2 if abs(moved) == P and abs(to - frm) == 16 else -1
        self.halfmove = 0 if abs(moved) == P or captured else self.halfmove + 1
        self.turn = -self.turn
        h ^= _Z_SIDE ^ _Z_CASTLE[self.rights]
        if self.ep >= 0:
            h ^= _Z_EP[self.ep & 7]
        self.key = h
        return undo

    def unmake(self, move, undo):
        frm, to, promo, flag = move
        moved, captured, captured_sq, turn, rights, ep, halfmove, key, king_sq, rook_from, rook_to = undo
        board = self.board
        board[frm] = moved
        board[to] = 0 if captured_sq != to else captured
        if captured_sq != to:
            board[captured_sq] = captured
        if flag == CASTLE_K:
            rook_from, rook_to = to + 1, to - 1
            board[rook_from] = board[rook_to]
            board[rook_to] = 0
        elif flag == CASTLE_Q:
            rook_from, rook_to = to - 2, to + 1
            board[rook_from] = board[rook_to]
            board[rook_to] = 0
        self.turn, self.rights, self.ep, self.halfmove, self.key = turn, rights, ep, halfmove, key
        self.kings[0 if turn > 0 else 1] = king_sq

    def make_null(self):
        undo = (self.turn, self.ep, self.halfmove, self.key)
        h = self.key ^ _Z_SIDE
        if self.ep >= 0:
            h ^= _Z_EP[self.ep & 7]
        self.turn = -self.turn
        self.ep = -1
        self.halfmove += 1
        self.key = h
        return undo

    def unmake_null(self, undo):
        self.turn, self.ep, self.halfmove, self.key = undo


class SearchTimeout(Exception):
    pass


class Searcher:
    def __init__(self, seconds, node_limit=256):
        self.deadline = time.perf_counter() + seconds
        self.node_limit = node_limit
        self.nodes = 0
        self.tt = {}
        self.killers = [[None, None] for _ in range(128)]
        self.history = {}
        self.repetitions = {}
        self.age = 0

    def check_time(self):
        # A fixed node cap makes same-seed replays deterministic; the clock is
        # only a last-resort guard for unusually slow hosts.
        if self.nodes >= self.node_limit or time.perf_counter() >= self.deadline:
            raise SearchTimeout

    @staticmethod
    def _draw_material(pos):
        pieces = [abs(p) for p in pos.board if p and abs(p) != K]
        if not pieces:
            return True
        if Q in pieces or R in pieces or P in pieces:
            return False
        if len(pieces) == 1:
            return True
        if all(p == B for p in pieces):
            colors = {(i // 8 + i % 8) & 1 for i, p in enumerate(pos.board) if p and abs(p) == B}
            return len(colors) <= 1
        return False

    @staticmethod
    def evaluate(pos):
        board = pos.board
        pawn_files = ([0] * 8, [0] * 8)
        pawn_squares = ([], [])
        material = [0, 0]
        phase = sum({N: 1, B: 1, R: 2, Q: 4}.get(abs(p), 0) for p in board if p)
        score = 0
        for sq, piece in enumerate(board):
            if not piece:
                continue
            side = 0 if piece > 0 else 1
            sign = 1 if side == 0 else -1
            kind = abs(piece)
            row, col = divmod(sq, 8)
            own_row = 7 - row if side == 0 else row
            center = 7.0 - abs(3.5 - row) - abs(3.5 - col)
            material[side] += VALUES[kind]
            if kind == P:
                pawn_files[side][col] += 1
                pawn_squares[side].append((row, col))
                positional = own_row * 7 + (3.5 - abs(3.5 - col)) * 3
            elif kind == N:
                positional = center * 9 - (12 if own_row == 0 else 0)
            elif kind == B:
                positional = center * 4
            elif kind == R:
                positional = own_row * 2
                if own_row == 6:
                    positional += 12
            elif kind == Q:
                positional = center * 2
            else:
                mg = -center * 7
                if col in (2, 6) and own_row == 0:
                    mg += 26
                eg = center * 7
                blend = min(1.0, phase / 20.0)
                positional = mg * blend + eg * (1.0 - blend)
            score += sign * (VALUES[kind] + positional)

        for side in (0, 1):
            sign = 1 if side == 0 else -1
            files = pawn_files[side]
            enemy = pawn_squares[1 - side]
            for col, count in enumerate(files):
                if count > 1:
                    score -= sign * 13 * (count - 1)
                if count and not ((col > 0 and files[col - 1]) or (col < 7 and files[col + 1])):
                    score -= sign * 11 * count
            for row, col in pawn_squares[side]:
                passed = True
                for erow, ecol in enemy:
                    if abs(ecol - col) <= 1 and ((erow < row) if side == 0 else (erow > row)):
                        passed = False
                        break
                if passed:
                    advance = 6 - row if side == 0 else row - 1
                    score += sign * (9 + advance * advance * 2)

        if sum(1 for p in board if p == B) >= 2:
            score += 28
        if sum(1 for p in board if p == -B) >= 2:
            score -= 28

        # Rooks prefer open and semi-open files.
        for sq, piece in enumerate(board):
            if abs(piece) == R:
                col = sq & 7
                own = pawn_files[0 if piece > 0 else 1][col]
                opposing = pawn_files[1 if piece > 0 else 0][col]
                bonus = 14 if not own and not opposing else (7 if not own else 0)
                score += bonus if piece > 0 else -bonus

        # Pawn shelter is valuable while queens/rooks remain; exposed kings
        # become more active as the ending approaches.
        if phase > 5:
            for side in (1, -1):
                king = pos.kings[0 if side > 0 else 1]
                row, col = divmod(king, 8)
                front = row - 1 if side > 0 else row + 1
                if 0 <= front < 8:
                    for cc in (col - 1, col, col + 1):
                        if 0 <= cc < 8 and board[front * 8 + cc] == side * P:
                            score += side * 7
                attacked = 0
                for dr, dc in _KING_STEPS:
                    rr, cc = row + dr, col + dc
                    if 0 <= rr < 8 and 0 <= cc < 8 and pos.attacked(rr * 8 + cc, -side):
                        attacked += 1
                score -= side * attacked * 3

        # A small tempo term discourages passivity.
        score += 9 * pos.turn
        return int(score if pos.turn > 0 else -score)

    @staticmethod
    def _is_capture(pos, move):
        return bool(pos.board[move[1]] or move[3] == EN_PASSANT)

    def _move_score(self, pos, move, tt_move, ply):
        if move == tt_move:
            return 2_000_000
        frm, to, promo, flag = move
        victim = pos.board[to]
        if flag == EN_PASSANT:
            victim = -pos.turn * P
        if victim:
            return 1_000_000 + VALUES[abs(victim)] * 16 - VALUES[abs(pos.board[frm])]
        if promo:
            return 900_000 + VALUES[promo]
        if ply < len(self.killers):
            if move == self.killers[ply][0]:
                return 800_000
            if move == self.killers[ply][1]:
                return 799_000
        return self.history.get((pos.turn, frm, to), 0)

    def _ordered(self, pos, moves, tt_move, ply):
        moves.sort(key=lambda m: self._move_score(pos, m, tt_move, ply), reverse=True)
        return moves

    @staticmethod
    def _mate_to_tt(value, ply):
        if value > MATE_BOUND:
            return value + ply
        if value < -MATE_BOUND:
            return value - ply
        return value

    @staticmethod
    def _mate_from_tt(value, ply):
        if value > MATE_BOUND:
            return value - ply
        if value < -MATE_BOUND:
            return value + ply
        return value

    def _push_rep(self, key):
        self.repetitions[key] = self.repetitions.get(key, 0) + 1

    def _pop_rep(self, key):
        count = self.repetitions[key] - 1
        if count:
            self.repetitions[key] = count
        else:
            del self.repetitions[key]

    def quiescence(self, pos, alpha, beta, ply, qdepth=0):
        self.nodes += 1
        if (self.nodes & 127) == 0:
            self.check_time()
        if pos.halfmove >= 100 or self._draw_material(pos):
            return 0
        if self.repetitions.get(pos.key, 0) >= 3:
            return 0
        check = pos.in_check()
        stand = self.evaluate(pos) if not check else -INF
        if not check:
            if stand >= beta:
                return beta
            if stand > alpha:
                alpha = stand
            if qdepth >= 10:
                return alpha
        elif qdepth >= 14:
            return self.evaluate(pos)

        moves = pos.legal_moves()
        if not moves:
            return -MATE + ply if check else 0
        if not check:
            moves = [m for m in moves if self._is_capture(pos, m) or m[2]]
            if not moves:
                return alpha
        self._ordered(pos, moves, None, ply)
        for move in moves:
            if not check and not move[2]:
                victim = pos.board[move[1]]
                if move[3] == EN_PASSANT:
                    victim = P
                # Conservative delta pruning; promotions and checks are kept.
                if victim and stand + VALUES[abs(victim)] + 180 < alpha:
                    continue
            undo = pos.make(move)
            child_key = pos.key
            self._push_rep(child_key)
            score = -self.quiescence(pos, -beta, -alpha, ply + 1, qdepth + 1)
            self._pop_rep(child_key)
            pos.unmake(move, undo)
            if score >= beta:
                return beta
            if score > alpha:
                alpha = score
        return alpha

    def negamax(self, pos, depth, alpha, beta, ply, allow_null=True):
        self.nodes += 1
        if (self.nodes & 127) == 0:
            self.check_time()
        if pos.halfmove >= 100 or self._draw_material(pos):
            return 0
        if self.repetitions.get(pos.key, 0) >= 3:
            return 0
        if depth <= 0:
            return self.quiescence(pos, alpha, beta, ply)

        original_alpha = alpha
        key = (pos.key, min(pos.halfmove, 100))
        entry = self.tt.get(key)
        tt_move = entry[3] if entry else None
        if entry and entry[0] >= depth:
            tt_value = self._mate_from_tt(entry[1], ply)
            if entry[2] == 0:
                return tt_value
            if entry[2] == 1 and tt_value <= alpha:
                return tt_value
            if entry[2] == 2 and tt_value >= beta:
                return tt_value

        in_check = pos.in_check()
        if in_check:
            depth += 1

        # Null-move pruning is disabled in pawn-only/minor-only endings.
        if (allow_null and depth >= 3 and not in_check and beta < MATE_BOUND
                and any(p * pos.turn > 0 and abs(p) in (N, B, R, Q) for p in pos.board)):
            null_undo = pos.make_null()
            reduction = 2 + (depth >= 6)
            score = -self.negamax(pos, depth - 1 - reduction, -beta, -beta + 1,
                                  ply + 1, False)
            pos.unmake_null(null_undo)
            if score >= beta:
                return beta

        moves = pos.legal_moves()
        if not moves:
            return -MATE + ply if in_check else 0
        self._ordered(pos, moves, tt_move, ply)
        best = -INF
        best_move = None
        for index, move in enumerate(moves):
            quiet = not self._is_capture(pos, move) and not move[2]
            undo = pos.make(move)
            child_key = pos.key
            self._push_rep(child_key)
            gives_check = pos.in_check()
            child_depth = depth - 1
            if index == 0:
                score = -self.negamax(pos, child_depth, -beta, -alpha, ply + 1)
            else:
                reduction = 0
                if depth >= 3 and index >= 3 and quiet and not in_check and not gives_check:
                    reduction = 1 + (1 if depth >= 5 and index >= 8 else 0)
                score = -self.negamax(pos, child_depth - reduction,
                                      -alpha - 1, -alpha, ply + 1)
                if reduction and score > alpha:
                    score = -self.negamax(pos, child_depth, -alpha - 1, -alpha, ply + 1)
                if alpha < score < beta:
                    score = -self.negamax(pos, child_depth, -beta, -alpha, ply + 1)
            self._pop_rep(child_key)
            pos.unmake(move, undo)
            if score > best:
                best, best_move = score, move
            if score > alpha:
                alpha = score
            if alpha >= beta:
                if quiet and ply < len(self.killers):
                    if move != self.killers[ply][0]:
                        self.killers[ply][1] = self.killers[ply][0]
                        self.killers[ply][0] = move
                    hkey = (pos.turn, move[0], move[1])
                    self.history[hkey] = min(200_000, self.history.get(hkey, 0) + depth * depth * 16)
                break

        bound = 1 if best <= original_alpha else (2 if best >= beta else 0)
        if len(self.tt) > 180_000:
            self.tt.clear()
        self.tt[key] = (depth, self._mate_to_tt(best, ply), bound, best_move)
        return best

    def root_search(self, pos, roots, depth, alpha, beta, previous_best):
        moves = [item[0] for item in roots]
        self._ordered(pos, moves, previous_best, 0)
        best_move = moves[0]
        best_score = -INF
        original_alpha = alpha
        for index, move in enumerate(moves):
            self.check_time()
            undo = pos.make(move)
            child_key = pos.key
            self._push_rep(child_key)
            if index == 0:
                score = -self.negamax(pos, depth - 1, -beta, -alpha, 1)
            else:
                score = -self.negamax(pos, depth - 1, -alpha - 1, -alpha, 1)
                if alpha < score < beta:
                    score = -self.negamax(pos, depth - 1, -beta, -alpha, 1)
            self._pop_rep(child_key)
            pos.unmake(move, undo)
            if score > best_score:
                best_score, best_move = score, move
            if score > alpha:
                alpha = score
            if alpha >= beta:
                break
        return best_score, best_move


@register("gpt-6-luna-max-py")
class Gpt6LunaMaxPy(Engine):
    """Iterative-deepening Python engine with a bounded per-move search."""

    def __init__(self, seed=None):
        self.seed = seed
        # The node cap normally keeps moves below 50 ms. Keep a wall-clock
        # backstop below the harness's one-second per-move limit.
        self.search_seconds = 0.75
        self.table = {}

    def choose(self, fen, turn, legal_moves, ply):
        board, rights, ep, halfmove = _read_board(fen)
        side = 1 if turn == "white" else -1
        pos = Position(board, side, rights, ep, halfmove)

        # The supplied SAN list is authoritative. The verifier's root move
        # generator also gives us exact SAN disambiguation and castling flags.
        ref_board = parse_fen(fen)
        castling = "".join(ch for ch, bit in (("K", 1), ("Q", 2), ("k", 4), ("q", 8)) if rights & bit)
        ref_ep = None if ep < 0 else chr(97 + ep % 8) + str(8 - ep // 8)
        ref_moves = reference_legal_moves(ref_board, turn, castling, ref_ep)
        roots = []
        for ref_move in ref_moves:
            san = to_san(ref_board, turn, ref_move, castling, ref_ep, ref_moves)
            if san in legal_moves:
                frm, to, promotion, flag = ref_move
                move = (frm, to, {"q": Q, "r": R, "b": B, "n": N}.get(promotion, 0),
                        {None: NORMAL, "ep": EN_PASSANT, "castle-k": CASTLE_K,
                         "castle-q": CASTLE_Q}[flag])
                roots.append((move, san))
        if not roots:
            return {"san": legal_moves[0]}

        # Use a tactical / central fallback if an iteration is interrupted.
        roots.sort(key=lambda item: self._fallback_score(pos, item[0]), reverse=True)
        best_move = roots[0][0]

        searcher = Searcher(self.search_seconds)
        searcher.tt = self.table
        searcher.repetitions[pos.key] = 1
        previous_score = 0
        previous_best = best_move
        for depth in range(1, 64):
            try:
                if depth < 3:
                    alpha, beta = -INF, INF
                else:
                    alpha, beta = previous_score - 55, previous_score + 55
                score, candidate = searcher.root_search(pos, roots, depth, alpha, beta, previous_best)
                if score <= alpha or score >= beta:
                    score, candidate = searcher.root_search(pos, roots, depth, -INF, INF, candidate)
                best_move, previous_best, previous_score = candidate, candidate, score
            except SearchTimeout:
                break
        self.table = searcher.tt
        for move, san in roots:
            if move == best_move:
                return {"san": san}
        return {"san": legal_moves[0]}

    @staticmethod
    def _fallback_score(pos, move):
        frm, to, promo, flag = move
        victim = pos.board[to]
        if flag == EN_PASSANT:
            victim = -pos.turn * P
        score = VALUES[abs(victim)] * 10 if victim else 0
        if promo:
            score += VALUES[promo] * 10
        # Favor occupying and controlling the central squares in a tie.
        row, col = divmod(to, 8)
        score += int((7 - abs(3.5 - row) - abs(3.5 - col)) * 3)
        if abs(pos.board[frm]) == P:
            score += (7 - row if pos.turn > 0 else row) * 2
        return score
