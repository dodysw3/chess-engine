import assert from 'node:assert/strict';
import test from 'node:test';
import { legalRoot, Position, uci } from './position.ts';
import { MATE, Search } from './search.ts';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const KIWIPETE = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';
function perft(pos: Position, depth: number): number {
    if (!depth) return 1;
    let total = 0;
    for (const move of legalRoot(pos)) {
        assert(pos.make(move));
        total += perft(pos, depth - 1);
        pos.undo(move);
    }
    return total;
}
function state(p: Position): object {
    return {
        board: [...p.board], ids: [...p.ids], locations: [...p.locations], kings: [...p.kings], counts: [...p.counts],
        side: p.side, rights: p.rights, ep: p.ep, clock: p.halfmove, ply: p.ply, floor: p.nullFloor,
        mg: p.mg, eg: p.eg, phase: p.phase, low: p.low, high: p.high, pawn: p.pawn,
    };
}

test('start and Kiwipete perft', () => {
    const start = new Position(START), kiwi = new Position(KIWIPETE);
    assert.equal(perft(start, 4), 197281);
    assert.equal(perft(kiwi, 3), 97862);
});

test('make/undo preserves incremental state, including special moves', () => {
    for (const fen of [KIWIPETE, '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', '3r3k/4P3/8/8/8/8/2p5/K7 w - - 0 1']) {
        const pos = new Position(fen), before = state(pos);
        for (const m of legalRoot(pos)) {
            assert(pos.make(m));
            pos.undo(m);
            assert.deepEqual(state(pos), before, uci(m));
        }
        const floor = pos.makeNull();
        pos.undoNull(floor);
        assert.deepEqual(state(pos), before);
    }
});

test('pinned en passant does not change the repetition key', () => {
    const base = 'k3r3/8/8/3pP3/8/8/8/4K3 w - ';
    assert.deepEqual(state(new Position(base + 'd6')), state(new Position(base + '-')));
});

test('finds a queen sacrifice for mate in two, without mutating the root', () => {
    const pos = new Position('4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 16');
    const before = state(pos), result = new Search().choose(pos, legalRoot(pos), []);
    assert.equal(uci(result.move), 'b3b8');
    assert.equal(result.score, MATE - 3);
    assert.deepEqual(state(pos), before);
});

test('underpromotes to a rook rather than stalemating', () => {
    const pos = new Position('8/k1P5/2K5/8/8/8/8/8 w - - 0 1');
    const result = new Search().choose(pos, legalRoot(pos), []);
    assert.equal(uci(result.move), 'c7c8r');
    assert.equal(result.score, MATE - 3);
});

test('node-budget abort rolls the board back and returns a legal fallback', () => {
    const pos = new Position(KIWIPETE), moves = legalRoot(pos), before = state(pos);
    const result = new Search().choose(pos, moves, [], 16);
    assert(moves.includes(result.move));
    assert.equal(result.depth, 0);
    assert.deepEqual(state(pos), before);
});
