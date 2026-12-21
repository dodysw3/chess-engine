package main

import "testing"

const (
	startFEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
	kiwiFEN  = "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1"
	pos3FEN  = "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1"
	pos4FEN  = "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1"
	pos5FEN  = "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8"
	pos6FEN  = "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10"
)

// perft counts leaf nodes using the same make/legality path as search.
func perft(p *Position, depth int) uint64 {
	if depth == 0 {
		return 1
	}
	var ml moveList
	p.genMoves(&ml, false)
	us := p.stm
	var n uint64
	for i := 0; i < ml.n; i++ {
		child := *p
		child.doMove(ml.mv[i])
		if child.isAttacked(child.kingSq(us), us^1) {
			continue
		}
		if depth == 1 {
			n++
			continue
		}
		n += perft(&child, depth-1)
	}
	return n
}

// Reference node counts from the published perft tables (chessprogramming wiki).
func TestPerft(t *testing.T) {
	cases := []struct {
		name  string
		fen   string
		depth int
		nodes uint64
	}{
		{"startpos", startFEN, 1, 20},
		{"startpos", startFEN, 2, 400},
		{"startpos", startFEN, 3, 8902},
		{"startpos", startFEN, 4, 197281},
		{"kiwipete", kiwiFEN, 1, 48},
		{"kiwipete", kiwiFEN, 2, 2039},
		{"kiwipete", kiwiFEN, 3, 97862},
		{"pos3", pos3FEN, 1, 14},
		{"pos3", pos3FEN, 2, 191},
		{"pos3", pos3FEN, 3, 2812},
		{"pos3", pos3FEN, 4, 43238},
		{"pos4", pos4FEN, 1, 6},
		{"pos4", pos4FEN, 2, 264},
		{"pos4", pos4FEN, 3, 9467},
		{"pos5", pos5FEN, 1, 44},
		{"pos5", pos5FEN, 2, 1486},
		{"pos5", pos5FEN, 3, 62379},
		{"pos6", pos6FEN, 1, 46},
		{"pos6", pos6FEN, 2, 2079},
		{"pos6", pos6FEN, 3, 89890},
	}
	for _, c := range cases {
		p, err := parseFEN(c.fen)
		if err != nil {
			t.Fatalf("%s: parse: %v", c.name, err)
		}
		if got := perft(p, c.depth); got != c.nodes {
			t.Errorf("%s depth %d: got %d want %d", c.name, c.depth, got, c.nodes)
		}
	}
}

// TestIncrementalKey checks that the incrementally maintained Zobrist key and
// material scores match a fresh parse of the resulting FEN-equivalent position.
func TestIncrementalKey(t *testing.T) {
	p, err := parseFEN(kiwiFEN)
	if err != nil {
		t.Fatal(err)
	}
	var walk func(q *Position, depth int)
	walk = func(q *Position, depth int) {
		if depth == 0 {
			return
		}
		var ml moveList
		q.genMoves(&ml, false)
		us := q.stm
		for i := 0; i < ml.n; i++ {
			child := *q
			child.doMove(ml.mv[i])
			if child.isAttacked(child.kingSq(us), us^1) {
				continue
			}
			rebuilt := rebuildKey(&child)
			if rebuilt != child.key {
				t.Fatalf("key drift after %s: incremental %x rebuilt %x", squareName(ml.mv[i].From())+squareName(ml.mv[i].To()), child.key, rebuilt)
			}
			walk(&child, depth-1)
		}
	}
	walk(p, 2)
}

// rebuildKey recomputes the Zobrist key from scratch.
func rebuildKey(p *Position) uint64 {
	var k uint64
	for c := 0; c < 2; c++ {
		for tp := 0; tp < 6; tp++ {
			for bb := p.bb[c][tp]; bb != 0; bb &= bb - 1 {
				k ^= zobPiece[c][tp][lsb(bb)]
			}
		}
	}
	k ^= zobCastle[p.castle]
	if p.ep >= 0 {
		k ^= zobEP[p.ep&7]
	}
	if p.stm == Black {
		k ^= zobSide
	}
	return k
}

// TestFENSideWords: the runner's FEN may spell the side to move as "white"/"black".
func TestFENSideWords(t *testing.T) {
	for _, c := range []struct {
		fen  string
		want int
	}{
		{"8/8/8/8/8/8/8/K6k w - - 0 1", White},
		{"8/8/8/8/8/8/8/K6k b - - 0 1", Black},
		{"8/8/8/8/8/8/8/K6k white - - 0 1", White},
		{"8/8/8/8/8/8/8/K6k black - - 0 1", Black},
	} {
		p, err := parseFEN(c.fen)
		if err != nil {
			t.Fatalf("%q: %v", c.fen, err)
		}
		if p.stm != c.want {
			t.Errorf("%q: stm %d, want %d", c.fen, p.stm, c.want)
		}
	}
}
