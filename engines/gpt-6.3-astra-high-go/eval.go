package main

import "math/bits"

// The signed low half holds the opening score. Round before extracting the
// high half to compensate for the borrow from a negative opening score.
type score int32

func pair(mg, eg int) score { return score(mg + (eg << 16)) }
func (v score) mg() int     { return int(int16(v)) }
func (v score) eg() int     { return int((v + 32768) >> 16) }

var (
	psqt                 [2][7][64]score
	files, adjacent      [8]uint64
	ahead, span, support [2][64]uint64
	distance             [64][64]int
	zone                 [64]uint64
	material             = [7]score{0, pair(96, 124), pair(340, 324), pair(353, 344), pair(510, 568), pair(1010, 1040), 0}
)

func setupEval() {
	for f := 0; f < 8; f++ {
		files[f] = fileA << f
		adjacent[f] = (files[f]&^fileA)>>1 | (files[f]&^fileH)<<1
	}
	for s := 0; s < 64; s++ {
		f, r := s%8, s/8
		x, y := min(f, 7-f), min(r, 7-r)
		center := x + y - 4
		z := min(6, max(1, f)) + 8*min(6, max(1, r))
		zone[s] = neighbors[z] | bit(z)
		for t := 0; t < 64; t++ {
			distance[s][t] = max(abs(f-t%8), abs(r-t/8))
			for c := 0; c < 2; c++ {
				if relative(c, t)/8 > relative(c, s)/8 {
					if t%8 == f {
						ahead[c][s] |= bit(t)
					}
					if abs(f-t%8) <= 1 {
						span[c][s] |= bit(t)
					}
				} else if abs(f-t%8) == 1 {
					support[c][s] |= bit(t)
				}
			}
		}
		var table [7]score
		// Relative ranks begin at the side's back rank.
		pmg := [8]int{0, -2, 0, 5, 12, 27, 62, 0}[r] + [8]int{1, 4, -2, -7, -5, 3, 6, 0}[f]
		if x >= 2 && r >= 2 && r <= 4 {
			pmg += (x - 1) * [5]int{0, 0, 5, 12, 10}[r]
		}
		if x == 3 && r == 1 {
			pmg -= 13
		}
		table[pawn] = pair(pmg, [8]int{0, 0, 2, 5, 11, 25, 50, 0}[r]+(3-x)*3)
		table[knight] = pair(9*center+5*x-10+[8]int{-22, -9, 0, 7, 13, 18, 0, -24}[r], 7*center-abs(x-y)*3)
		table[bishop] = pair(4*center+[8]int{-12, 3, 1, 4, 5, 6, -2, -12}[r], 4*center)
		if r == 1 && x == 1 {
			table[bishop] += pair(14, 2)
		}
		table[rook] = pair(3*x+[8]int{0, -4, -4, -1, 3, 7, 15, 9}[r], 2*y+2*r)
		table[queen] = pair(2*center-2*r, 6*center)
		table[king] = pair([8]int{14, 30, 13, -18, -9, -12, 32, 20}[f]-min(r, 3)*18-4*y, 10*center+2*r)
		for p := pawn; p <= king; p++ {
			psqt[0][p][s] = material[p] + table[p]
			psqt[1][p][s^56] = -psqt[0][p][s]
		}
	}
}

type pawnEntry struct {
	key    uint64
	passed uint64
	value  score
}

func (b *board) structure(c int, e *pawnEntry) score {
	own, enemy := b.pieces[pawn]&b.side[c], b.pieces[pawn]&b.side[c^1]
	var v score
	for bb := own; bb != 0; {
		s := pop(&bb)
		r, f := relative(c, s)/8, s%8
		defenders := takes[c^1][s] & own
		beside := adjacent[f] & (first << (s & 56)) & own
		isolated := own&adjacent[f] == 0
		opposed := ahead[c][s]&enemy != 0
		doubled := ahead[c][s]&own != 0
		if isolated {
			v -= pair(12, 14)
			if !opposed {
				v -= pair(7, 3)
			}
		} else if own&support[c][s] == 0 && takes[c][s+forward(c)]&enemy != 0 {
			v -= pair(12, 10)
		}
		if doubled {
			v -= pair(9, 18)
		}
		if defenders != 0 || beside != 0 {
			v += pair(3+2*r, 2*r)
			if defenders != 0 {
				v += pair(6, 6)
			}
			if r >= 4 {
				v += pair(5, 9) * score(r-3)
			}
		}
		if !doubled && span[c][s]&enemy == 0 {
			e.passed |= bit(s)
			v += pair([8]int{0, 2, 6, 14, 26, 48, 84, 0}[r], [8]int{0, 9, 16, 34, 62, 104, 157, 0}[r])
		}
	}
	return v
}

func (b *board) passers(c int, bb uint64) score {
	var v score
	for bb != 0 {
		s := pop(&bb)
		t := s + forward(c)
		r := relative(c, s) / 8
		if r < 3 {
			continue
		}
		v += pair(0, (distance[b.king(c^1)][t]*5-distance[b.king(c)][t]*3-4)*(r-2))
		if b.sq[t] != 0 {
			v -= pair(6, 12) * score(r-2)
		} else if !b.attacked(t, c^1) {
			v += pair(6, 11) * score(r-2)
			if b.side[c^1]&^(b.pieces[pawn]|b.pieces[king]) == 0 && ahead[c][s]&b.occ() == 0 && count(b.pieces[pawn]) > 1 {
				steps := 7 - r
				if b.turn != c {
					steps++
				}
				if distance[b.king(c^1)][relative(c, s%8+56)] > steps {
					v += pair(0, 410)
				}
			}
		}
	}
	return v
}

type activity struct {
	all, twice, minor, rooks, queens, pawns uint64
	attackers, weight                       int
}

func (b *board) piecesEval(c int, a *activity) score {
	us, them := b.side[c], b.side[c^1]
	occ := us | them
	ownP, enemyP := us&b.pieces[pawn], them&b.pieces[pawn]
	ourK, theirK := b.king(c), b.king(c^1)
	bad := pawnAttacks(c^1, enemyP)
	area := ^(bad | ownP | (us & b.pieces[king]))
	a.pawns = pawnAttacks(c, ownP)
	a.all = a.pawns | neighbors[ourK]
	a.twice = a.pawns & neighbors[ourK]
	var v score
	if count(us&b.pieces[bishop]) >= 2 {
		v += pair(30, 52)
	}
	for p := knight; p <= queen; p++ {
		blockers := occ
		if p == bishop {
			blockers &^= b.pieces[queen] & us
		}
		if p == rook {
			blockers &^= (b.pieces[rook] | b.pieces[queen]) & us
		}
		for bb := b.pieces[p] & us; bb != 0; {
			s := pop(&bb)
			hits := attacks(p, s, blockers)
			mob := count(hits & area)
			a.twice |= a.all & hits
			a.all |= hits
			if contact := hits & zone[theirK]; contact != 0 {
				a.attackers++
				a.weight += [7]int{0, 0, 6, 5, 8, 13, 0}[p] + 2*count(contact)
			}
			if p <= bishop {
				a.minor |= hits
				if p == knight {
					v += pair(5, 4) * score(mob-4)
				} else {
					v += pair(4, 4) * score(mob-6)
				}
				r := relative(c, s) / 8
				if r >= 3 && r <= 5 && a.pawns&bit(s) != 0 && span[c][s]&adjacent[s%8]&enemyP == 0 {
					v += pair(13, 10)
					if p == knight {
						v += pair(14, 8)
					}
				}
				v -= pair(2, 1) * score(distance[s][ourK])
				if r <= 3 && ownP&bit(s+forward(c)) != 0 {
					v += pair(7, 2)
				}
				if p == bishop {
					const dark uint64 = 0xaa55aa55aa55aa55
					same := dark
					if bit(s)&dark == 0 {
						same = ^dark
					}
					v -= pair(3, 4) * score(count(ownP&same))
				}
			} else if p == rook {
				a.rooks |= hits
				v += pair(2, 4) * score(mob-7)
				if files[s%8]&ownP == 0 {
					v += pair(12, 6)
					if files[s%8]&enemyP == 0 {
						v += pair(13, 6)
					}
				} else if mob <= 3 && (s%8 < ourK%8) == (ourK%8 <= 3) && s/8 == ourK/8 {
					v -= pair(23, 4)
				}
				if relative(c, s)/8 == 6 && relative(c, theirK)/8 == 7 {
					v += pair(9, 21)
				}
			} else {
				a.queens |= hits
				v += pair(1, 2) * score(mob-11)
			}
		}
	}
	return v
}

// Score undefended targets and the danger to the opposing king. Checks
// supported by a second attacker are dangerous even on a defended square.
func (b *board) pressure(c int, a, d *activity) score {
	us, them := b.side[c], b.side[c^1]
	k := b.king(c ^ 1)
	weak := ^d.all | (a.twice &^ (d.twice | d.pawns))
	loose := weak & a.all & them
	v := pair(14, 20)*score(count(loose&b.pieces[pawn])) + pair(29, 25)*score(count(loose&^b.pieces[pawn]))
	v += pair(45, 36) * score(count(a.pawns&them&^b.pieces[pawn]))
	v += pair(22, 15) * score(count(a.minor&them&(b.pieces[rook]|b.pieces[queen])))
	v += pair(18, 12) * score(count(a.rooks&them&b.pieces[queen]))
	v += pair(3, 3) * score(count(a.all&them&^d.pawns))
	if b.phase < 5 {
		return v
	}
	// Shelter is measured on the king file and neighboring files.
	middle := max(1, min(6, k%8))
	shelter := 0
	for f := middle - 1; f <= middle+1; f++ {
		s := k&56 | f
		pawns := ahead[c^1][s] & b.pieces[pawn]
		shield := pawns & them
		storm := pawns & us
		if shield == 0 {
			shelter += 18
			if storm == 0 {
				shelter += 9
			}
		} else if shield&zone[k] == 0 {
			shelter += 10
		}
		if storm != 0 {
			t := low(storm)
			if c == 0 {
				t = 63 - bits.LeadingZeros64(storm)
			}
			if dist := distance[k][t]; dist <= 3 {
				shelter += (4 - dist) * 7
			}
		}
	}
	v += pair(shelter/2, 0)
	if a.attackers >= 2 || (a.attackers > 0 && us&b.pieces[queen] != 0) {
		safe := ^us & (^d.all | (a.twice &^ (d.twice | d.pawns | d.minor | d.rooks)))
		lines := straight(k, b.occ())
		diags := slant(k, b.occ())
		danger := a.weight + 4*count(neighbors[k]&a.all) + 6*count(weak&zone[k]&a.all) + shelter/3 - 12
		if safe&a.queens&(lines|diags) != 0 {
			danger += 14
		}
		if safe&a.rooks&lines != 0 {
			danger += 13
		}
		if safe&a.minor&(diags|jumps[k]) != 0 {
			danger += 7
		}
		if b.pieces[queen]&us == 0 {
			danger -= 26
		}
		danger = min(110, max(0, danger))
		v += pair(danger*danger/30, danger/3)
	}
	return v
}

func (b *board) evaluate(cache *[16384]pawnEntry) int {
	entry := &cache[b.pawnKey&16383]
	if entry.key != b.pawnKey {
		*entry = pawnEntry{key: b.pawnKey}
		entry.value = b.structure(0, entry) - b.structure(1, entry)
	}
	v := b.value + entry.value
	if entry.passed != 0 {
		v += b.passers(0, entry.passed&b.side[0]) - b.passers(1, entry.passed&b.side[1])
	}
	var w, bl activity
	v += b.piecesEval(0, &w) - b.piecesEval(1, &bl)
	v += b.pressure(0, &w, &bl) - b.pressure(1, &bl, &w)
	phase := min(24, int(b.phase))
	val := (phase*v.mg() + (24-phase)*v.eg()) / 24
	// The draw test already eliminates drawn KPK positions. Favor proven
	// wins over speculative advantages, but still prefer promotion.
	if phase == 0 && count(b.pieces[pawn]) == 1 {
		if b.pieces[pawn]&b.side[0] != 0 {
			val += 460
		} else {
			val -= 460
		}
	}
	if phase <= 6 {
		strong, sign := 0, 1
		if val < 0 {
			strong, sign = 1, -1
		}
		if b.side[strong]&b.pieces[pawn] == 0 {
			if b.side[strong]&(b.pieces[queen]|b.pieces[rook]) == 0 && count(b.side[strong]) <= 2 {
				val /= 16
			} else if count(b.side[strong^1]) == 1 {
				k := b.king(strong ^ 1)
				x, y := k%8, k/8
				val += sign * (17*(7-distance[k][b.king(strong)]) + 16*(abs(2*x-7)+abs(2*y-7)))
			} else if abs(val) < 400 {
				val /= 3
			}
		} else if phase == 2 && count(b.pieces[bishop]) == 2 && count(b.pieces[bishop]&0xaa55aa55aa55aa55) == 1 {
			val = val * 2 / 3
		}
	}
	if b.turn != 0 {
		val = -val
	}
	return val + 14
}
