package main

// King and pawn vs king. Normalize to a white pawn on files a-d. A word
// represents all 64 locations of the defending king for one pawn, attacking
// king and side-to-move. A set bit means the attacker can force a win.
var kpk [2][24][64]uint64

func spread(bb uint64) uint64 {
	sides := (bb&^fileA)>>1 | (bb&^fileH)<<1
	return sides | (sides|bb)<<8 | (sides|bb)>>8
}

// A surviving queen or rook wins unless promotion stalemates. One of
// the two normally works, but check both against the actual escape squares.
func promoteWins(k, p int, valid uint64) uint64 {
	t := p + 8
	if t == k {
		return 0
	}
	var result uint64
	for valid != 0 {
		d := pop(&valid)
		if d == t || neighbors[t]&bit(d) != 0 && neighbors[k]&bit(t) == 0 {
			continue
		}
		for _, piece := range []int{queen, rook} {
			hits := attacks(piece, t, bit(k))
			if hits&bit(d) != 0 || neighbors[d]&^(hits|neighbors[k]|bit(k)|bit(t)) != 0 {
				result |= bit(d)
				break
			}
		}
	}
	return result
}

func setupKPK() {
	// Least fixed point: first mark winning promotions. Propagate wins
	// through any attacking move or all defending moves; cycles stay drawn.
	for change := true; change; {
		change = false
		for i := 23; i >= 0; i-- {
			p := 8 + (i/4)*8 + i%4
			for k := 0; k < 64; k++ {
				if k == p {
					continue
				}
				free := ^(neighbors[k] | bit(k))
				defend := free &^ bit(p)
				attack := defend &^ takes[0][p]
				win := kpk[0][i][k]
				if p >= 48 {
					if win == 0 {
						win = promoteWins(k, p, attack)
					}
				} else if k != p+8 {
					win |= kpk[1][i+4][k]
					if p < 16 && k != p+16 {
						win |= kpk[1][i+8][k] &^ bit(p+8)
					}
				}
				for moves := neighbors[k]; moves != 0; {
					win |= kpk[1][i][pop(&moves)]
				}
				win &= attack
				// Capturing the pawn is a drawing defense when it isn't protected.
				safe := free &^ takes[0][p]
				forced := defend &^ spread(safe&^win) & (spread(safe) | takes[0][p])
				if win != kpk[0][i][k] || forced != kpk[1][i][k] {
					kpk[0][i][k], kpk[1][i][k] = win, forced
					change = true
				}
			}
		}
	}
}

func (b *board) pawnWins() bool {
	p := low(b.pieces[pawn])
	c := 0
	if b.side[1]&bit(p) != 0 {
		c = 1
	}
	flip := 56 * c
	if p%8 >= 4 {
		flip ^= 7
	}
	p ^= flip
	return kpk[b.turn^c][(p/8-1)*4+p%8][b.king(c)^flip]&bit(b.king(c^1)^flip) != 0
}
