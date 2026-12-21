package main

const maxMoves = 256

var promoPieces = []Piece{WQ, WR, WB, WN}

// genPseudoInto generates all pseudo-legal moves for the side to move into
// buf (capacity maxMoves) and returns the count. Callers filter for legality.
func (b *Board) genPseudoInto(buf *[maxMoves]Move) int {
	n := 0
	add := func(from, to int, promo Piece, flag uint8) {
		buf[n] = Move{uint8(from), uint8(to), promo, flag}
		n++
	}
	white := b.White
	for from := 0; from < 64; from++ {
		p := b.Sq[from]
		if p == Empty || p.white() != white {
			continue
		}
		r, f := rankOf(from), fileOf(from)
		switch p.kind() {
		case WP:
			dir := -8
			if !white {
				dir = 8
			}
			startRank, lastRank := 6, 0
			if !white {
				startRank, lastRank = 1, 7
			}
			to := from + dir
			nr := r + dir/8
			if nr >= 0 && nr < 8 && b.Sq[to] == Empty {
				if nr == lastRank {
					for _, pr := range promoPieces {
						add(from, to, pr, 0)
					}
				} else {
					add(from, to, Empty, 0)
					if r == startRank && b.Sq[from+2*dir] == Empty {
						add(from, from+2*dir, Empty, flagDouble)
					}
				}
			}
			for _, df := range []int{-1, 1} {
				nf := f + df
				if nf < 0 || nf >= 8 {
					continue
				}
				to := from + dir + df
				if to < 0 || to >= 64 {
					continue
				}
				tp := b.Sq[to]
				if tp != Empty && tp.white() != white {
					if r+dir/8 == lastRank {
						for _, pr := range promoPieces {
							add(from, to, pr, 0)
						}
					} else {
						add(from, to, Empty, 0)
					}
				} else if int(b.EP) == to && tp == Empty {
					// en passant: captured pawn must be beside us
					capSq := to - dir
					if white && b.Sq[capSq] == BP || !white && b.Sq[capSq] == WP {
						add(from, to, Empty, flagEP)
					}
				}
			}
		case WN:
			for _, d := range knightOff {
				nr, nf := r+d[0], f+d[1]
				if nr < 0 || nr >= 8 || nf < 0 || nf >= 8 {
					continue
				}
				tp := b.Sq[nr*8+nf]
				if tp == Empty || tp.white() != white {
					add(from, nr*8+nf, Empty, 0)
				}
			}
		case WK:
			for _, d := range kingOff {
				nr, nf := r+d[0], f+d[1]
				if nr < 0 || nr >= 8 || nf < 0 || nf >= 8 {
					continue
				}
				tp := b.Sq[nr*8+nf]
				if tp == Empty || tp.white() != white {
					add(from, nr*8+nf, Empty, 0)
				}
			}
			if !b.attacked(from, !white) {
				home, rookK, rookQ := 60, WR, WR
				if !white {
					home, rookK, rookQ = 4, BR, BR
				}
				if from == home {
					if white && b.Castling&castleK != 0 || !white && b.Castling&castleKk != 0 {
						if b.Sq[home+1] == Empty && b.Sq[home+2] == Empty && b.Sq[home+3] == rookK {
							if !b.attacked(home+1, !white) && !b.attacked(home+2, !white) {
								add(home, home+2, Empty, flagCastleK)
							}
						}
					}
					if white && b.Castling&castleQ != 0 || !white && b.Castling&castleQq != 0 {
						if b.Sq[home-1] == Empty && b.Sq[home-2] == Empty && b.Sq[home-3] == Empty && b.Sq[home-4] == rookQ {
							if !b.attacked(home-1, !white) && !b.attacked(home-2, !white) {
								add(home, home-2, Empty, flagCastleQ)
							}
						}
					}
				}
			}
		case WB, WR, WQ:
			var dirs [][2]int
			switch p.kind() {
			case WB:
				dirs = diagDir
			case WR:
				dirs = orthDir
			default:
				dirs = append(append([][2]int{}, diagDir...), orthDir...)
			}
			for _, d := range dirs {
				nr, nf := r+d[0], f+d[1]
				for nr >= 0 && nr < 8 && nf >= 0 && nf < 8 {
					tp := b.Sq[nr*8+nf]
					if tp == Empty {
						add(from, nr*8+nf, Empty, 0)
					} else {
						if tp.white() != white {
							add(from, nr*8+nf, Empty, 0)
						}
						break
					}
					nr += d[0]
					nf += d[1]
				}
			}
		}
	}
	return n
}

// genLegalInto generates legal moves into buf (in place, compacted) and
// returns the count.
func (b *Board) genLegalInto(buf *[maxMoves]Move) int {
	n := b.genPseudoInto(buf)
	moverWhite := b.White
	write := 0
	for i := 0; i < n; i++ {
		m := buf[i]
		if m.To == m.From || b.Sq[m.To].kind() == WK {
			continue // never capture a king
		}
		u := b.make(m)
		if !b.attacked(b.kingSq(moverWhite), !moverWhite) {
			buf[write] = m
			write++
		}
		b.unmake(m, u)
	}
	return write
}

// genLegal is the allocating convenience wrapper (tests, protocol fallback).
func (b *Board) genLegal() []Move {
	var buf [maxMoves]Move
	n := b.genLegalInto(&buf)
	out := make([]Move, n)
	copy(out, buf[:n])
	return out
}

func perft(b *Board, depth int) uint64 {
	if depth == 0 {
		return 1
	}
	var buf [maxMoves]Move
	moves := buf[:b.genLegalInto(&buf)]
	var n uint64
	for _, m := range moves {
		u := b.make(m)
		n += perft(b, depth-1)
		b.unmake(m, u)
	}
	return n
}
