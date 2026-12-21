package main

import "testing"

func perft(b *board, depth int) int {
	if depth == 0 {
		return 1
	}
	var l moveList
	b.generate(&l, false)
	n := 0
	for _, m := range l.moves[:l.n] {
		next := *b
		if next.play(m) {
			n += perft(&next, depth-1)
		}
	}
	return n
}
func TestKPK(t *testing.T) {
	n := 0
	for c := range kpk {
		for p := range kpk[c] {
			for _, wins := range kpk[c][p] {
				n += count(wins)
			}
		}
	}
	if n != 111282 {
		t.Fatalf("expected 111282 normalized KPK wins, got %d", n)
	}
	for _, tc := range []struct {
		fen string
		win bool
	}{
		{"k7/P7/K7/8/8/8/8/8 w - -", false},
		{"8/8/8/8/8/7k/7p/7K b - -", false},
		{"8/4P3/4K3/8/8/8/8/k7 w - -", true},
		{"7K/8/8/8/8/3k4/3p4/8 b - -", true},
	} {
		b := parse(tc.fen)
		if b.pawnWins() != tc.win {
			t.Error(tc.fen)
		}
	}
}

func TestPerft(t *testing.T) {
	for _, tc := range []struct {
		fen         string
		depth, want int
	}{
		{initial, 4, 197281},
		{"r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -", 3, 97862},
		{"8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -", 4, 43238},
		{"r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq -", 3, 9467},
		{"rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ -", 3, 62379},
	} {
		b := parse(tc.fen)
		if n := perft(&b, tc.depth); n != tc.want {
			t.Errorf("perft(%s, %d)=%d want %d", tc.fen, tc.depth, n, tc.want)
		}
	}
}
