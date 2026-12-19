package main

// Tapered evaluation: incremental material + piece-square tables (kept up to
// date by makeMove/unmakeMove) plus mobility, pawn structure, rook terms,
// bishop pair, knight outposts and king safety.
//
// The DBG environment variable is a bit mask that disables evaluation
// components (for debugging symmetry): 1 pawns, 2 rooks, 4 king safety,
// 32 mobility/outposts.

var matMG = [7]int32{0, 100, 320, 330, 500, 1000, 0}
var matEG = [7]int32{0, 130, 300, 320, 540, 1000, 0}
var phaseW = [7]int32{0, 0, 1, 1, 2, 4, 0}

// Tables written visually from white's point of view, index 0 = a8.
var tblP = [64]int32{
	0, 0, 0, 0, 0, 0, 0, 0,
	50, 50, 50, 50, 50, 50, 50, 50,
	10, 10, 20, 30, 30, 20, 10, 10,
	5, 5, 10, 25, 25, 10, 5, 5,
	0, 0, 0, 20, 20, 0, 0, 0,
	5, -5, -10, 0, 0, -10, -5, 5,
	5, 10, 10, -20, -20, 10, 10, 5,
	0, 0, 0, 0, 0, 0, 0, 0,
}
var tblN = [64]int32{
	-50, -40, -30, -30, -30, -30, -40, -50,
	-40, -20, 0, 0, 0, 0, -20, -40,
	-30, 0, 10, 15, 15, 10, 0, -30,
	-30, 5, 15, 20, 20, 15, 5, -30,
	-30, 0, 15, 20, 20, 15, 0, -30,
	-30, 5, 10, 15, 15, 10, 5, -30,
	-40, -20, 0, 5, 5, 0, -20, -40,
	-50, -40, -30, -30, -30, -30, -40, -50,
}
var tblB = [64]int32{
	-20, -10, -10, -10, -10, -10, -10, -20,
	-10, 0, 0, 0, 0, 0, 0, -10,
	-10, 0, 5, 10, 10, 5, 0, -10,
	-10, 5, 5, 10, 10, 5, 5, -10,
	-10, 0, 10, 10, 10, 10, 0, -10,
	-10, 10, 10, 10, 10, 10, 10, -10,
	-10, 5, 0, 0, 0, 0, 5, -10,
	-20, -10, -10, -10, -10, -10, -10, -20,
}
var tblR = [64]int32{
	0, 0, 0, 0, 0, 0, 0, 0,
	5, 10, 10, 10, 10, 10, 10, 5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	-5, 0, 0, 0, 0, 0, 0, -5,
	0, 0, 0, 5, 5, 0, 0, 0,
}
var tblQ = [64]int32{
	-20, -10, -10, -5, -5, -10, -10, -20,
	-10, 0, 0, 0, 0, 0, 0, -10,
	-10, 0, 5, 5, 5, 5, 0, -10,
	-5, 0, 5, 5, 5, 5, 0, -5,
	0, 0, 5, 5, 5, 5, 0, -5,
	-10, 5, 5, 5, 5, 5, 0, -10,
	-10, 0, 5, 0, 0, 0, 0, -10,
	-20, -10, -10, -5, -5, -10, -10, -20,
}
var tblKMG = [64]int32{
	-30, -40, -40, -50, -50, -40, -40, -30,
	-30, -40, -40, -50, -50, -40, -40, -30,
	-30, -40, -40, -50, -50, -40, -40, -30,
	-30, -40, -40, -50, -50, -40, -40, -30,
	-20, -30, -30, -40, -40, -30, -30, -20,
	-10, -20, -20, -20, -20, -20, -20, -10,
	20, 20, 0, 0, 0, 0, 20, 20,
	20, 30, 10, 0, 0, 10, 30, 20,
}
var tblKEG = [64]int32{
	-50, -40, -30, -20, -20, -30, -40, -50,
	-30, -20, -10, 0, 0, -10, -20, -30,
	-30, -10, 20, 30, 30, 20, -10, -30,
	-30, -10, 30, 40, 40, 30, -10, -30,
	-30, -10, 30, 40, 40, 30, -10, -30,
	-30, -10, 20, 30, 30, 20, -10, -30,
	-30, -30, 0, 0, 0, 0, -30, -30,
	-50, -30, -30, -30, -30, -30, -30, -50,
}

// pst[pieceType][mg/eg][square (0x88)], white's point of view.
var pst [7][2][128]int32

// kingCentral[square] = distance of the square to the board centre (0..6).
var kingCentral [128]int32

func init() {
	for t := 1; t <= 6; t++ {
		for i, sq := range allSquares {
			switch t {
			case 1:
				pst[t][0][sq], pst[t][1][sq] = tblP[i], tblP[i]
			case 2:
				pst[t][0][sq], pst[t][1][sq] = tblN[i], tblN[i]
			case 3:
				pst[t][0][sq], pst[t][1][sq] = tblB[i], tblB[i]
			case 4:
				pst[t][0][sq], pst[t][1][sq] = tblR[i], tblR[i]
			case 5:
				pst[t][0][sq], pst[t][1][sq] = tblQ[i], tblQ[i]
			case 6:
				pst[t][0][sq], pst[t][1][sq] = tblKMG[i], tblKEG[i]
			}
		}
	}
	for sq := 0; sq < 128; sq++ {
		f, r := int32(sq&7), int32(sq>>4)
		df, dr := abs32(f-3), abs32(r-3)
		if x := abs32(f - 4); x < df {
			df = x
		}
		if x := abs32(r - 4); x < dr {
			dr = x
		}
		kingCentral[sq] = df + dr
	}
}

var passedMG = [8]int32{0, 5, 10, 20, 35, 60, 100, 0}
var passedEG = [8]int32{0, 10, 20, 35, 60, 110, 170, 0}
var connected = [8]int32{0, 3, 6, 8, 10, 14, 20, 0}

func abs32(x int32) int32 {
	if x < 0 {
		return -x
	}
	return x
}

// relRank returns the relative rank of sq for side (1 = home rank, 7 = 7th).
func relRank(sq, side int) int32 {
	if side == White {
		return int32(8 - sq>>4)
	}
	return int32(sq>>4) + 1
}

// tapered combines midgame/endgame totals (white-positive).
func tapered(wmg, weg, phase int32) int32 {
	if phase > 24 {
		phase = 24
	}
	return (wmg*phase + weg*(24-phase)) / 24
}

// taperedScore is the incremental part of the evaluation, white-positive.
func (p *Pos) taperedScore() int32 {
	return tapered(p.mg[0]-p.mg[1], p.eg[0]-p.eg[1], p.phase)
}

// lazy returns the material + piece-square part of the evaluation from the
// side to move's view.
func (p *Pos) lazyScore() int32 {
	sc := p.taperedScore()
	if p.side == Black {
		sc = -sc
	}
	return sc + 12
}

// evalInfo caches what the single board scan found.
type evalInfo struct {
	pf      [2]uint8 // bit f set: side has a pawn on file f
	pawns   [2][64]int
	npawn   [2]int32
	rooks   [2][16]int
	nrooks  [2]int32
	bishops [2]int32
	queens  [2]int32
	passed  [2][8]int32 // relative rank of the passed pawn per file, 0 = none
	need    bool        // pawn details still required (pawn hash miss)
}

// pawn hash: pawn-structure terms keyed by pawn + king placement
type pawnEntry struct {
	key    uint64
	mg     [2]int32
	eg     [2]int32
	pf     [2]uint8
	passed [2][8]int32 // relative rank (1..7) of the passed pawn per file, 0 = none
	used   bool
}

var pawnHash [1 << 14]pawnEntry

// scan visits every piece once: mobility, outposts, piece lists.
func (p *Pos) scan(mg, eg *[2]int32, st *evalInfo) {
	for side := 0; side < 2; side++ {
		for n := int8(0); n < p.npl[side]; n++ {
			sq := p.pl[side][n]
			switch typeOf(p.bd[sq]) {
			case 1:
				st.pf[side] |= 1 << (sq & 7)
				if st.need {
					st.pawns[side][st.npawn[side]] = sq
					st.npawn[side]++
				}
			case 2:
				mob := int32(0)
				for _, d := range knightD {
					o := sq + d
					if o&0x88 == 0 && (p.bd[o] == Empty || colorOf(p.bd[o]) != side) {
						mob++
					}
				}
				mg[side] += mob * 4
				eg[side] += mob * 4
				mg[side] += knightOutpost(p, sq, side)
			case 3:
				st.bishops[side]++
				mob := sliderMobility(p, sq, side, bishopD[:])
				mg[side] += mob * 3
				eg[side] += mob * 3
			case 4:
				st.rooks[side][st.nrooks[side]] = sq
				st.nrooks[side]++
				mob := sliderMobility(p, sq, side, rookD[:])
				mg[side] += mob * 2
				eg[side] += mob * 4
			case 5:
				st.queens[side]++
				mob := sliderMobility(p, sq, side, kingD[:])
				mg[side] += mob
				eg[side] += mob * 2
			}
		}
	}
}

func sliderMobility(p *Pos, sq, side int, dirs []int) int32 {
	n := int32(0)
	for _, d := range dirs {
		for o := sq + d; o&0x88 == 0; o += d {
			if p.bd[o] != Empty {
				if colorOf(p.bd[o]) != side {
					n++
				}
				break
			}
			n++
		}
	}
	return n
}

// knightOutpost: bonus for a knight on ranks 4-6 (relative) defended by an
// own pawn that no enemy pawn on the adjacent files can ever attack.
func knightOutpost(p *Pos, sq, side int) int32 {
	rel := relRank(sq, side)
	if rel < 4 || rel > 6 {
		return 0
	}
	def := false
	for _, d := range [2]int{15, 17} {
		if side == Black {
			d = -d
		}
		if o := sq + d; o&0x88 == 0 && p.bd[o] != Empty && typeOf(p.bd[o]) == 1 && colorOf(p.bd[o]) == side {
			def = true
		}
	}
	if !def {
		return 0
	}
	f := int(sq & 7)
	for df := -1; df <= 1; df += 2 {
		ff := f + df
		if ff < 0 || ff > 7 {
			continue
		}
		for i := 1; i < 8; i++ {
			r := int(sq>>4) + i
			if side == Black {
				r = int(sq>>4) - i
			}
			if r < 0 || r > 7 {
				break
			}
			tp := p.bd[r*16|ff]
			if tp != Empty {
				if typeOf(tp) == 1 && colorOf(tp) != side {
					return 0
				}
				break
			}
		}
	}
	return 18
}

func isOwnPawn(p *Pos, sq, side int) bool {
	pc := p.bd[sq]
	return pc != Empty && typeOf(pc) == 1 && colorOf(pc) == side
}

// pawnTerms: isolated, doubled, connected and passed pawns.
func (p *Pos) pawnTerms(mg, eg *[2]int32, st *evalInfo) {
	for side := 0; side < 2; side++ {
		opp := side ^ 1
		fwd := -16
		if side == Black {
			fwd = 16
		}
		var fileCnt [8]int32
		for i := int32(0); i < st.npawn[side]; i++ {
			fileCnt[st.pawns[side][i]&7]++
		}
		for i := int32(0); i < st.npawn[side]; i++ {
			sq := st.pawns[side][i]
			f := int(sq & 7)
			rel := relRank(sq, side)
			if (f == 0 || st.pf[side]&(1<<(f-1)) == 0) && (f == 7 || st.pf[side]&(1<<(f+1)) == 0) {
				mg[side] -= 14
				eg[side] -= 18
			}
			if fileCnt[f] > 1 {
				mg[side] -= 12
				eg[side] -= 22
			}
			for _, d := range [3]int{1, fwd - 1, fwd + 1} {
				o := sq + d
				if o&0x88 == 0 && p.bd[o] == p.bd[sq] {
					r := rel
					if r2 := relRank(o, side); r2 > r {
						r = r2
					}
					mg[side] += connected[r-1]
					eg[side] += connected[r-1] + 2
				}
			}
			if ev2 {
				// backward: no own pawn on an adjacent file is as far advanced to
				// defend it, and an enemy pawn controls the square in front
				support := false
				for df := -1; df <= 1 && !support; df += 2 {
					ff := f + df
					if ff < 0 || ff > 7 {
						continue
					}
					for j := int32(0); j < st.npawn[side]; j++ {
						if o := st.pawns[side][j]; int(o&7) == ff && relRank(o, side) >= rel {
							support = true
							break
						}
					}
				}
				if !support {
					stop := sq + fwd
					for _, d := range [2]int{-1, 1} {
						if isOwnPawn(p, stop-fwd+d, opp) {
							mg[side] -= 12
							eg[side] -= 14
							break
						}
					}
				}
			}
			// passed: no enemy pawn on this or adjacent files ahead of it
			passed := true
			for o := sq + fwd; o&0x88 == 0 && passed; o += fwd {
				if isOwnPawn(p, o, opp) || (f > 0 && isOwnPawn(p, o-1, opp)) || (f < 7 && isOwnPawn(p, o+1, opp)) {
					passed = false
				}
			}
			if passed {
				promo := 0x70 | f // own promotion square on this file
				if side == White {
					promo = f
				}
				kOwn, kOpp := p.king[side], p.king[opp]
				dOwn := abs32(int32(kOwn&7-f)) + abs32(int32(kOwn>>4)-int32(promo>>4))
				dOpp := abs32(int32(kOpp&7-f)) + abs32(int32(kOpp>>4)-int32(promo>>4))
				mg[side] += passedMG[rel-1]
				eg[side] += passedEG[rel-1] + (dOpp-dOwn)*4
				st.passed[side][f] = rel
				if ev2 {
					// a blocked passed pawn is worth much less
					if tp := p.bd[sq+fwd]; tp != Empty {
						mg[side] -= 10
						eg[side] -= 16
					}
				}
			}
		}
	}
}

// rookTerms: open and semi-open files, seventh rank.
func (p *Pos) rookTerms(mg, eg *[2]int32, st *evalInfo) {
	for side := 0; side < 2; side++ {
		for i := int32(0); i < st.nrooks[side]; i++ {
			sq := st.rooks[side][i]
			f := sq & 7
			if st.pf[side]&(1<<f) == 0 {
				if st.pf[side^1]&(1<<f) == 0 {
					mg[side] += 18
					eg[side] += 12
				} else {
					mg[side] += 10
				}
			}
			if relRank(sq, side) == 7 {
				mg[side] += 12
			}
			if ev2 {
				// rook behind a passed pawn (own or the enemy's) on the same file
				for side2 := 0; side2 < 2; side2++ {
					r := st.passed[side2][f]
					if r == 0 {
						continue
					}
					psq := (8-int(r))*16 | f // square of that pawn
					if side2 == Black {
						psq = (int(r) - 1) * 16
						psq |= f
					}
					behind := (side == White && sq > psq) || (side == Black && sq < psq)
					if behind {
						if side2 == side {
							mg[side] += 18
							eg[side] += 24
						} else {
							mg[side] += 10
							eg[side] += 14
						}
					}
				}
			}
		}
	}
}

// kingSafety (midgame): pawn shield, open files near the king, attackers.
func (p *Pos) kingSafety(mg *[2]int32, st *evalInfo) {
	for side := 0; side < 2; side++ {
		opp := side ^ 1
		ksq := p.king[side]
		if relRank(ksq, side) > 2 {
			continue
		}
		f := int(ksq & 7)
		fwd := -16
		if side == Black {
			fwd = 16
		}
		for df := -1; df <= 1; df++ {
			ff := f + df
			if ff < 0 || ff > 7 {
				continue
			}
			for i := 1; i <= 2; i++ {
				q := ksq + i*fwd + df
				tp := p.bd[q]
				if tp == Empty {
					if i == 1 {
						mg[side] -= 10
					} else {
						mg[side] -= 4
					}
				} else if colorOf(tp) != side {
					mg[side] -= 12
					break
				} else if typeOf(tp) != 1 {
					if i == 1 {
						mg[side] -= 6
					}
					break
				}
			}
			if st.pf[side]&(1<<ff) == 0 {
				mg[side] -= 10
				if st.pf[opp]&(1<<ff) == 0 {
					mg[side] -= 8
				}
			}
		}
		// enemy pieces crowding the king
		for n := int8(0); n < p.npl[opp]; n++ {
			sq := p.pl[opp][n]
			t := typeOf(p.bd[sq])
			if t == 6 || t == 1 {
				continue
			}
			dist := abs32(int32(sq&7-ksq&7)) + abs32(int32(sq>>4-ksq>>4))
			if dist <= 3 {
				switch t {
				case 5:
					mg[side] -= 12
				case 4:
					mg[side] -= 6
				default:
					mg[side] -= 4
				}
			}
		}
	}
}

// evaluate returns the score in centipawns from the side to move's view.
func (p *Pos) evaluate() int32 {
	mg := p.mg
	eg := p.eg
	ph := &pawnHash[p.pkey&(1<<14-1)]
	var st evalInfo
	if ph.used && ph.key == p.pkey {
		mg[0] += ph.mg[0]
		mg[1] += ph.mg[1]
		eg[0] += ph.eg[0]
		eg[1] += ph.eg[1]
	} else {
		st.need = true
	}
	if dbg&32 == 0 {
		p.scan(&mg, &eg, &st)
	}
	if st.need {
		mg0 := mg
		eg0 := eg
		if dbg&1 == 0 {
			p.pawnTerms(&mg0, &eg0, &st)
		}
		ph.key, ph.used = p.pkey, true
		ph.mg = [2]int32{mg0[0] - mg[0], mg0[1] - mg[1]}
		ph.eg = [2]int32{eg0[0] - eg[0], eg0[1] - eg[1]}
		ph.pf = st.pf
		ph.passed = st.passed
		mg, eg = mg0, eg0
	} else {
		st.pf = ph.pf
		st.passed = ph.passed
	}
	for side := 0; side < 2; side++ {
		if st.bishops[side] >= 2 {
			mg[side] += 30
			eg[side] += 45
		}
	}
	if dbg&2 == 0 {
		p.rookTerms(&mg, &eg, &st)
	}
	if dbg&4 == 0 {
		p.kingSafety(&mg, &st)
	}
	if dev {
		p.development(&mg)
	}
	if ev2 {
		// an uncastled king that can no longer castle is a lasting middlegame weakness
		if p.castling&3 == 0 && p.king[White]>>4 == 7 && p.king[White]&7 >= 2 && p.king[White]&7 <= 5 {
			mg[White] -= 20
		}
		if p.castling&12 == 0 && p.king[Black]>>4 == 0 && p.king[Black]&7 >= 2 && p.king[Black]&7 <= 5 {
			mg[Black] -= 20
		}
	}
	phase := p.phase
	wmg, weg := mg[0]-mg[1], eg[0]-eg[1]

	// mop-up when one side is clearly winning an endgame: push the losing
	// king to the edge and bring the winning king closer
	if phase <= 12 && dbg&8 == 0 {
		diff := p.eg[1] - p.eg[0] // material-only endgame balance
		centrality := kingCentral[p.king[White]] - kingCentral[p.king[Black]]
		if diff > 250 || diff < -250 {
			// the losing king is pushed to the edge, the winning king pulled in
			weg -= centrality * 6
		}
	}
	// dead-drawn material: scale the score down
	if dbg&16 == 0 && p.np[White] <= 330 && p.np[Black] <= 330 && (st.npawn[White] == 0 || st.npawn[Black] == 0) {
		if st.npawn[White] == 0 && st.npawn[Black] == 0 {
			wmg, weg = wmg/8, weg/8
		} else {
			// one side has no pawns and at most a minor piece: it cannot win
			wmg, weg = wmg*2/3, weg*2/3
		}
	}

	score := tapered(wmg, weg, phase)
	if p.side == Black {
		score = -score
	}
	return score + 12 // tempo
}

// development: opening terms. Minor pieces still on their home squares are a
// small middlegame liability, more so once the queen has come out.
func (p *Pos) development(mg *[2]int32) {
	for side := 0; side < 2; side++ {
		home := [4]int{B1, C1, F1, G1}
		queenHome := D1
		if side == Black {
			home = [4]int{0x01, 0x02, 0x05, 0x06}
			queenHome = 0x03
		}
		undeveloped := int32(0)
		for _, sq := range home {
			if t := typeOf(p.bd[sq]); t == 2 || t == 3 {
				undeveloped++
			}
		}
		if undeveloped == 0 {
			continue
		}
		pen := undeveloped * 8
		if typeOf(p.bd[queenHome]) != 5 {
			pen += undeveloped * 10
		}
		mg[side] -= pen
	}
}
