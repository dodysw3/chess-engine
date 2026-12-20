package main

import "time"

const (
	mateScore = 30000
	mateBound = 29000
	maxPly    = 128
	infScore  = 32000
)

type ttEntry struct {
	key   uint64
	move  Move
	score int16
	depth int8
	bound uint8 // 1 upper, 2 exact, 3 lower
	age   uint8
}

type Search struct {
	tt       []ttEntry
	deadline time.Time
	budget   time.Duration
	start    time.Time
	nodes    uint64
	stopped  bool
	age      uint8

	history     [2][128][128]int32
	killers     [maxPly][2]Move
	path        [maxPly]uint64
	pv          [maxPly][maxPly]Move
	pvLen       [maxPly]int
	gameHistory map[uint64]int
	lastRootKey uint64
	lastRootPly int
}

func newSearch(budget time.Duration, ttMB int) *Search {
	if ttMB < 1 {
		ttMB = 1
	}
	entrySize := int64(32)
	count := int64(ttMB) * 1024 * 1024 / entrySize
	size := 1
	for int64(size)*2 <= count {
		size *= 2
	}
	if size < 1024 {
		size = 1024
	}
	return &Search{tt: make([]ttEntry, size), budget: budget, gameHistory: make(map[uint64]int), lastRootPly: -1}
}

func (s *Search) notePosition(key uint64, ply int) {
	if ply == 0 || (s.lastRootPly >= 0 && ply < s.lastRootPly) {
		s.gameHistory = make(map[uint64]int)
		s.lastRootPly = -1
	}
	if ply == s.lastRootPly {
		s.lastRootKey = key
		return
	}
	if s.lastRootPly >= 0 {
		s.gameHistory[s.lastRootKey]++
	}
	s.lastRootKey = key
	s.lastRootPly = ply
}

func (s *Search) stopCheck() bool {
	if s.stopped {
		return true
	}
	if s.nodes&1023 == 0 && time.Now().After(s.deadline) {
		s.stopped = true
	}
	return s.stopped
}

func (s *Search) searchRoot(b Board, maxDepth int) (Move, int, int) {
	legal := b.legalMoves()
	if len(legal) == 0 {
		return noMove, 0, 0
	}
	bestMove := legal[0]
	bestScore := evaluate(b)
	s.nodes = 0
	s.stopped = false
	s.start = time.Now()
	s.deadline = s.start.Add(s.budget)
	s.age++
	if s.age == 0 {
		s.age = 1
	}
	s.path[0] = b.key
	completed := 0
	prev := 0
	for depth := 1; depth <= maxDepth; depth++ {
		if time.Now().After(s.deadline) {
			break
		}
		s.pvLen[0] = 0
		alpha, beta := -infScore, infScore
		window := 35
		if depth >= 3 {
			alpha = prev - window
			beta = prev + window
		}
		var score int
		for {
			score = s.negamax(b, depth, alpha, beta, 0, true)
			if s.stopped {
				break
			}
			if score <= alpha {
				alpha = max(-infScore, alpha-window)
				window *= 2
				continue
			}
			if score >= beta {
				beta = min(infScore, beta+window)
				window *= 2
				continue
			}
			break
		}
		if s.stopped {
			break
		}
		if s.pvLen[0] > 0 {
			bestMove = s.pv[0][0]
			bestScore = score
			prev = score
			completed = depth
		}
		if absInt(score) >= mateBound {
			break
		}
	}
	return bestMove, bestScore, completed
}

func (s *Search) negamax(b Board, depth, alpha, beta, ply int, allowNull bool) int {
	if ply >= maxPly-1 {
		return evaluate(b)
	}
	s.nodes++
	if s.stopCheck() {
		return 0
	}
	s.pvLen[ply] = ply
	s.path[ply] = b.key
	if b.halfmove >= 100 || (ply > 0 && s.isRepetition(b.key, ply)) {
		return 0
	}
	if depth <= 0 {
		return s.quiescence(b, alpha, beta, ply, 0)
	}

	inCheck := b.inCheck(b.side)
	if inCheck {
		depth++
	}
	originalAlpha := alpha
	entry := &s.tt[b.key&uint64(len(s.tt)-1)]
	var ttMove Move
	if entry.key == b.key {
		ttMove = entry.move
		if ply != 0 && int(entry.depth) >= depth {
			score := scoreFromTT(int(entry.score), ply)
			switch entry.bound {
			case 2:
				return score
			case 3:
				if score >= beta {
					return score
				}
			case 1:
				if score <= alpha {
					return score
				}
			}
		}
	}

	staticEval := evaluate(b)
	if allowNull && depth >= 3 && !inCheck && staticEval >= beta && hasNonPawnMaterial(b, b.side) {
		nullDepth := depth - 1 - (2 + depth/5)
		if nullDepth < 0 {
			nullDepth = 0
		}
		if score := -s.negamax(b.makeNull(), nullDepth, -beta, -beta+1, ply+1, false); score >= beta {
			return score
		}
		if s.stopped {
			return 0
		}
	}

	moves := b.legalMoves()
	if len(moves) == 0 {
		if inCheck {
			return -mateScore + ply
		}
		return 0
	}
	s.orderMoves(b, moves, ttMove, ply)
	bestScore := -infScore
	bestMove := noMove
	searched := 0
	for _, m := range moves {
		if s.stopCheck() {
			break
		}
		quiet := b.sq[int(m.To)] == 0 && m.Promo == 0
		if absPiece(b.sq[int(m.From)]) == Pawn && int16(m.To) == b.ep {
			quiet = false
		}
		if !inCheck && depth == 1 && searched >= 3 && quiet && staticEval+115 <= alpha {
			continue
		}

		next := b.makeMove(m)
		nextDepth := depth - 1
		var score int
		if searched == 0 {
			score = -s.negamax(next, nextDepth, -beta, -alpha, ply+1, true)
		} else {
			reduction := 0
			if depth >= 3 && searched >= 3 && quiet && !inCheck {
				reduction = 1
				if depth >= 5 && searched >= 8 {
					reduction++
				}
			}
			score = -s.negamax(next, nextDepth-reduction, -alpha-1, -alpha, ply+1, true)
			if score > alpha && reduction > 0 {
				score = -s.negamax(next, nextDepth, -alpha-1, -alpha, ply+1, true)
			}
			if score > alpha && score < beta {
				score = -s.negamax(next, nextDepth, -beta, -alpha, ply+1, true)
			}
		}
		if s.stopped {
			break
		}
		searched++
		if score > bestScore {
			bestScore, bestMove = score, m
			s.pv[ply][ply] = m
			for j := ply + 1; j < s.pvLen[ply+1]; j++ {
				s.pv[ply][j] = s.pv[ply+1][j]
			}
			s.pvLen[ply] = s.pvLen[ply+1]
		}
		if score > alpha {
			alpha = score
		}
		if alpha >= beta {
			if quiet {
				s.recordCutoff(b.side, m, depth, ply)
			}
			break
		}
	}
	if s.stopped {
		return 0
	}
	if searched == 0 {
		// All moves may be skipped by shallow futility pruning. Search one legal move.
		m := moves[0]
		bestMove = m
		bestScore = -s.negamax(b.makeMove(m), depth-1, -beta, -alpha, ply+1, true)
		if s.stopped {
			return 0
		}
		s.pv[ply][ply] = m
		s.pvLen[ply] = s.pvLen[ply+1]
	}
	bound := uint8(2)
	if bestScore <= originalAlpha {
		bound = 1
	} else if bestScore >= beta {
		bound = 3
	}
	if entry.key != b.key || int(entry.depth) <= depth || entry.age != s.age {
		entry.key = b.key
		entry.move = bestMove
		entry.score = int16(scoreToTT(bestScore, ply))
		entry.depth = int8(min(depth, 127))
		entry.bound = bound
		entry.age = s.age
	}
	return bestScore
}

func (s *Search) quiescence(b Board, alpha, beta, ply, qdepth int) int {
	if ply >= maxPly-1 {
		return evaluate(b)
	}
	s.nodes++
	if s.stopCheck() {
		return 0
	}
	s.pvLen[ply] = ply
	s.path[ply] = b.key
	if b.halfmove >= 100 || (ply > 0 && s.isRepetition(b.key, ply)) {
		return 0
	}
	inCheck := b.inCheck(b.side)
	stand := -infScore
	if !inCheck {
		stand = evaluate(b)
		if stand >= beta {
			return stand
		}
		if stand > alpha {
			alpha = stand
		}
		if qdepth >= 16 {
			return stand
		}
	}
	moves := b.legalMoves()
	if len(moves) == 0 {
		if inCheck {
			return -mateScore + ply
		}
		return stand
	}
	if !inCheck {
		kept := moves[:0]
		for _, m := range moves {
			if b.sq[int(m.To)] != 0 || m.Promo != 0 || (absPiece(b.sq[int(m.From)]) == Pawn && int16(m.To) == b.ep) {
				kept = append(kept, m)
			}
		}
		moves = kept
	}
	if len(moves) == 0 {
		return stand
	}
	s.orderMoves(b, moves, noMove, ply)
	for _, m := range moves {
		score := -s.quiescence(b.makeMove(m), -beta, -alpha, ply+1, qdepth+1)
		if s.stopped {
			return 0
		}
		if score >= beta {
			return score
		}
		if score > alpha {
			alpha = score
		}
	}
	return alpha
}

func (s *Search) orderMoves(b Board, moves []Move, ttMove Move, ply int) {
	scores := make([]int, len(moves))
	for i, m := range moves {
		scores[i] = s.moveScore(b, m, ttMove, ply)
	}
	for i := 0; i < len(moves); i++ {
		best := i
		for j := i + 1; j < len(moves); j++ {
			if scores[j] > scores[best] {
				best = j
			}
		}
		moves[i], moves[best] = moves[best], moves[i]
		scores[i], scores[best] = scores[best], scores[i]
	}
}

func (s *Search) moveScore(b Board, m, ttMove Move, ply int) int {
	if !ttMove.isZero() && m.same(ttMove) {
		return 1_000_000
	}
	from, to := int(m.From), int(m.To)
	attacker, victim := absPiece(b.sq[from]), absPiece(b.sq[to])
	if attacker == Pawn && int16(to) == b.ep && victim == 0 {
		victim = Pawn
	}
	if victim != 0 {
		score := 100_000 + int(victim)*100 - int(attacker)
		if m.Promo != 0 {
			score += int(m.Promo) * 100
		}
		return score
	}
	if m.Promo != 0 {
		return 90_000 + int(m.Promo)*100
	}
	if ply < maxPly {
		if m.same(s.killers[ply][0]) {
			return 80_000
		}
		if m.same(s.killers[ply][1]) {
			return 79_000
		}
	}
	return int(s.history[b.side][from][to])
}

func (s *Search) recordCutoff(side int8, m Move, depth, ply int) {
	if ply < maxPly && !m.same(s.killers[ply][0]) {
		s.killers[ply][1] = s.killers[ply][0]
		s.killers[ply][0] = m
	}
	bonus := depth * depth
	if bonus > 2000 {
		bonus = 2000
	}
	h := &s.history[side][m.From][m.To]
	*h += int32(bonus)
	if *h > 20000 {
		*h = 20000
	}
}

func (s *Search) isRepetition(key uint64, ply int) bool {
	count := s.gameHistory[key]
	for i := 0; i <= ply; i++ {
		if s.path[i] == key {
			count++
		}
	}
	return count >= 3
}

func scoreToTT(score, ply int) int {
	if score > mateBound {
		return score + ply
	}
	if score < -mateBound {
		return score - ply
	}
	return score
}
func scoreFromTT(score, ply int) int {
	if score > mateBound {
		return score - ply
	}
	if score < -mateBound {
		return score + ply
	}
	return score
}
func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

func hasNonPawnMaterial(b Board, side int8) bool {
	for sq, p := range b.sq {
		if sq&0x88 != 0 {
			continue
		}
		if p != 0 && colorOf(p) == side && absPiece(p) >= Knight && absPiece(p) <= Queen {
			return true
		}
	}
	return false
}

var mgValue = [...]int{0, 100, 325, 335, 510, 950, 0}
var egValue = [...]int{0, 120, 315, 345, 525, 930, 0}
var phaseValue = [...]int{0, 0, 1, 1, 2, 4, 0}

func evaluate(b Board) int {
	mg, eg, phase := 0, 0, 0
	pawns := [2][8]int{}
	filePawns := [2][8]int{}
	bishops := [2]int{}
	for sq := 0; sq < 128; sq++ {
		if sq&0x88 != 0 {
			sq += 7
			continue
		}
		p := b.sq[sq]
		if p == 0 {
			continue
		}
		side := int(colorOf(p))
		file, row := sq&7, sq>>4
		if absPiece(p) == Pawn {
			pawns[side][file]++
			filePawns[side][file] |= 1 << row
		}
		if absPiece(p) == Bishop {
			bishops[side]++
		}
		phase += phaseValue[absPiece(p)]
		adv, orientedRow := row, row
		if side == int(White) {
			adv = 6 - row
		} else {
			adv = row - 1
			orientedRow = 7 - row
		}
		if adv < 0 {
			adv = 0
		}
		if adv > 7 {
			adv = 7
		}
		center := 6 - (absInt(2*file-7)+absInt(2*orientedRow-7))/2
		piece := int(absPiece(p))
		posMG, posEG := 0, 0
		switch piece {
		case int(Pawn):
			posMG = adv*8 + center*2
			posEG = adv*12 + center
		case int(Knight):
			posMG, posEG = center*10, center*7
			if adv == 0 {
				posMG -= 8
			}
		case int(Bishop):
			posMG, posEG = center*5, center*6
		case int(Rook):
			posMG, posEG = adv*2, center*3
			if (side == int(White) && row == 1) || (side == int(Black) && row == 6) {
				posMG += 18
				posEG += 12
			}
		case int(Queen):
			posMG, posEG = center*2, center*4
		case int(King):
			posMG = -center*7 - adv*3
			posEG = center * 10
			if (side == int(White) && (sq == 118 || sq == 114)) || (side == int(Black) && (sq == 6 || sq == 2)) {
				posMG += 28
			}
		}
		valueMG := mgValue[piece] + posMG
		valueEG := egValue[piece] + posEG
		if side == int(White) {
			mg += valueMG
			eg += valueEG
		} else {
			mg -= valueMG
			eg -= valueEG
		}
	}
	for side := 0; side < 2; side++ {
		sign := 1
		if side == int(Black) {
			sign = -1
		}
		if bishops[side] >= 2 {
			mg += sign * 28
			eg += sign * 38
		}
		for file := 0; file < 8; file++ {
			if pawns[side][file] > 1 {
				penalty := (pawns[side][file] - 1) * 13
				mg -= sign * penalty
				eg -= sign * penalty
			}
			if pawns[side][file] == 0 {
				continue
			}
			isolated := (file == 0 || pawns[side][file-1] == 0) && (file == 7 || pawns[side][file+1] == 0)
			for row := 0; row < 8; row++ {
				if filePawns[side][file]&(1<<row) == 0 {
					continue
				}
				if isolated {
					mg -= sign * 12
					eg -= sign * 10
				}
				passed := true
				for ef := max(0, file-1); ef <= min(7, file+1); ef++ {
					mask := filePawns[1-side][ef]
					for er := 0; er < 8; er++ {
						if mask&(1<<er) != 0 && ((side == int(White) && er < row) || (side == int(Black) && er > row)) {
							passed = false
						}
					}
				}
				if passed {
					advance := 6 - row
					if side == int(Black) {
						advance = row - 1
					}
					advance = max(0, min(7, advance))
					bonus := [...]int{0, 5, 12, 22, 38, 62, 95, 0}[advance]
					mg += sign * bonus
					eg += sign * (bonus + advance*5)
				}
			}
		}
	}
	// Rook files and king shelter add positional guidance without dominating material.
	for sq := 0; sq < 128; sq++ {
		if sq&0x88 != 0 {
			sq += 7
			continue
		}
		p := b.sq[sq]
		if p == 0 || absPiece(p) != Rook {
			continue
		}
		side := int(colorOf(p))
		sign := 1
		if side == int(Black) {
			sign = -1
		}
		file := sq & 7
		if pawns[side][file] == 0 {
			bonus := 12
			if pawns[1-side][file] == 0 {
				bonus = 20
			}
			mg += sign * bonus
			eg += sign * (bonus / 2)
		}
	}
	for side := 0; side < 2; side++ {
		kingSq := int(b.king[side])
		row, file := kingSq>>4, kingSq&7
		forward := -16
		sign := 1
		if side == int(Black) {
			forward, sign = 16, -1
		}
		shelter := 0
		for df := -1; df <= 1; df++ {
			f := file + df
			if f < 0 || f > 7 {
				continue
			}
			s := kingSq + forward + df
			if onBoard(s) && b.sq[s] == Pawn*int8(1-2*side) {
				shelter += 9
			}
		}
		if row == 0 || row == 7 {
			mg += sign * (shelter - 8)
		} else {
			mg += sign * shelter / 2
		}
	}
	phase = min(24, phase)
	score := (mg*phase + eg*(24-phase)) / 24
	if b.side == Black {
		score = -score
	}
	return score
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}
