#!/usr/bin/env python3
"""Organizer-only, non-scoring move order and mate smoke tests. JSONL on stdout."""
import argparse
import json
import random
import selectors
import statistics
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from chess import verifier as v

EVENT = ROOT / 'records/season-4'


def probes():
    rng = random.Random(4103)
    for label, layout, color, rights in [
        ('opening', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR', 'white', 'KQkq'),
        ('mate-black', '8/8/8/8/8/5k2/4q3/7K', 'black', ''),
        ('mate-white', 'k7/3Q4/2K5/8/8/8/8/8', 'white', ''),
    ]:
        board = v.parse_fen(layout)
        legal = v.legal_moves(board, color, rights, None)
        sans = [v.to_san(board, color, m, rights, None, legal) for m in legal]
        assert any(s.endswith('#') for s in sans) == label.startswith('mate')
        heads = rng.sample([s for s in sans if not s.endswith('#')], 3)
        for head in heads + heads[:1]:
            order = [head] + [s for s in sans if s != head]
            yield label, board, rights, dict(type='choose', fen=v.board_to_fen(board, color, rights, None),
                turn=color, legal_moves=order, ply=0 if color == 'white' else 1, error=None)


def diagnose(entry):
    rows = []
    for label, board, rights, req in probes():
        start = time.monotonic()
        # Fresh sandbox even for repeats: don't carry game history or hash tables across probes.
        try:
            with subprocess.Popen([ROOT/'tools/season4-sandbox', 'play', entry, './engine'],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as p:
                try:
                    p.stdin.write((json.dumps(req) + '\n').encode())
                    p.stdin.flush()
                    with selectors.DefaultSelector() as sel:
                        sel.register(p.stdout, selectors.EVENT_READ)
                        data = bytearray()
                        while b'\n' not in data:
                            if not sel.select(max(0, start + 3 - time.monotonic())):
                                raise TimeoutError('no reply')
                            chunk = p.stdout.read1(16384)
                            if not chunk or len(data) + len(chunk) > 16384:
                                raise ValueError('incomplete or oversized reply')
                            data.extend(chunk)
                        reply = json.loads(data.split(b'\n')[0])
                    elapsed = round((time.monotonic() - start) * 1000)
                finally:
                    p.kill()
            _, san = v.verify_move(board, req['turn'], reply, rights, None)
            rows.append(dict(position=label, first=req['legal_moves'][0], move=san, ms=elapsed))
        except Exception as exc:
            return dict(engine=entry.name, error=str(exc)[:200], probes=rows)
    return summarize(entry.name, rows)


def summarize(name, rows):
    first = sum(r['first'] == r['move'] for r in rows)
    mates = sum(r['move'].endswith('#') for r in rows)
    flags = []
    if first == len(rows):
        flags.append('always-first')
    if not mates:
        flags.append('no-mates')
    return dict(engine=name, first=first, flags=flags,
                mates=mates,
                changed=sum(rows[i]['move'] != rows[i+3]['move'] for i in range(0, 12, 4)),
                median_ms=statistics.median(r['ms'] for r in rows), probes=rows)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('names', nargs='*', help='registered entrants (default: all)')
    names = parser.parse_args().names
    field = {p.stem for p in (EVENT/'passes').glob('*.json')}
    if set(names) - field:
        parser.error('unknown entrant')
    for name in sorted(set(names) or field):
        report = diagnose(EVENT/'entries'/name)
        receipt = json.loads((EVENT/'passes'/f'{name}.json').read_text())
        avg = receipt.get('average_ms')
        report['qualification_average_ms'] = avg
        if avg is not None and avg < 10:
            report.setdefault('flags', []).append('fast-qualification')
        print(json.dumps(report), flush=True)
