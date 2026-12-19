#!/usr/bin/env python3
"""Chess API — minimal server.

Introspection:
  GET /openapi.json  machine-readable spec
  GET /docs          interactive docs (Swagger UI over the spec)

Game endpoints are live against an in-memory store; moves commit only
after passing chess.verifier. Zero dependencies beyond the stdlib.

Run: python3 server.py [port] [--no-reload]   (default 8080)
WebSocket push: ws://host:<port+1> broadcasts the games list on every
change (requires the `websockets` library; HTTP polling still works).
Watches server.py, chess/*.py, watch.html and openapi/*.json; restarts the
process on change. Set CHESS_STATE_FILE to override records/games.json.
"""
import asyncio
import json
import os
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from chess.verifier import (START_FEN, IllegalMove, parse_fen, board_to_fen,
                            verify_move, status_of, legal_moves,
                            insufficient_material)
from engines.base import discover, get as get_engine, _REGISTRY
from chess.score import evaluate, win_probs
from elo import compute_elo
import game_store

discover()  # import every engines/*/engine.py so @register runs

SPEC = json.loads((Path(__file__).parent / "openapi" / "openapi.json").read_text())
WATCH_HTML = (Path(__file__).parent / "watch.html").read_text()
LEADERBOARD_HTML = (Path(__file__).parent / "leaderboard.html").read_text()

DOCS_HTML = """<!doctype html>
<html><head><meta charset="utf-8"><title>Chess API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css">
</head><body><div id="swagger"></div>
<script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:"/openapi.json",dom_id:"#swagger"});</script>
</body></html>"""

# id -> game state
GAMES = {}
# token -> (game_id, color)
TOKENS = {}

STATE_FILE = game_store.STATE_FILE
_LOADED_PATH = None
_STATE_LOCK = threading.Lock()

# --- WebSocket push (optional; degrades to polling if unavailable) ---
try:
    import websockets
except ImportError:
    websockets = None
_WS_LOOP = None
_WS_CLIENTS = set()


def _ws_broadcast_sync(payload):
    if _WS_LOOP is None or not _WS_CLIENTS:
        return
    fut = asyncio.run_coroutine_threadsafe(_ws_broadcast(payload), _WS_LOOP)
    fut.add_done_callback(lambda f: f.exception() and sys.stderr.write(
        "ws broadcast error: %r\n" % f.exception()))


async def _ws_broadcast(payload):
    dead = set()
    for ws in list(_WS_CLIENTS):
        try:
            await ws.send(payload)
        except Exception:
            dead.add(ws)
    for ws in dead:
        _WS_CLIENTS.discard(ws)


async def _ws_handler(ws):
    _WS_CLIENTS.add(ws)
    await ws.send(json.dumps([game_view(gid, g) for gid, g in GAMES.items()]))
    try:
        async for _ in ws:  # client messages ignored
            pass
    finally:
        _WS_CLIENTS.discard(ws)


WS_PORT = None  # set in main; substituted into watch.html


def start_ws(port):
    loop = asyncio.new_event_loop()

    async def main():
        async with websockets.serve(_ws_handler, "0.0.0.0", port):
            await asyncio.Future()

    def run():
        global _WS_LOOP
        asyncio.set_event_loop(loop)
        _WS_LOOP = loop
        loop.run_until_complete(main())

    threading.Thread(target=run, daemon=True).start()


def save_state():
    with _STATE_LOCK:
        if _LOADED_PATH != STATE_FILE:
            raise RuntimeError("Call load_state() before writing game history")
        game_store.save(STATE_FILE, GAMES, TOKENS)
    _ws_broadcast_sync(json.dumps([game_view(gid, g) for gid, g in GAMES.items()]))


def load_state():
    global _LOADED_PATH
    with _STATE_LOCK:
        _LOADED_PATH = None
        data = game_store.load(STATE_FILE)
        GAMES.clear()
        GAMES.update(data["games"])
        TOKENS.clear()
        TOKENS.update({t: tuple(v) for t, v in data["tokens"].items()})
        _LOADED_PATH = STATE_FILE


def game_view(gid, g, now=None):
    now = now if now is not None else time.time()
    deadline = g.get("deadline")
    cp = evaluate(g["board"])
    pw, pb = win_probs(cp)
    return {
        "score": {"cp": cp, "white": round(pw, 4), "black": round(pb, 4)},
        "id": gid,
        "fen": g["fen"],
        "board": g["board"],
        "turn": g["turn"],
        "status": g["status"],
        "end_reason": g.get("end_reason"),
        "moves": g["plies"],
        "winner": g["winner"],
        "time_limit": g.get("time_limit"),
        "deadline": deadline,
        "time_remaining": (max(0.0, deadline - now) if deadline else None),
        "history": g.get("history", []),
        "players": g.get("players", {"white": None, "black": None}),
        "created": g.get("created", g["updated"]),
        "updated": g["updated"],
    }


def _expire(g, now):
    """Flip an unfinished game past its deadline to a winner-less draw."""
    if (g.get("deadline") and g["status"] in ("active", "check")
            and now >= g["deadline"]):
        g["status"] = "draw"
        g["winner"] = None
        g["end_reason"] = "time"
        g["updated"] = now
        return True
    return False


def expire_due_games():
    """Expire every game whose time limit has run out. Returns changed ids."""
    now = time.time()
    changed = [gid for gid, g in GAMES.items() if _expire(g, now)]
    if changed:
        save_state()
    return changed


def _expire_loop():
    while True:
        time.sleep(1)
        try:
            expire_due_games()
        except Exception as e:  # keep the thread alive
            sys.stderr.write("expire error: %r\n" % e)


def new_game(time_limit=None, white=None, black=None):
    gid = "g_" + secrets.token_hex(8)
    board = parse_fen(START_FEN)
    now = time.time()
    sfen = board_to_fen(board, "white", "KQkq", None)
    g = {"board": board, "fen": sfen,
         "reps": {sfen: 1},
         "turn": "white", "castling": "KQkq", "ep": None, "plies": 0,
         "status": "active", "winner": None, "end_reason": None,
         "history": [],
         "time_limit": time_limit,
         "deadline": (now + time_limit) if time_limit else None,
         # player names; default to the engine/color name when unset
         "players": {"white": white, "black": black},
         "halfmove": 0,
         "created": now, "updated": now}
    sessions = {}
    for color in ("white", "black"):
        tok = color[0] + "_" + secrets.token_hex(8)
        TOKENS[tok] = (gid, color)
        sessions[color] = {"token": tok, "url": f"/play/{gid}?color={color}&token={tok}"}
    GAMES[gid] = g
    save_state()
    return gid, g, sessions


def resets_clock(san):
    """50-move rule: pawn moves and captures reset the halfmove clock."""
    return san[0].islower() or "x" in san or "=" in san


def san_list(g):
    from chess.verifier import to_san
    mv = legal_moves(g["board"], g["turn"], g["castling"], g["ep"])
    return [to_san(g["board"], g["turn"], m, g["castling"], g["ep"], mv)
            for m in mv]


def play_engine_game(gid, g, wname, bname, depth):
    """Play one game to completion with two registered engines."""
    import inspect

    def make(name):
        cls = _REGISTRY[name]
        opts = {}
        if "depth" in inspect.signature(cls.__init__).parameters:
            opts["depth"] = depth
        return get_engine(name, **opts)

    white, black = make(wname), make(bname)
    while g["status"] in ("active", "check") and g["plies"] < 400:
        color = g["turn"]
        eng = white if color == "white" else black
        err = None
        for attempt in range(3):  # rejected move: let the engine retry/fix
            try:
                if err is not None and "error" in inspect.signature(eng.choose).parameters:
                    mv = eng.choose(g["fen"], color, san_list(g), g["plies"], err)
                else:
                    mv = eng.choose(g["fen"], color, san_list(g), g["plies"])
                (g["board"], g["turn"], g["castling"], g["ep"]), san = \
                    verify_move(g["board"], color, mv, g["castling"], g["ep"])
                break
            except IllegalMove as exc:
                err = f"illegal move {mv!r}: {exc}"
                print(f"[illegal move] game {gid} ply {g['plies']} "
                      f"{eng.name}: {err} (attempt {attempt + 1}/3)", file=sys.stderr)
            except Exception as exc:
                import traceback
                print(f"[engine error] game {gid} ply {g['plies']} "
                      f"{wname} vs {bname}: {exc!r}", file=sys.stderr)
                traceback.print_exc()
                g["status"] = "draw"  # engine error: stop, no winner
                g["end_reason"] = "engine error"
                save_state()
                return
        else:
            g["status"] = "draw"  # 3 rejected moves: stop, no winner
            g["end_reason"] = "engine error"
            break
        g["plies"] += 1
        g["updated"] = time.time()
        g["halfmove"] = 0 if resets_clock(san) else g["halfmove"] + 1
        g["history"].append({"ply": g["plies"], "san": san, "fen": ""})
        g["fen"] = board_to_fen(g["board"], g["turn"], g["castling"], g["ep"])
        g["history"][-1]["fen"] = g["fen"]
        g["history"][-1]["cp"] = evaluate(g["board"])
        g["status"] = status_of(g["board"], g["turn"], g["castling"], g["ep"],
                                g["halfmove"])
        reps = g.setdefault("reps", {})
        reps[g["fen"]] = reps.get(g["fen"], 0) + 1
        if g["status"] in ("active", "check") and reps[g["fen"]] >= 3:
            g["status"] = "draw"  # threefold repetition (FIDE 9.5)
            g["end_reason"] = "threefold repetition"
        if g["status"] == "checkmate":
            g["winner"] = "black" if g["turn"] == "white" else "white"
            g["end_reason"] = "checkmate"
        elif g["status"] == "stalemate":
            g["end_reason"] = "stalemate"
        elif g["status"] == "draw" and not g.get("end_reason"):
            g["end_reason"] = ("insufficient material"
                               if insufficient_material(g["board"])
                               else "50-move rule")
        save_state()  # per-ply broadcast so watchers see score move to move
    if g["status"] in ("active", "check"):
        g["status"] = "draw"  # ply cap: no draw rules in the engine, so stop
        g["end_reason"] = "move cap"
    save_state()


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json"):
        if isinstance(body, bytes):
            raw = body
        elif isinstance(body, str):
            raw = body.encode()
        else:
            raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _err(self, code, ecode, msg):
        self._send(code, {"error": {"code": ecode, "message": msg}})

    def _json_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n))
        except json.JSONDecodeError:
            return None

    def do_GET(self):
        if self.path == "/openapi.json":
            self._send(200, SPEC)
        elif self.path == "/docs":
            self._send(200, DOCS_HTML, "text/html")
        elif self.path == "/watch":
            raw = WATCH_HTML.replace("{{WS_PORT}}", str(WS_PORT)).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)
        elif self.path == "/leaderboard":
            raw = LEADERBOARD_HTML.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)
        elif self.path == "/engines":
            return self._send(200, {"engines": sorted(_REGISTRY)})
        elif self.path == "/elo":
            rows, skipped = compute_elo(GAMES)
            return self._send(200, {"ratings": rows, "skipped": skipped})
        elif self.path == "/games":
            expire_due_games()
            self._send(200, [game_view(gid, g) for gid, g in GAMES.items()])
        elif self.path.startswith("/games/"):
            parts = self.path.strip("/").split("/")
            if len(parts) != 2 and len(parts) != 3:
                return self._err(404, "not_found", "no such game")
            gid = parts[1]
            g = GAMES.get(gid)
            if g is None:
                return self._err(404, "not_found", "no such game")
            _expire(g, time.time())
            if len(parts) == 3:
                if parts[2] == "legal-moves":
                    return self._send(200, {"moves": self._san_list(g)})
                if parts[2] == "moves":
                    return self._send(200, {"moves": g.get("history", [])})
                return self._err(404, "not_found", "no such game")
            self._send(200, game_view(gid, g))
        else:
            self._err(501, "not_implemented", "See /docs for the API.")

    def _san_list(self, g):
        from chess.verifier import to_san
        mv = legal_moves(g["board"], g["turn"], g["castling"], g["ep"])
        return [to_san(g["board"], g["turn"], m, g["castling"], g["ep"], mv) for m in mv]

    def do_POST(self):
        if self.path == "/games":
            body = self._json_body()
            if body is None:
                return self._err(400, "bad_request", "invalid JSON body")
            white = body.get("white")
            black = body.get("black")
            for v in (white, black):
                if v is not None and not isinstance(v, str):
                    return self._err(400, "bad_request",
                                     "white/black must be strings")
            time_limit = body.get("time_limit")
            if time_limit is not None:
                if (not isinstance(time_limit, (int, float))
                        or isinstance(time_limit, bool) or time_limit <= 0):
                    return self._err(400, "bad_request",
                                     "time_limit must be a positive number of seconds")
            gid, g, sessions = new_game(time_limit, white, black)
            view = game_view(gid, g)
            view["sessions"] = sessions
            return self._send(201, view)
        if self.path == "/battles":
            body = self._json_body()
            if body is None:
                return self._err(400, "bad_request", "invalid JSON body")
            wname, bname = body.get("white"), body.get("black")
            n = body.get("games", 1)
            depth = body.get("depth", 2)
            if wname not in _REGISTRY or bname not in _REGISTRY:
                return self._err(400, "bad_request",
                                 f"unknown engine: have {sorted(_REGISTRY)}")
            if not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= 8:
                return self._err(400, "bad_request", "games must be 1-8")
            made = []
            for i in range(n):
                gid, g, _ = new_game(None, wname, bname)
                made.append(gid)
                threading.Thread(
                    target=play_engine_game, args=(gid, g, wname, bname, depth),
                    daemon=True).start()
            return self._send(201, {"games": made})
        parts = self.path.strip("/").split("/")  # games / id / action
        if len(parts) != 3 or parts[0] != "games":
            return self._err(501, "not_implemented", "See /docs for the API.")
        gid, action = parts[1], parts[2]
        g = GAMES.get(gid)
        if g is None:
            return self._err(404, "not_found", "no such game")

        if action == "moves":
            tok = self.headers.get("X-Session-Token")
            sess = TOKENS.get(tok)
            if sess is None or sess[0] != gid:
                return self._err(401, "bad_token", "unknown session token")
            color = sess[1]
            body = self._json_body()
            if body is None:
                return self._err(400, "bad_request", "invalid JSON body")
            _expire(g, time.time())
            if g["status"] in ("checkmate", "stalemate", "draw", "resigned"):
                return self._err(409, "game_over", "game is over")
            if color != g["turn"]:
                return self._err(403, "not_your_color",
                                 f"token is {color}, {g['turn']} to move")
            try:
                (g["board"], g["turn"], g["castling"], g["ep"]), san = \
                    verify_move(g["board"], color, body, g["castling"], g["ep"])
            except IllegalMove as e:
                return self._err(409 if e.code == "illegal_move" else 400,
                                 e.code, str(e))
            g["plies"] += 1
            g["updated"] = time.time()
            g["halfmove"] = 0 if resets_clock(san) else g["halfmove"] + 1
            g["history"].append({"ply": g["plies"], "san": san, "fen": g["fen"]})
            g["fen"] = board_to_fen(g["board"], g["turn"], g["castling"], g["ep"])
            g["history"][-1]["fen"] = g["fen"]
            g["history"][-1]["cp"] = evaluate(g["board"])
            g["status"] = status_of(g["board"], g["turn"], g["castling"], g["ep"],
                                    g["halfmove"])
            reps = g.setdefault("reps", {})
            reps[g["fen"]] = reps.get(g["fen"], 0) + 1
            if g["status"] in ("active", "check") and reps[g["fen"]] >= 3:
                g["status"] = "draw"  # threefold repetition (FIDE 9.5)
                g["end_reason"] = "threefold repetition"
            if g["status"] == "checkmate":
                g["winner"] = "black" if g["turn"] == "white" else "white"
                g["end_reason"] = "checkmate"
            elif g["status"] == "stalemate":
                g["end_reason"] = "stalemate"
            elif g["status"] == "draw" and not g.get("end_reason"):
                g["end_reason"] = ("insufficient material"
                                   if insufficient_material(g["board"])
                                   else "50-move rule")
            save_state()
            return self._send(200, game_view(gid, g))

        if action == "draw":
            if g["status"] not in ("active", "check"):
                return self._err(409, "game_over", "game is over")
            g["status"] = "draw"  # draw by agreement
            g["end_reason"] = "agreement"
            g["updated"] = time.time()
            save_state()
            return self._send(200, game_view(gid, g))

        if action == "legal-moves":
            return self._send(200, {"moves": self._san_list(g)})

        return self._err(501, "not_implemented", "See /docs for the API.")

    def do_DELETE(self):
        parts = self.path.strip("/").split("/")
        if len(parts) == 2 and parts[0] == "games" and parts[1] in GAMES:
            gid = parts[1]
            GAMES.pop(gid)
            for t in [t for t, (gid2, _) in TOKENS.items() if gid2 == gid]:
                TOKENS.pop(t)
            save_state()
            self.send_response(204)
            self.end_headers()
        else:
            self._err(404, "not_found", "no such game")

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))


def _watched_files():
    root = Path(__file__).parent
    yield root / "server.py"
    yield root / "game_store.py"
    yield root / "elo.py"
    yield root / "watch.html"
    yield root / "leaderboard.html"
    yield root / "external.json"
    yield from (root / "chess").glob("*.py")
    yield from (root / "openapi").glob("*.json")


def _mtimes():
    return {str(p): p.stat().st_mtime for p in _watched_files() if p.exists()}


def _watch_and_restart():
    last = _mtimes()
    while True:
        time.sleep(0.5)
        cur = _mtimes()
        if cur != last:
            changed = [f for f in cur if cur[f] != last.get(f)]
            sys.stderr.write("reload: %s — restarting\n"
                             % ", ".join(os.path.basename(f) for f in changed))
            sys.stderr.flush()
            os.execv(sys.executable, [sys.executable, str(Path(__file__).resolve())]
                     + sys.argv[1:])


if __name__ == "__main__":
    argv = sys.argv[1:]
    ws_port = None
    if "--ws-port" in argv:
        i = argv.index("--ws-port")
        ws_port = int(argv[i + 1])
        del argv[i:i + 2]
    args = [a for a in argv if a != "--no-reload"]
    port = int(args[0]) if args else 8080
    WS_PORT = ws_port if ws_port is not None else port + 1
    httpd = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    state_lock = game_store.lock_writer(STATE_FILE)  # held until process exit or exec
    load_state()
    # resume engine games interrupted by a restart (threads don't survive exec)
    for gid, g in GAMES.items():
        p = g.get("players") or {}
        if (g["status"] in ("active", "check")
                and p.get("white") in _REGISTRY
                and p.get("black") in _REGISTRY):
            threading.Thread(target=play_engine_game,
                             args=(gid, g, p["white"], p["black"], 2),
                             daemon=True).start()
    print(f"Chess API on :{httpd.server_port} — docs at /docs "
          f"({len(GAMES)} game(s) restored)", flush=True)
    if "--no-reload" not in argv:
        threading.Thread(target=_watch_and_restart, daemon=True).start()
    if websockets is not None:
        start_ws(WS_PORT)
        print(f"WebSocket push on :{WS_PORT}")
    threading.Thread(target=_expire_loop, daemon=True).start()
    httpd.serve_forever()
