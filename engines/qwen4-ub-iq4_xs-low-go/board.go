package main

import "strings"

// Board representation: 0x88 mailbox. sq = rank*16 + file, rank 0 = rank 1.
// Off-board squares have index & 0x88 != 0.

const (
	EMPTY = 0
	PAWN  = 1
	KNIGHT = 2
	BISHOP = 3
	ROOK  = 4
	QUEEN = 5
	KING  = 6
	WHITE = 8
)

type Side int

const (
	White Side = 0
	Black Side = 1
)

func (s Side) piece() int {
	if s == White { return WHITE }
	return 0
}
func (s Side) other() Side { return s ^ 1 }

type Move struct {
	From, To uint8
	Promo    uint8 // 0 or piece type
	Flag     uint8 // 1=ep, 2=castle, 3=double push
}

type Pos struct {
	Sq    [128]int8 // piece code (1..6 | 8|type), -1 off board not stored
	Side  Side
	Cast  uint8 // bits: 1=WK,2=WQ,4=BK,8=BQ
	Ep    int8  // en-passant square or -1
	Half  int
	Ply   int
	Kings [2]int8
}

func sq(f, r int) int { return r*16 + f }
func fileOf(s int) int { return s & 15 }
func rankOf(s int) int { return s >> 4 }
func onBoard(s int) bool { return s&0x88 == 0 }

func colorOf(p int8) Side {
	if p&WHITE != 0 {
		return White
	}
	return Black
}
func typeOf(p int8) int { return int(p) & 7 }

var startFEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"

func ParseFEN(fen string) Pos {
	var p Pos
	p.Ep = -1
	p.Cast = 15
	f := 0
	r := 7
	for _, c := range fen {
		switch {
		case c == ' ':
			goto doneBoard
		case c >= 'a' && c <= 'z':
			p.Sq[sq(f, r)] = int8(strings.IndexByte("pnbrqk", byte(c)) + 1)
			f++
		case c >= 'A' && c <= 'Z':
			p.Sq[sq(f, r)] = int8(WHITE | strings.IndexByte("PNBRQK", byte(c)) + 1)
			f++
		case c >= '1' && c <= '9':
			f += int(c - '0')
		case c == '/':
			r--
			f = 0
		case c == '-':
			// ep
		}
	}
doneBoard:
	// parse trailing fields properly
	parts := splitFEN(fen)
	if len(parts) >= 2 && (parts[1] == "b" || parts[1] == "black") {
		p.Side = Black
	}
	if len(parts) >= 3 {
		c := uint8(0)
		for _, x := range parts[2] {
			switch x {
			case 'K':
				c |= 1
			case 'Q':
				c |= 2
			case 'k':
				c |= 4
			case 'q':
				c |= 8
			}
		}
		p.Cast = c
	}
	if len(parts) >= 4 && parts[3] != "-" {
		p.Ep = int8(sq(int(parts[3][0]-'a'), int(parts[3][1]-'1')))
	}
	for s := 0; s < 128; s++ {
		if onBoard(s) && typeOf(p.Sq[s]) == KING {
			p.Kings[colorOf(p.Sq[s])] = int8(s)
		}
	}
	return p
}

func splitFEN(fen string) []string {
	var out []string
	cur := ""
	for _, c := range fen {
		if c == ' ' {
			out = append(out, cur)
			cur = ""
		} else {
			cur += string(c)
		}
	}
	out = append(out, cur)
	return out
}

// ---- attack detection ----

var knightOff = [8]int{31, 33, 18, 14, -31, -33, -18, -14}
var bishopOff = [4]int{15, 17, -15, -17}
var rookOff = [4]int{16, -16, 1, -1}
var kingOff = [8]int{15, 16, 17, 1, -1, -15, -16, -17}

func attacked(p *Pos, s int, by Side) bool {
	// pawns
	if by == White {
		if onBoard(s-15) && typeOf(p.Sq[s-15]) == PAWN && colorOf(p.Sq[s-15]) == by { return true }
		if onBoard(s-17) && typeOf(p.Sq[s-17]) == PAWN && colorOf(p.Sq[s-17]) == by { return true }
	} else {
		if onBoard(s+15) && typeOf(p.Sq[s+15]) == PAWN && colorOf(p.Sq[s+15]) == by { return true }
		if onBoard(s+17) && typeOf(p.Sq[s+17]) == PAWN && colorOf(p.Sq[s+17]) == by { return true }
	}
	for i := 0; i < 8; i++ {
		t := s + knightOff[i]
		if onBoard(t) && typeOf(p.Sq[t]) == KNIGHT && colorOf(p.Sq[t]) == by { return true }
	}
	for i := 0; i < 8; i++ {
		t := s + kingOff[i]
		if onBoard(t) && typeOf(p.Sq[t]) == KING && colorOf(p.Sq[t]) == by { return true }
	}
	for i := 0; i < 4; i++ {
		d := bishopOff[i]
		t := s + d
		for onBoard(t) {
			q := p.Sq[t]
			if q != EMPTY {
				if colorOf(q) == by {
					tp := typeOf(q)
					if tp == BISHOP || tp == QUEEN { return true }
				}
				break
			}
			t += d
		}
	}
	for i := 0; i < 4; i++ {
		d := rookOff[i]
		t := s + d
		for onBoard(t) {
			q := p.Sq[t]
			if q != EMPTY {
				if colorOf(q) == by {
					tp := typeOf(q)
					if tp == ROOK || tp == QUEEN { return true }
				}
				break
			}
			t += d
		}
	}
	return false
}

func inCheck(p *Pos, s Side) bool { return attacked(p, int(p.Kings[s]), s.other()) }

// ---- move generation (pseudo-legal; legality via make+king check) ----

func genMoves(p *Pos, capsOnly bool) []Move {
	var ms []Move
	us := p.Side
	them := us.other()
	for s := 0; s < 128; s++ {
		if !onBoard(s) { continue }
		pc := p.Sq[s]
		if pc == EMPTY || colorOf(pc) != us { continue }
		tp := typeOf(pc)
		switch tp {
		case PAWN:
			_, r := fileOf(s), rankOf(s)
			dir, startR, lastR := 16, 1, 7
			if us == Black { dir, startR, lastR = -16, 6, 0 }
			// pushes
			if !capsOnly {
				t := s + dir
				if p.Sq[t] == EMPTY {
					if rankOf(t) == lastR {
						for _, pr := range []uint8{QUEEN, ROOK, BISHOP, KNIGHT} {
							ms = append(ms, Move{From: uint8(s), To: uint8(t), Promo: pr})
						}
					} else {
						ms = append(ms, Move{From: uint8(s), To: uint8(t), Flag: 3})
						if r == startR {
							t2 := s + 2*dir
							if p.Sq[t2] == EMPTY {
								ms = append(ms, Move{From: uint8(s), To: uint8(t2), Flag: 3})
							}
						}
					}
				}
			}
			for _, df := range []int{-1, 1} {
				t := s + dir + df
				if !onBoard(t) { continue }
				if p.Sq[t] != EMPTY && colorOf(p.Sq[t]) == them {
					if rankOf(t) == lastR {
						for _, pr := range []uint8{QUEEN, ROOK, BISHOP, KNIGHT} {
							ms = append(ms, Move{From: uint8(s), To: uint8(t), Promo: pr})
						}
					} else {
						ms = append(ms, Move{From: uint8(s), To: uint8(t)})
					}
				} else if t == int(p.Ep) && p.Ep >= 0 {
					ms = append(ms, Move{From: uint8(s), To: uint8(t), Flag: 1})
				}
			}
		case KNIGHT:
			for i := 0; i < 8; i++ {
				t := s + knightOff[i]
				if !onBoard(t) { continue }
				if p.Sq[t] == EMPTY || colorOf(p.Sq[t]) == them {
					ms = append(ms, Move{From: uint8(s), To: uint8(t)})
				}
			}
		case BISHOP, ROOK, QUEEN:
			offs := bishopOff[:]
			if tp == ROOK { offs = rookOff[:] }
			if tp == QUEEN { offs = append(append([]int{}, bishopOff[:]...), rookOff[:]...) }
			for _, d := range offs {
				t := s + d
				for onBoard(t) {
					if p.Sq[t] == EMPTY {
						if !capsOnly { ms = append(ms, Move{From: uint8(s), To: uint8(t)}) }
					} else {
						if colorOf(p.Sq[t]) == them {
							ms = append(ms, Move{From: uint8(s), To: uint8(t)})
						}
						break
					}
					t += d
				}
			}
		case KING:
			for i := 0; i < 8; i++ {
				t := s + kingOff[i]
				if !onBoard(t) { continue }
				if p.Sq[t] == EMPTY || colorOf(p.Sq[t]) == them {
					ms = append(ms, Move{From: uint8(s), To: uint8(t)})
				}
			}
			// castling
			if !capsOnly {
				if us == White {
					if p.Cast&1 != 0 && p.Sq[5] == EMPTY && p.Sq[6] == EMPTY &&
						!attacked(p, 4, Black) && !attacked(p, 5, Black) && !attacked(p, 6, Black) {
						ms = append(ms, Move{From: 4, To: 6, Flag: 2})
					}
					if p.Cast&2 != 0 && p.Sq[3] == EMPTY && p.Sq[2] == EMPTY && p.Sq[1] == EMPTY &&
						!attacked(p, 4, Black) && !attacked(p, 3, Black) && !attacked(p, 2, Black) {
						ms = append(ms, Move{From: 4, To: 2, Flag: 2})
					}
				} else {
					if p.Cast&4 != 0 && p.Sq[117] == EMPTY && p.Sq[118] == EMPTY &&
						!attacked(p, 116, White) && !attacked(p, 117, White) && !attacked(p, 118, White) {
						ms = append(ms, Move{From: 116, To: 118, Flag: 2})
					}
					if p.Cast&8 != 0 && p.Sq[115] == EMPTY && p.Sq[114] == EMPTY && p.Sq[113] == EMPTY &&
						!attacked(p, 116, White) && !attacked(p, 115, White) && !attacked(p, 114, White) {
						ms = append(ms, Move{From: 116, To: 114, Flag: 2})
					}
				}
			}
		}
	}
	return ms
}

type Undo struct {
	Cap  int8
	CapSq int8
	Cast uint8
	Ep   int8
	Half int
	King [2]int8
}

func makeMove(p *Pos, m Move) Undo {
	var u Undo
	u.Cast = p.Cast
	u.Ep = p.Ep
	u.Half = p.Half
	u.King = p.Kings
	us := p.Side
	f, t := int(m.From), int(m.To)
	cap := p.Sq[t]
	u.Cap = cap
	u.CapSq = -1
	if cap != EMPTY {
		u.CapSq = int8(t)
		p.Sq[t] = EMPTY
	}
	// ep capture removes pawn behind
	if m.Flag == 1 {
		cs := t + 16
		if us == Black { cs = t - 16 }
		u.Cap = p.Sq[cs]
		u.CapSq = int8(cs)
		p.Sq[cs] = EMPTY
	}
	pc := p.Sq[f]
	p.Sq[f] = EMPTY
	if m.Promo != 0 {
		p.Sq[t] = int8(us.piece() | int(m.Promo))
	} else {
		p.Sq[t] = pc
	}
	if m.Flag == 2 {
		// castling: move rook
		if t == 6 { p.Sq[5] = p.Sq[7]; p.Sq[7] = EMPTY }
		if t == 2 { p.Sq[3] = p.Sq[0]; p.Sq[0] = EMPTY }
		if t == 118 { p.Sq[117] = p.Sq[119]; p.Sq[119] = EMPTY }
		if t == 114 { p.Sq[115] = p.Sq[112]; p.Sq[112] = EMPTY }
	}
	if typeOf(pc) == KING {
		p.Kings[us] = int8(t)
	}
	// castling rights
	switch f {
	case 4: p.Cast &^= 3
	case 0: p.Cast &^= 2
	case 7: p.Cast &^= 1
	case 116: p.Cast &^= 12
	case 112: p.Cast &^= 8
	case 119: p.Cast &^= 4
	}
	if t == 0 { p.Cast &^= 2 }
	if t == 7 { p.Cast &^= 1 }
	if t == 112 { p.Cast &^= 8 }
	if t == 119 { p.Cast &^= 4 }
	// ep
	if m.Flag == 3 {
		if us == White { p.Ep = int8(f + 16) } else { p.Ep = int8(f - 16) }
	} else {
		p.Ep = -1
	}
	if typeOf(pc) == PAWN || cap != EMPTY { p.Half = 0 } else { p.Half++ }
	p.Ply++
	p.Side = us.other()
	return u
}

func unmakeMove(p *Pos, m Move, u Undo) {
	us := p.Side.other()
	f, t := int(m.From), int(m.To)
	pc := p.Sq[t]
	if m.Promo != 0 { pc = int8(us.piece() | PAWN) }
	p.Sq[f] = pc
	p.Sq[t] = u.Cap
	if u.CapSq >= 0 { p.Sq[u.CapSq] = u.Cap }
	if m.Flag == 2 {
		if t == 6 { p.Sq[7] = p.Sq[5]; p.Sq[5] = EMPTY }
		if t == 2 { p.Sq[0] = p.Sq[3]; p.Sq[3] = EMPTY }
		if t == 118 { p.Sq[119] = p.Sq[117]; p.Sq[117] = EMPTY }
		if t == 114 { p.Sq[112] = p.Sq[115]; p.Sq[115] = EMPTY }
	}
	p.Kings = u.King
	p.Cast = u.Cast
	p.Ep = u.Ep
	p.Half = u.Half
	p.Ply--
	p.Side = us
}

func legalMoves(p *Pos) []Move {
	var out []Move
	for _, m := range genMoves(p, false) {
		u := makeMove(p, m)
		if !attacked(p, int(p.Kings[p.Side.other()]), p.Side) {
			out = append(out, m)
		}
		unmakeMove(p, m, u)
	}
	return out
}
