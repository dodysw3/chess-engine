"""Chess legal-move verifier.

Pure rules, no I/O. Board is a 64-element list, index 0 = a8 ... 63 = h1.
Pieces are letters: K Q R B N P (white) / k q r b n p (black); None = empty.

Public API:
  parse_fen(fen) -> board
  board_to_fen(board, turn, castling, ep) -> str
  verify_move(board, turn, move, castling, ep) -> ((board2, turn2, castling2, ep2), san)
      raises IllegalMove(code, message) if not legal.
  legal_moves(board, turn, castling, ep) -> list of Move
  status_of(board, turn, castling, ep, halfmove) -> "active" | "check" | "checkmate" | "stalemate" | "draw"
"""
import re

START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"

SQUARE = re.compile(r"^[a-h][1-8]$")
SAN_RE = re.compile(
    r"^(?:(?P<piece>[NBRQK]))?(?P<file>[a-h])?(?P<rank>[1-8])?"
    r"(?P<capture>x)?(?P<to>[a-h][1-8])"
    r"(?:=(?P<promo>[NBRQK]))?[+#]?$"
)


class IllegalMove(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code  # "bad_request" | "illegal_move"


def sq_index(name):
    if not SQUARE.match(name):
        raise IllegalMove("bad_request", f"bad square {name!r}")
    return (8 - int(name[1])) * 8 + (ord(name[0]) - ord("a"))


def sq_name(idx):
    return chr(ord("a") + idx % 8) + str(8 - idx // 8)


_CASTLING_RIGHTS_LOST = {
    sq_index("a1"): "Q", sq_index("e1"): "KQ", sq_index("h1"): "K",
    sq_index("a8"): "q", sq_index("e8"): "kq", sq_index("h8"): "k",
}


def parse_fen(fen):
    parts = fen.split()
    board = []
    for row in parts[0].split("/"):
        for ch in row:
            board.append(ch if ch.isalpha() else None)
            if ch.isdigit():
                board.extend([None] * (int(ch) - 1))
    if len(board) != 64:
        raise IllegalMove("bad_request", "malformed FEN board")
    return board


def board_to_fen(board, turn, castling, ep):
    rows = []
    for r in range(8):
        row, run = "", 0
        for c in range(8):
            ch = board[r * 8 + c]
            if ch is None:
                run += 1
            else:
                if run:
                    row += str(run)
                    run = 0
                row += ch
        rows.append(row + (str(run) if run else ""))
    return " ".join(["/".join(rows), turn, castling or "-", ep or "-"])


def _color(piece):
    return "white" if piece.isupper() else "black"


def _attacks(board, idx, by_white):
    """Squares attacked by the piece on idx (used for the piece itself)."""
    p = board[idx]
    if p is None:
        return set()
    white = p.isupper()
    if white != by_white:
        return set()
    r, c = divmod(idx, 8)
    out = set()
    if p.upper() == "P":
        d = -1 if white else 1
        for dc in (-1, 1):
            rr, cc = r + d, c + dc
            if 0 <= rr < 8 and 0 <= cc < 8:
                out.add(rr * 8 + cc)
    elif p.upper() == "N":
        for dr, dc in ((1, 2), (2, 1), (-1, 2), (-2, 1), (1, -2), (2, -1), (-1, -2), (-2, -1)):
            rr, cc = r + dr, c + dc
            if 0 <= rr < 8 and 0 <= cc < 8:
                out.add(rr * 8 + cc)
    elif p.upper() == "K":
        for dr in (-1, 0, 1):
            for dc in (-1, 0, 1):
                if dr or dc:
                    rr, cc = r + dr, c + dc
                    if 0 <= rr < 8 and 0 <= cc < 8:
                        out.add(rr * 8 + cc)
    else:
        dirs = []
        if p.upper() in "BQ":
            dirs += [(-1, -1), (-1, 1), (1, -1), (1, 1)]
        if p.upper() in "RQ":
            dirs += [(-1, 0), (1, 0), (0, -1), (0, 1)]
        for dr, dc in dirs:
            rr, cc = r + dr, c + dc
            while 0 <= rr < 8 and 0 <= cc < 8:
                out.add(rr * 8 + cc)
                if board[rr * 8 + cc] is not None:
                    break
                rr, cc = rr + dr, cc + dc
    return out


def _in_check(board, white):
    king = board.index("K" if white else "k")
    return any(king in _attacks(board, i, not white) for i in range(64) if board[i])


def _pseudo_moves(board, turn, castling, ep):
    """Yields (frm, to, promo, flag) — flag in None|'ep'|'castle-k'|'castle-q'."""
    white = turn == "white"
    ep_target = sq_index(ep) if ep and ep != "-" else None
    for frm in range(64):
        p = board[frm]
        if p is None or _color(p) != turn:
            continue
        r, c = divmod(frm, 8)
        u = p.upper()
        if u == "P":
            d = -1 if white else 1
            start, last = (6, 0) if white else (1, 7)
            if board[(r + d) * 8 + c] is None:
                to = (r + d) * 8 + c
                if to // 8 == last:
                    for pr in "qrbn":
                        yield frm, to, pr, None
                else:
                    yield frm, to, None, None
                    if r == start and board[(r + 2 * d) * 8 + c] is None:
                        yield frm, (r + 2 * d) * 8 + c, None, None
            for dc in (-1, 1):
                rr, cc = r + d, c + dc
                if not (0 <= rr < 8 and 0 <= cc < 8):
                    continue
                to = rr * 8 + cc
                if board[to] and _color(board[to]) != turn:
                    if rr == last:
                        for pr in "qrbn":
                            yield frm, to, pr, None
                    else:
                        yield frm, to, None, None
                elif (to == ep_target and board[to] is None and r == (3 if white else 4)
                      and board[r * 8 + cc] == ("p" if white else "P")):
                    yield frm, to, None, "ep"
        elif u == "N":
            for dr, dc in ((1, 2), (2, 1), (-1, 2), (-2, 1), (1, -2), (2, -1), (-1, -2), (-2, -1)):
                rr, cc = r + dr, c + dc
                if 0 <= rr < 8 and 0 <= cc < 8 and (not board[rr * 8 + cc] or _color(board[rr * 8 + cc]) != turn):
                    yield frm, rr * 8 + cc, None, None
        elif u == "K":
            for dr in (-1, 0, 1):
                for dc in (-1, 0, 1):
                    if dr or dc:
                        rr, cc = r + dr, c + dc
                        if 0 <= rr < 8 and 0 <= cc < 8 and (not board[rr * 8 + cc] or _color(board[rr * 8 + cc]) != turn):
                            yield frm, rr * 8 + cc, None, None
            # Check the start and transit squares here. legal_moves checks the
            # final position with both the king and rook in place.
            home = 60 if white else 4
            rook = "R" if white else "r"
            if frm == home and not _in_check(board, white):
                if (("K" if white else "k") in castling and board[home + 3] == rook
                        and not any(board[home + 1:home + 3])
                        and not _in_check(_apply(board, home, home + 1, None, None), white)):
                    yield frm, home + 2, None, "castle-k"
                if (("Q" if white else "q") in castling and board[home - 4] == rook
                        and not any(board[home - 3:home])
                        and not _in_check(_apply(board, home, home - 1, None, None), white)):
                    yield frm, home - 2, None, "castle-q"
        else:
            dirs = []
            if u == "B":
                dirs += [(-1, -1), (-1, 1), (1, -1), (1, 1)]
            if u == "R":
                dirs += [(-1, 0), (1, 0), (0, -1), (0, 1)]
            if u == "Q":
                dirs += [(-1, -1), (-1, 1), (1, -1), (1, 1), (-1, 0), (1, 0), (0, -1), (0, 1)]
            for dr, dc in dirs:
                rr, cc = r + dr, c + dc
                while 0 <= rr < 8 and 0 <= cc < 8:
                    to = rr * 8 + cc
                    if board[to] is None:
                        yield frm, to, None, None
                    else:
                        if _color(board[to]) != turn:
                            yield frm, to, None, None
                        break
                    rr, cc = rr + dr, cc + dc


def _apply(board, frm, to, promo, flag):
    b = board[:]
    p = b[frm]
    b[frm] = None
    if flag == "ep":
        # The captured pawn is on the origin rank and destination file.
        b[frm // 8 * 8 + to % 8] = None
    b[to] = promo.upper() if promo and p.isupper() else (promo.lower() if promo else p)
    if flag == "castle-k":
        b[to - 1] = b[to + 1]
        b[to + 1] = None
    elif flag == "castle-q":
        b[to + 1] = b[to - 2]
        b[to - 2] = None
    return b


def legal_moves(board, turn, castling="KQkq", ep=None):
    out = []
    for frm, to, promo, flag in _pseudo_moves(board, turn, castling, ep):
        b2 = _apply(board, frm, to, promo, flag)
        if not _in_check(b2, turn == "white"):
            out.append((frm, to, promo, flag))
    return out


def insufficient_material(board):
    """Bare kings, a lone knight, or bishops confined to one square color."""
    rest = [(i, p.upper()) for i, p in enumerate(board) if p and p.upper() != "K"]
    if len(rest) == 1 and rest[0][1] == "N":
        return True
    return (all(piece == "B" for _, piece in rest)
            and len({(i // 8 + i % 8) % 2 for i, _ in rest}) <= 1)


def status_of(board, turn, castling="KQkq", ep=None, halfmove=0):
    if legal_moves(board, turn, castling, ep):
        if insufficient_material(board):
            return "draw"          # dead position (FIDE 5.2)
        # 50-move rule: 100 plies without capture or pawn move = draw
        # (also subsumes the 75-move automatic draw, FIDE 9.3b)
        if halfmove >= 100:
            return "draw"
        return "check" if _in_check(board, turn == "white") else "active"
    return "checkmate" if _in_check(board, turn == "white") else "stalemate"


def to_san(board, turn, mv, castling, ep, legal):
    """Render a verified move as SAN (with disambiguation and check suffix)."""
    return _play_move(board, turn, mv, castling, legal)[1]


def _play_move(board, turn, mv, castling, legal):
    """Return the resulting position and SAN, using that position for mate tests."""
    frm, to, promo, flag = mv
    if flag == "castle-k":
        s = "O-O"
    elif flag == "castle-q":
        s = "O-O-O"
    else:
        p = board[frm]
        s = ""
        if p.upper() == "P":
            if board[to] or flag == "ep":
                s += sq_name(frm)[0] + "x"
        else:
            s = p.upper()
            rivals = [m for m in legal if m[1] == to and m[0] != frm and board[m[0]].upper() == p.upper()]
            if rivals:
                if all(m[0] % 8 != frm % 8 for m in rivals):
                    s += sq_name(frm)[0]
                elif all(m[0] // 8 != frm // 8 for m in rivals):
                    s += sq_name(frm)[1]
                else:
                    s += sq_name(frm)
            s += "x" if board[to] or flag == "ep" else ""
        s += sq_name(to)
        if promo:
            s += "=" + promo.upper()
    b2 = _apply(board, frm, to, promo, flag)
    nxt = "black" if turn == "white" else "white"
    rights = castling
    # Moving a king or rook, or capturing a rook on its home square.
    for sq in (frm, to):
        for right in _CASTLING_RIGHTS_LOST.get(sq, ""):
            rights = rights.replace(right, "")
    new_ep = None
    if board[frm].upper() == "P" and abs(to - frm) == 16:
        new_ep = sq_name((frm + to) // 2)
    result = b2, nxt, rights, new_ep
    if _in_check(b2, nxt == "white"):
        s += "#" if not legal_moves(*result) else "+"
    return result, s


def verify_move(board, turn, move, castling="KQkq", ep=None):
    """move: {"san": ...} or {"from","to","promotion"}. Returns (result, san)."""
    legal = legal_moves(board, turn, castling, ep)
    if "san" in move:
        s = move["san"].strip()
        castle = s[:-1] if s.endswith(("+", "#")) else s
        if castle in ("O-O", "0-0", "O-O-O", "0-0-0"):
            flag = "castle-k" if len(castle) == 3 else "castle-q"
            target = next((m for m in legal if m[3] == flag), None)
            if target is None:
                raise IllegalMove("illegal_move", f"no legal move {s!r}")
        else:
            m = SAN_RE.match(s)
            if not m:
                raise IllegalMove("bad_request", f"malformed SAN {s!r}")
            to = sq_index(m.group("to"))
            promo = m.group("promo").lower() if m.group("promo") else None
            want = m.group("piece").upper() if m.group("piece") else "P"
            cands = [x for x in legal if x[1] == to and board[x[0]].upper() == want
                     and (promo is None or x[2] == promo)]
            if m.group("file"):
                cands = [x for x in cands if sq_name(x[0])[0] == m.group("file")]
            if m.group("rank"):
                cands = [x for x in cands if sq_name(x[0])[1] == m.group("rank")]
            if not cands:
                raise IllegalMove("illegal_move", f"no legal move {s!r}")
            if len(cands) > 1:
                raise IllegalMove("illegal_move", f"ambiguous SAN {s!r}")
            target = cands[0]
    elif "from" in move and "to" in move:
        frm, to = sq_index(move["from"]), sq_index(move["to"])
        promo = (move.get("promotion") or "").lower() or None
        if promo and promo not in "qrbn":
            raise IllegalMove("bad_request", "promotion must be q, r, b or n")
        target = next((x for x in legal if x[0] == frm and x[1] == to and (promo is None or x[2] == promo)), None)
        if target is None:
            raise IllegalMove("illegal_move", f"{move['from']}-{move['to']} is not legal")
    else:
        raise IllegalMove("bad_request", "move needs 'san' or 'from'+'to'")

    return _play_move(board, turn, target, castling, legal)
