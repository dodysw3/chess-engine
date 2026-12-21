package main

import (
	"fmt"
	"strings"
	"testing"
)

// mirrorFEN flips the board vertically and swaps the colors and the side to
// move. A color-symmetric evaluation must return the same score for the side
// to move in both positions.
func mirrorFEN(p *Position) string {
	const pieceChars = "pnbrqk"
	var rows []string
	for r := 7; r >= 0; r-- { // the mirrored rank 8 is the original rank 1
		var b strings.Builder
		empty := 0
		for f := 0; f < 8; f++ {
			cp := p.board[(7-r)*8+f]
			if cp < 0 {
				empty++
				continue
			}
			if empty > 0 {
				b.WriteString(fmt.Sprint(empty))
				empty = 0
			}
			ch := pieceChars[int(cp)%6]
			if int(cp)/6 == White { // white becomes black after mirroring
				b.WriteByte(ch)
			} else {
				b.WriteByte(ch - 'a' + 'A')
			}
		}
		if empty > 0 {
			b.WriteString(fmt.Sprint(empty))
		}
		rows = append(rows, b.String())
	}
	castle := ""
	if p.castle&castleBK != 0 {
		castle += "K"
	}
	if p.castle&castleBQ != 0 {
		castle += "Q"
	}
	if p.castle&castleWK != 0 {
		castle += "k"
	}
	if p.castle&castleWQ != 0 {
		castle += "q"
	}
	if castle == "" {
		castle = "-"
	}
	ep := "-"
	if p.ep >= 0 {
		ep = squareName((7-p.ep/8)*8 + p.ep%8)
	}
	side := "w"
	if p.stm == White {
		side = "b"
	}
	return fmt.Sprintf("%s %s %s %s %d %d", strings.Join(rows, "/"), side, castle, ep, p.halfmove, p.fullmove)
}

func TestEvalSymmetry(t *testing.T) {
	fens := []string{
		startFEN, kiwiFEN, pos3FEN, pos4FEN, pos5FEN, pos6FEN,
		"4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1",
		"r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4",
		"8/5k2/3p4/1p1P4/1P2K3/8/8/8 b - - 0 1",
	}
	for _, fen := range fens {
		p, err := parseFEN(fen)
		if err != nil {
			t.Fatal(err)
		}
		mfen := mirrorFEN(p)
		m, err := parseFEN(mfen)
		if err != nil {
			t.Fatalf("mirror of %q (%q): %v", fen, mfen, err)
		}
		if a, b := p.evaluate(), m.evaluate(); a != b {
			t.Errorf("asymmetric eval: %s = %d, mirrored %s = %d", fen, a, mfen, b)
		}
	}
}

func parseSq(s string) int {
	return int(s[1]-'1')*8 + int(s[0]-'a')
}

func TestSEE(t *testing.T) {
	cases := []struct {
		name string
		fen  string
		from string
		to   string
		want int
	}{
		// Knight takes a pawn that a pawn defends: +100 - 320.
		{"knight takes defended pawn", "4k3/8/3p4/4p3/8/5N2/8/4K3 w - - 0 1", "f3", "e5", 100 - 320},
		// Rook takes a pawn that a pawn defends: +100 - 500.
		{"rook takes defended pawn", "4k3/8/3p4/4p3/8/8/4R3/4K3 w - - 0 1", "e2", "e5", 100 - 500},
		// Queen takes a pawn nothing defends (diagonal a1-e5): +100.
		{"queen takes loose pawn", "4k3/8/8/4p3/8/8/8/Q3K3 w - - 0 1", "a1", "e5", 100},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p, err := parseFEN(c.fen)
			if err != nil {
				t.Fatal(err)
			}
			from, to := parseSq(c.from), parseSq(c.to)
			var found Move
			for _, m := range p.legalMoves() {
				if m.From() == from && m.To() == to {
					found = m
				}
			}
			if found == 0 {
				t.Fatalf("%s-%s is not legal in %s", c.from, c.to, c.fen)
			}
			if got := p.see(found); got != c.want {
				t.Errorf("see(%s%s) = %d, want %d", c.from, c.to, got, c.want)
			}
		})
	}
}
