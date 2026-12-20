package main

// Static evaluation in centipawns, tapered between middlegame and endgame
// using a phase derived from the remaining non-pawn material.

var matMG = [6]int{100, 320, 330, 500, 900, 0}
var matEG = [6]int{120, 320, 330, 520, 950, 0}
var phaseW = [6]int{0, 1, 1, 2, 4, 0}

var passedMG = [8]int{0, 5, 10, 20, 35, 60, 100, 0}
var passedEG = [8]int{0, 10, 18, 32, 55, 90, 150, 0}

// Mobility: (reachable squares - base) * weight, per piece type.
var mobBase = [6]int{0, 4, 7, 7, 14, 0}
var mobMG = [6]int{0, 4, 5, 2, 1, 0}
var mobEG = [6]int{0, 4, 5, 4, 2, 0}

const tempoBonus = 12

// Piece-square tables, written in display order (row 0 = rank 8, index 0 =
// a8). White uses sq^56 to look up, black uses sq (mirrored).
var pstMG = [6][64]int{
	{ // pawn
		0, 0, 0, 0, 0, 0, 0, 0,
		50, 50, 50, 50, 50, 50, 50, 50,
		10, 10, 20, 30, 30, 20, 10, 10,
		5, 5, 10, 25, 25, 10, 5, 5,
		0, 0, 0, 20, 20, 0, 0, 0,
		5, -5, -10, 0, 0, -10, -5, 5,
		5, 10, 10, -20, -20, 10, 10, 5,
		0, 0, 0, 0, 0, 0, 0, 0,
	},
	{ // knight
		-50, -40, -30, -30, -30, -30, -40, -50,
		-40, -20, 0, 0, 0, 0, -20, -40,
		-30, 0, 10, 15, 15, 10, 0, -30,
		-30, 5, 15, 20, 20, 15, 5, -30,
		-30, 0, 15, 20, 20, 15, 0, -30,
		-30, 5, 10, 15, 15, 10, 5, -30,
		-40, -20, 0, 5, 5, 0, -20, -40,
		-50, -40, -30, -30, -30, -30, -40, -50,
	},
	{ // bishop
		-20, -10, -10, -10, -10, -10, -10, -20,
		-10, 0, 0, 0, 0, 0, 0, -10,
		-10, 0, 5, 10, 10, 5, 0, -10,
		-10, 5, 5, 10, 10, 5, 5, -10,
		-10, 0, 10, 10, 10, 10, 0, -10,
		-10, 10, 10, 10, 10, 10, 10, -10,
		-10, 5, 0, 0, 0, 0, 5, -10,
		-20, -10, -10, -10, -10, -10, -10, -20,
	},
	{ // rook
		0, 0, 0, 0, 0, 0, 0, 0,
		5, 10, 10, 10, 10, 10, 10, 5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		0, 0, 0, 5, 5, 0, 0, 0,
	},
	{ // queen
		-20, -10, -10, -5, -5, -10, -10, -20,
		-10, 0, 0, 0, 0, 0, 0, -10,
		-10, 0, 5, 5, 5, 5, 0, -10,
		-5, 0, 5, 5, 5, 5, 0, -5,
		0, 0, 5, 5, 5, 5, 0, -5,
		-10, 5, 5, 5, 5, 5, 0, -10,
		-10, 0, 5, 0, 0, 0, 0, -10,
		-20, -10, -10, -5, -5, -10, -10, -20,
	},
	{ // king (middlegame: stay castled, behind pawns)
		-30, -40, -40, -50, -50, -40, -40, -30,
		-30, -40, -40, -50, -50, -40, -40, -30,
		-30, -40, -40, -50, -50, -40, -40, -30,
		-30, -40, -40, -50, -50, -40, -40, -30,
		-20, -30, -30, -40, -40, -30, -30, -20,
		-10, -20, -20, -20, -20, -20, -20, -10,
		20, 20, 0, 0, 0, 0, 20, 20,
		20, 30, 10, 0, 0, 10, 30, 20,
	},
}

var pstEG = [6][64]int{
	{ // pawn
		0, 0, 0, 0, 0, 0, 0, 0,
		80, 80, 80, 80, 80, 80, 80, 80,
		50, 50, 50, 50, 50, 50, 50, 50,
		30, 30, 30, 30, 30, 30, 30, 30,
		20, 20, 20, 20, 20, 20, 20, 20,
		10, 10, 10, 10, 10, 10, 10, 10,
		10, 10, 10, 10, 10, 10, 10, 10,
		0, 0, 0, 0, 0, 0, 0, 0,
	},
	{ // knight
		-50, -40, -30, -30, -30, -30, -40, -50,
		-40, -20, 0, 5, 5, 0, -20, -40,
		-30, 5, 10, 15, 15, 10, 5, -30,
		-30, 5, 15, 20, 20, 15, 5, -30,
		-30, 5, 15, 20, 20, 15, 5, -30,
		-30, 5, 10, 15, 15, 10, 5, -30,
		-40, -20, 0, 5, 5, 0, -20, -40,
		-50, -40, -30, -30, -30, -30, -40, -50,
	},
	{ // bishop
		-20, -10, -10, -10, -10, -10, -10, -20,
		-10, 0, 0, 0, 0, 0, 0, -10,
		-10, 0, 5, 10, 10, 5, 0, -10,
		-10, 5, 5, 10, 10, 5, 5, -10,
		-10, 0, 10, 10, 10, 10, 0, -10,
		-10, 10, 10, 10, 10, 10, 10, -10,
		-10, 5, 0, 0, 0, 0, 5, -10,
		-20, -10, -10, -10, -10, -10, -10, -20,
	},
	{ // rook
		0, 0, 0, 0, 0, 0, 0, 0,
		5, 10, 10, 10, 10, 10, 10, 5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		0, 0, 0, 5, 5, 0, 0, 0,
	},
	{ // queen
		-20, -10, -10, -5, -5, -10, -10, -20,
		-10, 0, 0, 0, 0, 0, 0, -10,
		-10, 0, 5, 5, 5, 5, 0, -10,
		-5, 0, 5, 5, 5, 5, 0, -5,
		0, 0, 5, 5, 5, 5, 0, -5,
		-10, 5, 5, 5, 5, 5, 0, -10,
		-10, 0, 5, 0, 0, 0, 0, -10,
		-20, -10, -10, -5, -5, -10, -10, -20,
	},
	{ // king (endgame: centralise)
		-50, -40, -30, -20, -20, -30, -40, -50,
		-30, -20, -10, 0, 0, -10, -20, -30,
		-30, -10, 20, 30, 30, 20, -10, -30,
		-30, -10, 30, 40, 40, 30, -10, -30,
		-30, -10, 30, 40, 40, 30, -10, -30,
		-30, -10, 20, 30, 30, 20, -10, -30,
		-30, -30, 0, 0, 0, 0, -30, -30,
		-50, -30, -30, -30, -30, -30, -30, -50,
	},
}

func pstIndex(c, sq int) int {
	if c == White {
		return sq ^ 56
	}
	return sq
}

func edgeDist(f int) int {
	if f < 4 {
		return 3 - f
	}
	return f - 4
}

// sideEval returns the middlegame and endgame scores for colour c, positive
// when c is better.
func sideEval(p *Position, c int) (int, int) {
	them := 1 - c
	own := p.occ[c]
	all := p.all
	pawns := p.bb[c*6+Pawn]
	enemyPawns := p.bb[them*6+Pawn]
	mg, eg := 0, 0

	for bb := pawns; bb != 0; bb &= bb - 1 {
		sq := lsb(bb)
		f := sq & 7
		idx := pstIndex(c, sq)
		mg += matMG[Pawn] + pstMG[Pawn][idx]
		eg += matEG[Pawn] + pstEG[Pawn][idx]
		rel := sq >> 3
		if c == Black {
			rel = 7 - rel
		}
		if (pawns&fileMask[f])&^sqBit(sq) != 0 {
			mg -= 10
			eg -= 16
		}
		if pawns&isoMask[f] == 0 {
			mg -= 10
			eg -= 14
		}
		if enemyPawns&passMask[c][sq] == 0 {
			mg += passedMG[rel]
			eg += passedEG[rel]
		}
	}

	for pt := Knight; pt <= Queen; pt++ {
		for bb := p.bb[c*6+pt]; bb != 0; bb &= bb - 1 {
			sq := lsb(bb)
			idx := pstIndex(c, sq)
			mg += matMG[pt] + pstMG[pt][idx]
			eg += matEG[pt] + pstEG[pt][idx]
			var att uint64
			switch pt {
			case Knight:
				att = knightAtt[sq]
			case Bishop:
				att = bishopAttacks(sq, all)
			case Rook:
				att = rookAttacks(sq, all)
			case Queen:
				att = bishopAttacks(sq, all) | rookAttacks(sq, all)
			}
			mob := popcnt(att &^ own)
			mg += (mob - mobBase[pt]) * mobMG[pt]
			eg += (mob - mobBase[pt]) * mobEG[pt]
			if pt == Rook {
				f := sq & 7
				if pawns&fileMask[f] == 0 {
					if enemyPawns&fileMask[f] == 0 {
						mg += 25
						eg += 12
					} else {
						mg += 12
						eg += 6
					}
				}
				rel := sq >> 3
				if c == Black {
					rel = 7 - rel
				}
				if rel == 6 {
					mg += 15
					eg += 25
				}
			}
		}
	}

	if popcnt(p.bb[c*6+Bishop]) >= 2 {
		mg += 30
		eg += 50
	}

	if ks := p.kingSquare(c); ks >= 0 {
		idx := pstIndex(c, ks)
		mg += pstMG[King][idx]
		eg += pstEG[King][idx]
		shield := popcnt(pawns & shieldMask[c][ks])
		if shield > 3 {
			shield = 3
		}
		mg += (shield - 3) * 12
		if pawns&fileMask[ks&7] == 0 {
			mg -= 20
		}
	}
	return mg, eg
}

// mopUp encourages driving a lone enemy king to the edge and bringing the
// winning king closer, so that won endings are converted. Returns a white-
// positive endgame score.
func mopUp(p *Position) int {
	wAlone := p.occ[White] == p.bb[King]
	bAlone := p.occ[Black] == p.bb[6+King]
	if wAlone == bAlone {
		return 0
	}
	var loser, winner int
	sign := 1
	if wAlone {
		loser = lsb(p.bb[King])
		winner = lsb(p.bb[6+King])
		sign = -1
	} else {
		loser = lsb(p.bb[6+King])
		winner = lsb(p.bb[King])
	}
	lf, lr := loser&7, loser>>3
	wf, wr := winner&7, winner>>3
	df, dr := lf-wf, lr-wr
	if df < 0 {
		df = -df
	}
	if dr < 0 {
		dr = -dr
	}
	kd := df
	if dr > kd {
		kd = dr
	}
	return sign * (15*(edgeDist(lf)+edgeDist(lr)) + 6*(7-kd))
}

// evaluate scores the position from the side to move's perspective.
func evaluate(p *Position) int {
	wmg, weg := sideEval(p, White)
	bmg, beg := sideEval(p, Black)
	mg := wmg - bmg
	eg := weg - beg + mopUp(p)

	phase := 0
	for pt := Knight; pt <= Queen; pt++ {
		phase += phaseW[pt] * (popcnt(p.bb[pt]) + popcnt(p.bb[6+pt]))
	}
	if phase > 24 {
		phase = 24
	}
	score := (mg*phase + eg*(24-phase)) / 24
	if p.stm == Black {
		score = -score
	}
	return score + tempoBonus
}
