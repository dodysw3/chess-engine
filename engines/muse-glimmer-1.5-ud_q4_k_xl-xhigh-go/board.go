package main

import (
	"fmt"
	"strings"
)

// Board squares: index 0 = a8 ... 63 = h1 (rank 8 first), matching FEN order.
type Piece uint8

const (
	Empty Piece = iota
	WP
	WN
	WB
	WR
	WQ
	WK
	BP
	BN
	BB
	BR
	BQ
	BK
)

func (p Piece) kind() Piece {
	if p > BK {
		return Empty
	}
	if p >= BP {
		return p - 6
	}
	return p
}
func (p Piece) white() bool { return p >= WP && p <= WK }
func colorPiece(k Piece, white bool) Piece {
	if white {
		return k
	}
	return k + 6
}

const (
	castleK uint8 = 1 << iota
	castleQ
	castleKk
	castleQq
)

type Move struct {
	From, To uint8
	Promo    Piece // Empty or WN/WB/WR/WQ (white kind; color applied on make)
	Flag     uint8 // bit0 ep, bit1 castle-k, bit2 castle-q, bit3 double push
}

const (
	flagEP uint8 = 1 << iota
	flagCastleK
	flagCastleQ
	flagDouble
)

type Undo struct {
	Captured Piece
	Castling uint8
	EP       int8
	Halfmove int
	Promo    Piece
}

type Board struct {
	Sq       [64]Piece
	White    bool // side to move
	Castling uint8
	EP       int8 // -1 or target square
	Halfmove int
	Fullmove int
	Hash     uint64
}

func sqName(i int) string {
	return string([]byte{byte('a' + i%8), byte('8' - i/8)})
}
func parseSq(s string) (int, bool) {
	if len(s) != 2 || s[0] < 'a' || s[0] > 'h' || s[1] < '1' || s[1] > '8' {
		return 0, false
	}
	return (8-int(s[1]-'0'))*8 + int(s[0]-'a'), true
}
func fileOf(i int) int { return i % 8 }
func rankOf(i int) int { return i / 8 } // 0 = rank 8

// ---- Zobrist (deterministic splitmix64) ----
var (
	zobPiece [13][64]uint64
	zobSide  uint64
	zobCast  [16]uint64
	zobEP    [8]uint64
)

func init() {
	var state uint64 = 0x243f6a8885a308d3
	next := func() uint64 {
		state += 0x9e3779b97f4a7c15
		z := state
		z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
		z = (z ^ (z >> 27)) * 0x94d049bb133111eb
		return z ^ (z >> 31)
	}
	for i := range zobPiece {
		for j := range zobPiece[i] {
			zobPiece[i][j] = next()
		}
	}
	zobSide = next()
	for i := range zobCast {
		zobCast[i] = next()
	}
	for i := range zobEP {
		zobEP[i] = next()
	}
}

func (b *Board) computeHash() uint64 {
	var h uint64
	for i, p := range b.Sq {
		if p != Empty {
			h ^= zobPiece[p][i]
		}
	}
	if !b.White {
		h ^= zobSide
	}
	h ^= zobCast[b.Castling]
	if b.EP >= 0 {
		h ^= zobEP[fileOf(int(b.EP))]
	}
	return h
}

func parseFEN(fen string) (*Board, error) {
	parts := strings.Fields(fen)
	if len(parts) < 2 {
		return nil, fmt.Errorf("bad FEN %q", fen)
	}
	b := &Board{White: true, EP: -1, Fullmove: 1}
	row, file := 0, 0
	for _, ch := range parts[0] {
		switch {
		case ch == '/':
			row++
			file = 0
		case ch >= '1' && ch <= '8':
			file += int(ch - '0')
		case ch >= 'a' && ch <= 'z':
			if row >= 8 || file >= 8 {
				return nil, fmt.Errorf("bad FEN board")
			}
			var p Piece
			switch ch {
			case 'p':
				p = BP
			case 'n':
				p = BN
			case 'b':
				p = BB
			case 'r':
				p = BR
			case 'q':
				p = BQ
			case 'k':
				p = BK
			}
			b.Sq[row*8+file] = p
			file++
		case ch >= 'A' && ch <= 'Z':
			if row >= 8 || file >= 8 {
				return nil, fmt.Errorf("bad FEN board")
			}
			var p Piece
			switch ch {
			case 'P':
				p = WP
			case 'N':
				p = WN
			case 'B':
				p = WB
			case 'R':
				p = WR
			case 'Q':
				p = WQ
			case 'K':
				p = WK
			}
			b.Sq[row*8+file] = p
			file++
		default:
			return nil, fmt.Errorf("bad FEN char %q", ch)
		}
	}
	if row != 7 {
		return nil, fmt.Errorf("bad FEN rows")
	}
	if parts[1] == "b" || parts[1] == "black" {
		b.White = false
	} else if parts[1] != "w" && parts[1] != "white" {
		return nil, fmt.Errorf("bad FEN side")
	}
	if len(parts) > 2 {
		for _, ch := range parts[2] {
			switch ch {
			case 'K':
				b.Castling |= castleK
			case 'Q':
				b.Castling |= castleQ
			case 'k':
				b.Castling |= castleKk
			case 'q':
				b.Castling |= castleQq
			}
		}
	}
	if len(parts) > 3 && parts[3] != "-" {
		if sq, ok := parseSq(parts[3]); ok {
			b.EP = int8(sq)
		}
	}
	if len(parts) > 4 {
		fmt.Sscanf(parts[4], "%d", &b.Halfmove)
	}
	if len(parts) > 5 {
		fmt.Sscanf(parts[5], "%d", &b.Fullmove)
	}
	b.Hash = b.computeHash()
	return b, nil
}

// ---- attack detection ----
var knightOff = [][2]int{{1, 2}, {2, 1}, {2, -1}, {1, -2}, {-1, -2}, {-2, -1}, {-2, 1}, {-1, 2}}
var kingOff = [][2]int{{-1, -1}, {-1, 0}, {-1, 1}, {0, -1}, {0, 1}, {1, -1}, {1, 0}, {1, 1}}
var diagDir = [][2]int{{-1, -1}, {-1, 1}, {1, -1}, {1, 1}}
var orthDir = [][2]int{{-1, 0}, {1, 0}, {0, -1}, {0, 1}}

func (b *Board) attacked(sq int, byWhite bool) bool {
	r, f := rankOf(sq), fileOf(sq)
	// pawns: a white pawn attacking sq sits one rank below (rank+1), files f±1
	pr := r + 1
	if byWhite && pr < 8 {
		for _, df := range []int{-1, 1} {
			if nf := f + df; nf >= 0 && nf < 8 && b.Sq[pr*8+nf] == WP {
				return true
			}
		}
	} else if !byWhite && r > 0 {
		for _, df := range []int{-1, 1} {
			if nf := f + df; nf >= 0 && nf < 8 && b.Sq[(r-1)*8+nf] == BP {
				return true
			}
		}
	}
	for _, d := range knightOff {
		nr, nf := r+d[0], f+d[1]
		if nr >= 0 && nr < 8 && nf >= 0 && nf < 8 {
			p := b.Sq[nr*8+nf]
			if byWhite && p == WN || !byWhite && p == BN {
				return true
			}
		}
	}
	for _, d := range kingOff {
		nr, nf := r+d[0], f+d[1]
		if nr >= 0 && nr < 8 && nf >= 0 && nf < 8 {
			p := b.Sq[nr*8+nf]
			if byWhite && p == WK || !byWhite && p == BK {
				return true
			}
		}
	}
	rays := []struct {
		dirs [][2]int
		a, b Piece
	}{
		{diagDir, WB, BB},
		{orthDir, WR, BR},
	}
	for _, ray := range rays {
		for _, d := range ray.dirs {
			nr, nf := r+d[0], f+d[1]
			for nr >= 0 && nr < 8 && nf >= 0 && nf < 8 {
				p := b.Sq[nr*8+nf]
				if p != Empty {
					if (byWhite && (p == ray.a || p == WQ)) || (!byWhite && (p == ray.b || p == BQ)) {
						return true
					}
					break
				}
				nr += d[0]
				nf += d[1]
			}
		}
	}
	return false
}

func (b *Board) kingSq(white bool) int {
	target := WK
	if !white {
		target = BK
	}
	for i, p := range b.Sq {
		if p == target {
			return i
		}
	}
	return -1
}
func (b *Board) inCheck() bool {
	return b.attacked(b.kingSq(b.White), !b.White)
}

// ---- make / unmake ----
func (b *Board) make(m Move) Undo {
	u := Undo{Captured: b.Sq[m.To], Castling: b.Castling, EP: b.EP, Halfmove: b.Halfmove}
	p := b.Sq[m.From]
	if m.Flag&flagEP != 0 {
		capSq := m.To + 8
		if !b.White {
			capSq = m.To - 8
		}
		u.Captured = b.Sq[capSq]
		b.Hash ^= zobPiece[u.Captured][capSq]
		b.Sq[capSq] = Empty
	}
	b.Hash ^= zobCast[b.Castling]
	if b.EP >= 0 {
		b.Hash ^= zobEP[fileOf(int(b.EP))]
	}
	if m.Flag&flagEP == 0 && u.Captured != Empty {
		b.Hash ^= zobPiece[u.Captured][int(m.To)]
	}
	b.Hash ^= zobPiece[p][int(m.From)]
	// move piece (promotion replaces it)
	placed := p
	if m.Promo != Empty {
		placed = colorPiece(m.Promo, b.White)
		u.Promo = m.Promo
	}
	b.Sq[m.From] = Empty
	b.Sq[m.To] = placed
	b.Hash ^= zobPiece[placed][int(m.To)]
	if m.Flag&(flagCastleK|flagCastleQ) != 0 {
		if m.Flag&flagCastleK != 0 {
			rf, rt := m.To+1, m.To-1
			rp := b.Sq[rf]
			b.Sq[rf] = Empty
			b.Sq[rt] = rp
			b.Hash ^= zobPiece[rp][rf] ^ zobPiece[rp][rt]
		} else {
			rf, rt := m.To-2, m.To+1
			rp := b.Sq[rf]
			b.Sq[rf] = Empty
			b.Sq[rt] = rp
			b.Hash ^= zobPiece[rp][rf] ^ zobPiece[rp][rt]
		}
	}
	// update castling rights
	switch m.From {
	case 60: // e1
		b.Castling &^= castleK | castleQ
	case 63: // h1
		b.Castling &^= castleK
	case 56: // a1
		b.Castling &^= castleQ
	case 4: // e8
		b.Castling &^= castleKk | castleQq
	case 7: // h8
		b.Castling &^= castleKk
	case 0: // a8
		b.Castling &^= castleQq
	}
	switch m.To {
	case 63:
		b.Castling &^= castleK
	case 56:
		b.Castling &^= castleQ
	case 7:
		b.Castling &^= castleKk
	case 0:
		b.Castling &^= castleQq
	}
	b.EP = -1
	if m.Flag&flagDouble != 0 {
		b.EP = int8((int(m.From) + int(m.To)) / 2)
	}
	b.Hash ^= zobCast[b.Castling]
	if b.EP >= 0 {
		b.Hash ^= zobEP[fileOf(int(b.EP))]
	}
	if p.kind() == WP || u.Captured != Empty {
		b.Halfmove = 0
	} else {
		b.Halfmove++
	}
	b.White = !b.White
	b.Hash ^= zobSide
	if !b.White {
		b.Fullmove++
	}
	return u
}

func (b *Board) unmake(m Move, u Undo) {
	b.White = !b.White
	if !b.White {
		b.Fullmove--
	}
	b.Hash ^= zobSide
	if b.EP >= 0 {
		b.Hash ^= zobEP[fileOf(int(b.EP))]
	}
	b.Hash ^= zobCast[b.Castling]
	b.Castling = u.Castling
	b.EP = u.EP
	b.Halfmove = u.Halfmove
	b.Hash ^= zobCast[b.Castling]
	if b.EP >= 0 {
		b.Hash ^= zobEP[fileOf(int(b.EP))]
	}
	placed := b.Sq[m.To]
	orig := placed
	if u.Promo != Empty {
		orig = colorPiece(WP, b.White)
	}
	b.Hash ^= zobPiece[placed][int(m.To)] ^ zobPiece[orig][int(m.From)]
	b.Sq[m.From] = orig
	b.Sq[m.To] = Empty
	if m.Flag&(flagCastleK|flagCastleQ) != 0 {
		var rf, rt int
		if m.Flag&flagCastleK != 0 {
			rf, rt = int(m.To)+1, int(m.To)-1
		} else {
			rf, rt = int(m.To)-2, int(m.To)+1
		}
		rook := b.Sq[rt]
		b.Hash ^= zobPiece[rook][rt] ^ zobPiece[rook][rf]
		b.Sq[rf] = rook
		b.Sq[rt] = Empty
	}
	if m.Flag&flagEP != 0 {
		capSq := int(m.To) + 8
		if !b.White {
			capSq = int(m.To) - 8
		}
		b.Sq[capSq] = u.Captured
		b.Hash ^= zobPiece[u.Captured][capSq]
	} else if u.Captured != Empty {
		b.Sq[m.To] = u.Captured
		b.Hash ^= zobPiece[u.Captured][int(m.To)]
	}
}
