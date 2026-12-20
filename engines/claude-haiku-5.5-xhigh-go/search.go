package main

import (
	"fmt"
	"math"
	"os"
	"time"
)

const (
	infScore   = 32000
	mateScore  = 31000
	mateBound  = 30000
	maxPly     = 128
	maxHistory = 16384
	maxDepth   = 64

	boundExact = 1
	boundLower = 2
	boundUpper = 3
)

var lmrTable [64][64]int

func init() {
	for d := 1; d < 64; d++ {
		for m := 1; m < 64; m++ {
			lmrTable[d][m] = int(0.75 + math.Log(float64(d))*math.Log(float64(m))/2.25)
		}
	}
}

// ---------------------------------------------------------------------------
// Transposition table

type ttEntry struct {
	key   uint64
	move  Move
	score int16
	depth int8
	bound uint8
	gen   uint8
}

type transTable struct {
	entries []ttEntry
	mask    uint64
	gen     uint8
}

func newTransTable(log2 uint) *transTable {
	n := uint64(1) << log2
	return &transTable{entries: make([]ttEntry, n), mask: n - 1}
}

func (t *transTable) probe(key uint64) (ttEntry, bool) {
	e := t.entries[key&t.mask]
	if e.bound != 0 && e.key == key {
		return e, true
	}
	return ttEntry{}, false
}

// store writes a result. score must already be converted for ply (see scoreToTT).
func (t *transTable) store(key uint64, depth, score int, bound uint8, move Move) {
	if depth > 120 {
		depth = 120
	}
	e := &t.entries[key&t.mask]
	if e.bound != 0 && e.key != key && e.gen == t.gen && int(e.depth) > depth {
		return
	}
	if move == 0 && e.key == key {
		move = e.move
	}
	*e = ttEntry{key: key, move: move, score: int16(score), depth: int8(depth), bound: bound, gen: t.gen}
}

// Mate scores are stored relative to the node, not the root.
func scoreToTT(score, ply int) int {
	if score >= mateBound {
		return score + ply
	}
	if score <= -mateBound {
		return score - ply
	}
	return score
}

func scoreFromTT(score, ply int) int {
	if score >= mateBound {
		return score - ply
	}
	if score <= -mateBound {
		return score + ply
	}
	return score
}

// ---------------------------------------------------------------------------
// Search

type searcher struct {
	tt          *transTable
	nodes       uint64
	start       time.Time
	budget      time.Duration
	stopped     bool
	iterDepth   int
	keys        []uint64 // position keys on the current path, plus game history
	killers     [maxPly][2]Move
	history     [2][64][64]int32
	lists       [maxPly]MoveList
	pv          [maxPly][maxPly]Move
	pvLen       [maxPly]int
	rootExclude Move
	verbose     bool
}

func (s *searcher) timeUp() bool {
	if s.stopped {
		return true
	}
	// Depth 1 always completes so that a legal move is always available.
	if s.iterDepth > 1 && s.nodes&2047 == 0 && time.Since(s.start) >= s.budget {
		s.stopped = true
	}
	return s.stopped
}

// run searches the position within budget and returns the best move, or 0 if
// there is no legal move other than exclude.
func (s *searcher) run(p *Position, history []uint64, exclude Move, budget time.Duration) Move {
	s.start = time.Now()
	s.budget = budget
	s.stopped = false
	s.nodes = 0
	s.rootExclude = exclude
	s.keys = append(s.keys[:0], history...)
	s.keys = append(s.keys, p.key)
	s.killers = [maxPly][2]Move{}
	for i := range s.history {
		for j := range s.history[i] {
			for k := range s.history[i][j] {
				s.history[i][j][k] /= 2
			}
		}
	}
	s.tt.gen++

	var legal []Move
	for _, m := range legalMoves(p) {
		if m != exclude {
			legal = append(legal, m)
		}
	}
	if len(legal) == 0 {
		return 0
	}
	if len(legal) == 1 {
		return legal[0]
	}

	best := legal[0]
	prev := 0
	for depth := 1; depth <= maxDepth; depth++ {
		s.iterDepth = depth
		var score int
		var mv Move
		if depth >= 5 {
			delta := 25
			alpha, beta := prev-delta, prev+delta
			for {
				score, mv = s.rootSearch(p, depth, alpha, beta)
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
				delta *= 2
			}
		} else {
			score, mv = s.rootSearch(p, depth, -infScore, infScore)
		}
		if s.stopped {
			break
		}
		if mv != 0 {
			best = mv
			prev = score
		}
		if s.verbose {
			elapsed := time.Since(s.start)
			fmt.Fprintf(os.Stderr, "depth %2d score %6d nodes %9d nps %8.0f time %v move %s\n",
				depth, score, s.nodes, float64(s.nodes)/elapsed.Seconds(), elapsed.Round(time.Millisecond), sqName(best.From())+sqName(best.To()))
		}
	}
	return best
}

func (s *searcher) updatePV(ply int, m Move) {
	s.pv[ply][0] = m
	n := s.pvLen[ply+1]
	copy(s.pv[ply][1:1+n], s.pv[ply+1][:n])
	s.pvLen[ply] = n + 1
}

// isRepetition reports whether p.key already occurred on this path (same side
// to move, within the halfmove clock window).
func (s *searcher) isRepetition(p *Position) bool {
	n := len(s.keys)
	lo := n - 1 - int(p.half)
	if lo < 0 {
		lo = 0
	}
	for i := n - 3; i >= lo; i -= 2 {
		if s.keys[i] == p.key {
			return true
		}
	}
	return false
}

func (s *searcher) rootSearch(p *Position, depth, alpha, beta int) (int, Move) {
	s.pvLen[0] = 0
	var ttMove Move
	if e, ok := s.tt.probe(p.key); ok {
		ttMove = e.move
	}
	list := &s.lists[0]
	list.n = 0
	genMoves(p, list, false)
	s.scoreMoves(p, list, 0, ttMove)

	us := int(p.stm)
	inCheck := p.inCheck()
	bestScore := -infScore
	var bestMove Move
	legal := 0
	for i := 0; i < list.n; i++ {
		pickBest(list, i)
		m := list.mv[i].m
		if m == s.rootExclude {
			continue
		}
		np := *p
		np.doMove(m)
		if !legalAfter(&np, us) {
			continue
		}
		legal++
		s.keys = append(s.keys, np.key)
		var score int
		if legal == 1 {
			score = -s.negamax(&np, depth-1, -beta, -alpha, 1, true)
		} else {
			score = -s.negamax(&np, depth-1, -alpha-1, -alpha, 1, true)
			if score > alpha && score < beta {
				score = -s.negamax(&np, depth-1, -beta, -alpha, 1, true)
			}
		}
		s.keys = s.keys[:len(s.keys)-1]
		if s.stopped {
			return 0, 0
		}
		if score > bestScore {
			bestScore = score
			bestMove = m
			if score > alpha {
				alpha = score
				s.updatePV(0, m)
				if score >= beta {
					break
				}
			}
		}
	}
	if legal == 0 {
		if inCheck {
			return -mateScore, 0
		}
		return 0, 0
	}
	return bestScore, bestMove
}

func (s *searcher) negamax(p *Position, depth, alpha, beta, ply int, allowNull bool) int {
	s.nodes++
	if s.timeUp() {
		return 0
	}
	s.pvLen[ply] = 0
	if ply > 0 {
		if p.half >= 100 || s.isRepetition(p) || p.insufficientMaterial() {
			return 0
		}
		if ply >= maxPly-1 {
			return evaluate(p)
		}
	}
	if depth <= 0 {
		return s.qsearch(p, alpha, beta, ply)
	}

	isPV := beta-alpha > 1
	inCheck := p.inCheck()
	if inCheck {
		depth++
	}

	var ttMove Move
	if e, ok := s.tt.probe(p.key); ok {
		ttMove = e.move
		if !isPV && int(e.depth) >= depth {
			sc := scoreFromTT(int(e.score), ply)
			switch e.bound {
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

	staticEval := 0
	if !inCheck {
		staticEval = evaluate(p)
	}

	if !isPV && !inCheck {
		if depth <= 4 && staticEval-120*depth >= beta {
			return staticEval
		}
		if allowNull && depth >= 3 && staticEval >= beta && p.hasNonPawn(int(p.stm)) {
			r := 3 + depth/4
			if staticEval-beta > 200 {
				r++
			}
			np := *p
			np.doNull()
			s.keys = append(s.keys, np.key)
			score := -s.negamax(&np, depth-1-r, -beta, -beta+1, ply+1, false)
			s.keys = s.keys[:len(s.keys)-1]
			if s.stopped {
				return 0
			}
			if score >= beta {
				if score >= mateBound {
					score = beta
				}
				return score
			}
		}
	}

	us := int(p.stm)
	list := &s.lists[ply]
	list.n = 0
	genMoves(p, list, false)
	s.scoreMoves(p, list, ply, ttMove)

	origAlpha := alpha
	bestScore := -infScore
	var bestMove Move
	legal := 0
	for i := 0; i < list.n; i++ {
		pickBest(list, i)
		m := list.mv[i].m
		np := *p
		np.doMove(m)
		if !legalAfter(&np, us) {
			continue
		}
		legal++
		quiet := m.IsQuiet()

		if !isPV && !inCheck && quiet && bestScore > -mateBound {
			if depth <= 3 && legal > 4+depth*depth {
				continue
			}
			if depth <= 4 && staticEval+150*depth <= alpha && !np.inCheck() {
				continue
			}
		}

		s.keys = append(s.keys, np.key)
		newDepth := depth - 1
		var score int
		if legal == 1 {
			score = -s.negamax(&np, newDepth, -beta, -alpha, ply+1, true)
		} else {
			reduction := 0
			if depth >= 3 && quiet && !inCheck && legal > 3 {
				reduction = lmrTable[min(depth, 63)][min(legal, 63)]
				if isPV {
					reduction--
				}
				if m == s.killers[ply][0] || m == s.killers[ply][1] {
					reduction--
				}
				if reduction < 0 {
					reduction = 0
				}
				if reduction > newDepth-1 {
					reduction = newDepth - 1
				}
			}
			score = -s.negamax(&np, newDepth-reduction, -alpha-1, -alpha, ply+1, true)
			if score > alpha && reduction > 0 {
				score = -s.negamax(&np, newDepth, -alpha-1, -alpha, ply+1, true)
			}
			if score > alpha && score < beta {
				score = -s.negamax(&np, newDepth, -beta, -alpha, ply+1, true)
			}
		}
		s.keys = s.keys[:len(s.keys)-1]
		if s.stopped {
			return 0
		}

		if score > bestScore {
			bestScore = score
			bestMove = m
			if score > alpha {
				alpha = score
				s.updatePV(ply, m)
				if score >= beta {
					if quiet {
						s.recordQuietCutoff(us, ply, depth, m, list, i)
					}
					break
				}
			}
		}
	}

	if legal == 0 {
		if inCheck {
			return -mateScore + ply
		}
		return 0
	}

	var bound uint8
	switch {
	case bestScore >= beta:
		bound = boundLower
	case bestScore > origAlpha:
		bound = boundExact
	default:
		bound = boundUpper
	}
	s.tt.store(p.key, depth, scoreToTT(bestScore, ply), bound, bestMove)
	return bestScore
}

func (s *searcher) recordQuietCutoff(us, ply, depth int, m Move, list *MoveList, idx int) {
	if s.killers[ply][0] != m {
		s.killers[ply][1] = s.killers[ply][0]
		s.killers[ply][0] = m
	}
	bonus := int32(depth * depth)
	if bonus > 400 {
		bonus = 400
	}
	s.updateHistory(us, m, bonus)
	for j := 0; j < idx; j++ {
		if q := list.mv[j].m; q.IsQuiet() {
			s.updateHistory(us, q, -bonus)
		}
	}
}

func (s *searcher) updateHistory(us int, m Move, bonus int32) {
	h := &s.history[us][m.From()][m.To()]
	*h += bonus - *h*abs32(bonus)/maxHistory
}

func abs32(x int32) int32 {
	if x < 0 {
		return -x
	}
	return x
}

// scoreMoves assigns ordering scores: TT move, good captures (MVV-LVA with
// SEE), promotions, killers, then quiet moves by history.
func (s *searcher) scoreMoves(p *Position, l *MoveList, ply int, ttMove Move) {
	us := int(p.stm)
	for i := 0; i < l.n; i++ {
		m := l.mv[i].m
		var sc int32
		switch {
		case ttMove != 0 && m == ttMove:
			sc = 10000000
		case m.IsCapture():
			victim := captureValue(p, m)
			attacker := seeValue[int(p.board[m.From()])%6]
			base := int32(victim*10 - attacker/10)
			if p.see(m) >= 0 {
				sc = 2000000 + base
			} else {
				sc = -1000000 + base
			}
		case m.Promo() != 0:
			sc = 1900000 + int32(seeValue[m.Promo()])
		case ply < maxPly && m == s.killers[ply][0]:
			sc = 1000000
		case ply < maxPly && m == s.killers[ply][1]:
			sc = 900000
		default:
			sc = s.history[us][m.From()][m.To()]
		}
		l.mv[i].s = sc
	}
}

// qsearch searches captures (and all evasions when in check) until the
// position is quiet, so the static evaluation is only used on quiet positions.
func (s *searcher) qsearch(p *Position, alpha, beta, ply int) int {
	s.nodes++
	if s.timeUp() {
		return 0
	}
	if ply >= maxPly-1 {
		return evaluate(p)
	}
	us := int(p.stm)
	inCheck := p.inCheck()
	bestScore := -infScore
	if !inCheck {
		stand := evaluate(p)
		if stand >= beta {
			return stand
		}
		if stand > alpha {
			alpha = stand
		}
		bestScore = stand
	}

	list := &s.lists[ply]
	list.n = 0
	genMoves(p, list, !inCheck)
	for i := 0; i < list.n; i++ {
		m := list.mv[i].m
		if m.IsCapture() {
			attacker := seeValue[int(p.board[m.From()])%6]
			list.mv[i].s = int32(captureValue(p, m)*10 - attacker/10)
		} else {
			list.mv[i].s = int32(seeValue[m.Promo()])
		}
	}

	legal := 0
	for i := 0; i < list.n; i++ {
		pickBest(list, i)
		m := list.mv[i].m
		if !inCheck && m.Promo() == 0 {
			if bestScore+captureValue(p, m)+200 < alpha {
				continue
			}
			if p.see(m) < 0 {
				continue
			}
		}
		np := *p
		np.doMove(m)
		if !legalAfter(&np, us) {
			continue
		}
		legal++
		score := -s.qsearch(&np, -beta, -alpha, ply+1)
		if s.stopped {
			return 0
		}
		if score > bestScore {
			bestScore = score
			if score > alpha {
				alpha = score
				if alpha >= beta {
					break
				}
			}
		}
	}
	if inCheck && legal == 0 {
		return -mateScore + ply
	}
	return bestScore
}
