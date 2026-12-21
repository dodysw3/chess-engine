package main

import "math/bits"

// Colors. Pieces are stored in the mailbox as color*6+type.
const (
	White = 0
	Black = 1
)

// Piece types. Promotion targets reuse these values (knight..queen).
const (
	ptPawn = iota
	ptKnight
	ptBishop
	ptRook
	ptQueen
	ptKing
)

// Ray directions. A "positive" direction increases the square index.
const (
	dirN = iota
	dirS
	dirE
	dirW
	dirNE
	dirNW
	dirSE
	dirSW
)

var dirDelta = [8][2]int{ // {file step, rank step}
	{0, 1}, {0, -1}, {1, 0}, {-1, 0}, {1, 1}, {-1, 1}, {1, -1}, {-1, -1},
}

var dirPositive = [8]bool{true, false, true, false, true, true, false, false}

const (
	rank2Mask uint64 = 0x000000000000FF00
	rank7Mask uint64 = 0x00FF000000000000
)

// Squares are numbered a1=0 .. h1=7 .. a8=56 .. h8=63.
var (
	fileMask    [8]uint64
	notFileA    uint64
	notFileH    uint64
	adjFiles    [8]uint64
	darkSquares uint64
	knightAtt   [64]uint64
	kingAtt     [64]uint64
	pawnAtt     [2][64]uint64 // pawnAtt[c][sq]: squares attacked by a pawn of color c on sq
	passedMask  [2][64]uint64 // squares ahead of a pawn of color c on the same/adjacent files
	shieldMask  [2][64]uint64 // pawn-shield squares for a king of color c on sq
	rays        [8][64]uint64 // rays[dir][sq]: full ray from sq (exclusive) to the board edge
)

func lsb(b uint64) int      { return bits.TrailingZeros64(b) }
func popcount(b uint64) int { return bits.OnesCount64(b) }
func sqBit(sq int) uint64   { return uint64(1) << uint(sq) }

func inBoard(f, r int) bool { return f >= 0 && f < 8 && r >= 0 && r < 8 }

func init() {
	for f := 0; f < 8; f++ {
		for r := 0; r < 8; r++ {
			fileMask[f] |= sqBit(r*8 + f)
		}
	}
	notFileA = ^fileMask[0]
	notFileH = ^fileMask[7]
	for f := 0; f < 8; f++ {
		if f > 0 {
			adjFiles[f] |= fileMask[f-1]
		}
		if f < 7 {
			adjFiles[f] |= fileMask[f+1]
		}
	}
	knightSteps := [8][2]int{{1, 2}, {2, 1}, {2, -1}, {1, -2}, {-1, -2}, {-2, -1}, {-2, 1}, {-1, 2}}
	for sq := 0; sq < 64; sq++ {
		f, r := sq%8, sq/8
		if (f+r)%2 == 0 {
			darkSquares |= sqBit(sq)
		}
		for d := 0; d < 8; d++ {
			x, y := f+dirDelta[d][0], r+dirDelta[d][1]
			for inBoard(x, y) {
				rays[d][sq] |= sqBit(y*8 + x)
				x += dirDelta[d][0]
				y += dirDelta[d][1]
			}
		}
		for _, s := range knightSteps {
			if x, y := f+s[0], r+s[1]; inBoard(x, y) {
				knightAtt[sq] |= sqBit(y*8 + x)
			}
		}
		for dx := -1; dx <= 1; dx++ {
			for dy := -1; dy <= 1; dy++ {
				if (dx != 0 || dy != 0) && inBoard(f+dx, r+dy) {
					kingAtt[sq] |= sqBit((r+dy)*8 + f + dx)
				}
			}
		}
		for _, dx := range [2]int{-1, 1} {
			if inBoard(f+dx, r+1) {
				pawnAtt[White][sq] |= sqBit((r+1)*8 + f + dx)
			}
			if inBoard(f+dx, r-1) {
				pawnAtt[Black][sq] |= sqBit((r-1)*8 + f + dx)
			}
		}
		for ff := f - 1; ff <= f+1; ff++ {
			if ff < 0 || ff > 7 {
				continue
			}
			for rr := 0; rr < 8; rr++ {
				if rr > r {
					passedMask[White][sq] |= sqBit(rr*8 + ff)
				}
				if rr < r {
					passedMask[Black][sq] |= sqBit(rr*8 + ff)
				}
			}
			for rr := r + 1; rr <= r+2 && rr < 8; rr++ {
				shieldMask[White][sq] |= sqBit(rr*8 + ff)
			}
			for rr := r - 1; rr >= r-2 && rr >= 0; rr-- {
				shieldMask[Black][sq] |= sqBit(rr*8 + ff)
			}
		}
	}
}

// rayAttack returns the sliding attacks from sq in direction d, stopping at
// (and including) the first blocker in occ.
func rayAttack(sq int, occ uint64, d int) uint64 {
	r := rays[d][sq]
	blockers := r & occ
	if blockers == 0 {
		return r
	}
	var b int
	if dirPositive[d] {
		b = lsb(blockers)
	} else {
		b = 63 - bits.LeadingZeros64(blockers)
	}
	return r ^ rays[d][b]
}

func rookAttacks(sq int, occ uint64) uint64 {
	return rayAttack(sq, occ, dirN) | rayAttack(sq, occ, dirS) |
		rayAttack(sq, occ, dirE) | rayAttack(sq, occ, dirW)
}

func bishopAttacks(sq int, occ uint64) uint64 {
	return rayAttack(sq, occ, dirNE) | rayAttack(sq, occ, dirNW) |
		rayAttack(sq, occ, dirSE) | rayAttack(sq, occ, dirSW)
}

// pawnAttacksBB returns every square attacked by the pawns in bb (color c).
func pawnAttacksBB(bb uint64, c int) uint64 {
	if c == White {
		return ((bb & notFileA) << 7) | ((bb & notFileH) << 9)
	}
	return ((bb & notFileH) >> 7) | ((bb & notFileA) >> 9)
}

// rankRel returns the rank of sq from color c's point of view (0 = its first rank).
func rankRel(c, sq int) int {
	if c == White {
		return sq >> 3
	}
	return 7 - sq>>3
}
