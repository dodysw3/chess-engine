package main

import (
	"testing"
	"time"
)

// bestMove runs the real search on fen for budget and returns the chosen root move.
func bestMove(t *testing.T, fen string, budget time.Duration) rootMove {
	t.Helper()
	p, err := parseFEN(fen)
	if err != nil {
		t.Fatalf("parse %q: %v", fen, err)
	}
	moves := p.legalMoves()
	roots := make([]rootMove, 0, len(moves))
	for _, m := range moves {
		roots = append(roots, rootMove{m: m, san: sanFor(p, m, moves)})
	}
	s := newSearcher(16)
	s.budget = budget
	return s.think(p, roots)
}

// Forced mates and unique best moves must be found exactly.
func TestExactBestMove(t *testing.T) {
	cases := []struct{ name, fen, want string }{
		{"rook to the back rank", "6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1", "Ra8#"},
		{"rook takes on the back rank", "2r3k1/5ppp/8/8/8/8/5PPP/2R3K1 w - - 0 1", "Rxc8#"},
		// exd5 wins the queen; Black's king then regains the pawn, so the line is a
		// draw, but every other move loses the queen outright.
		{"pawn takes a hanging queen", "4k3/8/8/3q4/4P3/8/8/4K3 w - - 0 1", "exd5"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := bestMove(t, c.fen, 300*time.Millisecond).san; got != c.want {
				t.Errorf("%s: got %s want %s", c.fen, got, c.want)
			}
		})
	}
}

// Material wins: several moves can be equally good, so check the search score
// rather than one exact move.
func TestMaterialWins(t *testing.T) {
	if testing.Short() {
		t.Skip("material cases are slow under -short")
	}
	cases := []struct {
		name string
		fen  string
		min  int // minimum root score in centipawns
	}{
		{"rook is won while the queen is attacked", "4k3/8/8/8/8/8/3r4/3QK3 w - - 0 1", 800},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			best := bestMove(t, c.fen, 300*time.Millisecond)
			if best.score < c.min {
				t.Errorf("%s: best %s scores %d, want >= %d", c.fen, best.san, best.score, c.min)
			}
		})
	}
}
