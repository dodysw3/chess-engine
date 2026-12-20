package main

import "testing"

func perft(b Board, d int) int {
	if d == 0 {
		return 1
	}
	var l List
	b.gen(&l, false)
	total := 0
	for _, m := range l.moves[:l.n] {
		child := b
		if child.play(m) {
			total += perft(child, d-1)
		}
	}
	return total
}

func TestPerft(t *testing.T) {
	for _, test := range []struct {
		fen         string
		depth, want int
	}{
		{"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -", 4, 197281},
		{"r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -", 3, 97862},
		{"8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -", 4, 43238},
		{"r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq -", 3, 9467},
	} {
		if got := perft(parse(test.fen), test.depth); got != test.want {
			t.Errorf("%s: got %d want %d", test.fen, got, test.want)
		}
	}
}
