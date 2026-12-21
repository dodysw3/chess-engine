package main

var price = [7]int{0, 100, 320, 335, 510, 980, 20000}

// Static exchange test: can the mover keep at least margin after a series
// of least-valuable-attacker recaptures? Removing attackers uncovers x-rays.
func (b *board) see(m move, margin int) bool {
	a, t := m.from(), m.to()
	p := int(b.sq[a])
	balance := price[b.sq[t]] - margin
	occ := b.occ() &^ bit(a)
	if p == pawn && t == b.ep {
		occ &^= bit(t ^ 8)
		balance += price[pawn]
	}
	if m.promo() != 0 {
		p = m.promo()
		balance += price[p] - price[pawn]
	}
	if balance < 0 {
		return false
	}
	if balance >= price[p] {
		return true
	}
	fixed := jumps[t]&b.pieces[knight] | neighbors[t]&b.pieces[king] | b.pieces[pawn]&(takes[1][t]&b.side[0]|takes[0][t]&b.side[1])
	diag := b.pieces[bishop] | b.pieces[queen]
	lines := b.pieces[rook] | b.pieces[queen]
	for c := b.turn ^ 1; ; c ^= 1 {
		hits := (fixed | slant(t, occ)&diag | straight(t, occ)&lines) & occ
		ours := hits & b.side[c]
		if ours == 0 {
			return c != b.turn
		}
		if c == b.turn {
			balance += price[p]
		} else {
			balance -= price[p]
		}
		p = pawn
		for b.pieces[p]&ours == 0 {
			p++
		}
		if p == king {
			return (c == b.turn) == (hits&b.side[c^1] == 0)
		}
		if c == b.turn && balance >= price[p] {
			return true
		}
		if c != b.turn && balance+price[p] < 0 {
			return false
		}
		occ &^= bit(low(b.pieces[p] & ours))
	}
}

type history struct {
	quiet      [2][4096]int16
	follow     [448][448]int16
	capture    [448][7]int16
	counter    [448]move
	correction [2][16384]int16
}

type frame struct {
	moves            moveList
	rank             [256]int
	killers          [2]move
	best             move
	static, previous int
	key              uint64
}

func (f *frame) pick(i int) (move, int) {
	k := i
	for j := i + 1; j < f.moves.n; j++ {
		if f.rank[j] > f.rank[k] {
			k = j
		}
	}
	m, v := f.moves.moves[k], f.rank[k]
	f.moves.moves[k], f.rank[k] = f.moves.moves[i], f.rank[i]
	f.moves.moves[i] = m
	return m, v
}
func (b *board) index(m move) int { return int(b.sq[m.from()])*64 + m.to() }
func (h *history) order(b *board, f *frame, tt move, prev2 int, q bool) {
	for i, m := range f.moves.moves[:f.moves.n] {
		idx := b.index(m)
		v := b.victim(m)
		var rank int
		switch {
		case m == tt:
			rank = 4000000
		case v != 0 || m.promo() != 0:
			rank = 2000000 + 16*(price[v]+price[m.promo()]) - int(b.sq[m.from()])*12 + int(h.capture[idx][v])
			if !q && m.promo() == 0 && !b.see(m, -50) {
				rank -= 3000000
			}
		case m == f.killers[0]:
			rank = 1000000
		case m == f.killers[1]:
			rank = 990000
		case m == h.counter[f.previous]:
			rank = 980000
		default:
			rank = int(h.quiet[b.turn][m&4095]) + int(h.follow[f.previous][idx]) + int(h.follow[prev2][idx])/2
		}
		f.rank[i] = rank
	}
}
func adjust(h *int16, bonus int) { *h = int16(int(*h) + bonus - int(*h)*abs(bonus)/16384) }
func (h *history) reward(b *board, f *frame, prev2 int, m move, depth int, tried []move) {
	amount := min(1900, 24*depth*depth+80*depth)
	quiet := b.victim(m) == 0 && m.promo() == 0
	if quiet {
		if m != f.killers[0] {
			f.killers[1] = f.killers[0]
			f.killers[0] = m
		}
		if f.previous != 0 {
			h.counter[f.previous] = m
		}
	}
	for _, x := range tried {
		v := b.victim(x)
		idx := b.index(x)
		bonus := amount
		if x != m {
			bonus = -amount
		}
		if v != 0 || x.promo() != 0 {
			adjust(&h.capture[idx][v], bonus)
		} else if quiet {
			adjust(&h.quiet[b.turn][x&4095], bonus)
			if f.previous != 0 {
				adjust(&h.follow[f.previous][idx], bonus)
			}
			if prev2 != 0 {
				adjust(&h.follow[prev2][idx], bonus/2)
			}
		}
	}
}
