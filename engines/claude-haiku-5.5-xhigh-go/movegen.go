package main

// Move encoding (uint32): bits 0-5 from, 6-11 to, 12-14 promotion piece
// type (0 = none, 1..4 = N, B, R, Q), plus flag bits.
type Move uint32

const (
	flagCapture uint32 = 1 << 15
	flagEP      uint32 = 1 << 16
	flagCastle  uint32 = 1 << 17
	flagDouble  uint32 = 1 << 18
)

func mkMove(from, to, promo int, flags uint32) Move {
	return Move(uint32(from) | uint32(to)<<6 | uint32(promo)<<12 | flags)
}

func (m Move) From() int       { return int(m & 63) }
func (m Move) To() int         { return int((m >> 6) & 63) }
func (m Move) Promo() int      { return int((m >> 12) & 7) }
func (m Move) IsCapture() bool { return uint32(m)&flagCapture != 0 }
func (m Move) IsEP() bool      { return uint32(m)&flagEP != 0 }
func (m Move) IsCastle() bool  { return uint32(m)&flagCastle != 0 }
func (m Move) IsQuiet() bool   { return !m.IsCapture() && m.Promo() == 0 }

func sqName(sq int) string {
	return string(rune('a'+sq&7)) + string(rune('1'+sq>>3))
}

// scoredMove pairs a move with its ordering score.
type scoredMove struct {
	m Move
	s int32
}

// MoveList is a fixed-size move buffer. The search keeps one per ply so that
// no allocation happens while searching.
type MoveList struct {
	mv [256]scoredMove
	n  int
}

func (l *MoveList) add(m Move) {
	l.mv[l.n] = scoredMove{m: m}
	l.n++
}

// pickBest moves the highest-scoring entry at or after index i to position i.
func pickBest(l *MoveList, i int) {
	best := i
	for j := i + 1; j < l.n; j++ {
		if l.mv[j].s > l.mv[best].s {
			best = j
		}
	}
	l.mv[i], l.mv[best] = l.mv[best], l.mv[i]
}

// genMoves appends pseudo-legal moves for the side to move. With
// capturesOnly it emits captures and queen promotions only. Legality (own
// king not left in check) is checked by the caller.
func genMoves(p *Position, l *MoveList, capturesOnly bool) {
	us := int(p.stm)
	genPawns(p, l, capturesOnly)
	genPieces(p, l, us, capturesOnly)
	genKing(p, l, us, capturesOnly)
}

func addPromos(l *MoveList, from, to int, capture, capturesOnly bool) {
	var fl uint32
	if capture {
		fl = flagCapture
	}
	if capturesOnly {
		l.add(mkMove(from, to, Queen, fl))
		return
	}
	l.add(mkMove(from, to, Queen, fl))
	l.add(mkMove(from, to, Rook, fl))
	l.add(mkMove(from, to, Bishop, fl))
	l.add(mkMove(from, to, Knight, fl))
}

func genPawns(p *Position, l *MoveList, capturesOnly bool) {
	us := int(p.stm)
	theirs := p.occ[1-us]
	var dir, promoRank, startRank int
	if us == White {
		dir, promoRank, startRank = 8, 7, 1
	} else {
		dir, promoRank, startRank = -8, 0, 6
	}
	for pawns := p.bb[us*6+Pawn]; pawns != 0; pawns &= pawns - 1 {
		from := lsb(pawns)
		to := from + dir
		if p.all&sqBit(to) == 0 {
			if to>>3 == promoRank {
				addPromos(l, from, to, false, capturesOnly)
			} else if !capturesOnly {
				l.add(mkMove(from, to, 0, 0))
				if from>>3 == startRank {
					to2 := to + dir
					if p.all&sqBit(to2) == 0 {
						l.add(mkMove(from, to2, 0, flagDouble))
					}
				}
			}
		}
		att := pawnAtt[us][from]
		for caps := att & theirs; caps != 0; caps &= caps - 1 {
			t := lsb(caps)
			if t>>3 == promoRank {
				addPromos(l, from, t, true, capturesOnly)
			} else {
				l.add(mkMove(from, t, 0, flagCapture))
			}
		}
		if p.ep >= 0 && att&sqBit(int(p.ep)) != 0 {
			l.add(mkMove(from, int(p.ep), 0, flagCapture|flagEP))
		}
	}
}

func genPieces(p *Position, l *MoveList, us int, capturesOnly bool) {
	own := p.occ[us]
	opp := p.occ[1-us]
	for pt := Knight; pt <= Queen; pt++ {
		for bb := p.bb[us*6+pt]; bb != 0; bb &= bb - 1 {
			from := lsb(bb)
			var att uint64
			switch pt {
			case Knight:
				att = knightAtt[from]
			case Bishop:
				att = bishopAttacks(from, p.all)
			case Rook:
				att = rookAttacks(from, p.all)
			case Queen:
				att = bishopAttacks(from, p.all) | rookAttacks(from, p.all)
			}
			att &^= own
			if capturesOnly {
				att &= opp
			}
			for t := att; t != 0; t &= t - 1 {
				to := lsb(t)
				var fl uint32
				if opp&sqBit(to) != 0 {
					fl = flagCapture
				}
				l.add(mkMove(from, to, 0, fl))
			}
		}
	}
}

func genKing(p *Position, l *MoveList, us int, capturesOnly bool) {
	them := 1 - us
	kb := p.bb[us*6+King]
	if kb == 0 {
		return
	}
	from := lsb(kb)
	att := kingAtt[from] &^ p.occ[us]
	if capturesOnly {
		att &= p.occ[them]
	}
	for t := att; t != 0; t &= t - 1 {
		to := lsb(t)
		var fl uint32
		if p.occ[them]&sqBit(to) != 0 {
			fl = flagCapture
		}
		l.add(mkMove(from, to, 0, fl))
	}
	if capturesOnly {
		return
	}
	home := 4
	if us == Black {
		home = 60
	}
	if from != home || p.isAttacked(from, them) {
		return
	}
	rook := p.bb[us*6+Rook]
	if us == White {
		if p.castle&castleWK != 0 && p.all&(sqBit(5)|sqBit(6)) == 0 &&
			rook&sqBit(7) != 0 && !p.isAttacked(5, them) {
			l.add(mkMove(4, 6, 0, flagCastle))
		}
		if p.castle&castleWQ != 0 && p.all&(sqBit(1)|sqBit(2)|sqBit(3)) == 0 &&
			rook&sqBit(0) != 0 && !p.isAttacked(3, them) {
			l.add(mkMove(4, 2, 0, flagCastle))
		}
	} else {
		if p.castle&castleBK != 0 && p.all&(sqBit(61)|sqBit(62)) == 0 &&
			rook&sqBit(63) != 0 && !p.isAttacked(61, them) {
			l.add(mkMove(60, 62, 0, flagCastle))
		}
		if p.castle&castleBQ != 0 && p.all&(sqBit(57)|sqBit(58)|sqBit(59)) == 0 &&
			rook&sqBit(56) != 0 && !p.isAttacked(59, them) {
			l.add(mkMove(60, 58, 0, flagCastle))
		}
	}
}

// legalAfter reports whether the side that just moved (us) left its king safe.
func legalAfter(np *Position, us int) bool {
	ks := np.kingSquare(us)
	return ks < 0 || !np.isAttacked(ks, 1-us)
}

// legalMoves returns every legal move in the position.
func legalMoves(p *Position) []Move {
	var l MoveList
	genMoves(p, &l, false)
	us := int(p.stm)
	out := make([]Move, 0, l.n)
	for i := 0; i < l.n; i++ {
		np := *p
		np.doMove(l.mv[i].m)
		if legalAfter(&np, us) {
			out = append(out, l.mv[i].m)
		}
	}
	return out
}
