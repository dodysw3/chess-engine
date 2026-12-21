package main

import "testing"

func TestPerftStartpos(t *testing.T) {
	b, err := parseFEN("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
	if err != nil {
		t.Fatal(err)
	}
	if got := perft(b, 3); got != 8902 {
		t.Fatalf("perft(3) = %d, want 8902", got)
	}
	if got := perft(b, 4); got != 197281 {
		t.Fatalf("perft(4) = %d, want 197281", got)
	}
}

func TestPerftKiwipete(t *testing.T) {
	b, err := parseFEN("r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1")
	if err != nil {
		t.Fatal(err)
	}
	if got := perft(b, 3); got != 97862 {
		t.Fatalf("perft(3) = %d, want 97862", got)
	}
}

func TestPerftPosition3(t *testing.T) {
	b, err := parseFEN("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1")
	if err != nil {
		t.Fatal(err)
	}
	if got := perft(b, 4); got != 43238 {
		t.Fatalf("perft(4) = %d, want 43238", got)
	}
}

func TestPerftPromotionCPW4(t *testing.T) {
	b, err := parseFEN("r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1")
	if err != nil {
		t.Fatal(err)
	}
	if got := perft(b, 3); got != 9467 {
		t.Fatalf("perft(3) = %d, want 9467", got)
	}
	if got := perft(b, 4); got != 422333 {
		t.Fatalf("perft(4) = %d, want 422333", got)
	}
}

func TestPerftCPW5(t *testing.T) {
	b, err := parseFEN("rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8")
	if err != nil {
		t.Fatal(err)
	}
	if got := perft(b, 3); got != 62379 {
		t.Fatalf("perft(3) = %d, want 62379", got)
	}
}

func TestHashConsistency(t *testing.T) {
	b, err := parseFEN("r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1")
	if err != nil {
		t.Fatal(err)
	}
	if b.Hash != b.computeHash() {
		t.Fatal("initial hash mismatch")
	}
	var walk func(depth int)
	walk = func(depth int) {
		if depth == 0 {
			return
		}
		for _, m := range b.genLegal() {
			u := b.make(m)
			if b.Hash != b.computeHash() {
				t.Fatalf("hash mismatch after %v %v", m.From, m.To)
			}
			walk(depth - 1)
			b.unmake(m, u)
			if b.Hash != b.computeHash() {
				t.Fatalf("hash mismatch after unmake %v %v", m.From, m.To)
			}
		}
	}
	walk(3)
}

func TestEvalStartpos(t *testing.T) {
	b, _ := parseFEN("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
	if got := evaluate(b); got != 5 { // tempo only
		t.Fatalf("startpos eval = %d, want 5", got)
	}
}
