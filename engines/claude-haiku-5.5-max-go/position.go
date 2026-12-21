package main

import (
	"errors"
	"strconv"
	"strings"
)

// castling right bits
const (
	castleWK = 1
	castleWQ = 2
	castleBK = 4
	castleBQ = 8
)

// Position is a small, pointer-free board. Search copies it per node
// (copy-make), so no undo logic is needed.
type Position struct {
	bb       [2][6]uint64
	occ      [2]uint64
	board    [64]int8 // color*6+type, or -1 when empty
	mg       [2]int32 // material + piece-square sums per color, middlegame
	eg       [2]int32 // same, endgame
	phase    int32    // game phase: N=1 B=1 R=2 Q=4 (clamped to 24 in eval)
	key      uint64
	stm      int // side to move
	castle   int // castling rights bits
	ep       int // en-passant target square, or -1
	halfmove int
	fullmove int
}

var (
	zobPiece    [2][6][64]uint64
	zobSide     uint64
	zobCastle   [16]uint64
	zobEP       [8]uint64
	castleMask  [64]int
	phaseWeight = [6]int32{0, 1, 1, 2, 4, 0}
)

type splitmix struct{ s uint64 }

func (x *splitmix) next() uint64 {
	x.s += 0x9E3779B97F4A7C15
	z := x.s
	z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9
	z = (z ^ (z >> 27)) * 0x94D049BB133111EB
	return z ^ (z >> 31)
}

func init() {
	seed := splitmix{s: 0x2545F4914F6CDD1D}
	for c := 0; c < 2; c++ {
		for t := 0; t < 6; t++ {
			for sq := 0; sq < 64; sq++ {
				zobPiece[c][t][sq] = seed.next()
			}
		}
	}
	zobSide = seed.next()
	for i := range zobCastle {
		zobCastle[i] = seed.next()
	}
	for i := range zobEP {
		zobEP[i] = seed.next()
	}
	for i := range castleMask {
		castleMask[i] = 15
	}
	castleMask[0] = 15 &^ castleWQ
	castleMask[7] = 15 &^ castleWK
	castleMask[4] = 15 &^ (castleWK | castleWQ)
	castleMask[56] = 15 &^ castleBQ
	castleMask[63] = 15 &^ castleBK
	castleMask[60] = 15 &^ (castleBK | castleBQ)
}

// put places a piece and updates the incremental hash and scores.
func (p *Position) put(c, t, sq int) {
	b := sqBit(sq)
	p.bb[c][t] |= b
	p.occ[c] |= b
	p.board[sq] = int8(c*6 + t)
	p.key ^= zobPiece[c][t][sq]
	p.mg[c] += pieceMG[c][t][sq]
	p.eg[c] += pieceEG[c][t][sq]
	p.phase += phaseWeight[t]
}

// remove takes a piece off the board, mirroring put.
func (p *Position) remove(c, t, sq int) {
	b := sqBit(sq)
	p.bb[c][t] &^= b
	p.occ[c] &^= b
	p.board[sq] = -1
	p.key ^= zobPiece[c][t][sq]
	p.mg[c] -= pieceMG[c][t][sq]
	p.eg[c] -= pieceEG[c][t][sq]
	p.phase -= phaseWeight[t]
}

func pieceFromChar(ch byte) (int, int, bool) {
	switch ch {
	case 'P':
		return White, ptPawn, true
	case 'N':
		return White, ptKnight, true
	case 'B':
		return White, ptBishop, true
	case 'R':
		return White, ptRook, true
	case 'Q':
		return White, ptQueen, true
	case 'K':
		return White, ptKing, true
	case 'p':
		return Black, ptPawn, true
	case 'n':
		return Black, ptKnight, true
	case 'b':
		return Black, ptBishop, true
	case 'r':
		return Black, ptRook, true
	case 'q':
		return Black, ptQueen, true
	case 'k':
		return Black, ptKing, true
	}
	return 0, 0, false
}

// parseFEN reads a FEN string. Missing optional fields default to
// white-to-move, no castling, no en passant, and zero clocks.
func parseFEN(fen string) (*Position, error) {
	fields := strings.Fields(fen)
	if len(fields) == 0 {
		return nil, errors.New("empty FEN")
	}
	p := &Position{ep: -1}
	for i := range p.board {
		p.board[i] = -1
	}
	rows := strings.Split(fields[0], "/")
	if len(rows) != 8 {
		return nil, errors.New("FEN board must have 8 ranks")
	}
	for i, row := range rows {
		rank := 7 - i
		file := 0
		for j := 0; j < len(row); j++ {
			ch := row[j]
			if ch >= '1' && ch <= '8' {
				file += int(ch - '0')
				continue
			}
			c, t, ok := pieceFromChar(ch)
			if !ok || file > 7 {
				return nil, errors.New("bad FEN piece")
			}
			p.put(c, t, rank*8+file)
			file++
		}
		if file != 8 {
			return nil, errors.New("FEN rank does not have 8 files")
		}
	}
	if len(fields) > 1 {
		// Accept "w"/"b" (standard FEN) and "white"/"black" (the form the
		// repo's reference runner writes). The request's turn field overrides either.
		switch strings.ToLower(fields[1]) {
		case "w", "white":
			p.stm = White
		case "b", "black":
			p.stm = Black
		default:
			return nil, errors.New("bad side to move " + strconv.Quote(fields[1]))
		}
	}
	if len(fields) > 2 && fields[2] != "-" {
		for j := 0; j < len(fields[2]); j++ {
			switch fields[2][j] {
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
	if len(fields) > 3 && fields[3] != "-" {
		e := fields[3]
		if len(e) != 2 || e[0] < 'a' || e[0] > 'h' || e[1] < '1' || e[1] > '8' {
			return nil, errors.New("bad en passant square")
		}
		p.ep = int(e[1]-'1')*8 + int(e[0]-'a')
	}
	if len(fields) > 4 {
		p.halfmove, _ = strconv.Atoi(fields[4])
	}
	if len(fields) > 5 {
		p.fullmove, _ = strconv.Atoi(fields[5])
		if p.fullmove < 1 {
			p.fullmove = 1
		}
	}
	if p.bb[White][ptKing] == 0 || p.bb[Black][ptKing] == 0 {
		return nil, errors.New("both sides need a king")
	}
	p.key ^= zobCastle[p.castle]
	if p.ep >= 0 {
		p.key ^= zobEP[p.ep&7]
	}
	if p.stm == Black {
		p.key ^= zobSide
	}
	return p, nil
}

// setSide forces the side to move (the request's "turn" is authoritative).
func (p *Position) setSide(c int) {
	if p.stm != c {
		p.stm = c
		p.key ^= zobSide
	}
}

// doMove plays a pseudo-legal move in place. The caller checks legality.
func (p *Position) doMove(m Move) {
	us := p.stm
	them := us ^ 1
	from, to := m.From(), m.To()
	t := int(p.board[from]) % 6

	if p.ep >= 0 {
		p.key ^= zobEP[p.ep&7]
		p.ep = -1
	}
	p.halfmove++
	if t == ptPawn {
		p.halfmove = 0
	}
	if m.IsEP() {
		capSq := to - 8
		if us == Black {
			capSq = to + 8
		}
		p.remove(them, ptPawn, capSq)
		p.halfmove = 0
	} else if cp := p.board[to]; cp >= 0 {
		p.remove(int(cp)/6, int(cp)%6, to)
		p.halfmove = 0
	}
	p.remove(us, t, from)
	if pr := m.Promo(); pr != 0 {
		p.put(us, pr, to)
	} else {
		p.put(us, t, to)
	}
	if m.IsCastle() {
		if to > from { // king side: rook h -> f
			p.remove(us, ptRook, to+1)
			p.put(us, ptRook, to-1)
		} else { // queen side: rook a -> d
			p.remove(us, ptRook, to-2)
			p.put(us, ptRook, to+1)
		}
	}
	oldCastle := p.castle
	p.castle &= castleMask[from] & castleMask[to]
	if p.castle != oldCastle {
		p.key ^= zobCastle[oldCastle] ^ zobCastle[p.castle]
	}
	if t == ptPawn && (to-from == 16 || from-to == 16) {
		p.ep = (from + to) / 2
		p.key ^= zobEP[p.ep&7]
	}
	if us == Black {
		p.fullmove++
	}
	p.stm = them
	p.key ^= zobSide
}

// doNull passes the turn (used by null-move pruning).
func (p *Position) doNull() {
	if p.ep >= 0 {
		p.key ^= zobEP[p.ep&7]
		p.ep = -1
	}
	p.halfmove++
	p.stm ^= 1
	p.key ^= zobSide
}

// isAttacked reports whether square sq is attacked by any piece of color by.
func (p *Position) isAttacked(sq int, by int) bool {
	if pawnAtt[by^1][sq]&p.bb[by][ptPawn] != 0 {
		return true
	}
	if knightAtt[sq]&p.bb[by][ptKnight] != 0 {
		return true
	}
	if kingAtt[sq]&p.bb[by][ptKing] != 0 {
		return true
	}
	occ := p.occ[White] | p.occ[Black]
	if (p.bb[by][ptBishop]|p.bb[by][ptQueen])&bishopAttacks(sq, occ) != 0 {
		return true
	}
	return (p.bb[by][ptRook]|p.bb[by][ptQueen])&rookAttacks(sq, occ) != 0
}

// attackersTo returns every piece (both colors) attacking sq, given occupancy occ.
func (p *Position) attackersTo(sq int, occ uint64) uint64 {
	queens := p.bb[White][ptQueen] | p.bb[Black][ptQueen]
	return (pawnAtt[Black][sq] & p.bb[White][ptPawn]) |
		(pawnAtt[White][sq] & p.bb[Black][ptPawn]) |
		(knightAtt[sq] & (p.bb[White][ptKnight] | p.bb[Black][ptKnight])) |
		(kingAtt[sq] & (p.bb[White][ptKing] | p.bb[Black][ptKing])) |
		(bishopAttacks(sq, occ) & (p.bb[White][ptBishop] | p.bb[Black][ptBishop] | queens)) |
		(rookAttacks(sq, occ) & (p.bb[White][ptRook] | p.bb[Black][ptRook] | queens))
}

func (p *Position) kingSq(c int) int { return lsb(p.bb[c][ptKing]) }

// inCheck reports whether the side to move is in check.
func (p *Position) inCheck() bool {
	return p.isAttacked(p.kingSq(p.stm), p.stm^1)
}

func (p *Position) hasNonPawnMaterial(c int) bool {
	return p.bb[c][ptKnight]|p.bb[c][ptBishop]|p.bb[c][ptRook]|p.bb[c][ptQueen] != 0
}

// insufficientMaterial mirrors the verifier's dead-position rule: bare kings,
// a single minor piece, or only bishops that all share one square color.
func (p *Position) insufficientMaterial() bool {
	heavy := p.bb[White][ptPawn] | p.bb[Black][ptPawn] |
		p.bb[White][ptRook] | p.bb[Black][ptRook] |
		p.bb[White][ptQueen] | p.bb[Black][ptQueen]
	if heavy != 0 {
		return false
	}
	knights := popcount(p.bb[White][ptKnight] | p.bb[Black][ptKnight])
	bishops := p.bb[White][ptBishop] | p.bb[Black][ptBishop]
	if knights+popcount(bishops) <= 1 {
		return true
	}
	if knights == 0 {
		return bishops&darkSquares == 0 || bishops&^darkSquares == 0
	}
	return false
}
