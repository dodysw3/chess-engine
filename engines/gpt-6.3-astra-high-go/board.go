package main

import (
	"math/bits"
	"strconv"
	"strings"
)

// a1 is bit 0. Piece bitboards span both colors; intersect with side[c].
const (
	empty = iota
	pawn
	knight
	bishop
	rook
	queen
	king
)
const (
	fileA   uint64 = 0x0101010101010101
	fileH          = fileA << 7
	first   uint64 = 255
	last           = first << 56
	initial        = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
	letters        = " PNBRQK"
)

func abs(x int) int {
	if x < 0 {
		return -x
	}
	return x
}
func bit(s int) uint64      { return uint64(1) << s }
func low(b uint64) int      { return bits.TrailingZeros64(b) }
func pop(b *uint64) int     { s := low(*b); *b &= *b - 1; return s }
func count(b uint64) int    { return bits.OnesCount64(b) }
func relative(c, s int) int { return s ^ (56 * c) }
func forward(c int) int     { return 8 - 16*c }
func pawnAttacks(c int, b uint64) uint64 {
	if c == 0 {
		return (b&^fileA)<<7 | (b&^fileH)<<9
	}
	return (b&^fileH)>>7 | (b&^fileA)>>9
}

var (
	jumps, neighbors     [64]uint64
	takes                [2][64]uint64
	diag                 [2][64]uint64
	diagonal             [2][64][64]uint64
	horizontal, vertical [8][64]uint64
	fileFold             uint64
	castleClear          [64]int
	zPiece               [2][7][64]uint64
	zCastle              [16]uint64
	zEp                  [64]uint64
	zTurn                uint64
)

func setupBoard() {
	seed := uint64(1839213)
	next := func() uint64 { seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17; return seed }
	zTurn = next()
	for i := range zCastle {
		zCastle[i] = next()
	}
	for r := 1; r <= 6; r++ {
		fileFold |= bit(57 - 7*r)
	}
	for i := 0; i < 8; i++ {
		for o := 0; o < 64; o++ {
			for _, d := range []int{-1, 1} {
				for j := i + d; j >= 0 && j < 8; j += d {
					horizontal[i][o] |= bit(j)
					vertical[i][o] |= bit(j * 8)
					if (o<<1)&(1<<j) != 0 {
						break
					}
				}
			}
		}
	}
	for s := 0; s < 64; s++ {
		zEp[s] = next()
		for c := 0; c < 2; c++ {
			for p := pawn; p <= king; p++ {
				zPiece[c][p][s] = next()
			}
			takes[c][s] = pawnAttacks(c, bit(s))
		}
		for t := 0; t < 64; t++ {
			x, y := t%8-s%8, t/8-s/8
			if abs(x)*abs(y) == 2 {
				jumps[s] |= bit(t)
			}
			if max(abs(x), abs(y)) == 1 {
				neighbors[s] |= bit(t)
			}
			if x == y {
				diag[0][s] |= bit(t)
			}
			if x == -y {
				diag[1][s] |= bit(t)
			}
		}
		for d := 0; d < 2; d++ {
			for o := 0; o < 64; o++ {
				diagonal[d][s][o] = horizontal[s%8][o] * fileA & diag[d][s]
			}
		}
	}
	zEp[0] = 0
	castleClear[0], castleClear[4], castleClear[7] = 2, 3, 1
	castleClear[56], castleClear[60], castleClear[63] = 8, 12, 4
}

// Each line needs just six blocker bits: edge squares never hide a target.
func straight(s int, occ uint64) uint64 {
	r, f := s&56, s&7
	return horizontal[f][occ>>(r+1)&63]<<r | vertical[r>>3][((occ>>f)&fileA)*fileFold>>58]<<f
}
func slant(s int, occ uint64) uint64 {
	const fold = fileA * 2
	return diagonal[0][s][(occ&diag[0][s])*fold>>58] | diagonal[1][s][(occ&diag[1][s])*fold>>58]
}
func attacks(p, s int, occ uint64) uint64 {
	switch p {
	case knight:
		return jumps[s]
	case bishop:
		return slant(s, occ)
	case rook:
		return straight(s, occ)
	case queen:
		return straight(s, occ) | slant(s, occ)
	default:
		return neighbors[s]
	}
}

type board struct {
	pieces           [7]uint64
	side             [2]uint64
	key, pawnKey     uint64
	sq               [64]uint8
	value            score
	phase            int16
	half             int16
	turn, castle, ep int
}

var phaseWeight = [7]int16{0, 0, 1, 1, 2, 4, 0}

func (b *board) occ() uint64    { return b.side[0] | b.side[1] }
func (b *board) king(c int) int { return low(b.side[c] & b.pieces[king]) }
func (b *board) attacked(s, c int) bool {
	us := b.side[c]
	if (takes[c^1][s]&b.pieces[pawn]|jumps[s]&b.pieces[knight]|neighbors[s]&b.pieces[king])&us != 0 {
		return true
	}
	sliders := us & (b.pieces[bishop] | b.pieces[queen])
	if sliders != 0 && slant(s, b.occ())&sliders != 0 {
		return true
	}
	sliders = us & (b.pieces[rook] | b.pieces[queen])
	return sliders != 0 && straight(s, b.occ())&sliders != 0
}
func (b *board) check() bool { return b.attacked(b.king(b.turn), b.turn^1) }

func (b *board) put(c, p, s int) {
	b.sq[s] = uint8(p)
	b.side[c] |= bit(s)
	b.pieces[p] |= bit(s)
	b.key ^= zPiece[c][p][s]
	if p == pawn {
		b.pawnKey ^= zPiece[c][p][s]
	}
	b.value += psqt[c][p][s]
	b.phase += phaseWeight[p]
}
func (b *board) remove(c, p, s int) {
	b.sq[s] = 0
	b.side[c] &^= bit(s)
	b.pieces[p] &^= bit(s)
	b.key ^= zPiece[c][p][s]
	if p == pawn {
		b.pawnKey ^= zPiece[c][p][s]
	}
	b.value -= psqt[c][p][s]
	b.phase -= phaseWeight[p]
}
func parse(fen string) board {
	var b board
	// The Python verifier may render an empty castling field after all
	// rights have been lost. Preserve the en-passant field in that case.
	f := strings.Fields(strings.Replace(fen, "  ", " - ", 1))
	s := 56
	for _, ch := range f[0] {
		switch {
		case ch == '/':
			s -= 16
		case ch >= '1' && ch <= '8':
			s += int(ch - '0')
		default:
			c := 0
			if ch >= 'a' {
				c = 1
				ch -= 32
			}
			b.put(c, strings.IndexRune(letters, ch), s)
			s++
		}
	}
	if len(f) > 1 && strings.HasPrefix(f[1], "b") {
		b.turn = 1
		b.key ^= zTurn
	}
	if len(f) > 2 {
		for i, ch := range "KQkq" {
			if strings.ContainsRune(f[2], ch) {
				b.castle |= 1 << i
			}
		}
	}
	if len(f) > 3 && len(f[3]) == 2 {
		b.ep = int(f[3][0]-'a') + 8*int(f[3][1]-'1')
	}
	if len(f) > 4 {
		n, _ := strconv.Atoi(f[4])
		b.half = int16(n)
	}
	b.key ^= zCastle[b.castle] ^ zEp[b.ep]
	return b
}

type move uint16

func pack(a, t, p int) move { return move(a | t<<6 | p<<12) }
func (m move) from() int    { return int(m) & 63 }
func (m move) to() int      { return int(m) >> 6 & 63 }
func (m move) promo() int   { return int(m) >> 12 }
func (b *board) victim(m move) int {
	if b.sq[m.from()] == pawn && m.to() == b.ep && b.ep != 0 {
		return pawn
	}
	return int(b.sq[m.to()])
}

// Apply to a copy. Only the king's transit square needs a separate test
// (during generation); this final test also handles en-passant discoveries.
func (b *board) play(m move) bool {
	c, a, t := b.turn, m.from(), m.to()
	p, v := int(b.sq[a]), int(b.sq[t])
	b.key ^= zTurn ^ zCastle[b.castle] ^ zEp[b.ep]
	b.castle &^= castleClear[a] | castleClear[t]
	b.ep = 0
	b.half++
	if v != empty {
		b.remove(c^1, v, t)
		b.half = 0
	}
	b.remove(c, p, a)
	if p == pawn {
		b.half = 0
		if abs(t-a) == 16 {
			b.ep = (t + a) / 2
		} else if a%8 != t%8 && v == 0 {
			b.remove(c^1, pawn, t^8)
		}
		if m.promo() != 0 {
			p = m.promo()
		}
	} else if p == king && abs(t-a) == 2 {
		r := a + 3
		if t < a {
			r = a - 4
		}
		b.remove(c, rook, r)
		b.put(c, rook, (a+t)/2)
	}
	b.put(c, p, t)
	b.turn ^= 1
	b.key ^= zCastle[b.castle] ^ zEp[b.ep]
	return !b.attacked(b.king(c), c^1)
}

type moveList struct {
	moves [256]move
	n     int
}

func (l *moveList) add(a, t int) { l.moves[l.n] = pack(a, t, 0); l.n++ }
func (l *moveList) pawnMove(a, t int) {
	if bit(t)&(first|last) != 0 {
		for p := queen; p >= knight; p-- {
			l.moves[l.n] = pack(a, t, p)
			l.n++
		}
	} else {
		l.add(a, t)
	}
}
func (b *board) generate(l *moveList, tactical bool) {
	l.n = 0
	c := b.turn
	us, them := b.side[c], b.side[c^1]
	occ := us | them
	d := forward(c)
	targets := them
	if b.ep != 0 && b.sq[b.ep^8] == pawn && them&bit(b.ep^8) != 0 {
		targets |= bit(b.ep)
	}
	for pawns := us & b.pieces[pawn]; pawns != 0; {
		a := pop(&pawns)
		t := a + d
		if b.sq[t] == empty {
			if !tactical || bit(t)&(first|last) != 0 {
				l.pawnMove(a, t)
			}
			if !tactical && relative(c, a)>>3 == 1 && b.sq[t+d] == empty {
				l.add(a, t+d)
			}
		}
		for hits := takes[c][a] & targets; hits != 0; {
			l.pawnMove(a, pop(&hits))
		}
	}
	mask := ^us
	if tactical {
		mask = them
	}
	for p := knight; p <= king; p++ {
		for bb := us & b.pieces[p]; bb != 0; {
			a := pop(&bb)
			for hits := attacks(p, a, occ) & mask; hits != 0; {
				l.add(a, pop(&hits))
			}
		}
	}
	rights := b.castle >> (2 * c) & 3
	a := relative(c, 4)
	if !tactical && rights != 0 && b.sq[a] == king && us&bit(a) != 0 && !b.attacked(a, c^1) {
		rooks := us & b.pieces[rook]
		if rights&1 != 0 && occ&(bit(a+1)|bit(a+2)) == 0 && rooks&bit(a+3) != 0 && !b.attacked(a+1, c^1) {
			l.add(a, a+2)
		}
		if rights&2 != 0 && occ&(bit(a-1)|bit(a-2)|bit(a-3)) == 0 && rooks&bit(a-4) != 0 && !b.attacked(a-1, c^1) {
			l.add(a, a-2)
		}
	}
}
func (b *board) hasMove() bool {
	var l moveList
	b.generate(&l, false)
	for _, m := range l.moves[:l.n] {
		next := *b
		if next.play(m) {
			return true
		}
	}
	return false
}

func (b *board) legal() []move {
	var l moveList
	b.generate(&l, false)
	result := make([]move, 0, l.n)
	for _, m := range l.moves[:l.n] {
		next := *b
		if next.play(m) {
			result = append(result, m)
		}
	}
	return result
}
