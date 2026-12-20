package main

import (
	"fmt"
	"strconv"
	"strings"
)

const (
	White int8 = 0
	Black int8 = 1

	Pawn   int8 = 1
	Knight int8 = 2
	Bishop int8 = 3
	Rook   int8 = 4
	Queen  int8 = 5
	King   int8 = 6
)

type Move struct {
	From  uint8
	To    uint8
	Promo int8 // absolute piece code; zero when there is no promotion
}

var noMove = Move{From: 255, To: 255}

func (m Move) isZero() bool { return m.From == 255 }
func (m Move) same(n Move) bool {
	return m.From == n.From && m.To == n.To && m.Promo == n.Promo
}

// Board uses a 0x88 mailbox: a8=0, h1=119, and off-board squares have bit 0x88 set.
type Board struct {
	sq       [128]int8
	side     int8
	castle   uint8
	ep       int16
	halfmove int16
	fullmove int16
	king     [2]uint8
	key      uint64
}

var (
	zPiece  [128][13]uint64
	zCastle [16]uint64
	zEP     [8]uint64
	zSide   uint64

	knightD = [...]int{-33, -31, -18, -14, 14, 18, 31, 33}
	kingD   = [...]int{-17, -16, -15, -1, 1, 15, 16, 17}
	bishopD = [...]int{-17, -15, 15, 17}
	rookD   = [...]int{-16, -1, 1, 16}
	queenD  = [...]int{-17, -16, -15, -1, 1, 15, 16, 17}
)

func init() {
	seed := uint64(0x9e3779b97f4a7c15)
	next := func() uint64 {
		seed += 0x9e3779b97f4a7c15
		z := seed
		z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
		z = (z ^ (z >> 27)) * 0x94d049bb133111eb
		return z ^ (z >> 31)
	}
	for sq := range zPiece {
		for p := range zPiece[sq] {
			zPiece[sq][p] = next()
		}
	}
	for i := range zCastle {
		zCastle[i] = next()
	}
	for i := range zEP {
		zEP[i] = next()
	}
	zSide = next()
}

func pieceIndex(p int8) int { return int(p) + 6 }
func absPiece(p int8) int8 {
	if p < 0 {
		return -p
	}
	return p
}
func colorOf(p int8) int8 {
	if p < 0 {
		return Black
	}
	return White
}
func onBoard(sq int) bool { return sq >= 0 && sq < 128 && sq&0x88 == 0 }

func parseSquare(s string) (int, bool) {
	if len(s) != 2 || s[0] < 'a' || s[0] > 'h' || s[1] < '1' || s[1] > '8' {
		return 0, false
	}
	return (int('8'-s[1]))*16 + int(s[0]-'a'), true
}

func squareName(sq int) string {
	if !onBoard(sq) {
		return "??"
	}
	return string([]byte{byte('a' + (sq & 7)), byte('8' - (sq >> 4))})
}

func parseFEN(fen string) (Board, error) {
	fields := strings.Fields(fen)
	if len(fields) < 4 {
		return Board{}, fmt.Errorf("FEN needs at least four fields")
	}
	var b Board
	b.ep = -1
	b.fullmove = 1
	rows := strings.Split(fields[0], "/")
	if len(rows) != 8 {
		return Board{}, fmt.Errorf("FEN board must contain eight ranks")
	}
	for rank, row := range rows {
		file := 0
		for _, c := range row {
			if c >= '1' && c <= '8' {
				file += int(c - '0')
				continue
			}
			if file >= 8 {
				return Board{}, fmt.Errorf("too many squares in FEN rank %d", 8-rank)
			}
			var p int8
			switch strings.ToLower(string(c)) {
			case "p":
				p = Pawn
			case "n":
				p = Knight
			case "b":
				p = Bishop
			case "r":
				p = Rook
			case "q":
				p = Queen
			case "k":
				p = King
			default:
				return Board{}, fmt.Errorf("invalid FEN piece %q", c)
			}
			if c >= 'a' && c <= 'z' {
				p = -p
			}
			sq := rank*16 + file
			b.sq[sq] = p
			if p == King {
				b.king[White] = uint8(sq)
			}
			if p == -King {
				b.king[Black] = uint8(sq)
			}
			file++
		}
		if file != 8 {
			return Board{}, fmt.Errorf("FEN rank %d has %d squares", 8-rank, file)
		}
	}
	if fields[1] == "w" {
		b.side = White
	} else if fields[1] == "b" {
		b.side = Black
	} else {
		return Board{}, fmt.Errorf("invalid FEN active color %q", fields[1])
	}
	if fields[2] != "-" {
		for _, c := range fields[2] {
			switch c {
			case 'K':
				b.castle |= 1
			case 'Q':
				b.castle |= 2
			case 'k':
				b.castle |= 4
			case 'q':
				b.castle |= 8
			default:
				return Board{}, fmt.Errorf("invalid FEN castling field")
			}
		}
	}
	if fields[3] != "-" {
		sq, ok := parseSquare(fields[3])
		if !ok {
			return Board{}, fmt.Errorf("invalid FEN en-passant square")
		}
		b.ep = int16(sq)
	}
	if len(fields) > 4 {
		if n, err := strconv.Atoi(fields[4]); err == nil && n >= 0 {
			b.halfmove = int16(n)
		}
	}
	if len(fields) > 5 {
		if n, err := strconv.Atoi(fields[5]); err == nil && n > 0 {
			b.fullmove = int16(n)
		}
	}
	if b.sq[b.king[White]] != King || b.sq[b.king[Black]] != -King {
		return Board{}, fmt.Errorf("FEN must contain one king per side")
	}
	b.key = b.computeKey()
	return b, nil
}

func (b Board) computeKey() uint64 {
	key := zCastle[b.castle]
	if b.side == Black {
		key ^= zSide
	}
	if b.ep >= 0 {
		key ^= zEP[int(b.ep)&7]
	}
	for sq := 0; sq < 128; sq++ {
		if sq&0x88 != 0 {
			sq += 7
			continue
		}
		if p := b.sq[sq]; p != 0 {
			key ^= zPiece[sq][pieceIndex(p)]
		}
	}
	return key
}

func (b Board) inCheck(side int8) bool { return b.attacked(int(b.king[side]), side^1) }

func (b Board) attacked(target int, by int8) bool {
	// Pawn attacks are tested backwards from the target square.
	if by == White {
		for _, d := range [...]int{15, 17} {
			s := target + d
			if onBoard(s) && b.sq[s] == Pawn {
				return true
			}
		}
	} else {
		for _, d := range [...]int{-15, -17} {
			s := target + d
			if onBoard(s) && b.sq[s] == -Pawn {
				return true
			}
		}
	}
	knight := Knight
	king := King
	if by == Black {
		knight, king = -knight, -king
	}
	for _, d := range knightD {
		s := target + d
		if onBoard(s) && b.sq[s] == knight {
			return true
		}
	}
	for _, d := range kingD {
		s := target + d
		if onBoard(s) && b.sq[s] == king {
			return true
		}
	}
	for _, d := range queenD {
		diagonal := d == -17 || d == -15 || d == 15 || d == 17
		for s := target + d; onBoard(s); s += d {
			p := b.sq[s]
			if p == 0 {
				continue
			}
			if colorOf(p) == by {
				t := absPiece(p)
				if t == Queen || (diagonal && t == Bishop) || (!diagonal && t == Rook) {
					return true
				}
			}
			break
		}
	}
	return false
}

func (b Board) pseudoMoves() []Move {
	moves := make([]Move, 0, 48)
	side := b.side
	add := func(from, to int, promo int8) {
		moves = append(moves, Move{From: uint8(from), To: uint8(to), Promo: promo})
	}
	addPawn := func(from, to int) {
		lastRank := 0
		if side == Black {
			lastRank = 7
		}
		if to>>4 == lastRank {
			for _, p := range [...]int8{Queen, Rook, Bishop, Knight} {
				add(from, to, p)
			}
		} else {
			add(from, to, 0)
		}
	}
	for from := 0; from < 128; from++ {
		if from&0x88 != 0 {
			from += 7
			continue
		}
		p := b.sq[from]
		if p == 0 || colorOf(p) != side {
			continue
		}
		t := absPiece(p)
		switch t {
		case Pawn:
			step, startRank := -16, 6
			if side == Black {
				step, startRank = 16, 1
			}
			one := from + step
			if onBoard(one) && b.sq[one] == 0 {
				addPawn(from, one)
				two := one + step
				if from>>4 == startRank && b.sq[two] == 0 {
					add(from, two, 0)
				}
			}
			for _, d := range [...]int{step - 1, step + 1} {
				to := from + d
				if !onBoard(to) {
					continue
				}
				target := b.sq[to]
				if target != 0 && colorOf(target) != side && absPiece(target) != King {
					addPawn(from, to)
				} else if int16(to) == b.ep {
					add(from, to, 0)
				}
			}
		case Knight:
			for _, d := range knightD {
				to := from + d
				if onBoard(to) && (b.sq[to] == 0 || (colorOf(b.sq[to]) != side && absPiece(b.sq[to]) != King)) {
					add(from, to, 0)
				}
			}
		case King:
			for _, d := range kingD {
				to := from + d
				if onBoard(to) && (b.sq[to] == 0 || (colorOf(b.sq[to]) != side && absPiece(b.sq[to]) != King)) {
					add(from, to, 0)
				}
			}
			if side == White && from == 116 && !b.attacked(116, Black) {
				if b.castle&1 != 0 && b.sq[117] == 0 && b.sq[118] == 0 && b.sq[119] == Rook && !b.attacked(117, Black) && !b.attacked(118, Black) {
					add(from, 118, 0)
				}
				if b.castle&2 != 0 && b.sq[115] == 0 && b.sq[114] == 0 && b.sq[113] == 0 && b.sq[112] == Rook && !b.attacked(115, Black) && !b.attacked(114, Black) {
					add(from, 114, 0)
				}
			} else if side == Black && from == 4 && !b.attacked(4, White) {
				if b.castle&4 != 0 && b.sq[5] == 0 && b.sq[6] == 0 && b.sq[7] == -Rook && !b.attacked(5, White) && !b.attacked(6, White) {
					add(from, 6, 0)
				}
				if b.castle&8 != 0 && b.sq[3] == 0 && b.sq[2] == 0 && b.sq[1] == 0 && b.sq[0] == -Rook && !b.attacked(3, White) && !b.attacked(2, White) {
					add(from, 2, 0)
				}
			}
		case Bishop, Rook, Queen:
			dirs := queenD[:]
			if t == Bishop {
				dirs = bishopD[:]
			} else if t == Rook {
				dirs = rookD[:]
			}
			for _, d := range dirs {
				for to := from + d; onBoard(to); to += d {
					target := b.sq[to]
					if target == 0 {
						add(from, to, 0)
						continue
					}
					if colorOf(target) != side && absPiece(target) != King {
						add(from, to, 0)
					}
					break
				}
			}
		}
	}
	return moves
}

func (b Board) legalMoves() []Move {
	pseudo := b.pseudoMoves()
	legal := make([]Move, 0, len(pseudo))
	for _, m := range pseudo {
		next := b.makeMove(m)
		if !next.inCheck(b.side) {
			legal = append(legal, m)
		}
	}
	return legal
}

func (b Board) makeMove(m Move) Board {
	n := b
	from, to := int(m.From), int(m.To)
	moving := n.sq[from]
	capturedSq := to
	captured := n.sq[to]
	if absPiece(moving) == Pawn && int16(to) == b.ep && captured == 0 {
		if b.side == White {
			capturedSq = to + 16
		} else {
			capturedSq = to - 16
		}
		captured = n.sq[capturedSq]
	}

	n.key ^= zCastle[b.castle]
	if b.side == Black {
		n.key ^= zSide
	}
	if b.ep >= 0 {
		n.key ^= zEP[int(b.ep)&7]
	}
	n.key ^= zPiece[from][pieceIndex(moving)]
	n.sq[from] = 0
	if captured != 0 {
		n.key ^= zPiece[capturedSq][pieceIndex(captured)]
		n.sq[capturedSq] = 0
	}
	placed := moving
	if m.Promo != 0 {
		placed = m.Promo
		if b.side == Black {
			placed = -placed
		}
	}
	n.sq[to] = placed
	n.key ^= zPiece[to][pieceIndex(placed)]

	if absPiece(moving) == King {
		n.king[b.side] = uint8(to)
		if b.side == White {
			n.castle &^= 3
		} else {
			n.castle &^= 12
		}
		if to-from == 2 || from-to == 2 {
			rookFrom, rookTo := 0, 0
			switch to {
			case 118:
				rookFrom, rookTo = 119, 117
			case 114:
				rookFrom, rookTo = 112, 115
			case 6:
				rookFrom, rookTo = 7, 5
			case 2:
				rookFrom, rookTo = 0, 3
			}
			rook := n.sq[rookFrom]
			n.key ^= zPiece[rookFrom][pieceIndex(rook)] ^ zPiece[rookTo][pieceIndex(rook)]
			n.sq[rookFrom], n.sq[rookTo] = 0, rook
		}
	}
	switch from {
	case 0:
		n.castle &^= 8
	case 7:
		n.castle &^= 4
	case 112:
		n.castle &^= 2
	case 119:
		n.castle &^= 1
	}
	switch capturedSq {
	case 0:
		n.castle &^= 8
	case 7:
		n.castle &^= 4
	case 112:
		n.castle &^= 2
	case 119:
		n.castle &^= 1
	}
	n.ep = -1
	if absPiece(moving) == Pawn && (from-to == 32 || to-from == 32) {
		n.ep = int16((from + to) / 2)
	}
	if absPiece(moving) == Pawn || captured != 0 {
		n.halfmove = 0
	} else if n.halfmove < 32767 {
		n.halfmove++
	}
	if b.side == Black && n.fullmove < 32767 {
		n.fullmove++
	}
	n.side ^= 1
	n.key ^= zCastle[n.castle] ^ zSide
	if n.ep >= 0 {
		n.key ^= zEP[int(n.ep)&7]
	}
	return n
}

func (b Board) makeNull() Board {
	n := b
	if n.ep >= 0 {
		n.key ^= zEP[int(n.ep)&7]
	}
	n.ep = -1
	n.side ^= 1
	n.key ^= zSide
	return n
}

func pieceLetter(p int8) byte {
	switch absPiece(p) {
	case Knight:
		return 'N'
	case Bishop:
		return 'B'
	case Rook:
		return 'R'
	case Queen:
		return 'Q'
	case King:
		return 'K'
	default:
		return ' '
	}
}

func moveSAN(b Board, m Move, legal []Move) string {
	from, to := int(m.From), int(m.To)
	moving := b.sq[from]
	var out strings.Builder
	if absPiece(moving) == King && (from-to == 2 || to-from == 2) {
		if to > from {
			out.WriteString("O-O")
		} else {
			out.WriteString("O-O-O")
		}
	} else {
		capture := b.sq[to] != 0 || (absPiece(moving) == Pawn && int16(to) == b.ep)
		if absPiece(moving) == Pawn {
			if capture {
				out.WriteByte(byte('a' + (from & 7)))
			}
		} else {
			out.WriteByte(pieceLetter(moving))
			needFile, needRank := false, false
			sameFile, sameRank, ambiguous := false, false, false
			for _, other := range legal {
				if other.same(m) || int(other.To) != to || b.sq[int(other.From)] != moving {
					continue
				}
				ambiguous = true
				if other.From&7 == m.From&7 {
					sameFile = true
				}
				if other.From>>4 == m.From>>4 {
					sameRank = true
				}
			}
			if ambiguous {
				if !sameFile {
					needFile = true
				} else if !sameRank {
					needRank = true
				} else {
					needFile, needRank = true, true
				}
			}
			if needFile && !needRank {
				out.WriteByte(byte('a' + (from & 7)))
			} else if needRank && !needFile {
				out.WriteByte(byte('8' - (from >> 4)))
			} else if needFile && needRank {
				out.WriteByte(byte('a' + (from & 7)))
				out.WriteByte(byte('8' - (from >> 4)))
			}
		}
		if capture {
			out.WriteByte('x')
		}
		out.WriteString(squareName(to))
		if m.Promo != 0 {
			out.WriteByte('=')
			out.WriteByte(pieceLetter(m.Promo))
		}
	}
	next := b.makeMove(m)
	if next.inCheck(next.side) {
		if len(next.legalMoves()) == 0 {
			out.WriteByte('#')
		} else {
			out.WriteByte('+')
		}
	}
	return out.String()
}

func normalizeSAN(s string) string {
	s = strings.TrimSpace(s)
	s = strings.ReplaceAll(s, "0-0-0", "O-O-O")
	s = strings.ReplaceAll(s, "0-0", "O-O")
	for len(s) > 0 {
		last := s[len(s)-1]
		if last == '+' || last == '#' || last == '!' || last == '?' {
			s = s[:len(s)-1]
		} else {
			break
		}
	}
	return strings.TrimSuffix(s, " e.p.")
}
