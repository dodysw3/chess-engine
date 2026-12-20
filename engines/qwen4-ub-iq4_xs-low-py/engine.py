"""qwen4-ub-iq4_xs-low-py — GM-track Python engine.

Negamax alpha-beta with iterative deepening, Zobrist transposition table,
null-move pruning, check extensions, quiescence search with delta pruning,
MVV-LVA / killer / history move ordering, and a tapered evaluation
(piece-square tables, pawn structure, bishop pair, rooks on open files,
king safety). Deterministic; stdlib only.
"""

import time
from engines.base import Engine, register

# --------------------------------------------------------------- constants --

MATE = 100000
INF = 1000000
FILES = "abcdefgh"

VAL = {"p": 100, "n": 320, "b": 330, "r": 500, "q": 900, "k": 0}
PHASE_W = {"p": 0, "n": 1, "b": 1, "r": 2, "q": 4, "k": 0}

# flags: 0 quiet, 1 double push, 2 ep capture, 3 castle K, 4 castle Q

KNIGHT_D = ((-2, -1), (-2, 1), (-1, -2), (-1, 2), (1, -2), (1, 2), (2, -1), (2, 1))
KING_D = ((-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1))
RAY_D = ((-1, -1), (-1, 1), (1, -1), (1, 1), (-1, 0), (1, 0), (0, -1), (0, 1))

KNIGHT_ATK = []
KING_ATK = []
RAYS = []
RAYS_B = []
RAYS_R = []
for _sq in range(64):
    _f, _r = _sq & 7, _sq >> 3
    kn = []
    for dr, df in KNIGHT_D:
        nr, nf = _r + dr, _f + df
        if 0 <= nr < 8 and 0 <= nf < 8:
            kn.append(nr * 8 + nf)
    KNIGHT_ATK.append(kn)
    kg = []
    for dr, df in KING_D:
        nr, nf = _r + dr, _f + df
        if 0 <= nr < 8 and 0 <= nf < 8:
            kg.append(nr * 8 + nf)
    KING_ATK.append(_sq and kg or kg)
    rs = []
    rb = []
    rr = []
    for dr, df in RAY_D:
        ray = []
        nr, nf = _r + dr, _f + df
        while 0 <= nr < 8 and 0 <= nf < 8:
            ray.append(nr * 8 + nf)
            nr, nf = nr + dr, nf + df
        rs.append(ray)
        if dr and df:
            rb.append(ray)
        else:
            rr.append(ray)
    RAYS.append(rs)
    RAYS_B.append(rb)
    RAYS_R.append(rr)

# squares attacked by a pawn of the given colour standing on sq
PAWN_ATK_W = []
PAWN_ATK_B = []
for _sq in range(64):
    _f = _sq & 7
    w = []
    if _sq + 9 < 64:
        w.append(_sq + 9)
    if _f > 0 and _sq + 7 < 64:
        w.append(_sq + 7)
    PAWN_ATK_W.append(w)
    b = []
    if _f < 6 and _sq - 7 >= 0:
        b.append(_sq - 7)
    if _f > 1 and _sq - 9 >= 0:
        b.append(_sq - 9)
    PAWN_ATK_B.append(b)

# piece-square tables, white perspective, index 0 = a8 (black mirrors via ^56)
PST = {
    "p": (
        (0, 0, 0, 0, 0, 0, 0, 0),
        (50, 50, 50, 50, 50, 50, 50, 50),
        (10, 10, 20, 30, 30, 20, 10, 10),
        (5, 5, 10, 25, 25, 10, 5, 5),
        (0, 0, 0, 20, 20, 0, 0, 0),
        (5, -5, -10, 0, 0, -10, -5, 5),
        (5, 10, 10, -20, -20, 10, 10, 5),
        (0, 0, 0, 0, 0, 0, 0, 0),
    ),
    "n": (
        (-50, -40, -30, -30, -30, -30, -40, -50),
        (-40, -20, 0, 0, 0, 0, -20, -40),
        (-30, 0, 10, 15, 15, 10, 0, -30),
        (-30, 5, 15, 20, 20, 15, 5, -30),
        (-30, 0, 15, 20, 20, 15, 0, -30),
        (-30, 5, 10, 15, 15, 10, 5, -30),
        (-40, -20, 0, 5, 5, 0, -20, -40),
        (-50, -40, -30, -30, -30, -30, -40, -50),
    ),
    "b": (
        (-20, -10, -10, -10, -10, -10, -10, -20),
        (-10, 0, 0, 0, 0, 0, 0, -10),
        (-10, 0, 5, 10, 10, 5, 0, -10),
        (-10, 5, 5, 10, 10, 5, 5, -10),
        (-10, 0, 10, 10, 10, 10, 0, -10),
        (-10, 10, 10, 10, 10, 10, 10, -10),
        (-10, 5, 0, 0, 0, 0, 5, -10),
        (-20, -10, -10, -10, -10, -10, -10, -20),
    ),
    "r": (
        (0, 0, 0, 0, 0, 0, 0, 0),
        (5, 10, 10, 10, 10, 10, 10, 5),
        (-5, 0, 0, 0, 0, 0, 0, -5),
        (-5, 0, 0, 0, 0, 0, 0, -5),
        (-5, 0, 0, 0, 0, 0, 0, -5),
        (-5, 0, 0, 0, 0, 0, 0, -5),
        (-5, 0, 0, 0, 0, 0, 0, -5),
        (0, 0, 0, 5, 5, 0, 0, 0),
    ),
    "q": (
        (-20, -10, -10, -5, -5, -10, -10, -20),
        (-10, 0, 0, 0, 0, 0, 0, -10),
        (-10, 0, 5, 5, 5, 5, 0, -10),
        (-5, 0, 5, 5, 5, 5, 0, -5),
        (0, 0, 5, 5, 5, 5, 0, -5),
        (-10, 5, 5, 5, 5, 5, 0, -10),
        (-10, 0, 5, 0, 0, 0, 0, -10),
        (-20, -10, -10, -5, -5, -10, -10, -20),
    ),
    "k": (
        (-30, -40, -40, -50, -50, -40, -40, -30),
        (-30, -40, -40, -50, -50, -40, -40, -30),
        (-30, -40, -40, -50, -50, -40, -40, -30),
        (-30, -40, -40, -50, -50, -40, -40, -30),
        (-20, -30, -30, -40, -40, -30, -30, -20),
        (-10, -20, -20, -20, -20, -20, -20, -10),
        (20, 20, 0, 0, 0, 0, 20, 20),
        (20, 30, 10, 0, 0, 10, 30, 20),
    ),
    "ke": (
        (-50, -40, -30, -20, -20, -30, -40, -50),
        (-30, -20, -10, 0, 0, -10, -20, -30),
        (-30, -10, 20, 30, 30, 20, -10, -30),
        (-30, -10, 30, 40, 40, 30, -10, -30),
        (-30, -10, 30, 40, 40, 30, -10, -30),
        (-30, -10, 20, 30, 30, 20, -10, -30),
        (-30, -30, 0, 0, 0, 0, -30, -30),
        (-50, -30, -30, -30, -30, -30, -30, -50),
    ),
}
PASSED = (0, 5, 10, 18, 32, 55, 90, 0)

# ------------------------------------------------------------------ zobrist --

_Z = __import__("random").Random(987654321)
ZP = [[_Z.getrandbits(64) for _ in range(64)] for _ in range(12)]
ZS = _Z.getrandbits(64)
ZC = [_Z.getrandbits(64) for _ in range(16)]
ZE = [_Z.getrandbits(64) for _ in range(9)]
PC_ID = {"P": 0, "N": 1, "B": 2, "R": 3, "Q": 4, "K": 5,
         "p": 6, "n": 7, "b": 8, "r": 9, "q": 10, "k": 11}


def _cast_bits(s):
    b = 0
    if "K" in s:
        b |= 1
    if "Q" in s:
        b |= 2
    if "k" in s:
        b |= 4
    if "q" in s:
        b |= 8
    return b


def parse_fen(fen):
    parts = fen.split()
    board = [None] * 64
    i = 0
    for ch in parts[0]:
        if ch == "/":
            continue
        if ch.isdigit():
            i += int(ch)
        else:
            board[i] = ch
            i += 1
    white = parts[1] == "w"
    cast = _cast_bits(parts[2]) if len(parts) > 2 else 0
    epf = parts[3] if len(parts) > 3 else "-"
    ep = -1
    if len(epf) == 2 and epf[0] in FILES and epf[1] in "12345678":
        ep = (8 - int(epf[1])) * 8 + FILES.index(epf[0])
    return board, white, cast, ep


# --------------------------------------------------------------- move gen ---

def is_attacked(board, sq, by_white):
    for p in (PAWN_ATK_W[sq] if by_white else PAWN_ATK_B[sq]):
        pc = board[p]
        if pc and pc.isupper() == by_white and pc.upper() == "P":
            return True
    for p in KNIGHT_ATK[sq]:
        pc = board[p]
        if pc and pc.isupper() == by_white and pc.upper() == "N":
            return True
    for p in KING_ATK[sq]:
        pc = board[p]
        if pc and pc.isupper() == by_white and pc.upper() == "K":
            return True
    for di, ray in enumerate(RAYS[sq]):
        diag = di < 4
        for p in ray:
            pc = board[p]
            if pc:
                if pc.isupper() == by_white:
                    u = pc.upper()
                    if u == "Q" or (u == "B" if diag else u == "R"):
                        return True
                break
    return False


def king_sq(board, white):
    k = "K" if white else "k"
    for sq in range(64):
        if board[sq] == k:
            return sq
    return -1


def gen_pseudo(board, white, cast, ep):
    moves = []
    ap = moves.append
    for sq in range(64):
        pc = board[sq]
        if pc is None or pc.isupper() != white:
            continue
        t = pc.upper()
        if t == "P":
            d = -8 if white else 8
            start = 6 if white else 1
            promo_r = 0 if white else 7
            one = sq + d
            if board[one] is None:
                if one >> 3 == promo_r:
                    for pr in "qrbn":
                        ap((sq, one, pr, 0))
                else:
                    ap((sq, one, 0, 0))
                    if sq >> 3 == start and board[sq + 2 * d] is None:
                        ap((sq, sq + 2 * d, 0, 1))
            for cap in (one - 1, one + 1):
                if cap < 0 or cap > 63:
                    continue
                if (cap & 7) - (sq & 7) not in (-1, 1):
                    continue
                tgt = board[cap]
                if tgt and tgt.isupper() != white:
                    if cap >> 3 == promo_r:
                        for pr in "qrbn":
                            ap((sq, cap, pr, 0))
                    else:
                        ap((sq, cap, 0, 0))
                elif cap == ep:
                    ap((sq, cap, 0, 2))
        elif t == "N":
            for p in KNIGHT_ATK[sq]:
                tgt = board[p]
                if tgt is None or tgt.isupper() != white:
                    ap((sq, p, 0, 0))
        elif t == "K":
            for p in KING_ATK[sq]:
                tgt = board[p]
                if tgt is None or tgt.isupper() != white:
                    ap((sq, p, 0, 0))
            if white and sq == 60:
                if (cast & 1) and board[61] is None and board[62] is None \
                        and not is_attacked(board, 60, False) \
                        and not is_attacked(board, 61, False) \
                        and not is_attacked(board, 62, False):
                    ap((60, 62, 0, 3))
                if (cast & 2) and board[59] is None and board[58] is None and board[57] is None \
                        and not is_attacked(board, 60, False) \
                        and not is_attacked(board, 59, False) \
                        and not is_attacked(board, 58, False):
                    ap((60, 58, 0, 4))
            elif sq == 4:
                if (cast & 4) and board[5] is None and board[6] is None \
                        and not is_attacked(board, 4, True) \
                        and not is_attacked(board, 5, True) \
                        and not is_attacked(board, 6, True):
                    ap((4, 6, 0, 3))
                if (cast & 8) and board[3] is None and board[2] is None and board[1] is None \
                        and not is_attacked(board, 4, True) \
                        and not is_attacked(board, 3, True) \
                        and not is_attacked(board, 2, True):
                    ap((4, 2, 0, 4))
        else:
            rays = RAYS[sq] if t == "Q" else (RAYS_B[sq] if t == "B" else RAYS_R[sq])
            for ray in rays:
                for p in ray:
                    tgt = board[p]
                    if tgt is None:
                        ap((sq, p, 0, 0))
                    else:
                        if tgt.isupper() != white:
                            ap((sq, p, 0, 0))
                        break
    return moves


def gen_legal(board, white, cast, ep):
    ks = king_sq(board, white)
    out = []
    for mv in gen_pseudo(board, white, cast, ep):
        undo = do(board, mv, ep)
        k2 = mv[1] if board[mv[1]] and board[mv[1]].isupper() == white and board[mv[1]].upper() == "K" else ks
        if not is_attacked(board, k2, not white):
            out.append(mv)
        undo_move(board, undo, mv)
    return out


# ------------------------------------------------------------- make/unmake --

def do(board, mv, ep):
    frm, to, promo, flag = mv
    pc = board[frm]
    cap = board[to]
    ep_cap = -1
    board[frm] = None
    if flag == 2:
        ep_cap = to + 8 if pc.isupper() else to - 8
        board[ep_cap] = None
    board[to] = pc.upper() if promo else pc
    if promo:
        board[to] = promo.upper() if pc.isupper() else promo.lower()
    if flag == 3:
        if pc.isupper():
            board[61] = board[63]
            board[63] = None
        else:
            board[5] = board[7]
            board[7] = None
    elif flag == 4:
        if pc.isupper():
            board[59] = board[56]
            board[56] = None
        else:
            board[3] = board[0]
            board[0] = None
    return (frm, to, pc, cap, ep_cap)


def undo_move(board, undo, mv):
    frm, to, pc, cap, ep_cap = undo
    board[frm] = pc
    board[to] = cap
    if ep_cap >= 0:
        board[ep_cap] = pc.lower() if pc.isupper() else pc.upper()
    if mv[3] == 3:
        if pc.isupper():
            board[63] = board[61]
            board[61] = None
        else:
            board[7] = board[5]
            board[5] = None
    elif mv[3] == 4:
        if pc.isupper():
            board[56] = board[59]
            board[59] = None
        else:
            board[0] = board[3]
            board[3] = None


CAST_MASK = (
    (~1 & ~2 & ~4 & ~8) & 15,
)


def cast_update(cast, frm, to):
    b = cast
    if frm == 60:
        b &= ~3
    if to == 60:
        b &= ~12
    if frm == 56 or to == 56:
        b &= ~2
    if frm == 63 or to == 63:
        b &= ~1
    if frm == 4:
        b &= ~4
    if to == 4:
        b &= ~8
    if frm == 0 or to == 0:
        b &= ~8
    if frm == 7 or to == 7:
        b &= ~4
    return b


# --------------------------------------------------------------- evaluate ---

def evaluate(board, white):
    mg = 0
    eg = 0
    phase = 0
    w_files = [0] * 8
    b_files = [0] * 8
    w_king = b_king = -1
    w_bish = b_bish = 0
    for sq in range(64):
        pc = board[sq]
        if pc is None:
            continue
        t = pc.upper()
        tl = t.lower()
        w = pc.isupper()
        idx = sq if w else sq ^ 56
        if t == "K":
            if w:
                w_king = sq
            else:
                b_king = sq
            continue
        phase += PHASE_W[tl]
        v = VAL[tl]
        pst = PST[tl]
        mv_ = pst[idx >> 3][idx & 7]
        if w:
            mg += v + mv_
            eg += v + mv_
            if t == "P":
                w_files[sq & 7] += 1
            elif t == "B":
                w_bish += 1
        else:
            mg -= v + mv_
            eg -= v + mv_
            if t == "P":
                b_files[sq & 7] += 1
            elif t == "B":
                b_bish += 1
    if phase > 24:
        phase = 24
    # pawn structure
    for f in range(8):
        n = w_files[f]
        if n:
            if n > 1:
                mg -= 8 * (n - 1)
                eg -= 10 * (n - 1)
            if not (f > 0 and w_files[f - 1]) and not (f < 7 and w_files[f + 1]):
                mg -= 12
                eg -= 14
            else:
                passed = True
                for g in (f - 1, f, f + 1):
                    if 0 <= g < 8 and b_files[g]:
                        passed = False
                if passed:
                    # rank of nearest white pawn on file f
                    for sq in range(64):
                        if board[sq] == "P" and (sq & 7) == f:
                            mg += PASSED[7 - (sq >> 3)]
                            eg += PASSED[7 - (sq >> 3)] + 5
                            break
        n = b_files[f]
        if n:
            if n > 1:
                mg += 8 * (n - 1)
                eg += 10 * (n - 1)
            if not (f > 0 and b_files[f - 1]) and not (f < 7 and b_files[f + 1]):
                mg += 12
                eg += 14
            else:
                passed = True
                for g in (f - 1, f, f + 1):
                    if 0 <= g < 8 and w_files[g]:
                        passed = False
                if passed:
                    for sq in range(64):
                        if board[sq] == "p" and (sq & 7) == f:
                            mg -= PASSED[sq >> 3]
                            eg -= PASSED[sq >> 3] + 5
                            break
    if w_bish >= 2:
        mg += 30
        eg += 45
    if b_bish >= 2:
        mg -= 30
        eg -= 45
    # rooks on open / semi-open files
    for sq in range(64):
        pc = board[sq]
        if pc == "R":
            f = sq & 7
            if not w_files[f]:
                mg += 18 if not b_files[f] else 9
            elif not b_files[f]:
                mg += 9
        elif pc == "r":
            f = sq & 7
            if not b_files[f]:
                mg -= 18 if not w_files[f] else 9
            elif not w_files[f]:
                mg -= 9
    # king shield
    if w_king >= 0:
        kf, kr = w_king & 7, w_king >> 3
        for df in (-1, 0, 1):
            f = kf + df
            if 0 <= f < 8:
                for rr in (kr - 1, kr - 2):
                    if 0 <= rr < 8 and board[rr * 8 + f] == "P":
                        mg += 6
    if b_king >= 0:
        kf, kr = b_king & 7, b_king >> 3
        for df in (-1, 0, 1):
            f = kf + df
            if 0 <= f < 8:
                for rr in (kr + 1, kr + 2):
                    if 0 <= rr < 8 and board[rr * 8 + f] == "p":
                        mg -= 6
    score = (mg * phase + eg * (24 - phase)) // 24
    return score if white else -score


# ----------------------------------------------------------------- search ---

class Timeout(Exception):
    pass


class Searcher:
    def __init__(self):
        self.tt = {}
        self.killers = [[0, 0] for _ in range(64)]
        self.hist = [[0] * 64 for _ in range(64)]
        self.nodes = 0
        self.deadline = 0.0
        self.max_nodes = 3200

    def quiesce(self, board, alpha, beta, white, ep):
        self.nodes += 1
        if self.nodes > self.max_nodes or (self.nodes & 2047 == 0 and time.time() > self.deadline):
            raise Timeout()
        stand = evaluate(board, white)
        if stand >= beta:
            return beta
        if stand > alpha:
            alpha = stand
        caps = [mv for mv in gen_pseudo(board, white, 0, ep) if mv[3] in (0, 2) and board[mv[1]]]
        caps.sort(key=lambda mv: VAL[board[mv[1]].lower()] * 10 - VAL[board[mv[0]].lower()], reverse=True)
        for mv in caps:
            if stand + VAL[board[mv[1]].lower()] + 150 < alpha:
                continue
            undo = do(board, mv, ep)
            ks = king_sq(board, white)
            if is_attacked(board, ks, not white):
                undo_move(board, undo, mv)
                continue
            sc = -self.quiesce(board, -beta, -alpha, not white, -1)
            undo_move(board, undo, mv)
            if sc >= beta:
                return beta
            if sc > alpha:
                alpha = sc
        return alpha

    def negamax(self, board, depth, alpha, beta, white, cast, ep, ply, h):
        self.nodes += 1
        if self.nodes > self.max_nodes or (self.nodes & 2047 == 0 and time.time() > self.deadline):
            raise Timeout()
        in_check = is_attacked(board, king_sq(board, white), not white)
        if in_check:
            depth += 1
        if depth <= 0:
            return self.quiesce(board, alpha, beta, white, ep)
        key = (h, depth)
        ent = self.tt.get(h)
        if ent and ent[0] >= depth:
            _, flag, sc, _mv = ent
            if flag == 0:
                return sc
            if flag == 1 and sc >= beta:
                return sc
            if flag == 2 and sc <= alpha:
                return sc
        # null move
        if not in_check and depth >= 3:
            sc = -self.negamax(board, depth - 3, -beta, -beta + 1, not white,
                               cast, -1, ply + 1, h ^ ZS)
            if sc >= beta:
                return beta
        moves = gen_legal(board, white, cast, ep)
        if not moves:
            return -MATE + ply if in_check else 0
        tt_mv = ent[3] if ent else 0
        def order(mv):
            s = 0
            if tt_mv and mv == tt_mv:
                s = 1 << 24
            elif board[mv[1]]:
                s = 1 << 20 + VAL[board[mv[1]].lower()]
            elif self.killers[ply][0] == mv:
                s = 1 << 19
            elif self.killers[ply][1] == mv:
                s = 1 << 18
            else:
                s = self.hist[mv[0]][mv[1]]
            return -s
        moves.sort(key=order)
        best = -INF
        best_mv = None
        for mv in moves:
            ep2 = (mv[0] + mv[1]) // 2 if mv[3] == 1 else -1
            h2 = h
            pc = board[mv[0]]
            h2 ^= ZP[PC_ID[pc]][mv[0]]
            h2 ^= ZP[PC_ID[mv[2].upper() if mv[2] else pc]][mv[1]]
            if board[mv[1]]:
                h2 ^= ZP[PC_ID[board[mv[1]]]][mv[1]]
            if mv[3] == 2:
                h2 ^= ZP[PC_ID[pc.lower() if pc.isupper() else pc.upper()]][mv[1] + 8 if pc.isupper() else mv[1] - 8]
            h2 ^= ZS
            h2 ^= ZC[cast] ^ ZC[cast_update(cast, mv[0], mv[1])]
            h2 ^= ZE[ep >> 3 if ep >= 0 else 8] ^ ZE[ep2 >> 3 if ep2 >= 0 else 8]
            undo = do(board, mv, ep)
            sc = -self.negamax(board, depth - 1, -beta, -alpha, not white,
                               cast_update(cast, mv[0], mv[1]), ep2, ply + 1, h2)
            undo_move(board, undo, mv)
            if sc > best:
                best = sc
                best_mv = mv
            if sc > alpha:
                alpha = sc
            if alpha >= beta:
                if not board[mv[1]] and self.killers[ply][0] != mv:
                    self.killers[ply][1] = self.killers[ply][0]
                    self.killers[ply][0] = mv
                if not board[mv[1]]:
                    self.hist[mv[0]][mv[1]] += depth * depth
                break
        flag = 0
        if best <= alpha:
            flag = 2
        elif best >= beta:
            flag = 1
        self.tt[h] = (depth, flag, best, best_mv)
        return best


# ----------------------------------------------------------------- engine ---

@register("qwen4-ub-iq4_xs-low-py")
class QwenLowPy(Engine):
    def __init__(self, seed=None, depth=None):
        self.rng = __import__("random").Random(seed)
        self.search = Searcher()
        self.budget = 0.09

    def choose(self, fen, turn, legal_moves, ply):
        white = turn == "white"
        board, _w, cast, ep = parse_fen(fen)
        moves = gen_legal(board, white, cast, ep)
        if not moves:
            return {"san": legal_moves[0]}
        if len(moves) == 1:
            mv = moves[0]
        else:
            self.search.deadline = time.time() + self.budget
            self.search.nodes = 0
            h = self._hash(board, white, cast, ep)
            best_mv = moves[0]
            best_sc = -INF
            for depth in range(1, 40):
                alpha = -INF
                local_best = None
                local_sc = -INF
                try:
                    for mv in moves:
                        h2 = self._child_hash(board, mv, h, white, cast, ep)
                        ep2 = (mv[0] + mv[1]) // 2 if mv[3] == 1 else -1
                        undo = do(board, mv, ep)
                        sc = -self.search.negamax(board, depth - 1, -INF, -alpha,
                                                  not white, cast, ep2, 1, h2)
                        undo_move(board, undo, mv)
                        if sc > local_sc:
                            local_sc = sc
                            local_best = mv
                        if sc > alpha:
                            alpha = sc
                    moves.sort(key=lambda m: (m != local_best,))
                    best_mv, best_sc = local_best, local_sc
                    if local_sc > MATE - 100 or local_sc < -MATE + 100:
                        break
                except Timeout:
                    if local_best is not None and local_sc > -INF:
                        best_mv, best_sc = local_best, local_sc
                    break
            mv = best_mv
        frm, to, promo, _f = mv
        out = {"from": FILES[frm & 7] + str(8 - (frm >> 3)),
               "to": FILES[to & 7] + str(8 - (to >> 3))}
        if promo:
            out["promotion"] = promo
        return out

    def _hash(self, board, white, cast, ep):
        h = 0
        for sq in range(64):
            pc = board[sq]
            if pc:
                h ^= ZP[PC_ID[pc]][sq]
        if not white:
            h ^= ZS
        h ^= ZC[cast]
        h ^= ZE[ep >> 3 if ep >= 0 else 8]
        return h

    def _child_hash(self, board, mv, h, white, cast, ep):
        frm, to, promo, flag = mv
        pc = board[frm]
        h ^= ZP[PC_ID[pc]][frm]
        np = promo.upper() if promo else pc
        h ^= ZP[PC_ID[np]][to]
        if board[to]:
            h ^= ZP[PC_ID[board[to]]][to]
        if flag == 2:
            h ^= ZP[PC_ID[pc.lower() if pc.isupper() else pc.upper()]][to + 8 if pc.isupper() else to - 8]
        h ^= ZS
        h ^= ZC[cast] ^ ZC[cast_update(cast, frm, to)]
        ep2 = (frm + to) // 2 if flag == 1 else -1
        h ^= ZE[ep >> 3 if ep >= 0 else 8] ^ ZE[ep2 >> 3 if ep2 >= 0 else 8]
        return h