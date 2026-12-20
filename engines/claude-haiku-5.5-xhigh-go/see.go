package main

// seeValue is indexed by piece type. The king is effectively infinite so that
// it is never a profitable capture.
var seeValue = [6]int{100, 320, 330, 500, 900, 20000}

// leastValuableAttacker returns the square and type of the cheapest piece of
// colour side that attacks sq, considering only pieces present in occ.
func (p *Position) leastValuableAttacker(sq, side int, occ uint64) (int, int) {
	if b := pawnAtt[1-side][sq] & p.bb[side*6+Pawn] & occ; b != 0 {
		return lsb(b), Pawn
	}
	if b := knightAtt[sq] & p.bb[side*6+Knight] & occ; b != 0 {
		return lsb(b), Knight
	}
	if b := bishopAttacks(sq, occ) & p.bb[side*6+Bishop] & occ; b != 0 {
		return lsb(b), Bishop
	}
	if b := rookAttacks(sq, occ) & p.bb[side*6+Rook] & occ; b != 0 {
		return lsb(b), Rook
	}
	if b := (bishopAttacks(sq, occ) | rookAttacks(sq, occ)) & p.bb[side*6+Queen] & occ; b != 0 {
		return lsb(b), Queen
	}
	if b := kingAtt[sq] & p.bb[side*6+King] & occ; b != 0 {
		return lsb(b), King
	}
	return -1, 0
}

// seeRec is the value side can win by capturing a piece worth v on sq, given
// that the opponent may recapture. It never goes below zero (side may decline).
func (p *Position) seeRec(sq, side int, occ uint64, v int) int {
	from, pt := p.leastValuableAttacker(sq, side, occ)
	if from < 0 {
		return 0
	}
	rest := p.seeRec(sq, 1-side, occ&^sqBit(from), seeValue[pt])
	if v-rest < 0 {
		return 0
	}
	return v - rest
}

// see returns the static exchange evaluation of a capture or promotion move:
// the material balance after the best sequence of recaptures on the target
// square, from the mover's point of view.
func (p *Position) see(m Move) int {
	from, to := m.From(), m.To()
	us := int(p.stm)
	occ := p.all &^ sqBit(from)
	victim := 0
	if m.IsEP() {
		capSq := to - 8
		if us == Black {
			capSq = to + 8
		}
		occ &^= sqBit(capSq)
		victim = seeValue[Pawn]
	} else if pc := p.board[to]; pc >= 0 {
		victim = seeValue[int(pc)%6]
	}
	attacker := seeValue[int(p.board[from])%6]
	if pr := m.Promo(); pr != 0 {
		victim += seeValue[pr] - seeValue[Pawn]
		attacker = seeValue[pr]
	}
	return victim - p.seeRec(to, 1-us, occ, attacker)
}

// captureValue is the material value of what the move takes (0 for quiet moves).
func captureValue(p *Position, m Move) int {
	if m.IsEP() {
		return seeValue[Pawn]
	}
	if pc := p.board[m.To()]; pc >= 0 {
		return seeValue[int(pc)%6]
	}
	return 0
}
