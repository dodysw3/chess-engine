// qwen4-ub-iq4_xs-high-go — GM-strength chess engine in Go.
//
// Speaks the JSON-lines external-engine protocol on stdin/stdout:
//   <- {"type":"choose","fen":...,"turn":...,"legal_moves":[...],"ply":N,"error":null}
//   -> {"type":"move","from":"e2","to":"e4"[,"promotion":"q"]}
//
// Search: iterative deepening alpha-beta (PVS), quiescence, null-move,
// LMR, check extensions, Zobrist transposition table, killer/history
// move ordering, tapered piece-square evaluation.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// ---------- board constants ----------

const (
	EMPTY = 0
	PAWN  = 1
	KNIGHT = 2
	BISHOP = 3
	ROOK  = 4
	QUEEN = 5
	KING  = 6

	WHITE = 0
	BLACK = 8

	MATE = 100000
)

func colorOf(p int) int { return p & 8 }
func typeOf(p int) int  { return p & 7 }

func fileOf(sq int) int { return sq & 7 }
func rankOf(sq int) int { return sq >> 3 } // 0 = rank 8 (index 0 is a8)

// move encoding
const (
	MF_CAPTURE = 1
	MF_EP      = 2
	MF_CASTLE  = 4
	MF_DOUBLE  = 8
	MF_PROMO   = 16
)

type Move struct {
	From, To uint8
	Promo    uint8 // piece type if promotion, else 0
	Flags    uint8
}

type Undo struct {
	Captured  int
	Castling  int
	EP        int
	Halfmove  int
}

// ---------- engine state ----------

type TTEntry struct {
	Key   uint64
	Move  Move
	Depth int16
	Score int32
	Flag  uint8 // 0 none, 1 exact, 2 lower, 3 upper
}

type Engine struct {
	Sq       [64]int
	Side     int
	Castling int // bits: 1 WK, 2 WQ, 4 Bk, 8 Bq
	EP       int // ep square or -1
	Halfmove int
	Ply      int

	Zobrist [64][16]uint64
	ZSide   uint64
	ZCast   [16]uint64
	ZEp     [8]uint64

	TT     []TTEntry
	TTMask uint64

	Stack   [128]Undo
	Killers [128][2]Move
	History [13][64]int

	Nodes   int64
	Deadln  time.Time
	Aborted bool

	BudgetMs int
}

// ---------- zobrist ----------

func initZobrist(e *Engine) {
	// deterministic LCG so runs are reproducible
	s := uint64(0x9E3779B97F4A7C15)
	rnd := func() uint64 {
		s ^= s << 13
		s ^= s >> 7
		s ^= s << 17
		return s
	}
	for i := range e.Zobrist {
		for j := range e.Zobrist[i] {
			e.Zobrist[i][j] = rnd()
		}
	}
	e.ZSide = rnd()
	for i := range e.ZCast {
		e.ZCast[i] = rnd()
	}
	for i := range e.ZEp {
		e.ZEp[i] = rnd()
	}
}

func (e *Engine) Hash() uint64 {
	var h uint64
	for i := 0; i < 64; i++ {
		if p := e.Sq[i]; p != EMPTY {
			h ^= e.Zobrist[i][p]
		}
	}
	if e.Side == BLACK {
		h ^= e.ZSide
	}
	h ^= e.ZCast[e.Castling]
	if e.EP >= 0 {
		h ^= e.ZEp[fileOf(e.EP)]
	}
	return h
}

// ---------- FEN ----------

var fenType = map[rune]int{'p': PAWN, 'n': KNIGHT, 'b': BISHOP, 'r': ROOK, 'q': QUEEN, 'k': KING}

func (e *Engine) LoadFEN(fen string) error {
	parts := strings.Fields(fen)
	if len(parts) < 4 {
		return fmt.Errorf("bad fen")
	}
	for i := range e.Sq {
		e.Sq[i] = EMPTY
	}
	sq := 0
	for _, c := range parts[0] {
		switch {
		case c == '/':
		case c >= 'a' && c <= 'z':
			e.Sq[sq] = fenType[c] | BLACK
			sq++
		case c >= 'A' && c <= 'Z':
			e.Sq[sq] = fenType[rune(c|32)] | WHITE
			sq++
		case c == '.':
			sq++
		default:
			n := int(c - '0')
			for k := 0; k < n; k++ {
				e.Sq[sq] = EMPTY
				sq++
			}
		}
	}
	e.Side = WHITE
	if parts[1] == "b" || parts[1] == "black" {
		e.Side = BLACK
	}
	e.Castling = 0
	for _, c := range parts[2] {
		switch c {
		case 'K':
			e.Castling |= 1
		case 'Q':
			e.Castling |= 2
		case 'k':
			e.Castling |= 4
		case 'q':
			e.Castling |= 8
		}
	}
	e.EP = -1
	if len(parts[3]) > 0 && parts[3] != "-" {
		f := int(parts[3][0] - 'a')
		r := int('8' - parts[3][1])
		e.EP = r*8 + f
	}
	e.Halfmove = 0
	if len(parts) > 4 {
		e.Halfmove, _ = strconv.Atoi(parts[4])
	}
	return nil
}

// ---------- attack detection ----------

var knightD = [8][2]int{{-2, -1}, {-2, 1}, {-1, -2}, {-1, 2}, {1, -2}, {1, 2}, {2, -1}, {2, 1}}
var kingD = [8][2]int{{-1, -1}, {-1, 0}, {-1, 1}, {0, -1}, {0, 1}, {1, -1}, {1, 0}, {1, 1}}
var rookD = [4][2]int{{-1, 0}, {1, 0}, {0, -1}, {0, 1}}
var bishopD = [4][2]int{{-1, -1}, {-1, 1}, {1, -1}, {1, 1}}

func (e *Engine) Attacked(sq, by int) bool {
	// pawns
	if by == WHITE {
		if sq < 56 {
			if fileOf(sq) >= 1 && e.Sq[sq+7] == PAWN|WHITE {
				return true
			}
			if fileOf(sq) <= 6 && e.Sq[sq+9] == PAWN|WHITE {
				return true
			}
		}
	} else {
		if sq >= 8 {
			if fileOf(sq) <= 6 && e.Sq[sq-7] == PAWN|BLACK {
				return true
			}
			if fileOf(sq) >= 1 && e.Sq[sq-9] == PAWN|BLACK {
				return true
			}
		}
	}
	// knights
	for _, d := range knightD {
		r := rankOf(sq) + d[0]
		f := fileOf(sq) + d[1]
		if r >= 0 && r < 8 && f >= 0 && f < 8 && e.Sq[r*8+f] == KNIGHT|by {
			return true
		}
	}
	// king
	for _, d := range kingD {
		r := rankOf(sq) + d[0]
		f := fileOf(sq) + d[1]
		if r >= 0 && r < 8 && f >= 0 && f < 8 && e.Sq[r*8+f] == KING|by {
			return true
		}
	}
	// sliders
	for _, d := range rookD {
		r, f := rankOf(sq), fileOf(sq)
		for {
			r += d[0]
			f += d[1]
			if r < 0 || r > 7 || f < 0 || f > 7 {
				break
			}
			p := e.Sq[r*8+f]
			if p != EMPTY {
				if typeOf(p) == ROOK || typeOf(p) == QUEEN {
					if colorOf(p) == by {
						return true
					}
				}
				break
			}
		}
	}
	for _, d := range bishopD {
		r, f := rankOf(sq), fileOf(sq)
		for {
			r += d[0]
			f += d[1]
			if r < 0 || r > 7 || f < 0 || f > 7 {
				break
			}
			p := e.Sq[r*8+f]
			if p != EMPTY {
				if typeOf(p) == BISHOP || typeOf(p) == QUEEN {
					if colorOf(p) == by {
						return true
					}
				}
				break
			}
		}
	}
	return false
}

func (e *Engine) KingSq(c int) int {
	k := KING | c
	for i := 0; i < 64; i++ {
		if e.Sq[i] == k {
			return i
		}
	}
	return -1
}

// ---------- make / unmake ----------

func (e *Engine) MakeMove(m Move) Undo {
	u := Undo{Captured: EMPTY, Castling: e.Castling, EP: e.EP, Halfmove: e.Halfmove}
	from, to := int(m.From), int(m.To)
	p := e.Sq[from]
	e.Sq[from] = EMPTY

	if m.Flags&MF_EP != 0 {
		capSq := to + 8 // black captured white ep pawn sits below; white captured black ep pawn sits above
		if e.Side == WHITE {
			capSq = to + 8
		} else {
			capSq = to - 8
		}
		u.Captured = e.Sq[capSq]
		e.Sq[capSq] = EMPTY
	} else if m.Flags&MF_CAPTURE != 0 {
		u.Captured = e.Sq[to]
	}
	e.Sq[to] = p

	if m.Flags&MF_PROMO != 0 {
		e.Sq[to] = int(m.Promo) | e.Side
	}

	if m.Flags&MF_DOUBLE != 0 {
		if e.Side == WHITE {
			e.EP = to + 8
		} else {
			e.EP = to - 8
		}
	} else {
		e.EP = -1
	}

	if m.Flags&MF_CASTLE != 0 {
		// rook moves
		if to == 62 { // white O-O
			e.Sq[63] = EMPTY
			e.Sq[61] = ROOK | WHITE
		} else if to == 58 { // white O-O-O
			e.Sq[56] = EMPTY
			e.Sq[59] = ROOK | WHITE
		} else if to == 6 { // black O-O
			e.Sq[7] = EMPTY
			e.Sq[5] = ROOK | BLACK
		} else { // black O-O-O
			e.Sq[0] = EMPTY
			e.Sq[3] = ROOK | BLACK
		}
	}

	// castling rights
	switch p {
	case KING | WHITE:
		e.Castling &^= 3
	case KING | BLACK:
		e.Castling &^= 12
	case ROOK | WHITE:
		if from == 63 {
			e.Castling &^= 1
		} else if from == 56 {
			e.Castling &^= 2
		}
	case ROOK | BLACK:
		if from == 7 {
			e.Castling &^= 4
		} else if from == 0 {
			e.Castling &^= 8
		}
	}
	if to == 63 {
		e.Castling &^= 1
	} else if to == 56 {
		e.Castling &^= 2
	} else if to == 7 {
		e.Castling &^= 4
	} else if to == 0 {
		e.Castling &^= 8
	}

	if typeOf(p) == PAWN || m.Flags&MF_CAPTURE != 0 || m.Flags&MF_EP != 0 {
		e.Halfmove = 0
	} else {
		e.Halfmove++
	}
	e.Side ^= 8
	return u
}

func (e *Engine) UnmakeMove(m Move, u Undo) {
	e.Side ^= 8
	from, to := int(m.From), int(m.To)
	p := e.Sq[to]
	if m.Flags&MF_PROMO != 0 {
		p = PAWN | e.Side
	}
	e.Sq[from] = p
	e.Sq[to] = EMPTY
	if m.Flags&MF_EP != 0 {
		capSq := to + 8
		if e.Side == BLACK {
			capSq = to - 8
		}
		e.Sq[capSq] = u.Captured
	} else if m.Flags&MF_CAPTURE != 0 {
		e.Sq[to] = u.Captured
	}
	if m.Flags&MF_CASTLE != 0 {
		if to == 62 {
			e.Sq[63] = ROOK | WHITE
			e.Sq[61] = EMPTY
		} else if to == 58 {
			e.Sq[56] = ROOK | WHITE
			e.Sq[59] = EMPTY
		} else if to == 6 {
			e.Sq[7] = ROOK | BLACK
			e.Sq[5] = EMPTY
		} else {
			e.Sq[0] = ROOK | BLACK
			e.Sq[3] = EMPTY
		}
	}
	e.Castling = u.Castling
	e.EP = u.EP
	e.Halfmove = u.Halfmove
}

// ---------- move generation ----------

func (e *Engine) GenMoves(ms []Move, capturesOnly bool) []Move {
	us := e.Side
	them := us ^ 8
	n := 0
	for sq := 0; sq < 64; sq++ {
		p := e.Sq[sq]
		if p == EMPTY || colorOf(p) != us {
			continue
		}
		t := typeOf(p)
		switch t {
		case PAWN:
			fwd := -8
			startRank, promoRank := 6, 0
			if us == BLACK {
				fwd = 8
				startRank, promoRank = 1, 7
			}
			r := rankOf(sq)
			one := sq + fwd
			if !capturesOnly && r == startRank {
				two := one + fwd
				if e.Sq[one] == EMPTY && e.Sq[two] == EMPTY {
					ms[n] = Move{From: uint8(sq), To: uint8(two), Flags: MF_DOUBLE}
					n++
				}
			}
			if r+rankDelta(fwd) < 8 && one >= 0 && one < 64 && e.Sq[one] == EMPTY {
				if rankOf(one) == promoRank {
					for _, pr := range ([4]uint8{QUEEN, ROOK, BISHOP, KNIGHT}) {
						ms[n] = Move{From: uint8(sq), To: uint8(one), Promo: pr, Flags: MF_PROMO}
						n++
					}
				} else if !capturesOnly {
					ms[n] = Move{From: uint8(sq), To: uint8(one)}
					n++
					_ = startRank
				}
			}
			for _, df := range [2]int{-1, 1} {
				f := fileOf(sq) + df
				if f < 0 || f > 7 {
					continue
				}
				cap := one + df
				if cap < 0 || cap > 63 {
					continue
				}
				q := e.Sq[cap]
				if q != EMPTY && colorOf(q) == them {
					if rankOf(cap) == promoRank {
						for _, pr := range ([4]uint8{QUEEN, ROOK, BISHOP, KNIGHT}) {
							ms[n] = Move{From: uint8(sq), To: uint8(cap), Promo: pr, Flags: MF_PROMO | MF_CAPTURE}
							n++
						}
					} else {
						ms[n] = Move{From: uint8(sq), To: uint8(cap), Flags: MF_CAPTURE}
						n++
					}
				} else if q == EMPTY && cap == e.EP {
					ms[n] = Move{From: uint8(sq), To: uint8(cap), Flags: MF_CAPTURE | MF_EP}
					n++
				}
			}
		case KNIGHT:
			for _, d := range knightD {
				r := rankOf(sq) + d[0]
				f := fileOf(sq) + d[1]
				if r < 0 || r > 7 || f < 0 || f > 7 {
					continue
				}
				to := r*8 + f
				q := e.Sq[to]
				if q == EMPTY {
					if !capturesOnly {
						ms[n] = Move{From: uint8(sq), To: uint8(to)}
						n++
					}
				} else if colorOf(q) == them {
					ms[n] = Move{From: uint8(sq), To: uint8(to), Flags: MF_CAPTURE}
					n++
				}
			}
		case BISHOP, ROOK, QUEEN:
			var dirs [8][2]int
			nd := 4
			if t == BISHOP {
				copy(dirs[:], bishopD[:])
			} else if t == ROOK {
				copy(dirs[:], rookD[:])
			} else {
				nd = 8
				dirs = [8][2]int{{-1, 0}, {1, 0}, {0, -1}, {0, 1}, {-1, -1}, {-1, 1}, {1, -1}, {1, 1}}
			}
			for _, d := range dirs[:nd] {
				r, f := rankOf(sq), fileOf(sq)
				for {
					r += d[0]
					f += d[1]
					if r < 0 || r > 7 || f < 0 || f > 7 {
						break
					}
					to := r*8 + f
					q := e.Sq[to]
					if q == EMPTY {
						if !capturesOnly {
							ms[n] = Move{From: uint8(sq), To: uint8(to)}
							n++
						}
					} else {
						if colorOf(q) == them {
							ms[n] = Move{From: uint8(sq), To: uint8(to), Flags: MF_CAPTURE}
							n++
						}
						break
					}
				}
			}
		case KING:
			for _, d := range kingD {
				r := rankOf(sq) + d[0]
				f := fileOf(sq) + d[1]
				if r < 0 || r > 7 || f < 0 || f > 7 {
					continue
				}
				to := r*8 + f
				q := e.Sq[to]
				if q == EMPTY {
					if !capturesOnly {
						ms[n] = Move{From: uint8(sq), To: uint8(to)}
						n++
					}
				} else if colorOf(q) == them {
					ms[n] = Move{From: uint8(sq), To: uint8(to), Flags: MF_CAPTURE}
					n++
				}
			}
			// castling
			if !capturesOnly {
				if us == WHITE {
					if sq == 60 {
						if e.Castling&1 != 0 && e.Sq[63] == ROOK|WHITE && e.Sq[61] == EMPTY && e.Sq[62] == EMPTY &&
							!e.Attacked(60, BLACK) && !e.Attacked(61, BLACK) && !e.Attacked(62, BLACK) {
							ms[n] = Move{From: 60, To: 62, Flags: MF_CASTLE}
							n++
						}
						if e.Castling&2 != 0 && e.Sq[56] == ROOK|WHITE && e.Sq[59] == EMPTY && e.Sq[58] == EMPTY && e.Sq[57] == EMPTY &&
							!e.Attacked(60, BLACK) && !e.Attacked(59, BLACK) && !e.Attacked(58, BLACK) {
							ms[n] = Move{From: 60, To: 58, Flags: MF_CASTLE}
							n++
						}
					}
				} else {
					if sq == 4 {
						if e.Castling&4 != 0 && e.Sq[7] == ROOK|BLACK && e.Sq[5] == EMPTY && e.Sq[6] == EMPTY &&
							!e.Attacked(4, WHITE) && !e.Attacked(5, WHITE) && !e.Attacked(6, WHITE) {
							ms[n] = Move{From: 4, To: 6, Flags: MF_CASTLE}
							n++
						}
						if e.Castling&8 != 0 && e.Sq[0] == ROOK|BLACK && e.Sq[3] == EMPTY && e.Sq[2] == EMPTY && e.Sq[1] == EMPTY &&
							!e.Attacked(4, WHITE) && !e.Attacked(3, WHITE) && !e.Attacked(2, WHITE) {
							ms[n] = Move{From: 4, To: 2, Flags: MF_CASTLE}
							n++
						}
					}
				}
			}
		}
	}
	return ms[:n]
}

func rankDelta(d int) int {
	if d < 0 {
		return -1
	}
	return 1
}

// legal moves filter
func (e *Engine) LegalMoves(ms []Move) []Move {
	out := ms[:0]
	for _, m := range ms {
		u := e.MakeMove(m)
		ks := e.KingSq(e.Side ^ 8) // side just flipped; our king
		if !e.Attacked(ks, e.Side) {
			out = append(out, m)
		}
		e.UnmakeMove(m, u)
	}
	return out
}

// ---------- evaluation ----------

// piece-square tables, white perspective, index 0 = a8.
var pstP_MG = [64]int{
	0, 0, 0, 0, 0, 0, 0, 0,
	50, 50, 50, 50, 50, 50, 50, 50,
	10, 10, 20, 30, 30, 20, 10, 10,
	5, 5, 10, 25, 25, 10, 5, 5,
	0, 0, 0, 20, 20, 0, 0, 0,
	5, -5, -10, 0, 0, -10, -5, 5,
	5, 10, 10, -20, -20, 10, 10, 5,
	0, 0, 0, 0, 0, 0, 0, 0,
}
var pstP_EG = [64]int{
	0, 0, 0, 0, 0, 0, 0, 0,
	80, 80, 80, 80, 80, 80, 80, 80,
	50, 50, 50, 50, 50, 50, 50, 50,
	25, 25, 25, 35, 35, 25, 25, 25,
	10, 10, 12, 20, 20, 12, 10, 10,
	5, 5, 8, 12, 12, 8, 5, 5,
	0, 0, 0, 0, 0, 0, 0, 0,
	0, 0, 0, 0, 0, 0, 0, 0,
}
var pstN_MG = [64]int{
	-50, -40, -30, -30, -30, -30, -40, -50,
	-40, -20, 0, 0, 0, 0, -20, -40,
	-30, 0, 10, 15, 15, 10, 0, -30,
	-30, 5, 15, 20, 20, 15, 5, -30,
	-30, 0, 15, 20, 20, 15, 0, -30,
	-30, 5, 10, 15, 15, 10, 5, -30,
	-40, -20, 0, 5, 5, 0, -20, -40,
	-50, -40, -30, -30, -30, -30, -40, -50,
}
var pstN_EG = [64]int{
	-50, -40, -30, -30, -30, -30, -40, -50,
	-40, -20, 0, 0, 0, 0, -20, -40,
	-30, 0, 5, 10, 10, 5, 0, -30,
	-30, 5, 10, 15, 15, 10, 5, -30,
	-30, 0, 10, 15, 15, 10, 0, -30,
	-30, 5, 10, 15, 15, 10, 5, -30,
	-40, -20, 0, 5, 5, 0, -20, -40,
	-50, -40, -30, -30, -30, -30, -40, -50,
}
var pstB_MG = [64]int{
	-20, -10, -10, -10, -10, -10, -10, -20,
	-10, 0, 0, 0, 0, 0, 0, -10,
	-10, 0, 5, 10, 10, 5, 0, -10,
	-10, 5, 5, 10, 10, 5, 5, -10,
	-10, 0, 10, 10, 10, 10, 0, -10,
	-10, 10, 10, 10, 10, 10, 10, -10,
	-10, 5, 0, 0, 0, 0, 5, -10,
	-20, -10, -10, -10, -10, -10, -10, -20,
}
var pstB_EG = [64]int{
	-10, -5, -5, -5, -5, -5, -5, -10,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 5, 5, 5, 5, 0, -5,
	-5, 0, 5, 5, 5, 5, 0, -5,
	-5, 0, 5, 5, 5, 5, 0, -5,
	-5, 0, 5, 5, 5, 5, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-10, -5, -5, -5, -5, -5, -5, -10,
}
var pstR_MG = [64]int{
	0, 0, 0, 0, 0, 0, 0, 0,
	5, 10, 10, 10, 10, 10, 10, 5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	0, 0, 0, 5, 5, 0, 0, 0,
}
var pstR_EG = [64]int{
	0, 0, 0, 0, 0, 0, 0, 0,
	15, 15, 15, 15, 15, 15, 15, 15,
	5, 5, 5, 5, 5, 5, 5, 5,
	0, 0, 0, 0, 0, 0, 0, 0,
	0, 0, 0, 0, 0, 0, 0, 0,
	0, 0, 0, 0, 0, 0, 0, 0,
	-5, 0, 0, 0, 0, 0, 0, -5,
	0, 0, 0, 0, 0, 0, 0, 0,
}
var pstQ_MG = [64]int{
	-20, -10, -10, -5, -5, -10, -10, -20,
	-10, 0, 0, 0, 0, 0, 0, -10,
	-10, 0, 5, 5, 5, 5, 0, -10,
	-5, 0, 5, 5, 5, 5, 0, -5,
	0, 0, 5, 5, 5, 5, 0, -5,
	-10, 5, 5, 5, 5, 5, 0, -10,
	-10, 0, 5, 0, 0, 0, 0, -10,
	-20, -10, -10, -5, -5, -10, -10, -20,
}
var pstQ_EG = [64]int{
	-10, -5, 0, 0, 0, 0, -5, -10,
	-5, 0, 0, 0, 0, 0, 0, -5,
	0, 0, 0, 0, 0, 0, 0, 0,
	0, 0, 0, 0, 0, 0, 0, 0,
	0, 0, 0, 0, 0, 0, 0, 0,
	0, 0, 0, 0, 0, 0, 0, 0,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-10, -5, 0, 0, 0, 0, -5, -10,
}
var pstK_MG = [64]int{
	-30, -40, -40, -50, -50, -40, -40, -30,
	-30, -40, -40, -50, -50, -40, -40, -30,
	-30, -40, -40, -50, -50, -40, -40, -30,
	-30, -40, -40, -50, -50, -40, -40, -30,
	-20, -30, -30, -40, -40, -30, -30, -20,
	-10, -20, -20, -20, -20, -20, -20, -10,
	20, 20, 0, 0, 0, 0, 20, 20,
	20, 30, 10, 0, 0, 10, 30, 20,
}
var pstK_EG = [64]int{
	-50, -40, -30, -20, -20, -30, -40, -50,
	-30, -20, -10, 0, 0, -10, -20, -30,
	-30, -10, 20, 30, 30, 20, -10, -30,
	-30, -10, 30, 40, 40, 30, -10, -30,
	-30, -10, 30, 40, 40, 30, -10, -30,
	-30, -10, 20, 30, 30, 20, -10, -30,
	-30, -30, 0, 0, 0, 0, -30, -30,
	-50, -30, -30, -30, -30, -30, -30, -50,
}

var mgVal = [7]int{0, 100, 320, 330, 500, 900, 0}
var egVal = [7]int{0, 120, 340, 360, 530, 1000, 0}

func mirror(sq int) int { return sq ^ 56 }

func (e *Engine) Eval() int {
	var mg, eg int
	var wb, bb int // bishop counts
	pawnFilesW := [8]int{}
	pawnFilesB := [8]int{}
	nonPawnMat := [2]int{}

	for sq := 0; sq < 64; sq++ {
		p := e.Sq[sq]
		if p == EMPTY {
			continue
		}
		t := typeOf(p)
		c := colorOf(p)
		white := c == WHITE
		idx := sq
		if !white {
			idx = mirror(sq)
		}
		mg += mgVal[t]
		eg += egVal[t]
		if t != KING {
			mg += pstMG(t, idx)
			eg += pstEG(t, idx)
		} else {
			mg += pstK_MG[idx]
			eg += pstK_EG[idx]
		}
		switch t {
		case PAWN:
			if white {
				pawnFilesW[fileOf(sq)]++
			} else {
				pawnFilesB[fileOf(sq)]++
			}
		case BISHOP:
			if white {
				wb++
			} else {
				bb++
			}
		}
		if t != PAWN && t != KING {
			w := mgVal[t]
			if t == QUEEN {
				w = 4
			} else if t == ROOK {
				w = 2
			}
			nonPawnMat[0] += w
			if !white {
				nonPawnMat[1] += w
			}
		}
	}

	// bishop pair
	if wb >= 2 {
		mg += 30
		eg += 50
	}
	if bb >= 2 {
		mg -= 30
		eg -= 50
	}

	// pawn structure
	for f := 0; f < 8; f++ {
		if pawnFilesW[f] > 1 {
			mg -= 10 * (pawnFilesW[f] - 1)
			eg -= 16 * (pawnFilesW[f] - 1)
		}
		if pawnFilesB[f] > 1 {
			mg += 10 * (pawnFilesB[f] - 1)
			eg += 16 * (pawnFilesB[f] - 1)
		}
		// isolated
		left := f > 0 && (pawnFilesW[f-1] > 0 || pawnFilesB[f-1] > 0)
		right := f < 7 && (pawnFilesW[f+1] > 0 || pawnFilesB[f+1] > 0)
		if pawnFilesW[f] > 0 && !left && !right {
			mg -= 12
			eg -= 18
		}
		if pawnFilesB[f] > 0 && !left && !right {
			mg += 12
			eg += 18
		}
	}

	// passed pawns
	passedW := [8]int{0, 5, 10, 18, 32, 55, 90, 0}
	passedB := [8]int{0, 0, 90, 55, 32, 18, 10, 5}
	for sq := 0; sq < 64; sq++ {
		p := e.Sq[sq]
		if p == PAWN|WHITE {
			f := fileOf(sq)
			ok := true
			for df := -1; df <= 1 && ok; df++ {
				ff := f + df
				if ff < 0 || ff > 7 {
					continue
				}
				for r := 0; r < rankOf(sq); r++ {
					if e.Sq[r*8+ff] == PAWN|BLACK {
						ok = false
						break
					}
				}
			}
			if ok {
				bonus := passedW[7-rankOf(sq)]
				mg += bonus
				eg += bonus * 2
			}
		} else if p == PAWN|BLACK {
			f := fileOf(sq)
			ok := true
			for df := -1; df <= 1 && ok; df++ {
				ff := f + df
				if ff < 0 || ff > 7 {
					continue
				}
				for r := 7; r > rankOf(sq); r-- {
					if e.Sq[r*8+ff] == PAWN|WHITE {
						ok = false
						break
					}
				}
			}
			if ok {
				bonus := passedB[rankOf(sq)]
				mg -= bonus
				eg -= bonus * 2
			}
		}
	}

	// rooks on open/semi-open files
	for sq := 0; sq < 64; sq++ {
		if e.Sq[sq] == ROOK|WHITE {
			f := fileOf(sq)
			if pawnFilesW[f] == 0 {
				if pawnFilesB[f] == 0 {
					mg += 18
					eg += 10
				} else {
					mg += 8
					eg += 5
				}
			}
		} else if e.Sq[sq] == ROOK|BLACK {
			f := fileOf(sq)
			if pawnFilesB[f] == 0 {
				if pawnFilesW[f] == 0 {
					mg -= 18
					eg -= 10
				} else {
					mg -= 8
					eg -= 5
				}
			}
		}
	}

	// taper
	total := nonPawnMat[0] + nonPawnMat[1]
	if total > 24 {
		total = 24
	}
	phase := total * 256 / 24 // 256 = mg, 0 = eg
	score := (mg*phase + eg*(256-phase)) / 256
	if e.Side == WHITE {
		return score
	}
	return -score
}

func pstMG(t, idx int) int {
	switch t {
	case PAWN:
		return pstP_MG[idx]
	case KNIGHT:
		return pstN_MG[idx]
	case BISHOP:
		return pstB_MG[idx]
	case ROOK:
		return pstR_MG[idx]
	}
	return pstQ_MG[idx]
}
func pstEG(t, idx int) int {
	switch t {
	case PAWN:
		return pstP_EG[idx]
	case KNIGHT:
		return pstN_EG[idx]
	case BISHOP:
		return pstB_EG[idx]
	case ROOK:
		return pstR_EG[idx]
	}
	return pstQ_EG[idx]
}

// ---------- search ----------

func (e *Engine) TimeUp() bool {
	e.Nodes++
	if e.Nodes&1023 == 0 && time.Now().After(e.Deadln) {
		e.Aborted = true
	}
	return e.Aborted
}

func (e *Engine) Quiesce(alpha, beta int, ply int) int {
	if e.TimeUp() {
		return alpha
	}
	stand := e.Eval()
	if stand >= beta {
		return beta
	}
	if stand > alpha {
		alpha = stand
	}
	var ms [64]Move
	caps := e.GenMoves(ms[:], true)
	// MVV-LVA order
	for i := 0; i < len(caps); i++ {
		bv := mgVal[typeOf(e.Sq[caps[i].To])]
		j := i
		for k := i + 1; k < len(caps); k++ {
			if mgVal[typeOf(e.Sq[caps[k].To])] > bv {
				bv = mgVal[typeOf(e.Sq[caps[k].To])]
				j = k
			}
		}
		caps[i], caps[j] = caps[j], caps[i]
	}
	for _, m := range caps {
		// delta pruning
		if stand+mgVal[typeOf(e.Sq[m.To])]+200 < alpha {
			continue
		}
		u := e.MakeMove(m)
		ks := e.KingSq(e.Side)
		if e.Attacked(ks, e.Side^8) {
			e.UnmakeMove(m, u)
			continue
		}
		sc := -e.Quiesce(-beta, -alpha, ply+1)
		e.UnmakeMove(m, u)
		if e.Aborted {
			return alpha
		}
		if sc >= beta {
			return beta
		}
		if sc > alpha {
			alpha = sc
		}
	}
	return alpha
}

func (e *Engine) Search(depth int, alpha, beta int, ply int) int {
	if e.TimeUp() {
		return alpha
	}
	inCheck := e.Attacked(e.KingSq(e.Side), e.Side^8)
	if inCheck {
		depth++ // check extension
	}
	hash := e.Hash()
	ttIdx := hash & e.TTMask
	ttHit := e.TT[ttIdx]
	ttMove := Move{}
	haveTT := false
	if ttHit.Key == hash {
		ttMove = ttHit.Move
		haveTT = true
		if ttHit.Depth >= int16(depth) && ply > 0 {
			if ttHit.Flag == 1 {
				return int(ttHit.Score)
			}
			if ttHit.Flag == 2 && int(ttHit.Score) >= beta {
				return int(ttHit.Score)
			}
			if ttHit.Flag == 3 && int(ttHit.Score) <= alpha {
				return int(ttHit.Score)
			}
		}
	}

	// leaf
	if depth <= 0 {
		return e.Quiesce(alpha, beta, ply)
	}

	// null move
	if !inCheck && depth >= 3 && e.Halfmove < 100 {
		e.EP = -1
		e.Side ^= 8
		sc := -e.Search(depth-3, -beta, -beta+1, ply+1)
		e.Side ^= 8
		if e.Aborted {
			return alpha
		}
		if sc >= beta {
			return beta
		}
	}

	var ms [128]Move
	all := e.GenMoves(ms[:], false)
	legal := e.LegalMoves(all)
	if len(legal) == 0 {
		if inCheck {
			return -MATE + ply
		}
		return 0
	}

	bestScore := -MATE*2
	bestMove := legal[0]
	exact := false

	// order: tt move, captures MVV-LVA, killers, history
	order := make([]Move, 0, len(legal))
	ttPlaced := false
	for _, m := range legal {
		if !ttPlaced && haveTT && m.From == ttMove.From && m.To == ttMove.To {
			order = append(order, m)
			ttPlaced = true
		}
	}
	for _, m := range legal {
		if ttPlaced && m.From == ttMove.From && m.To == ttMove.To {
			continue
		}
		order = append(order, m)
	}
	// sort: captures first by MVV-LVA, then killers, then history
	sortMoves(e, order, ply)

	for i, m := range order {
		u := e.MakeMove(m)
		sc := 0
		// LMR
		if i >= 3 && depth <= 3 && m.Flags&MF_CAPTURE == 0 && m.Promo == 0 && !inCheck {
			red := 1
			if i > 6 {
				red = 2
			}
			sc = -e.Search(depth-1-red, -alpha-1, -alpha, ply+1)
			if sc > alpha && !e.Aborted {
				sc = -e.Search(depth-1, -beta, -alpha, ply+1)
			}
		} else {
			if i == 0 {
				sc = -e.Search(depth-1, -beta, -alpha, ply+1)
			} else {
				sc = -e.Search(depth-1, -alpha-1, -alpha, ply+1)
				if sc > alpha && sc < beta && !e.Aborted {
					sc = -e.Search(depth-1, -beta, -alpha, ply+1)
				}
			}
		}
		e.UnmakeMove(m, u)
		if e.Aborted {
			return bestScore
		}
		if sc > bestScore {
			bestScore = sc
			bestMove = m
		}
		if sc > alpha {
			alpha = sc
			exact = true
		}
		if sc >= beta {
			// store killer/history for quiet moves
			if m.Flags&MF_CAPTURE == 0 && m.Promo == 0 {
				e.Killers[ply][0] = e.Killers[ply][1]
				e.Killers[ply][1] = m
				e.History[typeOf(e.Sq[m.From])][int(m.To)] += depth * depth
			}
			flag := uint8(2)
			e.TT[ttIdx] = TTEntry{Key: hash, Move: m, Depth: int16(depth), Score: int32(sc), Flag: flag}
			return beta
		}
	}

	flag := uint8(1)
	if !exact {
		flag = 3
	}
	e.TT[ttIdx] = TTEntry{Key: hash, Move: bestMove, Depth: int16(depth), Score: int32(bestScore), Flag: flag}
	return bestScore
}

func sortMoves(e *Engine, ms []Move, ply int) {
	score := func(m Move) int {
		s := 0
		if m.Flags&MF_CAPTURE != 0 {
			s = 100000 + mgVal[typeOf(e.Sq[m.To])]*16 - mgVal[typeOf(e.Sq[m.From])]
		}
		if m.Promo != 0 {
			s += 90000 + mgVal[m.Promo]
		}
		if e.Killers[ply][0] == m {
			s += 80000
		} else if e.Killers[ply][1] == m {
			s += 70000
		}
		s += e.History[typeOf(e.Sq[m.From])][m.To]
		return s
	}
	// insertion sort (lists are short)
	for i := 1; i < len(ms); i++ {
		j := i
		for j > 0 && score(ms[j]) > score(ms[j-1]) {
			ms[j], ms[j-1] = ms[j-1], ms[j]
			j--
		}
	}
}

// ---------- root ----------

func (e *Engine) FindBest() Move {
	var ms [128]Move
	all := e.GenMoves(ms[:], false)
	legal := e.LegalMoves(all)
	if len(legal) == 0 {
		return Move{}
	}
	if len(legal) == 1 {
		return legal[0]
	}

	best := legal[0]
	for depth := 1; depth <= 60; depth++ {
		alpha := -MATE * 2
		beta := MATE * 2
		localBest := legal[0]
		localScore := -MATE * 2
		for _, m := range legal {
			u := e.MakeMove(m)
			sc := -e.Search(depth-1, -beta, -alpha, 1)
			e.UnmakeMove(m, u)
			if e.Aborted {
				break
			}
			if sc > localScore {
				localScore = sc
				localBest = m
			}
			if sc > alpha {
				alpha = sc
			}
		}
		if e.Aborted && depth > 1 {
			break
		}
		best = localBest
		// move to front for next iteration ordering
		for i, m := range legal {
			if m.From == best.From && m.To == best.To {
				legal[0], legal[i] = legal[i], legal[0]
				break
			}
		}
	}
	return best
}

// ---------- protocol ----------

type Request struct {
	Type        string   `json:"type"`
	FEN         string   `json:"fen"`
	Turn        string   `json:"turn"`
	LegalMoves  []string `json:"legal_moves"`
	Ply         int      `json:"ply"`
	Error       string   `json:"error"`
}

func sqName(sq int) string {
	return string(rune('a'+fileOf(sq))) + string(rune('8'-rankOf(sq)))
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--dbg" { dbg(); return }
	budget := 900
	for i := 0; i < len(os.Args); i++ {
		if os.Args[i] == "--budget-ms" && i+1 < len(os.Args) {
			budget, _ = strconv.Atoi(os.Args[i+1])
		}
		if os.Args[i] == "--perftdivfen" && i+2 < len(os.Args) {
				n, _ := strconv.Atoi(os.Args[i+1])
				e := &Engine{}
				initZobrist(e)
				e.LoadFEN(os.Args[i+2])
				var ms [128]Move
				leg := e.LegalMoves(e.GenMoves(ms[:], false))
				for _, m := range leg {
					u := e.MakeMove(m)
					cnt := perft(e, n-1)
					e.UnmakeMove(m, u)
					fmt.Printf("%s%s%d: %d\n", sqName(int(m.From)), sqName(int(m.To)), m.Promo, cnt)
				}
				return
			}
			if os.Args[i] == "--listfen" && i+1 < len(os.Args) {
				e := &Engine{}
				initZobrist(e)
				e.LoadFEN(os.Args[i+1])
				var ms [128]Move
				leg := e.LegalMoves(e.GenMoves(ms[:], false))
				for _, m := range leg {
					fmt.Printf("%d-%d-%d\n", m.From, m.To, m.Promo)
				}
				return
			}
			if os.Args[i] == "--perftfen" && i+2 < len(os.Args) {
				n, _ := strconv.Atoi(os.Args[i+1])
				e := &Engine{}
				initZobrist(e)
				e.LoadFEN(os.Args[i+2])
				fmt.Println(perft(e, n))
				return
			}
			if os.Args[i] == "--perft" && i+1 < len(os.Args) {
			n, _ := strconv.Atoi(os.Args[i+1])
			e := &Engine{}
			initZobrist(e)
			e.LoadFEN("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
			fmt.Println(perft(e, n))
			return
		}
	}

	e := &Engine{BudgetMs: budget}
	initZobrist(e)
	e.TTMask = (1 << 20) - 1
	e.TT = make([]TTEntry, 1<<20)
	e.EP = -1

	in := bufio.NewReader(os.Stdin)
	out := bufio.NewWriter(os.Stdout)
	for {
		line, err := in.ReadString('\n')
		if err != nil && line == "" {
			return
		}
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var req Request
		if json.Unmarshal([]byte(line), &req) != nil {
			continue
		}
		if req.Type != "choose" {
			continue
		}
		e.LoadFEN(req.FEN)
		e.Nodes = 0
		e.Aborted = false
		e.Deadln = time.Now().Add(time.Duration(budget*95/100) * time.Millisecond)
		for k := range e.Killers {
			e.Killers[k] = [2]Move{}
		}
		m := e.FindBest()
		resp := map[string]string{"type": "move", "from": sqName(int(m.From)), "to": sqName(int(m.To))}
		// promo letter: KNIGHT=2->n, BISHOP=3->b, ROOK=4->r, QUEEN=5->q
		if m.Promo != 0 {
			l := "nbrq"[m.Promo-2]
			resp["promotion"] = string(l)
		}
		b, _ := json.Marshal(resp)
		out.Write(b)
		out.WriteByte('\n')
		out.Flush()
	}
}

func perft(e *Engine, depth int) int64 {
	var ms [128]Move
	all := e.GenMoves(ms[:], false)
	legal := e.LegalMoves(all)
	if depth == 1 {
		return int64(len(legal))
	}
	n := int64(0)
	for _, m := range legal {
		u := e.MakeMove(m)
		n += perft(e, depth-1)
		e.UnmakeMove(m, u)
	}
	return n
}
