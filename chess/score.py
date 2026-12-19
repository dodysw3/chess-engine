"""Neutral position evaluation, shared by the server and the battle runner.

Not engine-specific: the score shown to viewers is computed here, from the
board alone. evaluate(board) -> centipawns, positive = white better.

Classical hand-crafted evaluation (cf. chessprogramming.org Evaluation /
Evaluation Function Draft, Tsvetkov's Little Chess Evaluation Compendium):
material + piece-square tables (tapered mg/eg), bishop pair, pawn structure
(doubled / isolated / passed), rooks on open files and the 7th rank, king
pawn-shield safety, and piece mobility.
"""

VAL = {1: 100, 2: 320, 3: 330, 4: 500, 5: 900, 6: 0}
PHASE = {2: 1, 3: 1, 4: 2, 5: 4, 6: 0}

# piece-square tables, a8-first (index 0 = a8), white perspective
PST_P = (
    0, 0, 0, 0, 0, 0, 0, 0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
    5, 5, 10, 25, 25, 10, 5, 5,
    0, 0, 0, 20, 20, 0, 0, 0,
    5, -5, -10, 0, 0, -10, -5, 5,
    5, 10, 10, -20, -20, 10, 10, 5,
    0, 0, 0, 0, 0, 0, 0, 0)
PST_N = (
    -50, -40, -30, -30, -30, -30, -40, -50,
    -40, -20, 0, 0, 0, 0, -20, -40,
    -30, 0, 10, 15, 15, 10, 0, -30,
    -30, 5, 15, 20, 20, 15, 5, -30,
    -30, 0, 15, 20, 20, 15, 0, -30,
    -30, 5, 10, 15, 15, 10, 5, -30,
    -40, -20, 0, 5, 5, 0, -20, -40,
    -50, -40, -30, -30, -30, -30, -40, -50)
PST_B = (
    -20, -10, -10, -10, -10, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 10, 10, 5, 0, -10,
    -10, 5, 5, 10, 10, 5, 5, -10,
    -10, 0, 10, 10, 10, 10, 0, -10,
    -10, 10, 10, 10, 10, 10, 10, -10,
    -10, 5, 0, 0, 0, 0, 5, -10,
    -20, -10, -10, -10, -10, -10, -10, -20)
PST_R = (
    0, 0, 0, 0, 0, 0, 0, 0,
    5, 10, 10, 10, 10, 10, 10, 5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    0, 0, 0, 5, 5, 0, 0, 0)
PST_Q = (
    -20, -10, -10, -5, -5, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 5, 5, 5, 0, -10,
    -5, 0, 5, 5, 5, 5, 0, -5,
    0, 0, 5, 5, 5, 5, 0, -5,
    -10, 5, 5, 5, 5, 5, 0, -10,
    -10, 0, 5, 0, 0, 0, 0, -10,
    -20, -10, -10, -5, -5, -10, -10, -20)
PST_K_MG = (
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -30, -30, -40, -40, -30, -30, -20,
    -10, -20, -20, -20, -20, -20, -20, -10,
    20, 20, 0, 0, 0, 0, 20, 20,
    20, 30, 10, 0, 0, 10, 30, 20)
PST_K_EG = (
    -50, -40, -30, -20, -20, -30, -40, -50,
    -30, -20, -10, 0, 0, -10, -20, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -30, 0, 0, 0, 0, -30, -30,
    -50, -30, -30, -30, -30, -30, -30, -50)
PST = (None, PST_P, PST_N, PST_B, PST_R, PST_Q, PST_K_MG)
PST_EG = (None, PST_P, PST_N, PST_B, PST_R, PST_Q, PST_K_EG)

# Passed-pawn bonus by advancement (1 = on rank 2 ... 6 = on rank 7).
PASS_MG = (0, 4, 8, 16, 32, 58, 100, 0)
PASS_EG = (0, 8, 16, 32, 60, 100, 160, 0)

_KNIGHT = ((-2, -1), (-2, 1), (-1, -2), (-1, 2),
           (1, -2), (1, 2), (2, -1), (2, 1))
_DIAG = ((1, 1), (1, -1), (-1, 1), (-1, -1))
_ORTH = ((1, 0), (-1, 0), (0, 1), (0, -1))


def _unit_white(c):
    """(piece unit 1-6, is_white) for a board cell; None for empty."""
    if not c:
        return None
    if isinstance(c, int):
        return c & 7, c < 8
    return "PNBRQK".index(c.upper()) + 1, c.isupper()


def evaluate(board):
    """Centipawns, white-positive, from a 64-list board (0 = a8)."""
    mg = eg = phase = 0
    bishops = [0, 0]
    pawns = [[], []]          # pawns[0] white, [1] black: rows per file
    kings = [None, None]
    rooks = [[], []]
    mob = [0, 0]
    for s in range(64):
        uw = _unit_white(board[s]) if s < len(board) else None
        if uw is None:
            continue
        u, white = uw
        side = 0 if white else 1
        idx = s if white else s ^ 56
        sg = 1 if white else -1
        r, f = divmod(s, 8)
        if u == 1:
            mg += sg * (VAL[1] + PST_P[idx])
            eg += sg * (VAL[1] + PST_P[idx])
            pawns[side].append((f, r))
        else:
            phase += PHASE[u]
            mg += sg * (VAL[u] + PST[u][idx])
            eg += sg * (VAL[u] + PST_EG[u][idx])
            if u == 3:
                bishops[side] += 1
            elif u == 5:
                rooks[side].append(s)
            elif u == 6:
                kings[side] = s
            # mobility: squares attacked (sliders stop at the first blocker)
            if u == 2:
                for dr, df in _KNIGHT:
                    rr, ff = r + dr, f + df
                    if 0 <= rr < 8 and 0 <= ff < 8:
                        mob[side] += 1
            elif u in (3, 4, 5):
                dirs = _DIAG if u == 3 else _ORTH if u == 4 else _DIAG + _ORTH
                for dr, df in dirs:
                    rr, ff = r + dr, f + df
                    while 0 <= rr < 8 and 0 <= ff < 8:
                        mob[side] += 1
                        if board[rr * 8 + ff]:
                            break
                        rr += dr
                        ff += df
    phase = phase if phase < 24 else 24
    if bishops[0] >= 2:
        mg += 30
        eg += 40
    if bishops[1] >= 2:
        mg -= 30
        eg -= 40

    # --- pawn structure -------------------------------------------------
    for side in (0, 1):
        sg = 1 if side == 0 else -1
        per_file = {}
        for f, r in pawns[side]:
            per_file.setdefault(f, []).append(r)
        foe = pawns[1 - side]
        for f, rows in per_file.items():
            n = len(rows)
            if n > 1:  # doubled
                mg += sg * -10 * (n - 1)
                eg += sg * -20 * (n - 1)
            adj = (f > 0 and per_file.get(f - 1)) or (f < 7 and per_file.get(f + 1))
            if not adj:  # isolated, per pawn
                mg += sg * -12 * n
                eg += sg * -18 * n
            for r in rows:  # passed: no enemy pawn ahead on this/adjacent files
                passed = True
                for ff in (f - 1, f, f + 1):
                    if ff < 0 or ff > 7:
                        continue
                    for (pf, pr) in foe:
                        if pf == ff and ((pr < r) if side == 0 else (pr > r)):
                            passed = False
                            break
                    if not passed:
                        break
                if passed:
                    adv = (7 - r) if side == 0 else r
                    mg += sg * PASS_MG[adv]
                    eg += sg * PASS_EG[adv]

    # --- rooks: open files, seventh rank --------------------------------
    for side in (0, 1):
        sg = 1 if side == 0 else -1
        own = {f for f, _ in pawns[side]}
        anyp = {f for f, _ in pawns[0]} | {f for f, _ in pawns[1]}
        for s in rooks[side]:
            f = s % 8
            r = s // 8
            if f not in anyp:
                mg += sg * 14
                eg += sg * 8
            elif f not in own:
                mg += sg * 7
            if (r == 1 and side == 0) or (r == 6 and side == 1):
                mg += sg * 15
                eg += sg * 10

    # --- king safety (middlegame): pawn shield + open files near king ---
    for side in (0, 1):
        k = kings[side]
        if k is None:
            continue
        sg = 1 if side == 0 else -1
        r, f = divmod(k, 8)
        shield = 0
        for ff in (f - 1, f, f + 1):
            if ff < 0 or ff > 7:
                continue
            for rr in ((r - 1, r - 2) if side == 0 else (r + 1, r + 2)):
                if 0 <= rr < 8 and board[rr * 8 + ff] and \
                        _unit_white(board[rr * 8 + ff])[1] == (side == 0):
                    shield += 1
        mg += sg * (10 if shield >= 3 else 0 if shield == 2
                    else -12 if shield == 1 else -25)
        for ff in (f - 1, f, f + 1):
            if 0 <= ff < 8 and ff not in anyp:
                mg += sg * -8

    # --- mobility --------------------------------------------------------
    mg += (mob[0] - mob[1]) // 2
    eg += (mob[0] - mob[1]) // 4

    return (mg * phase + eg * (24 - phase)) // 24


def win_probs(cp):
    """Centipawns (white-positive) -> (white, black) win probabilities."""
    pw = 1.0 / (1.0 + 10 ** (-cp / 400.0))
    return pw, 1.0 - pw