package main

import "testing"

func mustFEN(t *testing.T, fen string) Board {
	t.Helper()
	b, err := parseFEN(fen)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestStartPositionPerft(t *testing.T) {
	b := mustFEN(t, "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
	want := []uint64{1, 20, 400, 8902, 197281}
	for depth, expected := range want {
		if got := perft(b, depth); got != expected {
			t.Fatalf("perft(%d) = %d, want %d", depth, got, expected)
		}
	}
}

func TestCastlingAndEnPassantPerft(t *testing.T) {
	b := mustFEN(t, "r3k2r/p1ppqpb1/bn2pnp1/2pP4/1p2P3/2N2N2/PPQBBPPP/R3K2R w KQkq - 0 1")
	want := []uint64{45, 1947, 85877}
	for i, expected := range want {
		depth := i + 1
		if got := perft(b, depth); got != expected {
			t.Fatalf("kiwipete perft(%d) = %d, want %d", depth, got, expected)
		}
	}
}

func TestEnPassantPerft(t *testing.T) {
	b := mustFEN(t, "r3k2r/8/8/3pP3/8/8/8/R3K2R w KQkq d6 0 1")
	want := []uint64{28, 648, 16099}
	for i, expected := range want {
		depth := i + 1
		if got := perft(b, depth); got != expected {
			t.Fatalf("en-passant perft(%d) = %d, want %d", depth, got, expected)
		}
	}
}

func TestIncrementalHash(t *testing.T) {
	positions := []string{
		"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
		"r3k2r/8/8/3pP3/8/8/8/R3K2R w KQkq d6 0 1",
	}
	for _, fen := range positions {
		b := mustFEN(t, fen)
		for _, m := range b.legalMoves() {
			next := b.makeMove(m)
			if got := next.computeKey(); got != next.key {
				t.Fatalf("incremental key mismatch after %+v: %x != %x", m, next.key, got)
			}
		}
	}
}

func TestSANAndProtocolChoose(t *testing.T) {
	b := mustFEN(t, "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
	legal := b.legalMoves()
	wanted := map[string]bool{"e4": true, "Nf3": true, "a3": true}
	for _, m := range legal {
		delete(wanted, moveSAN(b, m, legal))
	}
	if len(wanted) != 0 {
		t.Fatalf("SAN generator missed: %v", wanted)
	}
	search := newSearch(10_000_000, 1)
	san, _, _ := choose(chooseRequest{FEN: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", LegalMoves: []string{"e4", "Nf3", "a3"}}, search, 2)
	if !wantedSAN([]string{"e4", "Nf3", "a3"}, san) {
		t.Fatalf("choose returned %q, not an input legal SAN", san)
	}
}

func TestPlayedPositionRepetitionTracking(t *testing.T) {
	search := newSearch(100_000_000, 1)
	search.notePosition(11, 0)
	search.notePosition(22, 2)
	search.notePosition(11, 4)
	search.path[0] = 11
	search.path[2] = 11
	if !search.isRepetition(11, 2) {
		t.Fatal("third occurrence was not recognized")
	}
	search.notePosition(33, 0)
	if len(search.gameHistory) != 0 {
		t.Fatal("new game did not clear repetition history")
	}
}

func TestFindsMateInOne(t *testing.T) {
	fen := "7k/8/5KQ1/8/8/8/8/8 w - - 0 1"
	b := mustFEN(t, fen)
	legal := b.legalMoves()
	sans := make([]string, 0, len(legal))
	for _, m := range legal {
		sans = append(sans, moveSAN(b, m, legal))
	}
	search := newSearch(200_000_000, 1)
	got, _, _ := choose(chooseRequest{FEN: fen, LegalMoves: sans}, search, 8)
	if got != "Qg7#" {
		t.Fatalf("mate-in-one choice = %q, want Qg7#", got)
	}
}

func wantedSAN(moves []string, san string) bool {
	for _, m := range moves {
		if m == san {
			return true
		}
	}
	return false
}
