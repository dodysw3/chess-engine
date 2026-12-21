package main

import (
	"testing"
	"time"
)

func TestTactics(t *testing.T) {
	s := new(engine)
	for _, tc := range []struct{ fen, want string }{
		// Smothered mate: Qg8+ Rxg8 Nf7#.
		{"5r1k/6pp/7N/3Q4/8/8/8/K7 w - - 0 1", "Qg8"},
		// Légal's mate: ...Bxd1 Bxf7+ Ke7 Nd5#.
		{"rn1qkbnr/ppp2ppp/3p4/4N3/2B1P3/2N5/PPPP1PPP/R1BbK2R w KQkq - 0 1", "Bxf7"},
		// The Opera Game, after ...Nxd7.
		{"4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 1", "Qb8"},
	} {
		b := parse(tc.fen)
		legal := b.legal()
		start := time.Now()
		m := s.think(&b, legal, nodeBudget, start.Add(time.Second))
		got := b.san(m, legal)
		t.Logf("%s d%d score %d nodes %d in %s", got, s.depth, s.score, s.nodes, time.Since(start))
		if got != tc.want || s.score < mateRange {
			t.Errorf("%s: expected mate starting with %s, got %s", tc.fen, tc.want, got)
		}
	}
}
