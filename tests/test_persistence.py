"""Ratings and recovery tests, always using disposable storage."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import game_store
import server
from elo import compute_elo


class Ratings(unittest.TestCase):
    def test_only_completed_games_are_scored(self):
        players = {"white": "A", "black": "B"}
        games = {status: {"players": players, "status": status, "winner": None}
                 for status in ("active", "check", "stalemate", "draw", "checkmate", "unknown")}
        games["error"] = {"players": players, "status": "draw", "end_reason": "engine error"}
        rows, skipped = compute_elo(games)
        self.assertEqual(skipped, 5)
        self.assertEqual([(r["games"], r["draws"], r["rating"]) for r in rows],
                         [(2, 2, 1500), (2, 2, 1500)])


class GameStorage(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "games.json"
        self.folder = self.path.with_name("games.json.backups")
        self.enterContext(patch.multiple(server, STATE_FILE=self.path, GAMES={}, TOKENS={},
                                         _LOADED_PATH=None))

    def test_only_one_server_can_write_a_history(self):
        with game_store.lock_writer(self.path):
            with self.assertRaises(RuntimeError):
                game_store.lock_writer(self.path)
        game_store.lock_writer(self.path).close()

    def test_save_requires_load(self):
        self.path.write_bytes(b"do not overwrite")
        with self.assertRaises(RuntimeError):
            server.save_state()
        self.assertEqual(self.path.read_bytes(), b"do not overwrite")

    def test_unrecoverable_state_is_not_overwritten(self):
        for broken in (b"truncated", b"{}", b'{"games":[],"tokens":{}}',
                       b'{"games":{"g":{}},"tokens":{}}'):
            self.path.write_bytes(broken)
            with self.assertRaises(RuntimeError):
                server.load_state()
            self.assertEqual(self.path.read_bytes(), broken)
            self.assertFalse(self.folder.exists())

    def test_legacy_history_backed_up_on_startup(self):
        original = {"games": {}, "tokens": {}}
        self.path.write_text(json.dumps(original))
        server.load_state()
        self.assertEqual(json.loads((self.folder / "latest.json").read_bytes()), original)
        self.path.unlink()
        (self.folder / "latest.json").unlink()
        with self.assertRaises(RuntimeError):
            server.load_state()

    def test_rotated_snapshots_restore_games_and_sessions(self):
        server.load_state()
        with patch.object(game_store, "HISTORY_LIMIT", 2):
            for hour in range(3):
                with patch.object(game_store.time, "time", return_value=hour * 3600):
                    server.new_game()
        snapshots = sorted(self.folder.glob("hour-*.json"))
        self.assertEqual(len(snapshots), 2)
        expected = json.loads(snapshots[0].read_bytes())
        self.assertEqual(len(expected["games"]), 2)
        self.path.write_bytes(b"bad primary")
        (self.folder / "latest.json").write_bytes(b"bad mirror")
        snapshots[-1].write_bytes(b"bad snapshot")
        server.load_state()
        self.assertEqual(server.GAMES, expected["games"])
        self.assertEqual(server.TOKENS, {k: tuple(v) for k, v in expected["tokens"].items()})
        self.assertEqual(next(self.path.parent.glob("games.json.corrupt-*")).read_bytes(),
                         b"bad primary")


if __name__ == "__main__":
    unittest.main()
