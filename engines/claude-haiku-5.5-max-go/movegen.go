package main

// Move packs from (bits 0-5), to (bits 6-11), promotion piece type (bits 12-14,
// 0 = none) and flags (bits 15-17).
type Move uint32

const (
	flagCapture uint32 = 1 << 15
	flagEP      uint32 = 1 << 16
	flagCastle  uint32 = 1 << 17
)

func newMove(from, to, promo int, flags uint32) Move {
	return Move(uint32(from) | uint32(to)<<6 | uint32(promo)<<12 | flags)
}

func (m Move) From() int       { return int(m & 63) }
func (m Move) To() int         { return int((m >> 6) & 63) }
func (m Move) Promo() int      { return int((m >> 12) & 7) }
func (m Move) IsCapture() bool { return uint32(m)&flagCapture != 0 }
func (m Move) IsEP() bool      { return uint32(m)&flagEP != 0 }
func (m Move) IsCastle() bool  { return uint32(m)&flagCastle != 0 }

// Key drops the flag bits. It is what the transposition table stores.
func (m Move) Key() uint16 { return uint16(uint32(m) & 0x7FFF) }

type moveList struct {
	mv [256]Move
	n  int
}

func (ml *moveList) push(m Move) {
	ml.mv[ml.n] = m
	ml.n++
}

func pushPromos(ml *moveList, from, to int, flags uint32, capsOnly bool) {
	ml.push(newMove(from, to, ptQueen, flags))
	if capsOnly {
		return
	}
	ml.push(newMove(from, to, ptRook, flags))
	ml.push(newMove(from, to, ptBishop, flags))
	ml.push(newMove(from, to, ptKnight, flags))
}

func pushTargets(ml *moveList, from int, targets, opp uint64, capsOnly bool) {
	for t := targets & opp; t != 0; t &= t - 1 {
		ml.push(newMove(from, lsb(t), 0, flagCapture))
	}
	if capsOnly {
		return
	}
	for t := targets &^ opp; t != 0; t &= t - 1 {
		ml.push(newMove(from, lsb(t), 0, 0))
	}
}

// genMoves appends pseudo-legal moves (may leave own king in check).
// With capsOnly it emits captures, en passant and promotions only.
func (p *Position) genMoves(ml *moveList, capsOnly bool) {
	us := p.stm
	them := us ^ 1
	own := p.occ[us]
	opp := p.occ[them]
	all := own | opp
	empty := ^all
	pawns := p.bb[us][ptPawn]

	if us == White {
		for t := (pawns << 8) & empty; t != 0; t &= t - 1 {
			to := lsb(t)
			if to >= 56 {
				pushPromos(ml, to-8, to, 0, capsOnly)
			} else if !capsOnly {
				ml.push(newMove(to-8, to, 0, 0))
			}
		}
		if !capsOnly {
			single := ((pawns & rank2Mask) << 8) & empty
			for t := (single << 8) & empty; t != 0; t &= t - 1 {
				to := lsb(t)
				ml.push(newMove(to-16, to, 0, 0))
			}
		}
		for t := ((pawns & notFileA) << 7) & opp; t != 0; t &= t - 1 {
			to := lsb(t)
			if to >= 56 {
				pushPromos(ml, to-7, to, flagCapture, capsOnly)
			} else {
				ml.push(newMove(to-7, to, 0, flagCapture))
			}
		}
		for t := ((pawns & notFileH) << 9) & opp; t != 0; t &= t - 1 {
			to := lsb(t)
			if to >= 56 {
				pushPromos(ml, to-9, to, flagCapture, capsOnly)
			} else {
				ml.push(newMove(to-9, to, 0, flagCapture))
			}
		}
		if p.ep >= 0 {
			epb := sqBit(p.ep)
			if ((pawns&notFileA)<<7)&epb != 0 {
				ml.push(newMove(p.ep-7, p.ep, 0, flagCapture|flagEP))
			}
			if ((pawns&notFileH)<<9)&epb != 0 {
				ml.push(newMove(p.ep-9, p.ep, 0, flagCapture|flagEP))
			}
		}
	} else {
		for t := (pawns >> 8) & empty; t != 0; t &= t - 1 {
			to := lsb(t)
			if to < 8 {
				pushPromos(ml, to+8, to, 0, capsOnly)
			} else if !capsOnly {
				ml.push(newMove(to+8, to, 0, 0))
			}
		}
		if !capsOnly {
			single := ((pawns & rank7Mask) >> 8) & empty
			for t := (single >> 8) & empty; t != 0; t &= t - 1 {
				to := lsb(t)
				ml.push(newMove(to+16, to, 0, 0))
			}
		}
		for t := ((pawns & notFileA) >> 9) & opp; t != 0; t &= t - 1 {
			to := lsb(t)
			if to < 8 {
				pushPromos(ml, to+9, to, flagCapture, capsOnly)
			} else {
				ml.push(newMove(to+9, to, 0, flagCapture))
			}
		}
		for t := ((pawns & notFileH) >> 7) & opp; t != 0; t &= t - 1 {
			to := lsb(t)
			if to < 8 {
				pushPromos(ml, to+7, to, flagCapture, capsOnly)
			} else {
				ml.push(newMove(to+7, to, 0, flagCapture))
			}
		}
		if p.ep >= 0 {
			epb := sqBit(p.ep)
			if ((pawns&notFileA)>>9)&epb != 0 {
				ml.push(newMove(p.ep+9, p.ep, 0, flagCapture|flagEP))
			}
			if ((pawns&notFileH)>>7)&epb != 0 {
				ml.push(newMove(p.ep+7, p.ep, 0, flagCapture|flagEP))
			}
		}
	}

	for nb := p.bb[us][ptKnight]; nb != 0; nb &= nb - 1 {
		from := lsb(nb)
		pushTargets(ml, from, knightAtt[from]&^own, opp, capsOnly)
	}
	for bb := p.bb[us][ptBishop]; bb != 0; bb &= bb - 1 {
		from := lsb(bb)
		pushTargets(ml, from, bishopAttacks(from, all)&^own, opp, capsOnly)
	}
	for rb := p.bb[us][ptRook]; rb != 0; rb &= rb - 1 {
		from := lsb(rb)
		pushTargets(ml, from, rookAttacks(from, all)&^own, opp, capsOnly)
	}
	for qb := p.bb[us][ptQueen]; qb != 0; qb &= qb - 1 {
		from := lsb(qb)
		pushTargets(ml, from, (bishopAttacks(from, all)|rookAttacks(from, all))&^own, opp, capsOnly)
	}
	ksq := p.kingSq(us)
	pushTargets(ml, ksq, kingAtt[ksq]&^own, opp, capsOnly)

	if !capsOnly {
		home, kRight, qRight := 4, castleWK, castleWQ
		rook := ptRook
		if us == Black {
			home, kRight, qRight = 60, castleBK, castleBQ
			rook = 6 + ptRook
		}
		if ksq == home && !p.isAttacked(home, them) {
			if p.castle&kRight != 0 && int(p.board[home+3]) == rook &&
				all&(sqBit(home+1)|sqBit(home+2)) == 0 &&
				!p.isAttacked(home+1, them) && !p.isAttacked(home+2, them) {
				ml.push(newMove(home, home+2, 0, flagCastle))
			}
			if p.castle&qRight != 0 && int(p.board[home-4]) == rook &&
				all&(sqBit(home-1)|sqBit(home-2)|sqBit(home-3)) == 0 &&
				!p.isAttacked(home-1, them) && !p.isAttacked(home-2, them) {
				ml.push(newMove(home, home-2, 0, flagCastle))
			}
		}
	}
}

// legalMoves returns every fully legal move in the position.
func (p *Position) legalMoves() []Move {
	var ml moveList
	p.genMoves(&ml, false)
	out := make([]Move, 0, ml.n)
	us := p.stm
	for i := 0; i < ml.n; i++ {
		child := *p
		child.doMove(ml.mv[i])
		if !child.isAttacked(child.kingSq(us), us^1) {
			out = append(out, ml.mv[i])
		}
	}
	return out
}

// hasLegalMove is a cheap existence test used for checkmate detection.
func (p *Position) hasLegalMove() bool {
	var ml moveList
	p.genMoves(&ml, false)
	us := p.stm
	for i := 0; i < ml.n; i++ {
		child := *p
		child.doMove(ml.mv[i])
		if !child.isAttacked(child.kingSq(us), us^1) {
			return true
		}
	}
	return false
}
