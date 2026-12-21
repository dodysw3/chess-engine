package main

import "testing"

// The runner may send halfmove 0 every time, so the engine keeps its own
// 50-move clock from consecutive requests.
func TestTrackHalfmove(t *testing.T) {
	e := &engineState{}
	step := func(fen string, ply, fenHalf int) int {
		p, err := parseFEN(fen)
		if err != nil {
			t.Fatal(err)
		}
		p.halfmove = fenHalf // what the runner sent
		e.trackHalfmove(p, ply)
		return p.halfmove
	}
	// Quiet plies: the clock advances by the ply count, whatever the FEN says.
	if got := step("4k3/8/8/8/8/8/8/4K2R w - - 0 1", 0, 0); got != 0 {
		t.Fatalf("first request: halfmove %d, want 0", got)
	}
	if got := step("5k2/8/8/8/8/8/8/4K2R w - - 0 1", 2, 0); got != 2 {
		t.Errorf("after two quiet plies: halfmove %d, want 2", got)
	}
	if got := step("5k2/8/8/8/8/8/8/4K1R1 w - - 0 1", 4, 0); got != 4 {
		t.Errorf("after four quiet plies: halfmove %d, want 4", got)
	}
	// A pawn move resets the clock.
	if got := step("5k2/8/8/8/4P3/8/8/4K1R1 w - - 0 1", 6, 0); got != 0 {
		t.Errorf("after a pawn move: halfmove %d, want 0", got)
	}
	// A retry of the same position keeps the clock.
	if got := step("5k2/8/8/8/4P3/8/8/4K1R1 w - - 0 1", 6, 0); got != 0 {
		t.Errorf("retry: halfmove %d, want 0", got)
	}
	// A new game (ply counter restarts) falls back to the FEN's own clock.
	e.lastPly = 6
	if got := step("4k3/8/8/8/8/8/8/4K2R w - - 7 1", 0, 7); got != 7 {
		t.Errorf("new game: halfmove %d, want the FEN's 7", got)
	}
}
