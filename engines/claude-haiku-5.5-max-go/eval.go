package main

// Static evaluation in centipawns from the side to move's point of view.
// Material and piece-square tables are tapered between middlegame and
// endgame values; the extra terms (structure, mobility, king safety) are
// computed on demand.

var (
	matMG = [6]int32{82, 337, 365, 477, 1025, 0}
	matEG = [6]int32{94, 281, 297, 512, 936, 0}

	pieceMG [2][6][64]int32 // material + piece-square, indexed [color][type][sq]
	pieceEG [2][6][64]int32
)

// Piece-square tables written with rank 8 first (index 0 = a8), the usual layout.
var pstPawn = [64]int32{
	0, 0, 0, 0, 0, 0, 0, 0,
	50, 50, 50, 50, 50, 50, 50, 50,
	10, 10, 20, 30, 30, 20, 10, 10,
	5, 5, 10, 25, 25, 10, 5, 5,
	0, 0, 0, 20, 20, 0, 0, 0,
	5, -5, -10, 0, 0, -10, -5, 5,
	5, 10, 10, -20, -20, 10, 10, 5,
	0, 0, 0, 0, 0, 0, 0, 0,
}

var pstKnight = [64]int32{
	-50, -40, -30, -30, -30, -30, -40, -50,
	-40, -20, 0, 0, 0, 0, -20, -40,
	-30, 0, 10, 15, 15, 10, 0, -30,
	-30, 5, 15, 20, 20, 15, 5, -30,
	-30, 0, 15, 20, 20, 15, 0, -30,
	-30, 5, 10, 15, 15, 10, 5, -30,
	-40, -20, 0, 5, 5, 0, -20, -40,
	-50, -40, -30, -30, -30, -30, -40, -50,
}

var pstBishop = [64]int32{
	-20, -10, -10, -10, -10, -10, -10, -20,
	-10, 0, 0, 0, 0, 0, 0, -10,
	-10, 0, 5, 10, 10, 5, 0, -10,
	-10, 5, 5, 10, 10, 5, 5, -10,
	-10, 0, 10, 10, 10, 10, 0, -10,
	-10, 10, 10, 10, 10, 10, 10, -10,
	-10, 5, 0, 0, 0, 0, 5, -10,
	-20, -10, -10, -10, -10, -10, -10, -20,
}

var pstRook = [64]int32{
	0, 0, 0, 0, 0, 0, 0, 0,
	5, 10, 10, 10, 10, 10, 10, 5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	0, 0, 0, 5, 5, 0, 0, 0,
}

var pstQueen = [64]int32{
	-20, -10, -10, -5, -5, -10, -10, -20,
	-10, 0, 0, 0, 0, 0, 0, -10,
	-10, 0, 5, 5, 5, 5, 0, -10,
	-5, 0, 5, 5, 5, 5, 0, -5,
	0, 0, 5, 5, 5, 5, 0, -5,
	-10, 5, 5, 5, 5, 5, 0, -10,
	-10, 0, 5, 0, 0, 0, 0, -10,
	-20, -10, -10, -5, -5, -10, -10, -20,
}

var pstKingMG = [64]int32{
	-30, -40, -40, -50, -50, -40, -40, -30,
	-30, -40, -40, -50, -50, -40, -40, -30,
	-30, -40, -40, -50, -50, -40, -40, -30,
	-30, -40, -40, -50, -50, -40, -40, -30,
	-20, -30, -30, -40, -40, -30, -30, -20,
	-10, -20, -20, -20, -20, -20, -20, -10,
	20, 20, 0, 0, 0, 0, 20, 20,
	20, 30, 10, 0, 0, 10, 30, 20,
}

var pstKingEG = [64]int32{
	-50, -40, -30, -20, -20, -30, -40, -50,
	-30, -20, -10, 0, 0, -10, -20, -30,
	-30, -10, 20, 30, 30, 20, -10, -30,
	-30, -10, 30, 40, 40, 30, -10, -30,
	-30, -10, 30, 40, 40, 30, -10, -30,
	-30, -10, 20, 30, 30, 20, -10, -30,
	-30, -30, 0, 0, 0, 0, -30, -30,
	-50, -30, -30, -30, -30, -30, -30, -50,
}

var (
	pstMG = [6][64]int32{pstPawn, pstKnight, pstBishop, pstRook, pstQueen, pstKingMG}
	pstEG = [6][64]int32{pstPawn, pstKnight, pstBishop, pstRook, pstQueen, pstKingEG}

	passedMG = [8]int{0, 5, 10, 15, 25, 40, 70, 0}
	passedEG = [8]int{0, 10, 15, 25, 45, 75, 130, 0}
)

const tempoBonus = 10

func init() {
	for c := 0; c < 2; c++ {
		for t := 0; t < 6; t++ {
			for sq := 0; sq < 64; sq++ {
				// Tables are rank-8-first, so a white piece maps via sq^56 and
				// a black piece uses its own square (mirror image).
				idx := sq
				if c == White {
					idx = sq ^ 56
				}
				pieceMG[c][t][sq] = matMG[t] + pstMG[t][idx]
				pieceEG[c][t][sq] = matEG[t] + pstEG[t][idx]
			}
		}
	}
}

// evaluate returns the score for the side to move.
func (p *Position) evaluate() int {
	mg := int(p.mg[White]) - int(p.mg[Black])
	eg := int(p.eg[White]) - int(p.eg[Black])
	emg, eeg := p.extraTerms()
	mg += emg
	eg += eeg
	ph := int(p.phase)
	if ph > 24 {
		ph = 24
	}
	score := (mg*ph + eg*(24-ph)) / 24
	if p.stm == Black {
		score = -score
	}
	return score + tempoBonus
}

// extraTerms scores pawn structure, mobility, outposts, rooks, and king safety
// (white minus black).
func (p *Position) extraTerms() (int, int) {
	var zone, pawnAttacks [2]uint64
	var attackers, units [2]int
	var kings [2]int
	for c := 0; c < 2; c++ {
		kings[c] = p.kingSq(c)
		zone[c] = kingAtt[kings[c]] | sqBit(kings[c])
		pawnAttacks[c] = pawnAttacksBB(p.bb[c][ptPawn], c)
	}
	occ := p.occ[White] | p.occ[Black]
	mgTotal, egTotal := 0, 0

	for c := 0; c < 2; c++ {
		e := c ^ 1
		own := p.occ[c]
		enemyPawnAtt := pawnAttacks[e]
		ownPawns := p.bb[c][ptPawn]
		enemyPawns := p.bb[e][ptPawn]
		mg, eg := 0, 0

		for pb := ownPawns; pb != 0; pb &= pb - 1 {
			sq := lsb(pb)
			if adjFiles[sq&7]&ownPawns == 0 {
				mg -= 10
				eg -= 15
			}
			if enemyPawns&passedMask[c][sq] == 0 {
				rel := rankRel(c, sq)
				mg += passedMG[rel]
				eg += passedEG[rel]
			}
		}
		for f := 0; f < 8; f++ {
			if n := popcount(ownPawns & fileMask[f]); n > 1 {
				mg -= 8 * (n - 1)
				eg -= 16 * (n - 1)
			}
		}
		if popcount(p.bb[c][ptBishop]) >= 2 {
			mg += 30
			eg += 45
		}

		for nb := p.bb[c][ptKnight]; nb != 0; nb &= nb - 1 {
			sq := lsb(nb)
			att := knightAtt[sq]
			mob := popcount(att &^ own &^ enemyPawnAtt)
			mg += (mob - 4) * 4
			eg += (mob - 4) * 4
			if att&zone[e] != 0 {
				attackers[e]++
				units[e] += 2
			}
			rel := rankRel(c, sq)
			if rel >= 3 && rel <= 5 && pawnAttacks[c]&sqBit(sq) != 0 && enemyPawnAtt&sqBit(sq) == 0 {
				mg += 15
				eg += 10
			}
		}
		for bb := p.bb[c][ptBishop]; bb != 0; bb &= bb - 1 {
			sq := lsb(bb)
			att := bishopAttacks(sq, occ)
			mob := popcount(att &^ own &^ enemyPawnAtt)
			mg += (mob - 7) * 4
			eg += (mob - 7) * 5
			if att&zone[e] != 0 {
				attackers[e]++
				units[e] += 2
			}
		}
		for rb := p.bb[c][ptRook]; rb != 0; rb &= rb - 1 {
			sq := lsb(rb)
			att := rookAttacks(sq, occ)
			mob := popcount(att &^ own &^ enemyPawnAtt)
			mg += (mob - 6) * 2
			eg += (mob - 6) * 4
			if att&zone[e] != 0 {
				attackers[e]++
				units[e] += 3
			}
			f := sq & 7
			if ownPawns&fileMask[f] == 0 {
				mg += 12
				eg += 6
				if enemyPawns&fileMask[f] == 0 {
					mg += 10
					eg += 8
				}
			}
			if rankRel(c, sq) == 6 {
				mg += 10
				eg += 20
			}
		}
		for qb := p.bb[c][ptQueen]; qb != 0; qb &= qb - 1 {
			sq := lsb(qb)
			att := bishopAttacks(sq, occ) | rookAttacks(sq, occ)
			mob := popcount(att &^ own &^ enemyPawnAtt)
			mg += (mob - 13) * 1
			eg += (mob - 13) * 2
			if att&zone[e] != 0 {
				attackers[e]++
				units[e] += 5
			}
		}

		shield := popcount(ownPawns & shieldMask[c][kings[c]])
		if shield > 3 {
			shield = 3
		}
		mg += shield*10 - (3-shield)*8

		if c == White {
			mgTotal += mg
			egTotal += eg
		} else {
			mgTotal -= mg
			egTotal -= eg
		}
	}

	// A king attacked by two or more pieces loses middlegame score, quadratically in attack units.
	for c := 0; c < 2; c++ {
		if attackers[c] >= 2 {
			pen := units[c] * units[c]
			if pen > 400 {
				pen = 400
			}
			if c == White {
				mgTotal -= pen
			} else {
				mgTotal += pen
			}
		}
	}
	// Mop-up: when one side has only a bare king, drive that king to the edge
	// and bring our king close, so won endgames convert instead of drifting.
	for c := 0; c < 2; c++ {
		e := c ^ 1
		if p.occ[e] != p.bb[e][ptKing] || p.occ[c] == p.bb[c][ptKing] {
			continue
		}
		ek, ok := kings[e], kings[c]
		centre := max(abs(2*(ek&7)-7), abs(2*(ek>>3)-7)) // 1 at the centre, 7 on the edge
		dist := max(abs((ek&7)-(ok&7)), abs((ek>>3)-(ok>>3)))
		bonus := 10*centre + 4*(14-2*dist)
		if c == White {
			egTotal += bonus
		} else {
			egTotal -= bonus
		}
	}
	return mgTotal, egTotal
}

func abs(x int) int {
	if x < 0 {
		return -x
	}
	return x
}
