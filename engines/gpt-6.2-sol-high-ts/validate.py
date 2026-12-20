"""Verify an external engine directly using the repository's legal-move oracle."""
import argparse
import json
from pathlib import Path
import random
import selectors
import subprocess
import time

from verify import (START_FEN, board_to_fen, legal_moves, parse_fen, sq_name,
                    status_of, to_san, verify_move)

ROOT = Path(__file__).resolve().parent
SPECIAL = [
    START_FEN,
    'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1',
    'r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1',
    '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1',
    'k3r3/8/8/3pP3/8/8/8/4K3 w - d6 0 1',  # pinned en passant
    '3r3k/4P3/8/8/8/8/2p5/K7 w - - 0 1',
    '4k3/8/1N6/8/8/8/1N3N2/4K3 w - - 0 1',  # rank/file/full disambiguation
]
AUDIT = """
import {createInterface} from 'node:readline';
import {Position, legalRoot, bindSan, uci} from './position.ts';
for await (const line of createInterface({input: process.stdin})) {
    const {fen, sans} = JSON.parse(line);
    const pos = new Position(fen), legal = legalRoot(pos);
    const bound = bindSan(pos, legal, sans);
    console.log(JSON.stringify({legal: legal.map(uci), bindings: [...bound].map(([m, s]) => [uci(m), s])}));
}
"""


def state(fen):
    parts = fen.split()
    return parse_fen(fen), 'black' if parts[1] in ('b', 'black') else 'white', parts[2], parts[3]


def options(fen):
    board, turn, rights, target = state(fen)
    moves = legal_moves(board, turn, rights, target)
    return {sq_name(m[0]) + sq_name(m[1]) + (m[2] or ''):
            to_san(board, turn, m, rights, target, moves) for m in moves}


def audit():
    rng = random.Random(72913)
    fens = SPECIAL.copy()
    for start in SPECIAL:
        for _ in range(3):
            fen = start
            for _ in range(36):
                candidates = list(options(fen).values())
                if not candidates:
                    break
                after, _ = verify_move(*state(fen)[:2], {'san': rng.choice(candidates)}, *state(fen)[2:])
                fen = board_to_fen(*after)
                fens.append(fen)
    move_sets = [options(fen) for fen in fens]
    requests = [json.dumps({'fen': fen, 'sans': list(moves.values())}) for fen, moves in zip(fens, move_sets)]
    result = subprocess.run(['node', '--input-type=module', '-e', AUDIT],
                            input='\n'.join(requests) + '\n', text=True, stdout=subprocess.PIPE,
                            check=True, cwd=ROOT, timeout=20)
    for fen, moves, line in zip(fens, move_sets, result.stdout.splitlines(), strict=True):
        ts = json.loads(line)
        assert sorted(moves) == sorted(ts['legal']), (fen, moves, ts)
        assert moves == dict(ts['bindings']), (fen, moves, ts)
    print(f'Verifier parity: {len(fens)} positions', flush=True)


def game(seed, color):
    rng, record = random.Random(seed), []
    board, turn, rights, ep = state(START_FEN)
    halfmove, timings = 0, []
    with subprocess.Popen(['sh', 'run.sh'], cwd=ROOT, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True, bufsize=1) as engine, selectors.DefaultSelector() as sel:
        sel.register(engine.stdout, selectors.EVENT_READ)
        try:
            for ply in range(250):
                result = status_of(board, turn, rights, ep, halfmove)
                if result in ('checkmate', 'stalemate', 'draw'):
                    return result, turn, record, timings
                fen = board_to_fen(board, turn, rights, ep)
                if seed % 2:
                    fen += f' {halfmove} {ply // 2 + 1}'  # exercise both FEN forms
                sans = list(options(fen).values())
                if turn == color:
                    request = {'type': 'choose', 'fen': fen, 'turn': turn, 'legal_moves': sans, 'ply': ply}
                    start = time.perf_counter()
                    engine.stdin.write(json.dumps(request) + '\n')
                    engine.stdin.flush()
                    assert sel.select(timeout=1), f'No reply at ply {ply}'
                    reply = json.loads(engine.stdout.readline())
                    timings.append(1000 * (time.perf_counter() - start))
                    san = reply['san']
                    assert reply['type'] == 'move' and san in sans, (fen, reply)
                else:
                    san = rng.choice(sans)
                (board, turn, rights, ep), verified = verify_move(board, turn, {'san': san}, rights, ep)
                assert san == verified
                halfmove = 0 if san[0].islower() or 'x' in san else halfmove + 1
                record.append(san)
            return 'max_ply', turn, record, timings
        finally:
            engine.stdin.close()
            engine.wait(timeout=2)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--games', type=int, default=4)
    ap.add_argument('--seed', type=int, default=42)
    args = ap.parse_args()
    audit()
    for i in range(args.games):
        color = ('white', 'black')[i % 2]
        end, turn, record, timings = game(args.seed + i, color)
        result = ('loss' if color == turn else 'win') if end == 'checkmate' else 'draw'
        print(f'{color}: {result} ({end}, {len(record)} plies), '
              f'{sum(timings) / len(timings):.1f} ms/move average, {max(timings):.1f} ms max', flush=True)
        if i == 0:
            replay = game(args.seed, color)[2]
            assert record == replay, 'Seeded replay diverged'
            print('Deterministic replay: OK', flush=True)


if __name__ == '__main__':
    main()
