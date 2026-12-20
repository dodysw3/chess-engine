package main

import (
	"errors"
	"math/bits"
	"strconv"
	"strings"
)

// Castling-right bits.
const (
	castleWK uint8 = 1
	castleWQ uint8 = 2
	castleBK uint8 = 4
	castleBQ uint8 = 8
)

// Position is a copyable chess position. Copying is cheap (about 200 bytes),
// so the search copies the position for each child instead of unmaking moves.
type Position struct {
	bb     [12]uint64 // piece bitboards, index colour*6 + type
	occ    [2]uint64  // occupancy per colour
	all    uint64
	board  [64]int8 // piece index on each square, -1 if empty
	stm    int8     // side to move
	castle uint8
	ep     int8  // en-passant target square, -1 if none
	half   int16 // halfmove clock
	key    uint64
}

type zobristTable struct {
	piece  [12][64]uint64
	castle [16]uint64
	ep     [8]uint64
	side   uint64
}

var zob zobristTable

// castleMask[sq] is ANDed into the castling rights when a piece moves from or
// to sq.
var castleMask [64]uint8

func init() {
	var s uint64 = 0x9E3779B97F4A7C15
	next := func() uint64 {
		s += 0x9E3779B97F4A7C15
		z := s
		z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9
		z = (z ^ (z >> 27)) * 0x94D049BB133111EB
		return z ^ (z >> 31)
	}
	for pc := range zob.piece {
		for sq := range zob.piece[pc] {
			zob.piece[pc][sq] = next()
		}
	}
	for i := range zob.castle {
		zob.castle[i] = next()
	}
	for i := range zob.ep {
		zob.ep[i] = next()
	}
	zob.side = next()

	for i := range castleMask {
		castleMask[i] = 15
	}
	castleMask[0] &^= castleWQ
	castleMask[4] &^= castleWK | castleWQ
	castleMask[7] &^= castleWK
	castleMask[56] &^= castleBQ
	castleMask[60] &^= castleBK | castleBQ
	castleMask[63] &^= castleBK
}

func newPosition() *Position {
	p := &Position{ep: -1}
	for i := range p.board {
		p.board[i] = -1
	}
	return p
}

const pieceChars = "PNBRQKpnbrqk"

// parseFEN reads a FEN string. Missing optional fields get defaults.
func parseFEN(fen string) (*Position, error) {
	f := strings.Fields(fen)
	if len(f) == 0 {
		return nil, errors.New("empty FEN")
	}
	p := newPosition()
	rank, file := 7, 0
	for _, ch := range f[0] {
		switch {
		case ch == '/':
			rank--
			file = 0
			if rank < 0 {
				return nil, errors.New("too many ranks")
			}
		case ch >= '1' && ch <= '8':
			file += int(ch - '0')
		default:
			idx := strings.IndexRune(pieceChars, ch)
			if idx < 0 || file > 7 {
				return nil, errors.New("bad piece in FEN board")
			}
			p.addPiece(rank*8+file, idx)
			file++
		}
	}
	if p.bb[King] == 0 || p.bb[6+King] == 0 {
		return nil, errors.New("both kings are required")
	}
	if len(f) > 1 && f[1] == "b" {
		p.stm = Black
	}
	if len(f) > 2 {
		for _, ch := range f[2] {
			switch ch {
			case 'K':
				p.castle |= castleWK
			case 'Q':
				p.castle |= castleWQ
			case 'k':
				p.castle |= castleBK
			case 'q':
				p.castle |= castleBQ
			}
		}
	}
	if len(f) > 3 && len(f[3]) == 2 {
		file := int(f[3][0]) - 'a'
		rank := int(f[3][1]) - '1'
		if file >= 0 && file < 8 && rank >= 0 && rank < 8 {
			p.ep = int8(rank*8 + file)
		}
	}
	if len(f) > 4 {
		if n, err := strconv.Atoi(f[4]); err == nil && n >= 0 {
			p.half = int16(n)
		}
	}
	p.key = computeKey(p)
	return p, nil
}

func computeKey(p *Position) uint64 {
	var k uint64
	for pc := 0; pc < 12; pc++ {
		for bb := p.bb[pc]; bb != 0; bb &= bb - 1 {
			k ^= zob.piece[pc][lsb(bb)]
		}
	}
	if p.stm == Black {
		k ^= zob.side
	}
	k ^= zob.castle[p.castle]
	if p.ep >= 0 {
		k ^= zob.ep[int(p.ep)&7]
	}
	return k
}

func (p *Position) addPiece(sq, pc int) {
	b := sqBit(sq)
	p.bb[pc] |= b
	p.occ[pc/6] |= b
	p.all |= b
	p.board[sq] = int8(pc)
	p.key ^= zob.piece[pc][sq]
}

func (p *Position) removePiece(sq int) {
	pc := int(p.board[sq])
	b := sqBit(sq)
	p.bb[pc] &^= b
	p.occ[pc/6] &^= b
	p.all &^= b
	p.board[sq] = -1
	p.key ^= zob.piece[pc][sq]
}

// doMove plays a pseudo-legal move in place. The caller checks legality.
func (p *Position) doMove(m Move) {
	from, to := m.From(), m.To()
	us := int(p.stm)
	them := 1 - us
	pc := int(p.board[from])
	pt := pc % 6
	reset := pt == Pawn
	if m.IsEP() {
		capSq := to - 8
		if us == Black {
			capSq = to + 8
		}
		p.removePiece(capSq)
		reset = true
	} else if p.board[to] >= 0 {
		p.removePiece(to)
		reset = true
	}
	p.removePiece(from)
	if pr := m.Promo(); pr != 0 {
		p.addPiece(to, us*6+pr)
	} else {
		p.addPiece(to, pc)
	}
	if m.IsCastle() {
		switch to {
		case 6:
			p.removePiece(7)
			p.addPiece(5, us*6+Rook)
		case 2:
			p.removePiece(0)
			p.addPiece(3, us*6+Rook)
		case 62:
			p.removePiece(63)
			p.addPiece(61, us*6+Rook)
		case 58:
			p.removePiece(56)
			p.addPiece(59, us*6+Rook)
		}
	}

	old := p.castle
	p.castle &= castleMask[from] & castleMask[to]
	p.key ^= zob.castle[old] ^ zob.castle[p.castle]

	if p.ep >= 0 {
		p.key ^= zob.ep[int(p.ep)&7]
		p.ep = -1
	}
	if pt == Pawn && (to-from == 16 || from-to == 16) {
		p.ep = int8((from + to) / 2)
		p.key ^= zob.ep[int(p.ep)&7]
	}

	if reset {
		p.half = 0
	} else {
		p.half++
	}
	p.stm = int8(them)
	p.key ^= zob.side
}

// doNull passes the turn (used by null-move pruning).
func (p *Position) doNull() {
	if p.ep >= 0 {
		p.key ^= zob.ep[int(p.ep)&7]
		p.ep = -1
	}
	p.stm = 1 - p.stm
	p.key ^= zob.side
	p.half++
}

func (p *Position) kingSquare(c int) int {
	b := p.bb[c*6+King]
	if b == 0 {
		return -1
	}
	return lsb(b)
}

// isAttacked reports whether square sq is attacked by any piece of colour by.
func (p *Position) isAttacked(sq, by int) bool {
	if pawnAtt[1-by][sq]&p.bb[by*6+Pawn] != 0 {
		return true
	}
	if knightAtt[sq]&p.bb[by*6+Knight] != 0 {
		return true
	}
	if kingAtt[sq]&p.bb[by*6+King] != 0 {
		return true
	}
	if diag := p.bb[by*6+Bishop] | p.bb[by*6+Queen]; diag != 0 && bishopAttacks(sq, p.all)&diag != 0 {
		return true
	}
	if orth := p.bb[by*6+Rook] | p.bb[by*6+Queen]; orth != 0 && rookAttacks(sq, p.all)&orth != 0 {
		return true
	}
	return false
}

func (p *Position) inCheck() bool {
	ks := p.kingSquare(int(p.stm))
	return ks >= 0 && p.isAttacked(ks, 1-int(p.stm))
}

func (p *Position) hasNonPawn(c int) bool {
	return p.occ[c]&^(p.bb[c*6+Pawn]|p.bb[c*6+King]) != 0
}

// insufficientMaterial mirrors the verifier's dead-position rule: bare kings,
// a lone knight or bishop, or only bishops that all share one colour.
func (p *Position) insufficientMaterial() bool {
	if (p.bb[Pawn] | p.bb[6+Pawn] | p.bb[Rook] | p.bb[6+Rook] | p.bb[Queen] | p.bb[6+Queen]) != 0 {
		return false
	}
	knights := popcnt(p.bb[Knight] | p.bb[6+Knight])
	bishops := p.bb[Bishop] | p.bb[6+Bishop]
	if knights+popcnt(bishops) <= 1 {
		return true
	}
	if knights == 0 && (bishops&evenMask == 0 || bishops&^evenMask == 0) {
		return true
	}
	return false
}

var _ = bits.OnesCount64
