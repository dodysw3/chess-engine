package main

import "testing"

func TestSuppliedSAN(t *testing.T) {
	g := new(game)
	for _, tc := range []struct{ fen, san string }{
		// A restricted legal list takes precedence over the opening book.
		{initial, "a3"},
		{"4k3/8/8/3pP3/8/8/8/4K3 white  d6 0 1", "exd6"},
		{"r3k2r/8/8/8/8/8/8/4K3 b kq -", "O-O-O"},
		{"8/2P1k3/8/8/8/8/8/4K3 w - -", "c8=N+"},
		{"4k3/8/8/8/8/8/8/1N2KN2 w - -", "Nbd2"},
		{"4k3/8/8/8/8/R7/8/R3K3 w - -", "R3a2"},
	} {
		b := parse(tc.fen)
		legal := b.legal()
		found := false
		for _, m := range legal {
			stem := b.san(m, legal)
			if stem == tc.san || stem+"+" == tc.san {
				found = true
			}
		}
		if !found {
			t.Errorf("%s missing %s", tc.fen, tc.san)
		}
		if got := g.choose(request{Fen: tc.fen, Legal: []string{tc.san}}); got != tc.san {
			t.Errorf("expected %s, got %s", tc.san, got)
		}
	}
}

func TestStalemate(t *testing.T) {
	s := new(engine)
	b := parse("7k/5Q2/6K1/8/8/8/8/8 b - -")
	s.limit = 1000
	if v := s.quiesce(&b, 1, -inf, inf); v != 0 {
		t.Errorf("stalemate scored %d", v)
	}
}
