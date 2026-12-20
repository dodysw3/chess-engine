package main

import (
	"testing"
	"time"
)

// perft counts leaf nodes of the legal move tree. It validates move
// generation, make-move and legality against known reference counts.
func perft(p *Position, depth int) uint64 {
	if depth == 0 {
		return 1
	}
	var l MoveList
	genMoves(p, &l, false)
	us := int(p.stm)
	var n uint64
	for i := 0; i < l.n; i++ {
		np := *p
		np.doMove(l.mv[i].m)
		if !legalAfter(&np, us) {
			continue
		}
		if depth == 1 {
			n++
		} else {
			n += perft(&np, depth-1)
		}
	}
	return n
}

func TestPerft(t *testing.T) {
	cases := []struct {
		name string
		fen  string
		want []uint64 // perft(1), perft(2), ...
	}{
		{"startpos", "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
			[]uint64{20, 400, 8902, 197281}},
		{"kiwipete", "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
			[]uint64{48, 2039, 97862, 4085603}},
		{"pos3", "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
			[]uint64{14, 191, 2812, 43238}},
		{"pos4", "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
			[]uint64{6, 264, 9467, 422333}},
		{"pos4-mirror", "r2q1rk1/pP1p2pp/Q4n2/bbp1p3/Np6/1B3NBn/pPPP1PPP/R3K2R b KQ - 0 1",
			[]uint64{6, 264, 9467, 422333}},
		{"pos5", "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
			[]uint64{44, 1486, 62379, 2103487}},
		{"pos6", "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10",
			[]uint64{46, 2079, 89890, 3894594}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p, err := parseFEN(c.fen)
			if err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			for d, want := range c.want {
				if testing.Short() && d >= 3 {
					break
				}
				if got := perft(p, d+1); got != want {
					t.Errorf("perft(%d) = %d, want %d", d+1, got, want)
				}
			}
			t.Logf("took %v", time.Since(start))
		})
	}
}

// TestIncrementalKey checks that the incrementally maintained Zobrist key
// always equals a key computed from scratch.
func TestIncrementalKey(t *testing.T) {
	p, _ := parseFEN("r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1")
	var walk func(q *Position, depth int)
	bad := 0
	walk = func(q *Position, depth int) {
		if depth == 0 || bad > 0 {
			return
		}
		var l MoveList
		genMoves(q, &l, false)
		us := int(q.stm)
		for i := 0; i < l.n; i++ {
			np := *q
			np.doMove(l.mv[i].m)
			if !legalAfter(&np, us) {
				continue
			}
			if np.key != computeKey(&np) {
				bad++
				t.Errorf("key mismatch after %s->%s", sqName(l.mv[i].m.From()), sqName(l.mv[i].m.To()))
				return
			}
			walk(&np, depth-1)
		}
	}
	walk(p, 3)
}

func TestMateInOne(t *testing.T) {
	p, _ := parseFEN("6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1")
	e := newEngine(200 * time.Millisecond)
	mv := e.s.run(p, nil, 0, e.budget)
	if got := sqName(mv.From()) + sqName(mv.To()); got != "a1a8" {
		t.Errorf("expected mate-in-one Ra8#, got %s", got)
	}
}

func TestCaptureHangingQueen(t *testing.T) {
	p, _ := parseFEN("4k3/8/8/8/8/8/3q4/3RK3 w - - 0 1")
	e := newEngine(200 * time.Millisecond)
	mv := e.s.run(p, nil, 0, e.budget)
	// Rxd2 and Kxd2 both win the queen safely.
	if got := sqName(mv.From()) + sqName(mv.To()); got != "d1d2" && got != "e1d2" {
		t.Errorf("expected a capture of the queen on d2, got %s", got)
	}
}

func TestSEE(t *testing.T) {
	cases := []struct {
		name string
		fen  string
		move string
		want int
	}{
		{"undefended pawn", "4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1", "e4d5", 100},
		{"pawn takes defended pawn", "4k3/2n5/8/3p4/4P3/8/8/4K3 w - - 0 1", "e4d5", 0},
		{"knight takes defended pawn", "4k3/8/8/2p5/3p4/5N2/8/4K3 w - - 0 1", "f3d4", -220},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p, err := parseFEN(c.fen)
			if err != nil {
				t.Fatal(err)
			}
			for _, m := range legalMoves(p) {
				if sqName(m.From())+sqName(m.To()) == c.move {
					if got := p.see(m); got != c.want {
						t.Errorf("see(%s) = %d, want %d", c.move, got, c.want)
					}
					return
				}
			}
			t.Fatalf("move %s not legal", c.move)
		})
	}
}

func TestProtocolRoundTrip(t *testing.T) {
	e := newEngine(50 * time.Millisecond)
	req := request{Type: "choose", FEN: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
		Turn: "white", Ply: 0}
	rep := e.choose(&req)
	if rep.Type != "move" || rep.From == "" || rep.To == "" {
		t.Fatalf("bad reply %+v", rep)
	}
}

// TestHalfmoveClock checks that the clock is rebuilt correctly when the
// runner sends FENs without a halfmove field (two plies between our calls).
func TestHalfmoveClock(t *testing.T) {
	e := newEngine(20 * time.Millisecond)
	// Ply 0: we play 1.e4 (pawn move, clock resets). Opponent replies 1...Nf6 (reversible).
	start, _ := parseFEN("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
	e.lastPos = nil
	e.hasLast = false
	cp := *start
	e.lastPos = &cp
	e.lastMove = mkMove(12, 28, 0, flagDouble) // e2e4
	e.lastHalf = 0
	e.lastPly = 0
	e.hasLast = true

	afterBoth, _ := parseFEN("rnbqkb1r/pppppppp/5n2/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 1 2")
	if got := e.clockFor(afterBoth, 2, false); got != 1 {
		t.Errorf("clock after 1.e4 Nf6 = %d, want 1", got)
	}

	// Opponent's reply is a pawn move: clock resets to 0.
	pawnReply, _ := parseFEN("rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 2")
	if got := e.clockFor(pawnReply, 2, false); got != 0 {
		t.Errorf("clock after pawn reply = %d, want 0", got)
	}

	// A retry on the same position keeps the clock.
	e.lastKey = afterBoth.key
	e.lastPly = 2
	e.lastHalf = 7
	if got := e.clockFor(afterBoth, 2, true); got != 7 {
		t.Errorf("retry clock = %d, want 7", got)
	}
}
