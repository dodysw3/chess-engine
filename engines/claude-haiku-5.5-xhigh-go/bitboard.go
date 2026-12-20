package main

import "math/bits"

// Piece types. A piece index is colour*6 + type, so white pieces are 0..5
// and black pieces are 6..11.
const (
	Pawn = iota
	Knight
	Bishop
	Rook
	Queen
	King
)

// Colours.
const (
	White = 0
	Black = 1
)

// Ray directions. Squares are numbered rank*8 + file with a1 = 0, h8 = 63.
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

// dirStep is {file delta, rank delta} for each direction.
var dirStep = [8][2]int{
	{0, 1}, {0, -1}, {1, 0}, {-1, 0}, {1, 1}, {-1, 1}, {1, -1}, {-1, -1},
}

// dirPositive marks directions that increase the square index. For those the
// nearest blocker is the lowest set bit; for the others it is the highest.
var dirPositive = [8]bool{true, false, true, false, true, true, false, false}

var (
	rays       [8][64]uint64
	knightAtt  [64]uint64
	kingAtt    [64]uint64
	pawnAtt    [2][64]uint64 // pawnAtt[c][sq]: squares attacked by a pawn of colour c on sq
	fileMask   [8]uint64
	isoMask    [8]uint64     // files adjacent to f
	passMask   [2][64]uint64 // squares in front of a pawn on sq (own colour) on adjacent+same files
	shieldMask [2][64]uint64 // two ranks in front of a king on sq, adjacent+same files
	evenMask   uint64        // squares where (file+rank) is even
)

func sqBit(sq int) uint64 { return uint64(1) << uint(sq) }
func lsb(b uint64) int    { return bits.TrailingZeros64(b) }
func popcnt(b uint64) int { return bits.OnesCount64(b) }

func init() {
	knightOffs := [8][2]int{{1, 2}, {2, 1}, {2, -1}, {1, -2}, {-1, -2}, {-2, -1}, {-2, 1}, {-1, 2}}
	for sq := 0; sq < 64; sq++ {
		f, r := sq&7, sq>>3
		fileMask[f] |= sqBit(sq)
		if (f+r)&1 == 0 {
			evenMask |= sqBit(sq)
		}
		for d := 0; d < 8; d++ {
			nf, nr := f+dirStep[d][0], r+dirStep[d][1]
			var m uint64
			for nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
				m |= sqBit(nr*8 + nf)
				nf += dirStep[d][0]
				nr += dirStep[d][1]
			}
			rays[d][sq] = m
		}
		for _, o := range knightOffs {
			nf, nr := f+o[0], r+o[1]
			if nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
				knightAtt[sq] |= sqBit(nr*8 + nf)
			}
		}
		for df := -1; df <= 1; df++ {
			for dr := -1; dr <= 1; dr++ {
				nf, nr := f+df, r+dr
				if (df != 0 || dr != 0) && nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
					kingAtt[sq] |= sqBit(nr*8 + nf)
				}
			}
		}
		for _, df := range []int{-1, 1} {
			nf := f + df
			if nf < 0 || nf > 7 {
				continue
			}
			if r+1 < 8 {
				pawnAtt[White][sq] |= sqBit((r+1)*8 + nf)
			}
			if r-1 >= 0 {
				pawnAtt[Black][sq] |= sqBit((r-1)*8 + nf)
			}
		}
		for _, df := range []int{-1, 0, 1} {
			nf := f + df
			if nf < 0 || nf > 7 {
				continue
			}
			for rr := r + 1; rr < 8; rr++ {
				passMask[White][sq] |= sqBit(rr*8 + nf)
			}
			for rr := r - 1; rr >= 0; rr-- {
				passMask[Black][sq] |= sqBit(rr*8 + nf)
			}
			for _, dr := range []int{1, 2} {
				if r+dr < 8 {
					shieldMask[White][sq] |= sqBit((r+dr)*8 + nf)
				}
				if r-dr >= 0 {
					shieldMask[Black][sq] |= sqBit((r-dr)*8 + nf)
				}
			}
		}
	}
	for f := 0; f < 8; f++ {
		if f > 0 {
			isoMask[f] |= fileMask[f-1]
		}
		if f < 7 {
			isoMask[f] |= fileMask[f+1]
		}
	}
}

// rayAttack returns the squares reached from sq in direction d, stopping at
// (and including) the first blocker in occ. Uses the precomputed full rays:
// the squares beyond the nearest blocker are removed with an XOR.
func rayAttack(d, sq int, occ uint64) uint64 {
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
	return rayAttack(dirN, sq, occ) | rayAttack(dirS, sq, occ) |
		rayAttack(dirE, sq, occ) | rayAttack(dirW, sq, occ)
}

func bishopAttacks(sq int, occ uint64) uint64 {
	return rayAttack(dirNE, sq, occ) | rayAttack(dirNW, sq, occ) |
		rayAttack(dirSE, sq, occ) | rayAttack(dirSW, sq, occ)
}
