"""Time-limit behaviour: deadline expiry, winner-less draw, move rejection."""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402


class ExpireUnit(unittest.TestCase):
    def test_new_game_sets_deadline(self):
        with patch.object(server, "save_state"), patch.object(server, "GAMES", {}), \
                patch.object(server, "TOKENS", {}):
            _, g, _ = server.new_game(time_limit=300)
        self.assertEqual(g["time_limit"], 300)
        self.assertAlmostEqual(g["deadline"], g["created"] + 300, delta=1)

    def test_expire_flips_to_winnerless_draw(self):
        g = {"status": "active", "winner": None, "deadline": time.time() - 1,
             "updated": 0}
        self.assertTrue(server._expire(g, time.time()))
        self.assertEqual(g["status"], "draw")
        self.assertIsNone(g["winner"])

    def test_expire_skips_finished_and_untimed(self):
        g = {"status": "checkmate", "winner": "white", "deadline": 0}
        self.assertFalse(server._expire(g, time.time() + 10))
        g2 = {"status": "active", "deadline": None}
        self.assertFalse(server._expire(g2, time.time()))

    def test_game_view_reports_remaining(self):
        now = time.time()
        g = {"fen": "", "board": [], "turn": "white", "status": "active",
             "plies": 0, "winner": None, "time_limit": 60,
             "deadline": now + 30, "updated": now}
        v = server.game_view("g_x", g, now=now)
        self.assertAlmostEqual(v["time_remaining"], 30, delta=1)


class EndToEnd(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.state_file = Path(tmp.name) / "games.json"
        cls.start_server()
        cls.addClassCleanup(cls.stop_server)

    @classmethod
    def start_server(cls):
        cls.proc = subprocess.Popen(
            [sys.executable, str(ROOT / "server.py"), "0", "--ws-port", "0", "--no-reload"],
            env={**os.environ, "CHESS_STATE_FILE": str(cls.state_file)},
            stdout=subprocess.PIPE, text=True)
        line = cls.proc.stdout.readline()
        if not line.startswith("Chess API on :"):
            cls.stop_server()
            raise RuntimeError(f"test server failed to start: {line}")
        cls.port = int(line.split(":", 1)[1].split()[0])

    @classmethod
    def stop_server(cls):
        cls.proc.terminate()
        cls.proc.wait(timeout=5)
        cls.proc.stdout.close()

    def _req(self, method, path, body=None, headers=None):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=json.dumps(body).encode() if body is not None else None,
            method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"null")

    def test_elo_survives_restart_and_recovery(self):
        _, created = self._req("POST", "/games", {"white": "fixtureA", "black": "fixtureB"})
        self.assertEqual(self._req("GET", "/elo")[1]["ratings"], [])
        for color, san in [("white", "f3"), ("black", "e5"), ("white", "g4"), ("black", "Qh4#")]:
            token = created["sessions"][color]["token"]
            status, game = self._req("POST", f"/games/{created['id']}/moves", {"san": san},
                                     {"X-Session-Token": token})
            self.assertEqual(status, 200)
        self.assertEqual(game["status"], "checkmate")
        scores = self._req("GET", "/elo")[1]
        self.assertEqual([r["rating"] for r in scores["ratings"]], [1516, 1484])
        original = self.state_file.read_bytes()
        for fault in ("restart", "missing", "corrupt"):
            self.stop_server()
            if fault == "missing":
                self.state_file.unlink()
            elif fault == "corrupt":
                self.state_file.write_bytes(b"{invalid")
            self.start_server()
            self.assertEqual(self._req("GET", "/elo")[1], scores)
            self.assertEqual(self.state_file.read_bytes(), original)

    def test_game_expires_to_draw_and_rejects_moves(self):
        st, created = self._req("POST", "/games", {"time_limit": 1})
        self.assertEqual(st, 201)
        gid = created["id"]
        tok = created["sessions"]["white"]["token"]
        # still active before the deadline
        st, g = self._req("GET", f"/games/{gid}")
        self.assertEqual(g["status"], "active")
        time.sleep(1.5)
        # expires on read: draw, no winner
        st, g = self._req("GET", f"/games/{gid}")
        self.assertEqual(g["status"], "draw")
        self.assertIsNone(g["winner"])
        self.assertEqual(g["time_remaining"], 0)
        # moves rejected once time is up
        st, err = self._req("POST", f"/games/{gid}/moves",
                            {"san": "e4"}, {"X-Session-Token": tok})
        self.assertEqual(st, 409)
        self.assertEqual(err["error"]["code"], "game_over")

    def test_bad_time_limit_rejected(self):
        st, err = self._req("POST", "/games", {"time_limit": 0})
        self.assertEqual(st, 400)
        st, err = self._req("POST", "/games", {"time_limit": "abc"})
        self.assertEqual(st, 400)

    def test_no_time_limit_means_no_deadline(self):
        st, created = self._req("POST", "/games", {})
        self.assertEqual(st, 201)
        self.assertIsNone(created["deadline"])
        self.assertIsNone(created["time_remaining"])


if __name__ == "__main__":
    unittest.main()
