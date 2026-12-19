"""Single-writer game history. Backups belong only to the configured state file."""
import fcntl
import json
import os
from pathlib import Path
import sys
import tempfile
import time

STATE_FILE = Path(os.environ.get(
    "CHESS_STATE_FILE", Path(__file__).resolve().parent / "records" / "games.json"))
HISTORY_LIMIT = 24


def lock_writer(path):
    """Only one server can own a history, even on different HTTP ports."""
    path.parent.mkdir(parents=True, exist_ok=True)
    lock = path.with_name(path.name + ".lock").open("a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as exc:
        lock.close()
        raise RuntimeError(f"Another server is using {path}") from exc
    return lock


def _atomic_write(path, payload):
    # Session tokens are private. NamedTemporaryFile creates a mode-0600 file.
    tmp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    temp_path = Path(tmp.name)
    try:
        with tmp:
            tmp.write(payload)
            tmp.flush()
            os.fsync(tmp.fileno())
        temp_path.replace(path)
    finally:
        temp_path.unlink(missing_ok=True)


def _backups(path):
    return path.with_name(path.name + ".backups")


def _backup(path, payload, has_games):
    folder = _backups(path)
    folder.mkdir(mode=0o700, exist_ok=True)
    _atomic_write(folder / "latest.json", payload)
    # Retain the first nonempty save of each active hour, not every ply.
    hour = int(time.time() // 3600)
    snapshot = folder / f"hour-{hour:010d}.json"
    if has_games and not snapshot.exists():
        _atomic_write(snapshot, payload)
        for old in sorted(folder.glob("hour-*.json"), reverse=True)[HISTORY_LIMIT:]:
            old.unlink()


def save(path, games, tokens):
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({"games": games, "tokens": tokens}).encode()
    _atomic_write(path, payload)
    _backup(path, payload, bool(games))


def _decode(payload):
    data = json.loads(payload)
    if (not isinstance(data, dict) or not isinstance(data.get("games"), dict)
            or not isinstance(data.get("tokens"), dict)):
        raise ValueError("invalid games or tokens mapping")
    for game in data["games"].values():
        if (not isinstance(game, dict) or not isinstance(game.get("board"), list)
                or len(game["board"]) != 64 or game.get("turn") not in ("white", "black")
                or game.get("status") not in ("active", "check", "draw", "stalemate", "checkmate", "resigned")
                or not {"fen", "plies", "updated", "winner"} <= game.keys()):
            raise ValueError("invalid game record")
    for session in data["tokens"].values():
        if (not isinstance(session, list) or len(session) != 2
                or not isinstance(session[0], str) or session[1] not in ("white", "black")):
            raise ValueError("invalid session record")
    return data


def load(path):
    folder = _backups(path)
    if not path.exists() and not folder.exists():
        # A new store has no history to recover. Never scan unrelated seasons.
        return {"games": {}, "tokens": {}}
    candidates = [path, folder / "latest.json"]
    candidates.extend(sorted(folder.glob("hour-*.json"), reverse=True))
    for candidate in candidates:
        try:
            payload = candidate.read_bytes()
            data = _decode(payload)
        except (FileNotFoundError, ValueError) as exc:
            print(f"Cannot load {candidate}: {exc}", file=sys.stderr)
            continue
        if candidate != path:
            if path.exists():
                path.replace(path.with_name(f"{path.name}.corrupt-{time.time_ns()}"))
            _atomic_write(path, payload)
            print(f"Recovered {path} from {candidate}", file=sys.stderr)
        # Cover legacy primary files even before the first move after upgrade.
        _backup(path, payload, bool(data["games"]))
        return data
    raise RuntimeError(f"No valid game history for {path}; refusing to start empty")
