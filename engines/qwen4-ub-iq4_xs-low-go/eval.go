package main

// Piece-square tables, index by sq (rank*16+file), white perspective;
// black mirrors vertically.

var pstPawnM = [128]int{
	0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
	50,50,50,50,50,50,50,50,0,0,0,0,0,0,0,0,
	10,10,20,30,30,20,10,10,0,0,0,0,0,0,0,0,
	5,5,10,27,27,10,5,5,0,0,0,0,0,0,0,0,
	0,0,0,25,25,0,0,0,0,0,0,0,0,0,0,0,
	5,-5,-10,0,0,-10,-5,5,0,0,0,0,0,0,0,0,
	5,10,10,-20,-20,10,10,5,0,0,0,0,0,0,0,0,
	0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
}
var pstPawnE = [128]int{
	0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
	80,80,80,80,80,80,80,80,0,0,0,0,0,0,0,0,
	50,50,50,50,50,50,50,50,0,0,0,0,0,0,0,0,
	30,30,30,30,30,30,30,30,0,0,0,0,0,0,0,0,
	15,15,15,15,15,15,15,15,0,0,0,0,0,0,0,0,
	5,5,5,5,5,5,5,5,0,0,0,0,0,0,0,0,
	5,5,5,5,5,5,5,5,0,0,0,0,0,0,0,0,
	0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
}
var pstKnight = [128]int{
	-50,-40,-30,-30,-30,-30,-40,-50,0,0,0,0,0,0,0,0,
	-40,-20,0,0,0,0,-20,-40,0,0,0,0,0,0,0,0,
	-30,0,10,15,15,10,0,-30,0,0,0,0,0,0,0,0,
	-30,5,15,20,20,15,5,-30,0,0,0,0,0,0,0,0,
	-30,0,15,20,20,15,0,-30,0,0,0,0,0,0,0,0,
	-30,5,10,15,15,10,5,-30,0,0,0,0,0,0,0,0,
	-40,-20,0,5,5,0,-20,-40,0,0,0,0,0,0,0,0,
	-50,-40,-30,-30,-30,-30,-40,-50,0,0,0,0,0,0,0,0,
}
var pstBishop = [128]int{
	-20,-10,-10,-10,-10,-10,-10,-20,0,0,0,0,0,0,0,0,
	-10,0,0,0,0,0,0,-10,0,0,0,0,0,0,0,0,
	-10,0,5,10,10,5,0,-10,0,0,0,0,0,0,0,0,
	-10,5,5,10,10,5,5,-10,0,0,0,0,0,0,0,0,
	-10,0,10,10,10,10,0,-10,0,0,0,0,0,0,0,0,
	-10,10,10,10,10,10,10,-10,0,0,0,0,0,0,0,0,
	-10,5,0,0,0,0,5,-10,0,0,0,0,0,0,0,0,
	-20,-10,-10,-10,-10,-10,-10,-20,0,0,0,0,0,0,0,0,
}
var pstRookM = [128]int{
	0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
	5,10,10,10,10,10,10,5,0,0,0,0,0,0,0,0,
	-5,0,0,0,0,0,0,-5,0,0,0,0,0,0,0,0,
	-5,0,0,0,0,0,0,-5,0,0,0,0,0,0,0,0,
	-5,0,0,0,0,0,0,-5,0,0,0,0,0,0,0,0,
	-5,0,0,0,0,0,0,-5,0,0,0,0,0,0,0,0,
	-5,0,0,0,0,0,0,-5,0,0,0,0,0,0,0,0,
	0,0,0,5,5,0,0,0,0,0,0,0,0,0,0,0,
}
var pstRookE = [128]int{
	0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
	15,15,15,15,15,15,15,15,0,0,0,0,0,0,0,0,
	5,5,5,5,5,5,5,5,0,0,0,0,0,0,0,0,
	5,5,5,5,5,5,5,5,0,0,0,0,0,0,0,0,
	5,5,5,5,5,5,5,5,0,0,0,0,0,0,0,0,
	5,5,5,5,5,5,5,5,0,0,0,0,0,0,0,0,
	0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
	0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
}
var pstQueen = [128]int{
	-20,-10,-10,-5,-5,-10,-10,-20,0,0,0,0,0,0,0,0,
	-10,0,0,0,0,0,0,-10,0,0,0,0,0,0,0,0,
	-10,0,5,5,5,5,0,-10,0,0,0,0,0,0,0,0,
	-5,0,5,5,5,5,0,-5,0,0,0,0,0,0,0,0,
	0,0,5,5,5,5,0,-5,0,0,0,0,0,0,0,0,
	-10,5,5,5,5,5,0,-10,0,0,0,0,0,0,0,0,
	-10,0,5,0,0,0,0,-10,0,0,0,0,0,0,0,0,
	-20,-10,-10,-5,-5,-10,-10,-20,0,0,0,0,0,0,0,0,
}
var pstKingM = [128]int{
	-30,-40,-40,-50,-50,-40,-40,-30,0,0,0,0,0,0,0,0,
	-30,-40,-40,-50,-50,-40,-40,-30,0,0,0,0,0,0,0,0,
	-30,-40,-40,-50,-50,-40,-40,-30,0,0,0,0,0,0,0,0,
	-30,-40,-40,-50,-50,-40,-40,-30,0,0,0,0,0,0,0,0,
	-20,-30,-30,-40,-40,-30,-30,-20,0,0,0,0,0,0,0,0,
	-10,-20,-20,-20,-20,-20,-20,-10,0,0,0,0,0,0,0,0,
	20,20,0,0,0,0,20,20,0,0,0,0,0,0,0,0,
	20,30,10,0,0,10,30,20,0,0,0,0,0,0,0,0,
}
var pstKingE = [128]int{
	-50,-40,-30,-20,-20,-30,-40,-50,0,0,0,0,0,0,0,0,
	-30,-20,-10,0,0,-10,-20,-30,0,0,0,0,0,0,0,0,
	-30,-10,20,30,30,20,-10,-30,0,0,0,0,0,0,0,0,
	-30,-10,30,40,40,30,-10,-30,0,0,0,0,0,0,0,0,
	-30,-10,30,40,40,30,-10,-30,0,0,0,0,0,0,0,0,
	-30,-10,20,30,30,20,-10,-30,0,0,0,0,0,0,0,0,
	-30,-30,0,0,0,0,-30,-30,0,0,0,0,0,0,0,0,
	-50,-30,-30,-30,-30,-30,-30,-50,0,0,0,0,0,0,0,0,
}

var matM = [7]int{0, 100, 320, 330, 500, 900, 0}
var matE = [7]int{0, 120, 325, 360, 540, 950, 0}

// Evaluate from white's perspective, centipawns.
func evaluate(p *Pos) int {
	var mgScore, egScore int
	var phase int
	pawnFiles := [2][8]int{}
	pawnRanks := [2][64]int{}
	bishops := [2]int{}
	heavies := [2]int{}
	for s := 0; s < 128; s++ {
		if !onBoard(s) { continue }
		pc := p.Sq[s]
		if pc == EMPTY { continue }
		tp := typeOf(pc)
		c := colorOf(pc)
		idx := s
		if c == Black { idx = (7-rankOf(s))*16 + fileOf(s) }
		mg := matM[tp]
		eg := matE[tp]
		switch tp {
		case PAWN:
			mg += pstPawnM[idx]
			eg += pstPawnE[idx]
			pawnFiles[c][fileOf(s)]++
			pawnRanks[c][fileOf(s)*8+rankOf(s)]++
		case KNIGHT:
			mg += pstKnight[idx]; eg += pstKnight[idx]
		case BISHOP:
			mg += pstBishop[idx]; eg += pstBishop[idx]
			bishops[c]++
		case ROOK:
			mg += pstRookM[idx]; eg += pstRookE[idx]
		case QUEEN:
			mg += pstQueen[idx]; eg += pstQueen[idx]
		case KING:
			mg += pstKingM[idx]; eg += pstKingE[idx]
		}
		if c == White {
			mgScore += mg; egScore += eg
		} else {
			mgScore -= mg; egScore -= eg
		}
		if tp != KING && tp != PAWN {
			phase += mg
			if tp == ROOK || tp == QUEEN { heavies[c]++ }
		}
	}
	// phase: max 24 (4R+2Q per side scaled); use simple heuristic
	ph := phase / 24
	if ph > 24 { ph = 24 }
	if ph < 0 { ph = 0 }

	score := (mgScore*ph + egScore*(24-ph)) / 24

	// bishop pair
	if bishops[White] >= 2 { score += 30 }
	if bishops[Black] >= 2 { score -= 30 }

	// pawn structure
	for c := White; c <= Black; c++ {
		sign := 1
		if c == Black { sign = -1 }
		for f := 0; f < 8; f++ {
			n := pawnFiles[c][f]
			if n == 0 { continue }
			if n >= 2 { score += sign * -12 * (n - 1) }
			// isolated
			left := 0; right := 0
			if f > 0 { left = pawnFiles[c][f-1] }
			if f < 7 { right = pawnFiles[c][f+1] }
			if left == 0 && right == 0 { score += sign * -14 }
			// passed
			passed := true
			opp := c.other()
			myRank := 0
			for rr := 0; rr < 8; rr++ {
				if pawnRanks[c][f*8+rr] > 0 { myRank = rr }
				if c == White && rr <= myRank { continue }
				if c == Black && rr >= myRank { continue }
				for _, df := range []int{-1, 0, 1} {
					nf := f + df
					if nf < 0 || nf > 7 { continue }
					if pawnRanks[opp][nf*8+rr] > 0 { passed = false }
				}
			}
			if passed {
				rank := 0
				for r := 0; r < 8; r++ { if pawnRanks[c][f*8+r] > 0 { rank = r } }
				bonus := []int{0, 5, 10, 20, 35, 60, 100, 0}[rank]
				score += sign * bonus
			}
		}
		// rooks on open/semi-open files
		for f := 0; f < 8; f++ {
			if pawnFiles[c][f] > 0 { continue }
			// find rooks of c on this file
			for s := 0; s < 128; s++ {
				if !onBoard(s) { continue }
				if fileOf(s) != f { continue }
				pc := p.Sq[s]
				if pc == EMPTY || colorOf(pc) != Side(c) || typeOf(pc) != ROOK { continue }
				opp := Side(c).other()
				if pawnFiles[opp][f] > 0 {
					score += sign * 10
				} else {
					score += sign * 20
				}
			}
		}
	}

	// king pawn shield (midgame only)
	for c := White; c <= Black; c++ {
		ks := int(p.Kings[c])
		if ks == -1 { continue }
		sign := 1
		if c == Black { sign = -1 }
		shield := 0
		kf := fileOf(ks)
		kr := rankOf(ks)
		dir := 1
		if c == Black { dir = -1 }
		for _, df := range []int{-1, 0, 1} {
			nf := kf + df
			if nf < 0 || nf > 7 { continue }
			for r := kr + dir; r >= 0 && r < 8 && r <= kr+2*dir && r >= kr-2*dir; r += dir {
				if pawnRanks[c][nf*8+r] > 0 { shield++ }
			}
		}
		score += sign * (shield - 3) * 8 * ph / 24
	}

	return score
}
