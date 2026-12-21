package main

import "strings"

var pieceLetters = [6]string{"", "N", "B", "R", "Q", "K"}

func squareName(sq int) string {
	return string([]byte{byte('a' + sq%8), byte('1' + sq/8)})
}

// sanFor renders m (legal in p) in the same SAN dialect the verifier uses:
// file/rank/square disambiguation, "x", "=Q", "O-O", and "+"/"#" suffixes.
// legal must be the full legal move list of p.
func sanFor(p *Position, m Move, legal []Move) string {
	from, to := m.From(), m.To()
	var s string
	if m.IsCastle() {
		if to > from {
			s = "O-O"
		} else {
			s = "O-O-O"
		}
	} else {
		piece := int(p.board[from]) % 6
		capture := m.IsCapture()
		if piece == ptPawn {
			if capture {
				s = string(rune('a'+from%8)) + "x"
			}
			s += squareName(to)
			if pr := m.Promo(); pr != 0 {
				s += "=" + pieceLetters[pr]
			}
		} else {
			s = pieceLetters[piece]
			rival, sameFile, sameRank := false, false, false
			for _, o := range legal {
				if o.To() != to || o.From() == from || int(p.board[o.From()])%6 != piece {
					continue
				}
				rival = true
				if o.From()%8 == from%8 {
					sameFile = true
				}
				if o.From()/8 == from/8 {
					sameRank = true
				}
			}
			if rival {
				switch {
				case !sameFile:
					s += string(rune('a' + from%8))
				case !sameRank:
					s += string(rune('1' + from/8))
				default:
					s += squareName(from)
				}
			}
			if capture {
				s += "x"
			}
			s += squareName(to)
		}
	}
	child := *p
	child.doMove(m)
	if child.inCheck() {
		if child.hasLegalMove() {
			s += "+"
		} else {
			s += "#"
		}
	}
	return s
}

// stripCheckSuffix removes a trailing "+" or "#" for comparisons.
func stripCheckSuffix(s string) string {
	return strings.TrimRight(s, "+#")
}
