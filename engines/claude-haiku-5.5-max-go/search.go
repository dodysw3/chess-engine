package main

import (
	"fmt"
	"math"
	"os"
	"sort"
	"time"
)

const (
	maxPly        = 128
	infScore      = 32000
	mateScore     = 30000
	mateThreshold = mateScore - maxPly
	boundExact    = 1
	boundLower    = 2
	boundUpper    = 3
)

// maxQCheckDepth bounds how many plies of evasions quiescence searches while in check.
const maxQCheckDepth = 4

// Values used by static exchange evaluation and capture ordering.
var seeVal = [6]int{100, 320, 330, 500, 900, 20000}

// lmrTable[depth][moveNumber] is the late-move reduction.
var lmrTable [64][64]int

func init() {
	for d := 1; d < 64; d++ {
		for m := 1; m < 64; m++ {
			lmrTable[d][m] = int(0.75 + math.Log(float64(d))*math.Log(float64(m))/2.25)
		}
	}
}

// ttEntry is 16 bytes. The key is stored in full, so a hit is verified.
type ttEntry struct {
	key   uint64
	move  uint16
	score int16
	depth int8
	bound uint8
	age   uint8
	_     uint8
}

type rootMove struct {
	m     Move
	san   string // exact string from the request's legal_moves list
	score int
}

// Searcher holds state that persists across moves of one game: the
// transposition table, history and killer tables, and the repetition path.
type Searcher struct {
	tt      []ttEntry
	ttMask  uint64
	age     uint8
	nodes   uint64
	stopped bool
	start   time.Time
	budget  time.Duration
	hist    [2][64][64]int32
	killers [maxPly][2]Move
	path    []uint64 // keys of game history plus the current search path
	verbose bool
}

func newSearcher(hashMB int) *Searcher {
	entries := (hashMB << 20) / 16
	n := 1
	for n*2 <= entries {
		n *= 2
	}
	return &Searcher{tt: make([]ttEntry, n), ttMask: uint64(n - 1)}
}

func scoreToTT(score, ply int) int {
	if score >= mateThreshold {
		return score + ply
	}
	if score <= -mateThreshold {
		return score - ply
	}
	return score
}

func scoreFromTT(score, ply int) int {
	if score >= mateThreshold {
		return score - ply
	}
	if score <= -mateThreshold {
		return score + ply
	}
	return score
}

func (s *Searcher) store(key uint64, depth, ply, score, bound int, m Move) {
	e := &s.tt[key&s.ttMask]
	// Keep a deeper entry written by this same search rather than evicting it.
	if e.key != key && e.age == s.age && e.bound != 0 && int(e.depth) > depth {
		return
	}
	*e = ttEntry{
		key:   key,
		move:  m.Key(),
		score: int16(scoreToTT(score, ply)),
		depth: int8(depth),
		bound: uint8(bound),
		age:   s.age,
	}
}

func (s *Searcher) addKiller(ply int, m Move) {
	if s.killers[ply][0] != m {
		s.killers[ply][1] = s.killers[ply][0]
		s.killers[ply][0] = m
	}
}

func (s *Searcher) bumpHistory(c int, m Move, bonus int32) {
	h := &s.hist[c][m.From()][m.To()]
	mag := bonus
	if mag < 0 {
		mag = -mag
	}
	*h += bonus - *h*mag/16384
}

// repeated reports whether the current position already occurred within the
// window of positions that a reversible move sequence can reach.
func (s *Searcher) repeated(p *Position) bool {
	n := len(s.path)
	lo := n - 1 - p.halfmove
	if lo < 0 {
		lo = 0
	}
	for i := n - 2; i >= lo; i-- {
		if s.path[i] == p.key {
			return true
		}
	}
	return false
}

// leastValuable returns the square and type of the cheapest attacker of side.
func (p *Position) leastValuable(attackers uint64, side int) (int, int) {
	for t := ptPawn; t <= ptKing; t++ {
		if b := attackers & p.bb[side][t]; b != 0 {
			return lsb(b), t
		}
	}
	return -1, 0
}

// see is the static exchange evaluation of m: the material balance for the
// side making the move after both sides recapture optimally (swap-off).
func (p *Position) see(m Move) int {
	from, to := m.From(), m.To()
	var swap [32]int
	if m.IsEP() {
		swap[0] = seeVal[ptPawn]
	} else if cp := p.board[to]; cp >= 0 {
		swap[0] = seeVal[int(cp)%6]
	}
	piece := int(p.board[from]) % 6
	if pr := m.Promo(); pr != 0 {
		swap[0] += seeVal[pr] - seeVal[ptPawn]
		piece = pr
	}
	occ := (p.occ[White] | p.occ[Black]) &^ sqBit(from)
	if m.IsEP() {
		if p.stm == White {
			occ &^= sqBit(to - 8)
		} else {
			occ &^= sqBit(to + 8)
		}
	}
	side := p.stm ^ 1
	attackers := p.attackersTo(to, occ) & occ
	d := 0
	for d < 30 {
		sq, t := p.leastValuable(attackers, side)
		if sq < 0 {
			break
		}
		d++
		swap[d] = seeVal[piece] - swap[d-1]
		occ &^= sqBit(sq)
		attackers = p.attackersTo(to, occ) & occ
		piece = t
		side ^= 1
	}
	for d > 0 {
		swap[d-1] = -max(-swap[d-1], swap[d])
		d--
	}
	return swap[0]
}

// scoreMoves assigns ordering scores: TT move, good captures, promotions,
// killers, then quiet moves by history, and bad captures last.
func (s *Searcher) scoreMoves(p *Position, ml *moveList, sc *[256]int32, ttKey uint16, ply int) {
	us := p.stm
	for i := 0; i < ml.n; i++ {
		m := ml.mv[i]
		switch {
		case ttKey != 0 && m.Key() == ttKey:
			sc[i] = 1 << 30
		case m.IsCapture():
			victim := ptPawn
			if !m.IsEP() {
				victim = int(p.board[m.To()]) % 6
			}
			attacker := int(p.board[m.From()]) % 6
			mvv := int32(seeVal[victim]*16 - attacker)
			if p.see(m) >= 0 {
				sc[i] = 1<<29 + mvv
			} else {
				sc[i] = -(1 << 29) + mvv
			}
		case m.Promo() != 0:
			sc[i] = 1<<29 + int32(seeVal[m.Promo()])
		case m == s.killers[ply][0]:
			sc[i] = 1 << 27
		case m == s.killers[ply][1]:
			sc[i] = 1<<27 - 1
		default:
			sc[i] = s.hist[us][m.From()][m.To()]
		}
	}
}

// negamax is the main alpha-beta search (principal variation search with
// null-move pruning, late-move reductions, and futility/late-move pruning).
func (s *Searcher) negamax(p *Position, depth, alpha, beta, ply int, nullOK bool) int {
	s.nodes++
	if s.nodes&2047 == 0 && time.Since(s.start) >= s.budget {
		s.stopped = true
	}
	if s.stopped {
		return 0
	}
	if ply > 0 {
		if p.halfmove >= 100 || p.insufficientMaterial() || s.repeated(p) {
			return 0
		}
		// Mate-distance pruning.
		if -mateScore+ply > alpha {
			alpha = -mateScore + ply
		}
		if mateScore-ply-1 < beta {
			beta = mateScore - ply - 1
		}
		if alpha >= beta {
			return alpha
		}
	}
	if ply >= maxPly-1 {
		return p.evaluate()
	}
	inCheck := p.inCheck()
	if inCheck {
		depth++
	}
	if depth <= 0 {
		return s.quiesce(p, alpha, beta, ply, 0)
	}

	pvNode := beta-alpha > 1
	origAlpha := alpha
	key := p.key

	var ttMove uint16
	if ent := &s.tt[key&s.ttMask]; ent.key == key {
		ttMove = ent.move
		if ply > 0 && !pvNode && int(ent.depth) >= depth {
			sc := scoreFromTT(int(ent.score), ply)
			switch ent.bound {
			case boundExact:
				return sc
			case boundLower:
				if sc >= beta {
					return sc
				}
			case boundUpper:
				if sc <= alpha {
					return sc
				}
			}
		}
	}

	var staticEval int
	if !inCheck {
		staticEval = p.evaluate()
	}
	if !inCheck && !pvNode && ply > 0 {
		// Reverse futility pruning.
		if depth <= 3 && staticEval-120*depth >= beta && staticEval < mateThreshold {
			return staticEval
		}
		// Null-move pruning.
		if nullOK && depth >= 3 && staticEval >= beta && p.hasNonPawnMaterial(p.stm) {
			r := 3 + depth/4
			if d := (staticEval - beta) / 200; d < 3 {
				r += d
			} else {
				r += 3
			}
			child := *p
			child.doNull()
			s.path = append(s.path, child.key)
			score := -s.negamax(&child, depth-1-r, -beta, -beta+1, ply+1, false)
			s.path = s.path[:len(s.path)-1]
			if s.stopped {
				return 0
			}
			if score >= beta {
				if score >= mateThreshold {
					return beta
				}
				return score
			}
		}
	}

	var ml moveList
	p.genMoves(&ml, false)
	var sc [256]int32
	s.scoreMoves(p, &ml, &sc, ttMove, ply)

	us := p.stm
	bestScore := -infScore
	var bestMove Move
	legal := 0
	quietCount := 0
	nq := 0
	var quiets [64]Move

	for i := 0; i < ml.n; i++ {
		// Selection: bring the best-scored remaining move to position i.
		bi := i
		for j := i + 1; j < ml.n; j++ {
			if sc[j] > sc[bi] {
				bi = j
			}
		}
		ml.mv[i], ml.mv[bi] = ml.mv[bi], ml.mv[i]
		sc[i], sc[bi] = sc[bi], sc[i]
		m := ml.mv[i]

		child := *p
		child.doMove(m)
		if child.isAttacked(child.kingSq(us), us^1) {
			continue
		}
		legal++
		isQuiet := !m.IsCapture() && m.Promo() == 0
		givesCheck := child.inCheck()
		if isQuiet {
			quietCount++
		}
		if !inCheck && !pvNode && !givesCheck && bestScore > -mateThreshold {
			if isQuiet {
				if depth <= 3 && staticEval+120*depth <= alpha {
					continue
				}
				if depth <= 4 && quietCount > 4+depth*depth {
					continue
				}
			} else if m.IsCapture() && depth <= 3 && p.see(m) < -100*depth {
				continue
			}
		}

		newDepth := depth - 1
		s.path = append(s.path, child.key)
		var score int
		if legal == 1 {
			score = -s.negamax(&child, newDepth, -beta, -alpha, ply+1, true)
		} else {
			red := 0
			if depth >= 3 && isQuiet && !inCheck && !givesCheck && legal > 3 {
				red = lmrTable[min(depth, 63)][min(legal, 63)]
				if pvNode {
					red--
				}
				if s.hist[us][m.From()][m.To()] > 0 {
					red--
				}
				if red > newDepth-1 {
					red = newDepth - 1
				}
				if red < 0 {
					red = 0
				}
			}
			score = -s.negamax(&child, newDepth-red, -alpha-1, -alpha, ply+1, true)
			if score > alpha && red > 0 {
				score = -s.negamax(&child, newDepth, -alpha-1, -alpha, ply+1, true)
			}
			if score > alpha && score < beta {
				score = -s.negamax(&child, newDepth, -beta, -alpha, ply+1, true)
			}
		}
		s.path = s.path[:len(s.path)-1]
		if s.stopped {
			return 0
		}

		if score > bestScore {
			bestScore = score
			bestMove = m
			if score > alpha {
				alpha = score
				if score >= beta {
					if isQuiet {
						s.addKiller(ply, m)
						bonus := int32(min(depth*depth, 400))
						s.bumpHistory(us, m, bonus)
						for k := 0; k < nq; k++ {
							s.bumpHistory(us, quiets[k], -bonus)
						}
					}
					break
				}
			}
		}
		if isQuiet && nq < len(quiets) {
			quiets[nq] = m
			nq++
		}
	}

	if legal == 0 {
		if inCheck {
			return -mateScore + ply
		}
		return 0 // stalemate
	}
	bound := boundExact
	if bestScore <= origAlpha {
		bound = boundUpper
	} else if bestScore >= beta {
		bound = boundLower
	}
	s.store(key, depth, ply, bestScore, bound, bestMove)
	return bestScore
}

// quiesce searches captures (and all evasions when in check) until the
// position is quiet, so the static evaluation is only used on stable positions.
func (s *Searcher) quiesce(p *Position, alpha, beta, ply, qd int) int {
	s.nodes++
	if s.nodes&2047 == 0 && time.Since(s.start) >= s.budget {
		s.stopped = true
	}
	if s.stopped {
		return 0
	}
	if p.halfmove >= 100 || p.insufficientMaterial() {
		return 0
	}
	if ply >= maxPly-1 {
		return p.evaluate()
	}
	inCheck := p.inCheck()
	if inCheck && qd >= maxQCheckDepth {
		// Evasions can keep giving check, which makes the tree explode; stop here.
		return p.evaluate()
	}
	bestScore := -infScore
	standPat := 0
	if !inCheck {
		standPat = p.evaluate()
		if standPat >= beta {
			return standPat
		}
		if standPat > alpha {
			alpha = standPat
		}
		bestScore = standPat
	}

	var ml moveList
	p.genMoves(&ml, !inCheck)
	var sc [256]int32
	s.scoreMoves(p, &ml, &sc, 0, ply)

	us := p.stm
	legal := 0
	for i := 0; i < ml.n; i++ {
		bi := i
		for j := i + 1; j < ml.n; j++ {
			if sc[j] > sc[bi] {
				bi = j
			}
		}
		ml.mv[i], ml.mv[bi] = ml.mv[bi], ml.mv[i]
		sc[i], sc[bi] = sc[bi], sc[i]
		m := ml.mv[i]

		if !inCheck && m.IsCapture() {
			victim := ptPawn
			if !m.IsEP() {
				victim = int(p.board[m.To()]) % 6
			}
			// Delta pruning: even winning this piece cannot reach alpha.
			if standPat+seeVal[victim]+200 < alpha {
				continue
			}
			if p.see(m) < 0 {
				continue
			}
		}

		child := *p
		child.doMove(m)
		if child.isAttacked(child.kingSq(us), us^1) {
			continue
		}
		legal++
		score := -s.quiesce(&child, -beta, -alpha, ply+1, qd+1)
		if s.stopped {
			return 0
		}
		if score > bestScore {
			bestScore = score
			if score > alpha {
				alpha = score
				if score >= beta {
					return score
				}
			}
		}
	}
	if inCheck && legal == 0 {
		return -mateScore + ply
	}
	return bestScore
}

// rootSearch searches every root move to the given depth and returns the best score.
func (s *Searcher) rootSearch(p *Position, roots []rootMove, depth, alpha, beta int) int {
	bestScore := -infScore
	for i := range roots {
		child := *p
		child.doMove(roots[i].m)
		s.path = append(s.path, child.key)
		var score int
		if i == 0 {
			score = -s.negamax(&child, depth-1, -beta, -alpha, 1, true)
		} else {
			score = -s.negamax(&child, depth-1, -alpha-1, -alpha, 1, true)
			if score > alpha && score < beta {
				score = -s.negamax(&child, depth-1, -beta, -alpha, 1, true)
			}
		}
		s.path = s.path[:len(s.path)-1]
		if s.stopped {
			return 0
		}
		roots[i].score = score
		if score > bestScore {
			bestScore = score
			if score > alpha {
				alpha = score
				if alpha >= beta {
					return bestScore
				}
			}
		}
	}
	return bestScore
}

// think runs iterative deepening until the time budget runs out and returns
// the best root move from the last completed iteration. roots must be non-empty.
func (s *Searcher) think(p *Position, roots []rootMove) rootMove {
	s.start = time.Now()
	s.stopped = false
	s.nodes = 0
	s.age++
	best := roots[0]
	prev := 0
	for depth := 1; depth <= 60; depth++ {
		var score int
		if depth >= 5 {
			delta := 25
			alpha, beta := prev-delta, prev+delta
			for {
				score = s.rootSearch(p, roots, depth, alpha, beta)
				if s.stopped {
					break
				}
				if score <= alpha {
					alpha = max(-infScore, alpha-delta)
				} else if score >= beta {
					beta = min(infScore, beta+delta)
				} else {
					break
				}
				delta += delta / 2
			}
		} else {
			score = s.rootSearch(p, roots, depth, -infScore, infScore)
		}
		if s.stopped {
			break
		}
		prev = score
		sort.SliceStable(roots, func(i, j int) bool { return roots[i].score > roots[j].score })
		best = roots[0]
		if s.verbose {
			fmt.Fprintf(os.Stderr, "info depth %d score %d nodes %d time %dms pv %s\n",
				depth, score, s.nodes, time.Since(s.start).Milliseconds(), s.pvLine(p, best, depth))
		}
		if score > mateThreshold && depth >= 6 {
			break
		}
	}
	return best
}

// pvLine reconstructs the principal variation for logging by following the
// transposition table's best moves from the root. It is never used for play.
func (s *Searcher) pvLine(root *Position, first rootMove, maxLen int) string {
	out := first.san
	p := *root
	p.doMove(first.m)
	for i := 1; i < maxLen; i++ {
		ent := &s.tt[p.key&s.ttMask]
		if ent.key != p.key || ent.move == 0 {
			break
		}
		var found Move
		for _, m := range p.legalMoves() {
			if m.Key() == ent.move {
				found = m
				break
			}
		}
		if found == 0 {
			break
		}
		out += " " + sanFor(&p, found, p.legalMoves())
		p.doMove(found)
	}
	return out
}
