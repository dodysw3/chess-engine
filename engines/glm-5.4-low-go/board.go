package main

import (
	"errors"

	"strings"
)

const (
	Empty int8 = 0
	wP         = 1
	wN         = 2
	wB         = 3
	wR         = 4
	wQ         = 5
	wK         = 6
	bP         = 9
	bN         = 10
	bB         = 11
	bR         = 12
	bQ         = 13
	bK         = 14
)

const (
	A1 = 112
	B1 = 113
	C1 = 114
	D1 = 115
	E1 = 116
	F1 = 117
	G1 = 118
	H1 = 119
	A8 = 0
	C8 = 2
	D8 = 3
	E8 = 4
	F8 = 5
	G8 = 6
	H8 = 7
)

const (
	White = 0
	Black = 1
)

// move flags
const (
	mfCapture = 1 << 24
	mfEP      = 1 << 25
	mfCastle  = 1 << 26
	mfDouble  = 1 << 27
)

func mkMove(from, to, promo, flags int) uint32 {
	return uint32(from) | uint32(to)<<8 | uint32(promo)<<16 | uint32(flags)
}
func mFrom(m uint32) int      { return int(m & 0x7f) }
func mTo(m uint32) int        { return int((m >> 8) & 0x7f) }
func mPromo(m uint32) int     { return int((m >> 16) & 0xf) }
func mFlags(m uint32) int     { return int(m >> 24) }
func isCapture(m uint32) bool { return m&mfCapture != 0 }

func colorOf(pc int8) int { return int(pc >> 3) }
func typeOf(pc int8) int  { return int(pc & 7) }

var (
	knightD = [8]int{31, 33, 14, 18, -31, -33, -14, -18}
	kingD   = [8]int{1, -1, 16, -16, 15, 17, -15, -17}
	bishopD = [4]int{15, 17, -15, -17}
	rookD   = [4]int{1, -1, 16, -16}
)

// squares ordered a8..h1 (0x88: rank*16+file, rank 0 = rank 8)
var allSquares = func() [64]int {
	var s [64]int
	for r := 0; r < 8; r++ {
		for f := 0; f < 8; f++ {
			s[r*8+f] = r*16 + f
		}
	}
	return s
}()

var castlingMask [128]uint8

func init() {
	for i := range castlingMask {
		castlingMask[i] = 15
	}
	castlingMask[A1] = 15 &^ 2
	castlingMask[H1] = 15 &^ 1
	castlingMask[E1] = 15 &^ 3
	castlingMask[A8] = 15 &^ 8
	castlingMask[H8] = 15 &^ 4
	castlingMask[E8] = 15 &^ 12
}

// zobrist
var (
	zpc     [15][128]uint64
	zcastle [16]uint64
	zep     [8]uint64
	zside   uint64
)

func rand64(state *uint64) uint64 {
	// splitmix64
	*state += 0x9E3779B97F4A7C15
	z := *state
	z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9
	z = (z ^ (z >> 27)) * 0x94D049BB133111EB
	return z ^ (z >> 31)
}

func init() {
	st := uint64(0x1234567890ABCDEF)
	for i := 0; i < 15; i++ {
		for j := 0; j < 128; j++ {
			zpc[i][j] = rand64(&st)
		}
	}
	for i := 0; i < 16; i++ {
		zcastle[i] = rand64(&st)
	}
	for i := 0; i < 8; i++ {
		zep[i] = rand64(&st)
	}
	zside = rand64(&st)
}

type Pos struct {
	bd       [128]int8
	side     int
	castling int
	ep       int // en passant target square, -1 if none
	king     [2]int
	key      uint64
	halfmove int
	fullmove int
	np       [2]int // non-pawn, non-king material (seeVal) per side
	pkey     uint64 // hash of pawn + king placement (pawn-structure cache)

	pl    [2][16]int // piece squares per side (any order), npl entries each
	npl   [2]int8
	mg    [2]int32 // incremental material + piece-square (midgame) per side
	eg    [2]int32 // incremental material + piece-square (endgame) per side
	phase int32
}

type Undo struct {
	pkey     uint64
	plFIdx   int8 // mover's list index of the from-square before the move
	plCapIdx int8 // opponent's list index the captured piece was removed from
	captured int8
	moved    int8
	castling int
	ep       int
	key      uint64
	halfmove int
}

func sqName(sq int) string {
	return string([]byte{byte('a' + (sq & 7)), byte('8' - (sq >> 4))})
}

func sqFromName(s string) int {
	return (8-int(s[1]-'0'))*16 + int(s[0]-'a')
}

var pieceFromChar = map[byte]int8{
	'P': wP, 'N': wN, 'B': wB, 'R': wR, 'Q': wQ, 'K': wK,
	'p': bP, 'n': bN, 'b': bB, 'r': bR, 'q': bQ, 'k': bK,
}

var charFromPiece = func() [15]byte {
	var c [15]byte
	for ch, pc := range pieceFromChar {
		c[pc] = ch
	}
	return c
}()

const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"

func parseFEN(fen string) (*Pos, error) {
	fields := strings.Fields(fen)
	if len(fields) < 2 {
		return nil, errors.New("bad fen")
	}
	p := &Pos{ep: -1, fullmove: 1}
	rank, file := 0, 0
	for i := 0; i < len(fields[0]); i++ {
		c := fields[0][i]
		switch {
		case c == '/':
			rank++
			file = 0
		case c >= '1' && c <= '8':
			file += int(c - '0')
		default:
			pc, ok := pieceFromChar[c]
			if !ok || rank > 7 || file > 7 {
				return nil, errors.New("bad fen board")
			}
			sq := rank*16 + file
			p.bd[sq] = pc
			if pc == wK {
				p.king[White] = sq
			} else if pc == bK {
				p.king[Black] = sq
			}
			file++
		}
	}
	switch fields[1] {
	case "w", "white", "W", "White":
		p.side = White
	case "b", "black", "B", "Black":
		p.side = Black
	default:
		return nil, errors.New("bad fen turn")
	}
	if len(fields) > 2 && fields[2] != "-" {
		for _, c := range fields[2] {
			switch c {
			case 'K':
				p.castling |= 1
			case 'Q':
				p.castling |= 2
			case 'k':
				p.castling |= 4
			case 'q':
				p.castling |= 8
			}
		}
	}
	if len(fields) > 3 && fields[3] != "-" {
		s := fields[3]
		if len(s) == 2 && s[0] >= 'a' && s[0] <= 'h' && s[1] >= '1' && s[1] <= '8' {
			p.ep = sqFromName(s)
		}
	}
	if len(fields) > 4 {
		v := 0
		for i := 0; i < len(fields[4]); i++ {
			if fields[4][i] < '0' || fields[4][i] > '9' {
				break
			}
			v = v*10 + int(fields[4][i]-'0')
		}
		p.halfmove = v
	}
	p.key = p.computeKey()
	p.pkey = 0
	for _, sq := range allSquares {
		pc := p.bd[sq]
		if pc == Empty {
			continue
		}
		if typeOf(pc) == 1 || typeOf(pc) == 6 {
			p.pkey ^= zpc[pc][sq]
		}
		p.np[colorOf(pc)] += npVal[pc]
		p.addPiece(colorOf(pc), sq)
		dmg, deg := pstDelta(pc, sq)
		p.mg[colorOf(pc)] += dmg
		p.eg[colorOf(pc)] += deg
		p.phase += phaseW[typeOf(pc)]
	}
	return p, nil
}

func (p *Pos) addPiece(side, sq int) {
	p.pl[side][p.npl[side]] = sq
	p.npl[side]++
}

func (p *Pos) plIndex(side, sq int) int {
	for i := int8(0); i < p.npl[side]; i++ {
		if p.pl[side][i] == sq {
			return int(i)
		}
	}
	return -1
}

// pstDelta returns the midgame/endgame contribution (material + square table)
// of piece pc standing on sq.
func pstDelta(pc int8, sq int) (int32, int32) {
	t := typeOf(pc)
	s := sq
	if colorOf(pc) == Black {
		s = sq ^ 0x70
	}
	return matMG[t] + pst[t][0][s], matEG[t] + pst[t][1][s]
}

func (p *Pos) computeKey() uint64 {
	k := uint64(0)
	for _, sq := range allSquares {
		if pc := p.bd[sq]; pc != Empty {
			k ^= zpc[pc][sq]
		}
	}
	k ^= zcastle[p.castling]
	if p.ep >= 0 {
		k ^= zep[p.ep&7]
	}
	if p.side == Black {
		k ^= zside
	}
	return k
}

func (p *Pos) toFEN() string {
	var sb strings.Builder
	for r := 0; r < 8; r++ {
		empty := 0
		for f := 0; f < 8; f++ {
			pc := p.bd[r*16+f]
			if pc == Empty {
				empty++
				continue
			}
			if empty > 0 {
				sb.WriteByte(byte('0' + empty))
				empty = 0
			}
			sb.WriteByte(charFromPiece[pc])
		}
		if empty > 0 {
			sb.WriteByte(byte('0' + empty))
		}
		if r < 7 {
			sb.WriteByte('/')
		}
	}
	sb.WriteByte(' ')
	if p.side == White {
		sb.WriteByte('w')
	} else {
		sb.WriteByte('b')
	}
	sb.WriteByte(' ')
	if p.castling == 0 {
		sb.WriteByte('-')
	} else {
		if p.castling&1 != 0 {
			sb.WriteByte('K')
		}
		if p.castling&2 != 0 {
			sb.WriteByte('Q')
		}
		if p.castling&4 != 0 {
			sb.WriteByte('k')
		}
		if p.castling&8 != 0 {
			sb.WriteByte('q')
		}
	}
	sb.WriteByte(' ')
	if p.ep >= 0 {
		sb.WriteString(sqName(p.ep))
	} else {
		sb.WriteByte('-')
	}
	return sb.String()
}

// attacked reports whether sq is attacked by side `by`.
func (p *Pos) attacked(sq int, by int) bool {
	if by == White {
		for _, d := range [2]int{15, 17} {
			s := sq + d
			if s&0x88 == 0 && p.bd[s] == wP {
				return true
			}
		}
	} else {
		for _, d := range [2]int{-15, -17} {
			s := sq + d
			if s&0x88 == 0 && p.bd[s] == bP {
				return true
			}
		}
	}
	kn := int8(wN + int8(by<<3))
	kg := int8(wK + int8(by<<3))
	for _, d := range knightD {
		s := sq + d
		if s&0x88 == 0 && p.bd[s] == kn {
			return true
		}
	}
	for _, d := range kingD {
		s := sq + d
		if s&0x88 == 0 && p.bd[s] == kg {
			return true
		}
	}
	bq := [2]int8{wB, wQ}
	if by == Black {
		bq = [2]int8{bB, bQ}
	}
	for _, d := range bishopD {
		for s := sq + d; s&0x88 == 0; s += d {
			pc := p.bd[s]
			if pc == Empty {
				continue
			}
			if pc == bq[0] || pc == bq[1] {
				return true
			}
			break
		}
	}
	rq := [2]int8{wR, wQ}
	if by == Black {
		rq = [2]int8{bR, bQ}
	}
	for _, d := range rookD {
		for s := sq + d; s&0x88 == 0; s += d {
			pc := p.bd[s]
			if pc == Empty {
				continue
			}
			if pc == rq[0] || pc == rq[1] {
				return true
			}
			break
		}
	}
	return false
}

func (p *Pos) inCheck() bool {
	return p.attacked(p.king[p.side], p.side^1)
}

// genMoves appends pseudo-legal moves to list.
func (p *Pos) genMoves(list []uint32) []uint32 {
	side := p.side
	opp := side ^ 1
	for n := int8(0); n < p.npl[side]; n++ {
		sq := p.pl[side][n]
		pc := p.bd[sq]
		t := typeOf(pc)
		switch t {
		case 1: // pawn
			fwd := -16
			startRank := 6
			promoRank := 0
			if side == Black {
				fwd, startRank, promoRank = 16, 1, 7
			}
			to := sq + fwd
			if to&0x88 == 0 && p.bd[to] == Empty {
				if to>>4 == promoRank {
					for _, pr := range []int{5, 4, 3, 2} {
						list = append(list, mkMove(sq, to, pr, 0))
					}
				} else {
					list = append(list, mkMove(sq, to, 0, 0))
					if sq>>4 == startRank && p.bd[sq+2*fwd] == Empty {
						list = append(list, mkMove(sq, sq+2*fwd, 0, mfDouble))
					}
				}
			}
			for _, df := range [2]int{-1, 1} {
				to := sq + fwd + df
				if to&0x88 != 0 {
					continue
				}
				tp := p.bd[to]
				if tp != Empty && colorOf(tp) == opp {
					if to>>4 == promoRank {
						for _, pr := range []int{5, 4, 3, 2} {
							list = append(list, mkMove(sq, to, pr, mfCapture))
						}
					} else {
						list = append(list, mkMove(sq, to, 0, mfCapture))
					}
				} else if to == p.ep {
					list = append(list, mkMove(sq, to, 0, mfCapture|mfEP))
				}
			}
		case 2, 6:
			dirs := knightD
			if t == 6 {
				dirs = kingD
			}
			for _, d := range dirs {
				to := sq + d
				if to&0x88 != 0 {
					continue
				}
				tp := p.bd[to]
				if tp == Empty {
					list = append(list, mkMove(sq, to, 0, 0))
				} else if colorOf(tp) == opp {
					list = append(list, mkMove(sq, to, 0, mfCapture))
				}
			}
		default:
			var dirs []int
			if t == 3 {
				dirs = bishopD[:]
			} else if t == 4 {
				dirs = rookD[:]
			} else {
				dirs = kingD[:]
			}
			for _, d := range dirs {
				for to := sq + d; to&0x88 == 0; to += d {
					tp := p.bd[to]
					if tp == Empty {
						list = append(list, mkMove(sq, to, 0, 0))
						continue
					}
					if colorOf(tp) == opp {
						list = append(list, mkMove(sq, to, 0, mfCapture))
					}
					break
				}
			}
		}
	}
	// castling
	if side == White {
		if p.bd[E1] == wK && p.castling&1 != 0 && p.bd[F1] == Empty && p.bd[G1] == Empty && p.bd[H1] == wR &&
			!p.attacked(E1, Black) && !p.attacked(F1, Black) && !p.attacked(G1, Black) {
			list = append(list, mkMove(E1, G1, 0, mfCastle))
		}
		if p.bd[E1] == wK && p.castling&2 != 0 && p.bd[D1] == Empty && p.bd[C1] == Empty && p.bd[B1] == Empty && p.bd[A1] == wR &&
			!p.attacked(E1, Black) && !p.attacked(D1, Black) && !p.attacked(C1, Black) {
			list = append(list, mkMove(E1, C1, 0, mfCastle))
		}
	} else {
		if p.bd[E8] == bK && p.castling&4 != 0 && p.bd[F8] == Empty && p.bd[G8] == Empty && p.bd[H8] == bR &&
			!p.attacked(E8, White) && !p.attacked(F8, White) && !p.attacked(G8, White) {
			list = append(list, mkMove(E8, G8, 0, mfCastle))
		}
		if p.bd[E8] == bK && p.castling&8 != 0 && p.bd[D8] == Empty && p.bd[C8] == Empty && p.bd[1] == Empty && p.bd[A8] == bR &&
			!p.attacked(E8, White) && !p.attacked(D8, White) && !p.attacked(C8, White) {
			list = append(list, mkMove(E8, C8, 0, mfCastle))
		}
	}
	return list
}

// genCaptures appends pseudo-legal captures and promotions.
func (p *Pos) genCaptures(list []uint32) []uint32 {
	side := p.side
	opp := side ^ 1
	for n := int8(0); n < p.npl[side]; n++ {
		sq := p.pl[side][n]
		pc := p.bd[sq]
		t := typeOf(pc)
		switch t {
		case 1:
			fwd := -16
			promoRank := 0
			if side == Black {
				fwd, promoRank = 16, 7
			}
			to := sq + fwd
			if to>>4 == promoRank && p.bd[to] == Empty && to&0x88 == 0 {
				for _, pr := range []int{5, 4, 3, 2} {
					list = append(list, mkMove(sq, to, pr, 0))
				}
			}
			for _, df := range [2]int{-1, 1} {
				to := sq + fwd + df
				if to&0x88 != 0 {
					continue
				}
				tp := p.bd[to]
				if (tp != Empty && colorOf(tp) == opp) || to == p.ep {
					if to>>4 == promoRank && tp != Empty {
						for _, pr := range []int{5, 4, 3, 2} {
							list = append(list, mkMove(sq, to, pr, mfCapture))
						}
					} else {
						fl := mfCapture
						if to == p.ep && tp == Empty {
							fl |= mfEP
						}
						list = append(list, mkMove(sq, to, 0, fl))
					}
				}
			}
		case 2, 6:
			dirs := knightD
			if t == 6 {
				dirs = kingD
			}
			for _, d := range dirs {
				to := sq + d
				if to&0x88 == 0 {
					if tp := p.bd[to]; tp != Empty && colorOf(tp) == opp {
						list = append(list, mkMove(sq, to, 0, mfCapture))
					}
				}
			}
		default:
			var dirs []int
			if t == 3 {
				dirs = bishopD[:]
			} else if t == 4 {
				dirs = rookD[:]
			} else {
				dirs = kingD[:]
			}
			for _, d := range dirs {
				for to := sq + d; to&0x88 == 0; to += d {
					tp := p.bd[to]
					if tp == Empty {
						continue
					}
					if colorOf(tp) == opp {
						list = append(list, mkMove(sq, to, 0, mfCapture))
					}
					break
				}
			}
		}
	}
	return list
}

// legalMoves appends strictly legal moves to list.
func (p *Pos) legalMoves(list []uint32) []uint32 {
	var buf [256]uint32
	pseudo := p.genMoves(buf[:0])
	var u Undo
	for _, m := range pseudo {
		p.makeMove(m, &u)
		if !p.attacked(p.king[p.side^1], p.side) {
			list = append(list, m)
		}
		p.unmakeMove(m, &u)
	}
	return list
}

func (p *Pos) makeMove(m uint32, u *Undo) {
	from, to := mFrom(m), mTo(m)
	pc := p.bd[from]
	side := p.side
	u.moved = pc
	u.captured = Empty
	u.castling = p.castling
	u.ep = p.ep
	u.key = p.key
	u.pkey = p.pkey
	u.halfmove = p.halfmove

	k := p.key
	k ^= zpc[pc][from]
	if p.ep >= 0 {
		k ^= zep[p.ep&7]
	}

	captured := p.bd[to]
	if m&mfEP != 0 {
		captured = p.bd[to+16]
		if side == Black {
			captured = p.bd[to-16]
		}
	}
	cs2 := to
	if captured != Empty {
		if m&mfEP != 0 {
			cs2 = to + 16 // the captured pawn stands behind the target square
			if side == Black {
				cs2 = to - 16
			}
			p.bd[cs2] = Empty
		}
		k ^= zpc[captured][cs2]
		u.captured = captured
	}

	p.bd[from] = Empty
	newPc := pc
	if pr := mPromo(m); pr != 0 {
		newPc = int8(pr | side<<3)
	}
	p.bd[to] = newPc
	k ^= zpc[newPc][to]
	pk := p.pkey
	switch typeOf(pc) {
	case 1:
		pk ^= zpc[pc][from]
		if typeOf(newPc) == 1 {
			pk ^= zpc[newPc][to]
		}
	case 6:
		pk ^= zpc[pc][from] ^ zpc[newPc][to]
	}
	if captured != Empty && typeOf(captured) == 1 {
		pk ^= zpc[captured][cs2]
	}
	p.np[side] += npVal[newPc] - npVal[pc]
	dmg, deg := pstDelta(newPc, to)
	dmg0, deg0 := pstDelta(pc, from)
	p.mg[side] += dmg - dmg0
	p.eg[side] += deg - deg0
	p.phase += phaseW[typeOf(newPc)] - phaseW[typeOf(pc)]
	if captured != Empty {
		p.np[side^1] -= npVal[captured]
		cs := to
		if m&mfEP != 0 {
			cs = to + 16
			if side == Black {
				cs = to - 16
			}
		}
		dmg, deg := pstDelta(captured, cs)
		p.mg[side^1] -= dmg
		p.eg[side^1] -= deg
		p.phase -= phaseW[typeOf(captured)]
	}

	// piece lists
	u.plCapIdx = -1
	if captured != Empty {
		ci := p.plIndex(side^1, cs2)
		u.plCapIdx = int8(ci)
		p.pl[side^1][ci] = p.pl[side^1][p.npl[side^1]-1]
		p.npl[side^1]--
	}
	fi := p.plIndex(side, from)
	if fi < 0 {
		panic("piece list out of sync")
	}
	u.plFIdx = int8(fi)
	if pr := mPromo(m); pr != 0 {
		p.pl[side][fi] = p.pl[side][p.npl[side]-1]
		p.npl[side]--
		p.addPiece(side, to)
	} else {
		p.pl[side][fi] = to
	}
	if typeOf(pc) == 6 {
		p.king[side] = to
		if m&mfCastle != 0 {
			var rFrom, rTo int
			var rook int8 = wR
			if side == Black {
				rook = bR
			}
			if to > from { // king side
				rFrom, rTo = from+3, from+1
			} else {
				rFrom, rTo = from-4, from-1
			}
			p.bd[rTo] = rook
			p.bd[rFrom] = Empty
			k ^= zpc[rook][rFrom] ^ zpc[rook][rTo]
			p.pl[side][p.plIndex(side, rFrom)] = rTo
			rdmg, rdeg := pstDelta(rook, rTo)
			rdmg0, rdeg0 := pstDelta(rook, rFrom)
			p.mg[side] += rdmg - rdmg0
			p.eg[side] += rdeg - rdeg0
		}
	}

	p.castling &= int(castlingMask[from]) & int(castlingMask[to])
	k ^= zcastle[u.castling] ^ zcastle[p.castling]

	p.ep = -1
	if m&mfDouble != 0 {
		p.ep = from - 16
		if side == Black {
			p.ep = from + 16
		}
		k ^= zep[p.ep&7]
	}
	k ^= zside
	p.key = k
	p.pkey = pk

	if typeOf(pc) == 1 || captured != Empty {
		p.halfmove = 0
	} else {
		p.halfmove++
	}
	if side == Black {
		p.fullmove++
	}
	p.side ^= 1
}

func (p *Pos) unmakeMove(m uint32, u *Undo) {
	from, to := mFrom(m), mTo(m)
	p.side ^= 1
	side := p.side
	placed := u.moved
	if pr := mPromo(m); pr != 0 {
		placed = int8(pr | side<<3)
	}
	// piece lists (reverse of makeMove)
	if u.plCapIdx >= 0 {
		cs2 := to
		if m&mfEP != 0 {
			cs2 = to + 16
			if side == Black {
				cs2 = to - 16
			}
		}
		opp := side ^ 1
		n := int(p.npl[opp])
		p.pl[opp][n] = p.pl[opp][int(u.plCapIdx)]
		p.pl[opp][int(u.plCapIdx)] = cs2
		p.npl[opp]++
	}
	if typeOf(u.moved) == 6 && m&mfCastle != 0 {
		var rFrom, rTo int
		if to > from {
			rFrom, rTo = from+3, from+1
		} else {
			rFrom, rTo = from-4, from-1
		}
		p.pl[side][p.plIndex(side, rTo)] = rFrom
	}
	fi := int(u.plFIdx)
	if placed != u.moved { // promotion: 'to' was appended, 'from' swapped out
		// make swapped the last entry into fi and appended the promoted piece
		last := int(p.npl[side]) - 1
		p.pl[side][last] = p.pl[side][fi]
		p.pl[side][fi] = from
	} else {
		p.pl[side][fi] = from
	}
	p.np[side] += npVal[u.moved] - npVal[placed]
	dmg, deg := pstDelta(placed, to)
	dmg0, deg0 := pstDelta(u.moved, from)
	p.mg[side] += dmg0 - dmg
	p.eg[side] += deg0 - deg
	p.phase += phaseW[typeOf(u.moved)] - phaseW[typeOf(placed)]
	if u.captured != Empty {
		p.np[side^1] += npVal[u.captured]
		cs := to
		if m&mfEP != 0 {
			cs = to + 16
			if side == Black {
				cs = to - 16
			}
		}
		dmg, deg := pstDelta(u.captured, cs)
		p.mg[side^1] += dmg
		p.eg[side^1] += deg
		p.phase += phaseW[typeOf(u.captured)]
	}
	p.bd[from] = u.moved
	p.bd[to] = Empty
	if u.captured != Empty {
		if m&mfEP != 0 {
			cs := to + 16
			if side == Black {
				cs = to - 16
			}
			p.bd[cs] = u.captured
		} else {
			p.bd[to] = u.captured
		}
	}
	if typeOf(u.moved) == 6 {
		p.king[side] = from
		if m&mfCastle != 0 {
			var rook int8 = wR
			if side == Black {
				rook = bR
			}
			var rFrom, rTo int
			if to > from {
				rFrom, rTo = from+3, from+1
			} else {
				rFrom, rTo = from-4, from-1
			}
			rdmg, rdeg := pstDelta(rook, rTo)
			rdmg0, rdeg0 := pstDelta(rook, rFrom)
			p.mg[side] += rdmg0 - rdmg
			p.eg[side] += rdeg0 - rdeg
			if to > from {
				p.bd[from+3], p.bd[from+1] = p.bd[from+1], Empty
			} else {
				p.bd[from-4], p.bd[from-1] = p.bd[from-1], Empty
			}
		}
	}
	p.castling = u.castling
	p.ep = u.ep
	p.key = u.key
	p.pkey = u.pkey
	p.halfmove = u.halfmove
	if side == Black {
		p.fullmove--
	}
}

func (p *Pos) makeNull(u *Undo) {
	u.key = p.key
	u.ep = p.ep
	u.halfmove = p.halfmove
	u.captured = Empty
	u.castling = p.castling
	k := p.key ^ zside
	if p.ep >= 0 {
		k ^= zep[p.ep&7]
	}
	p.key = k
	p.ep = -1
	p.side ^= 1
	p.halfmove++
}

func (p *Pos) unmakeNull(u *Undo) {
	p.side ^= 1
	p.key = u.key
	p.ep = u.ep
	p.halfmove = u.halfmove
}

// hasLegal reports whether the side to move has any legal move.
func (p *Pos) hasLegal() bool {
	var buf [256]uint32
	var u Undo
	moves := p.genMoves(buf[:0])
	for _, m := range moves {
		p.makeMove(m, &u)
		ok := !p.attacked(p.king[p.side^1], p.side)
		p.unmakeMove(m, &u)
		if ok {
			return true
		}
	}
	return false
}

// givesCheck reports whether m gives check when played.
func (p *Pos) givesCheck(m uint32) bool {
	var u Undo
	p.makeMove(m, &u)
	chk := p.inCheck()
	p.unmakeMove(m, &u)
	return chk
}

// see: static exchange evaluation of a capture m (from the mover's view).
func (p *Pos) see(m uint32) int {
	from, to := mFrom(m), mTo(m)
	captured := p.bd[to]
	if m&mfEP != 0 {
		captured = wP
		if p.side == Black {
			captured = bP
		}
	}
	if captured == Empty && mPromo(m) == 0 {
		return 0
	}
	var gain [32]int
	gain[0] = seeVal[typeOf(captured)]
	attSq := from
	attPc := p.bd[from]
	firstVal := seeVal[1]
	if pr := mPromo(m); pr != 0 {
		firstVal = seeVal[pr]
	}
	side := p.side ^ 1
	var sqs [32]int
	var pcs [32]int8
	d := 0
	for {
		sqs[d], pcs[d] = attSq, attPc
		p.bd[attSq] = Empty
		d++
		attackerVal := firstVal
		if d > 1 {
			attackerVal = seeVal[typeOf(attPc)]
		}
		gain[d] = attackerVal - gain[d-1]
		next := p.leastAttacker(to, side)
		if next < 0 {
			break
		}
		attSq = next
		attPc = p.bd[next]
		side ^= 1
	}
	for i := d - 1; i >= 0; i-- {
		p.bd[sqs[i]] = pcs[i]
	}
	for i := d - 1; i > 0; i-- {
		a, b := -gain[i-1], -gain[i]
		if a < b {
			a = b
		}
		gain[i-1] = -a
	}
	return gain[0]
}

var seeVal = [7]int{0, 100, 320, 330, 500, 900, 2000}
var npVal [15]int

func init() {
	for pc := wN; pc <= wQ; pc++ {
		npVal[pc] = seeVal[pc]
		npVal[pc+8] = seeVal[pc]
	}
}

// leastAttacker returns the square of the least valuable piece of `side`
// attacking sq, or -1.
func (p *Pos) leastAttacker(sq int, side int) int {
	base := int8(side << 3)
	if side == White {
		for _, d := range [2]int{15, 17} {
			if s := sq + d; s&0x88 == 0 && p.bd[s] == wP {
				return s
			}
		}
	} else {
		for _, d := range [2]int{-15, -17} {
			if s := sq + d; s&0x88 == 0 && p.bd[s] == bP {
				return s
			}
		}
	}
	for _, d := range knightD {
		if s := sq + d; s&0x88 == 0 && p.bd[s] == wN+base {
			return s
		}
	}
	for _, d := range bishopD {
		for s := sq + d; s&0x88 == 0; s += d {
			pc := p.bd[s]
			if pc == Empty {
				continue
			}
			if pc == wB+base {
				return s
			}
			if pc == wQ+base {
				goto queen
			}
			break
		}
	}
	for _, d := range rookD {
		for s := sq + d; s&0x88 == 0; s += d {
			pc := p.bd[s]
			if pc == Empty {
				continue
			}
			if pc == wR+base {
				return s
			}
			if pc == wQ+base {
				goto queen
			}
			break
		}
	}
	for _, d := range kingD {
		if s := sq + d; s&0x88 == 0 && p.bd[s] == wK+base {
			return s
		}
	}
	return -1
queen:
	for _, d := range kingD {
		for s := sq + d; s&0x88 == 0; s += d {
			pc := p.bd[s]
			if pc != Empty {
				if pc == wQ+base {
					return s
				}
				break
			}
		}
	}
	return -1
}

// SAN returns the SAN string for a legal move m in p.
func (p *Pos) SAN(m uint32) string {
	from, to := mFrom(m), mTo(m)
	pc := p.bd[from]
	t := typeOf(pc)
	if m&mfCastle != 0 {
		if to > from {
			return "O-O"
		}
		return "O-O-O"
	}
	capture := isCapture(m)
	var sb strings.Builder
	if t == 1 {
		if capture {
			sb.WriteByte(byte('a' + (from & 7)))
			sb.WriteByte('x')
		}
		sb.WriteString(sqName(to))
		if pr := mPromo(m); pr != 0 {
			sb.WriteByte('=')
			sb.WriteByte(charFromPiece[pr])
		}
	} else {
		sb.WriteByte(charFromPiece[t])
		// disambiguation
		var others []int
		var lbuf [256]uint32
		for _, mm := range p.legalMoves(lbuf[:0]) {
			if mm == m || mTo(mm) != to || mPromo(mm) != mPromo(m) {
				continue
			}
			if p.bd[mFrom(mm)] == pc {
				others = append(others, mFrom(mm))
			}
		}
		if len(others) > 0 {
			sameFile, sameRank := false, false
			for _, o := range others {
				if o&7 == from&7 {
					sameFile = true
				}
				if o>>4 == from>>4 {
					sameRank = true
				}
			}
			if !sameFile {
				sb.WriteByte(byte('a' + (from & 7)))
			} else if !sameRank {
				sb.WriteByte(byte('8' - (from >> 4)))
			} else {
				sb.WriteString(sqName(from))
			}
		}
		if capture {
			sb.WriteByte('x')
		}
		sb.WriteString(sqName(to))
	}
	var u Undo
	p.makeMove(m, &u)
	if p.inCheck() {
		if p.hasLegal() {
			sb.WriteByte('+')
		} else {
			sb.WriteByte('#')
		}
	}
	p.unmakeMove(m, &u)
	return sb.String()
}
