package main

// Piece values in centipawns.
var pieceVal = map[Piece]int{WP: 100, WN: 320, WB: 330, WR: 500, WQ: 900, WK: 0}

// PSTs indexed 0=a8 .. 63=h1, written from White's perspective (rank 8 first).
var (
	pstPawnMG = [64]int{
		0, 0, 0, 0, 0, 0, 0, 0,
		50, 50, 50, 50, 50, 50, 50, 50,
		10, 10, 20, 30, 30, 20, 10, 10,
		5, 5, 10, 25, 25, 10, 5, 5,
		0, 0, 0, 20, 20, 0, 0, 0,
		5, -5, -10, 0, 0, -10, -5, 5,
		5, 10, 10, -20, -20, 10, 10, 5,
		0, 0, 0, 0, 0, 0, 0, 0,
	}
	pstPawnEG = [64]int{
		0, 0, 0, 0, 0, 0, 0, 0,
		50, 50, 50, 50, 50, 50, 50, 50,
		10, 10, 20, 30, 30, 20, 10, 10,
		5, 5, 10, 25, 25, 10, 5, 5,
		0, 0, 20, 30, 30, 20, 0, 0,
		5, -5, -10, 0, 0, -10, -5, 5,
		5, 10, 10, -20, -20, 10, 10, 5,
		0, 0, 0, 0, 0, 0, 0, 0,
	}
	pstKnight = [64]int{
		-50, -40, -30, -30, -30, -30, -40, -50,
		-40, -20, 0, 0, 0, 0, -20, -40,
		-30, 0, 10, 15, 15, 10, 0, -30,
		-30, 5, 15, 20, 20, 15, 5, -30,
		-30, 0, 15, 20, 20, 15, 0, -30,
		-30, 5, 10, 15, 15, 10, 5, -30,
		-40, -20, 0, 5, 5, 0, -20, -40,
		-50, -40, -30, -30, -30, -30, -40, -50,
	}
	pstBishop = [64]int{
		-20, -10, -10, -10, -10, -10, -10, -20,
		-10, 0, 0, 0, 0, 0, 0, -10,
		-10, 0, 5, 10, 10, 5, 0, -10,
		-10, 5, 5, 10, 10, 5, 5, -10,
		-10, 0, 10, 10, 10, 10, 0, -10,
		-10, 10, 10, 10, 10, 10, 10, -10,
		-10, 5, 0, 0, 0, 0, 5, -10,
		-20, -10, -10, -10, -10, -10, -10, -20,
	}
	pstRook = [64]int{
		0, 0, 0, 0, 0, 0, 0, 0,
		5, 10, 10, 10, 10, 10, 10, 5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		-5, 0, 0, 0, 0, 0, 0, -5,
		0, 0, 0, 5, 5, 0, 0, 0,
	}
	pstQueen = [64]int{
		-20, -10, -10, -5, -5, -10, -10, -20,
		-10, 0, 0, 0, 0, 0, 0, -10,
		-10, 0, 5, 5, 5, 5, 0, -10,
		-5, 0, 5, 5, 5, 5, 0, -5,
		0, 0, 5, 5, 5, 5, 0, -5,
		-10, 5, 5, 5, 5, 5, 0, -10,
		-10, 0, 5, 0, 0, 0, 0, -10,
		-20, -10, -10, -5, -5, -10, -10, -20,
	}
	pstKingMG = [64]int{
		-30, -40, -40, -50, -50, -40, -40, -30,
		-30, -40, -40, -50, -50, -40, -40, -30,
		-30, -40, -40, -50, -50, -40, -40, -30,
		-30, -40, -40, -50, -50, -40, -40, -30,
		-20, -30, -30, -40, -40, -30, -30, -20,
		-10, -20, -20, -20, -20, -20, -20, -10,
		20, 20, 0, 0, 0, 0, 20, 20,
		20, 30, 10, 0, 0, 10, 30, 20,
	}
	pstKingEG = [64]int{
		-50, -40, -30, -20, -20, -30, -40, -50,
		-30, -20, -10, 0, 0, -10, -20, -30,
		-30, -10, 20, 30, 30, 20, -10, -30,
		-30, -10, 30, 40, 40, 30, -10, -30,
		-30, -10, 30, 40, 40, 30, -10, -30,
		-30, -10, 20, 30, 30, 20, -10, -30,
		-30, -30, 0, 0, 0, 0, -30, -30,
		-50, -30, -30, -30, -30, -30, -30, -50,
	}
)

func mirror(sq int) int { return sq ^ 56 }

func insufficientMaterial(b *Board) bool {
	var minors []int
	for _, p := range b.Sq {
		switch p.kind() {
		case WN, WB:
			minors = append(minors, int(p))
		case WP, WR, WQ:
			return false
		}
	}
	if len(minors) <= 1 {
		return true
	}
	if len(minors) == 2 {
		// K+B vs K+B with both bishops on the same colour
		var colours map[int]bool
		colours = map[int]bool{}
		for i, p := range b.Sq {
			if p.kind() == WB || p.kind() == BB {
				if colours[(i/8+i%8)%2] {
					return true // both same colour (two bishops, one colour)
				}
				colours[(i/8+i%8)%2] = true
			}
		}
	}
	return false
}

func nonPawnMaterial(b *Board, white bool) int {
	s := 0
	for _, p := range b.Sq {
		if p != Empty && p.white() == white && p.kind() != WP {
			s += pieceVal[p.kind()]
		}
	}
	return s
}

func mobilityCount(b *Board, sq int, p Piece) int {
	r, f := rankOf(sq), fileOf(sq)
	var dirs [][2]int
	switch p.kind() {
	case WN:
		n := 0
		for _, d := range knightOff {
			nr, nf := r+d[0], f+d[1]
			if nr >= 0 && nr < 8 && nf >= 0 && nf < 8 {
				if tp := b.Sq[nr*8+nf]; tp == Empty || tp.white() != p.white() {
					n++
				}
			}
		}
		return n
	case WB, WR, WQ:
		if p.kind() == WB {
			dirs = diagDir
		} else if p.kind() == WR {
			dirs = orthDir
		} else {
			dirs = append(append([][2]int{}, diagDir...), orthDir...)
		}
		n := 0
		for _, d := range dirs {
			nr, nf := r+d[0], f+d[1]
			for nr >= 0 && nr < 8 && nf >= 0 && nf < 8 {
				if tp := b.Sq[nr*8+nf]; tp == Empty {
					n++
				} else {
					if tp.white() != p.white() {
						n++
					}
					break
				}
				nr += d[0]
				nf += d[1]
			}
		}
		return n
	}
	return 0
}

// Precomputed tables for evaluate: PSTs indexed by kind (1..6), and pawn
// masks per square/colour for passed-pawn and structure tests.
var (
	pstMG      [7][64]int
	pstEG      [7][64]int
	coneMask   [64][2]uint64 // squares an enemy pawn must not occupy
	aheadMask  [64][2]uint64 // adjacent files, ranks ahead
	behindMask [64][2]uint64 // adjacent files, one rank behind
)

func init() {
	pstMG[1], pstEG[1] = pstPawnMG, pstPawnEG
	pstMG[2], pstEG[2] = pstKnight, pstKnight
	pstMG[3], pstEG[3] = pstBishop, pstBishop
	pstMG[4], pstEG[4] = pstRook, pstRook
	pstMG[5], pstEG[5] = pstQueen, pstQueen
	pstMG[6], pstEG[6] = pstKingMG, pstKingEG
	for sq := 0; sq < 64; sq++ {
		r, f := rankOf(sq), fileOf(sq)
		for c := 0; c < 2; c++ {
			step := -1
			if c == 1 {
				step = 1
			}
			for nr := r + step; nr >= 0 && nr < 8; nr += step {
				for df := -1; df <= 1; df++ {
					if nf := f + df; nf >= 0 && nf < 8 {
						aheadMask[sq][c] |= 1 << uint(nr*8+nf)
						if df != 0 {
							coneMask[sq][c] |= 1 << uint(nr*8+nf)
						}
					}
				}
			}
			// cone includes the pawn's own file ahead too
			for nr := r + step; nr >= 0 && nr < 8; nr += step {
				coneMask[sq][c] |= 1 << uint(nr*8+f)
			}
			if br := r - step; br >= 0 && br < 8 {
				for _, df := range []int{-1, 1} {
					if nf := f + df; nf >= 0 && nf < 8 {
						behindMask[sq][c] |= 1 << uint(br*8+nf)
					}
				}
			}
		}
	}
}

func evaluate(b *Board) int {
	if insufficientMaterial(b) {
		return 0
	}
	// cheap phase pre-pass so the main loop can taper directly
	phase := 0
	for _, p := range b.Sq {
		switch p.kind() {
		case WN, WB:
			phase++
		case WR:
			phase += 2
		case WQ:
			phase += 4
		}
	}
	if phase > 24 {
		phase = 24
	}
	ph := phase * 16 / 24
	var score int // white perspective
	var whiteBishops, blackBishops int
	var whitePawns, blackPawns [8]int
	var whitePawnSq, blackPawnSq []int
	var pawnMask [2]uint64 // 0=white, 1=black
	kingSqW, kingSqB := -1, -1
	for i, p := range b.Sq {
		if p == Empty {
			continue
		}
		k := p.kind()
		mg, eg := pstMG[k][i], pstEG[k][i]
		if !p.white() {
			mg, eg = pstMG[k][mirror(i)], pstEG[k][mirror(i)]
		}
		if p.white() {
			score += pieceVal[k] + (mg*ph+eg*(16-ph))/16
			if k == WB {
				whiteBishops++
			}
			if k == WP {
				whitePawns[fileOf(i)]++
				whitePawnSq = append(whitePawnSq, i)
				pawnMask[0] |= 1 << uint(i)
			}
			if k == WK {
				kingSqW = i
			}
		} else {
			score -= pieceVal[k] + (mg*ph+eg*(16-ph))/16
			if k == WB {
				blackBishops++
			}
			if k == WP {
				blackPawns[fileOf(i)]++
				blackPawnSq = append(blackPawnSq, i)
				pawnMask[1] |= 1 << uint(i)
			}
			if k == WK {
				kingSqB = i
			}
		}
	}
	if whiteBishops >= 2 {
		score += 30
	}
	if blackBishops >= 2 {
		score -= 30
	}
	// pawn structure
	for f := 0; f < 8; f++ {
		if whitePawns[f] > 1 {
			score -= 14 * (whitePawns[f] - 1)
		}
		if blackPawns[f] > 1 {
			score += 14 * (blackPawns[f] - 1)
		}
	}
	isolated := func(pawns [8]int) int {
		n := 0
		for f := 0; f < 8; f++ {
			if pawns[f] > 0 && (f == 0 || pawns[f-1] == 0) && (f == 7 || pawns[f+1] == 0) {
				n++
			}
		}
		return n
	}
	score -= 10 * isolated(whitePawns)
	score += 10 * isolated(blackPawns)
	passedBonus := func(sqs []int, white bool) (int, []int) {
		enemy := pawnMask[1]
		c := 0
		if !white {
			enemy = pawnMask[0]
			c = 1
		}
		total := 0
		var passed []int
		for _, sq := range sqs {
			if enemy&coneMask[sq][c] != 0 {
				continue
			}
			passed = append(passed, sq)
			adv := rankOf(sq)
			if white {
				adv = 7 - rankOf(sq)
			}
			switch {
			case adv >= 6:
				total += 60
			case adv == 5:
				total += 38
			case adv == 4:
				total += 24
			case adv == 3:
				total += 12
			case adv == 2:
				total += 5
			}
		}
		return total, passed
	}
	wPassedScore, wPassed := passedBonus(whitePawnSq, true)
	bPassedScore, bPassed := passedBonus(blackPawnSq, false)
	score += wPassedScore - bPassedScore
	// connected and backward pawns, via pawn bitboards
	structure := func(sqs []int, white bool) int {
		own, enemy := pawnMask[0], pawnMask[1]
		c := 0
		if !white {
			own, enemy = pawnMask[1], pawnMask[0]
			c = 1
		}
		total := 0
		for _, sq := range sqs {
			if own&behindMask[sq][c] != 0 {
				total += 8 // connected
			}
			if own&aheadMask[sq][c] == 0 && enemy&aheadMask[sq][c] != 0 {
				total -= 10 // backward pawn
			}
		}
		return total
	}
	score += structure(whitePawnSq, true) - structure(blackPawnSq, false)
	// mobility (pseudo-mobility for knights and bishops only)
	for i, p := range b.Sq {
		if p == Empty || (p.kind() != WN && p.kind() != WB) {
			continue
		}
		m := mobilityCount(b, i, p)
		if p.white() {
			score += 3 * m
		} else {
			score -= 3 * m
		}
	}
	// rook open / semi-open files
	for f := 0; f < 8; f++ {
		whitePawnOnFile, blackPawnOnFile := false, false
		for r := 0; r < 8; r++ {
			if b.Sq[r*8+f] == WP {
				whitePawnOnFile = true
			}
			if b.Sq[r*8+f] == BP {
				blackPawnOnFile = true
			}
		}
		for r := 0; r < 8; r++ {
			switch b.Sq[r*8+f] {
			case WR:
				if !whitePawnOnFile {
					score += 12
				} else if !blackPawnOnFile {
					score += 6
				}
			case BR:
				if !blackPawnOnFile {
					score -= 12
				} else if !whitePawnOnFile {
					score -= 6
				}
			}
		}
	}
	// rooks on the 7th rank and behind own passed pawns
	for i, p := range b.Sq {
		switch p {
		case WR:
			if rankOf(i) == 6 {
				score += 20
			}
			for _, sq := range wPassed {
				if fileOf(sq) == fileOf(i) && rankOf(sq) < rankOf(i) {
					score += 10
					break
				}
			}
		case BR:
			if rankOf(i) == 1 {
				score -= 20
			}
			for _, sq := range bPassed {
				if fileOf(sq) == fileOf(i) && rankOf(sq) > rankOf(i) {
					score -= 10
					break
				}
			}
		}
	}
	// knight outposts: advanced knight shielded by an own pawn, not
	// attacked by enemy pawns
	for i, p := range b.Sq {
		if p.kind() != WN {
			continue
		}
		white := p.white()
		adv := rankOf(i)
		if white {
			adv = 7 - rankOf(i)
		}
		if adv < 4 {
			continue
		}
		c := 0
		if !white {
			c = 1
		}
		own := pawnMask[0]
		if !white {
			own = pawnMask[1]
		}
		if own&behindMask[i][c] != 0 {
			// enemy pawn one rank behind (enemy advance direction)
			br := rankOf(i) + 1
			if !white {
				br = rankOf(i) - 1
			}
			attacked := false
			if br >= 0 && br < 8 {
				for _, df := range []int{-1, 1} {
					if nf := fileOf(i) + df; nf >= 0 && nf < 8 {
						if white && b.Sq[br*8+nf] == BP || !white && b.Sq[br*8+nf] == WP {
							attacked = true
						}
					}
				}
			}
			if !attacked {
				if white {
					score += 15
				} else {
					score -= 15
				}
			}
		}
	}
	// middlegame king pawn shield (king still on its home rank)
	if ph > 6 {
		shield := func(kSq int, white bool) int {
			if kSq < 0 {
				return 0
			}
			home := 7
			if !white {
				home = 0
			}
			if rankOf(kSq) != home {
				return 0
			}
			front := home - 1
			if !white {
				front = home + 1
			}
			n := 0
			for df := -1; df <= 1; df++ {
				nf := fileOf(kSq) + df
				if nf >= 0 && nf < 8 {
					if white && b.Sq[front*8+nf] == WP {
						n++
					}
					if !white && b.Sq[front*8+nf] == BP {
						n++
					}
				}
			}
			return n
		}
		score += 6 * shield(kingSqW, true)
		score -= 6 * shield(kingSqB, false)
	}
	if b.White {
		return score + 5 // tempo
	}
	return -score - 5
}
