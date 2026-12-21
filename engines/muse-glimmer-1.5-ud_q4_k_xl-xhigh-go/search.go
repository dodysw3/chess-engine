package main

import "time"

const (
	inf        = 100000
	mateScore  = 100000
	ttSize     = 1 << 20
	flagExact  = 0
	flagLower  = 1
	flagUpper  = 2
	maxPly     = 128
	ttBest     = 1 << 20
	scoreCap   = 1 << 19
	capScore   = 1 << 19
	promoScore = 900000
	killScore  = 800000
	histScore  = 700000
)

type ttEntry struct {
	Key     uint64
	Depth   int16
	Flag    uint8
	Score   int32
	HasBest bool
	Best    Move
}

type Engine struct {
	budgetMs int
	deadline time.Time
	nodes    uint64
	stop     bool
	tt       []ttEntry
	history  [2][6][64]int
	killers  [maxPly][2]Move
	// search position history hashes (positions at node entry)
	posHist  [maxPly + 8]uint64
	prevBest     Move
	hasPrev      bool
	prevScore    int
	hasPrevScore bool
	seen         map[uint64]int // game-history position counts
	// per-ply move buffers: no allocation during search
	moves  [maxPly + 8][maxMoves]Move
	qMoves [64][maxMoves]Move
}

func NewEngine(budgetMs int) *Engine {
	if budgetMs < 10 {
		budgetMs = 10
	}
	return &Engine{budgetMs: budgetMs, tt: make([]ttEntry, ttSize)}
}

func (e *Engine) checkTime() {
	if e.nodes&1023 == 0 && !time.Now().Before(e.deadline) {
		e.stop = true
	}
}

func (e *Engine) isCapture(b *Board, m Move) bool {
	if m.Flag&flagEP != 0 {
		return true
	}
	return b.Sq[m.To] != Empty
}

func (e *Engine) scoreMove(b *Board, m Move, ttBestMove Move, hasTT bool, ply int) int {
	if hasTT && m == ttBestMove {
		return ttBestScore()
	}
	if e.isCapture(b, m) {
		victim := int(pieceVal[b.Sq[m.To].kind()])
		if m.Flag&flagEP != 0 {
			victim = 100
		}
		attacker := int(pieceVal[b.Sq[m.From].kind()])
		if m.Promo != Empty {
			return promoScore + victim
		}
		return capScore + victim*16 - attacker
	}
	if m.Promo != Empty {
		return promoScore
	}
	if m == e.killers[ply][0] {
		return killScore + 2
	}
	if m == e.killers[ply][1] {
		return killScore + 1
	}
	side := 0
	if !b.White {
		side = 1
	}
	return histScore + e.history[side][b.Sq[m.From].kind()-1][m.To]
}

func ttBestScore() int { return ttBest }

func orderMoves(b *Board, moves []Move, ttMove Move, hasTT bool, ply int, e *Engine) {
	scores := make([]int, len(moves))
	for i, m := range moves {
		scores[i] = e.scoreMove(b, m, ttMove, hasTT, ply)
	}
	// insertion sort descending (move counts are small)
	for i := 1; i < len(moves); i++ {
		for j := i; j > 0 && scores[j] > scores[j-1]; j-- {
			moves[j], moves[j-1] = moves[j-1], moves[j]
			scores[j], scores[j-1] = scores[j-1], scores[j]
		}
	}
}

func (e *Engine) quiesce(b *Board, ply int, alpha, beta int) int {
	if ply >= 32 {
		return evaluate(b)
	}
	e.nodes++
	if e.stop {
		return 0
	}
	if (e.nodes & 1023) == 0 {
		e.checkTime()
		if e.stop {
			return 0
		}
	}
	if b.Halfmove >= 100 {
		return 0
	}
	inChk := b.inCheck()
	var standPat int
	if !inChk {
		standPat = evaluate(b)
		if standPat >= beta {
			return standPat
		}
		if standPat > alpha {
			alpha = standPat
		}
	}
	// Single pass: pseudo-legal moves legality-filtered inline into the
	// quiescence buffer. When not in check keep only captures and promotions.
	moverWhite := b.White
	n := b.genPseudoInto(&e.qMoves[ply])
	write := 0
	for i := 0; i < n; i++ {
		m := e.qMoves[ply][i]
		if !inChk && m.Promo == Empty && !e.isCapture(b, m) {
			continue
		}
		if b.Sq[m.To].kind() == WK {
			continue
		}
		u := b.make(m)
		if !b.attacked(b.kingSq(moverWhite), !moverWhite) {
			e.qMoves[ply][write] = m
			write++
		}
		b.unmake(m, u)
	}
	moves := e.qMoves[ply][:write]
	orderMoves(b, moves, Move{}, false, ply, e)
	for _, m := range moves {
		if !inChk {
			victim := 0
			if b.Sq[m.To] != Empty {
				victim = pieceVal[b.Sq[m.To].kind()]
			} else if m.Flag&flagEP != 0 {
				victim = 100
			}
			if m.Promo == Empty && standPat+victim-120 >= beta {
				continue // delta pruning
			}
		}
		u := b.make(m)
		e.posHist[ply+1] = b.Hash
		score := -e.quiesce(b, ply+1, -beta, -alpha)
		b.unmake(m, u)
		if e.stop {
			return 0
		}
		if score >= beta {
			return score
		}
		if score > alpha {
			alpha = score
		}
	}
	if inChk {
		// no legal evasions => checkmate
		if len(moves) == 0 {
			return -mateScore + ply
		}
	}
	return alpha
}

func (e *Engine) negamax(b *Board, ply, depth, alpha, beta int) int {
	e.nodes++
	if e.stop {
		return 0
	}
	if (e.nodes & 1023) == 0 {
		e.checkTime()
		if e.stop {
			return 0
		}
	}
	if ply > 0 {
		if b.Halfmove >= 100 {
			return 0
		}
		// repetition along the current path
		for i := 0; i < ply; i++ {
			if e.posHist[i] == b.Hash {
				return 0
			}
		}
	}
	if depth <= 0 {
		return e.quiesce(b, ply, alpha, beta)
	}
	// TT probe
	idx := b.Hash & (ttSize - 1)
	ent := &e.tt[idx]
	var ttMove Move
	hasTT := false
	if ent.Key == b.Hash && ent.Depth > 0 {
		ttMove, hasTT = ent.Best, ent.HasBest
		if int(ent.Depth) >= depth {
			sc := int(ent.Score)
			switch ent.Flag {
			case flagExact:
				return sc
			case flagLower:
				if sc >= beta {
					return sc
				}
			case flagUpper:
				if sc <= alpha {
					return sc
				}
			}
		}
	}
	inChk := b.inCheck()
	if inChk && ply < maxPly-8 {
		depth++
	}
	// futility pruning: quiet node, shallow, static eval far below alpha
	if depth <= 2 && !inChk {
		if ev := evaluate(b); ev+150 <= alpha {
			return alpha
		}
	}
	moves := e.moves[ply][:b.genLegalInto(&e.moves[ply])]
	if len(moves) == 0 {
		if inChk {
			return -mateScore + ply
		}
		return 0
	}
	orderMoves(b, moves, ttMove, hasTT, ply, e)
	origAlpha := alpha
	bestScore := -inf
	var bestMove Move
	// null-move pruning
	if depth >= 3 && !inChk && nonPawnMaterial(b, b.White) > 0 {
		savedEP, savedHalf := b.EP, b.Halfmove
		b.White = !b.White
		b.EP = -1
		b.Halfmove++
		b.Hash ^= zobSide
		if savedEP >= 0 {
			b.Hash ^= zobEP[fileOf(int(savedEP))]
		}
		e.posHist[ply+1] = b.Hash
		ns := -e.negamax(b, ply+1, depth-1-3, -beta, -beta+1)
		b.White = !b.White
		b.EP = savedEP
		b.Halfmove = savedHalf
		b.Hash ^= zobSide
		if savedEP >= 0 {
			b.Hash ^= zobEP[fileOf(int(savedEP))]
		}
		if e.stop {
			return 0
		}
		if ns >= beta {
			return beta
		}
	}
	searched := 0
	for mi, m := range moves {
		u := b.make(m)
		e.posHist[ply+1] = b.Hash
		var score int
		if mi == 0 {
			score = -e.negamax(b, ply+1, depth-1, -beta, -alpha)
		} else {
			// LMR for late quiet moves
			reduce := 0
			if depth >= 3 && searched >= 3 && !e.isCapture(b, m) && m.Promo == Empty && !inChk {
				reduce = 1
				if searched >= 8 {
					reduce = 2
				}
			}
			score = -e.negamax(b, ply+1, depth-1-reduce, -alpha-1, -alpha)
			if !e.stop && score > alpha && reduce > 0 {
				score = -e.negamax(b, ply+1, depth-1, -alpha-1, -alpha)
			}
			if !e.stop && score > alpha && score < beta {
				score = -e.negamax(b, ply+1, depth-1, -beta, -alpha)
			}
		}
		b.unmake(m, u)
		if e.stop {
			return 0
		}
		searched++
		if score > bestScore {
			bestScore = score
			bestMove = m
		}
		if score > alpha {
			alpha = score
		}
		if alpha >= beta {
			if !e.isCapture(b, m) {
				if e.killers[ply][0] != m {
					e.killers[ply][1] = e.killers[ply][0]
					e.killers[ply][0] = m
				}
				side := 0
				if !b.White {
					side = 1
				}
				e.history[side][b.Sq[m.From].kind()-1][m.To] += depth * depth
			}
			break
		}
	}
	flag := uint8(flagUpper)
	if bestScore > origAlpha {
		flag = flagExact
	}
	if bestScore >= beta {
		flag = flagLower
	}
	if ent.Key != b.Hash || int(ent.Depth) <= depth {
		ent.Key = b.Hash
		ent.Depth = int16(depth)
		ent.Flag = flag
		ent.Score = int32(bestScore)
		ent.Best = bestMove
		ent.HasBest = true
	}
	return bestScore
}

func (e *Engine) searchRoot(b *Board, depth, alpha, beta int) (Move, int, bool) {
	moves := e.moves[0][:b.genLegalInto(&e.moves[0])]
	if len(moves) == 0 {
		return Move{}, 0, false
	}
	// order by previous iteration's best move, then history & captures
	orderMoves(b, moves, e.prevBest, e.hasPrev, 0, e)
	var bestMove = moves[0]
	bestScore := -inf
	for mi, m := range moves {
		u := b.make(m)
		e.posHist[1] = b.Hash
		// avoid a third occurrence of a game position when winning
		if e.seen[b.Hash] >= 2 && e.hasPrevScore && e.prevScore > 20 {
			b.unmake(m, u)
			continue
		}
		var score int
		if mi == 0 {
			score = -e.negamax(b, 1, depth-1, -beta, -alpha)
		} else {
			score = -e.negamax(b, 1, depth-1, -alpha-1, -alpha)
			if !e.stop && score > alpha {
				score = -e.negamax(b, 1, depth-1, -beta, -alpha)
			}
		}
		b.unmake(m, u)
		if e.stop {
			return Move{}, 0, false
		}
		if score > bestScore {
			bestScore = score
			bestMove = m
		}
		if score > alpha {
			alpha = score
		}
	}
	return bestMove, bestScore, true
}

func (e *Engine) choose(b *Board, ply int) Move {
	if ply == 0 {
		e.seen = make(map[uint64]int)
	}
	if e.seen == nil {
		e.seen = make(map[uint64]int)
	}
	e.seen[b.Hash]++
	e.nodes = 0
	e.stop = false
	e.hasPrev = false
	e.hasPrevScore = false
	e.deadline = time.Now().Add(time.Duration(e.budgetMs) * time.Millisecond)
	for i := range e.history {
		for j := range e.history[i] {
			for k := range e.history[i][j] {
				e.history[i][j][k] = 0
			}
		}
	}
	for i := range e.killers {
		e.killers[i][0], e.killers[i][1] = Move{}, Move{}
	}
	e.posHist[0] = b.Hash
	moves := b.genLegal()
	if len(moves) == 0 {
		return Move{}
	}
	if len(moves) == 1 {
		return moves[0]
	}
	best := moves[0]
	for depth := 1; depth <= 64; depth++ {
		if time.Now().After(e.deadline) {
			break
		}
		m, sc, ok := e.searchRoot(b, depth, -inf, inf)
		if !ok || e.stop {
			break
		}
		best = m
		e.prevBest, e.hasPrev = m, true
		e.prevScore, e.hasPrevScore = sc, true
	}
	return best
}
