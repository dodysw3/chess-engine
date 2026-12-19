package main

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

const (
	INF        = 30000
	MATE       = 29000
	MATE_BOUND = MATE - 256
	MAXPLY     = 128
)

const (
	ttExact = 1
	ttLower = 2
	ttUpper = 3
)

func nanotime() int64 { return time.Now().UnixNano() }

func isPV0(window int32) bool { return window > 1 }

type ttEntry struct {
	key   uint32
	move  uint32
	score int16
	depth int8
	flag  uint8
	gen   uint8
}

// Search feature switches, set from the -x option (comma-separated names):
// nott, nonull, noprune, nolmr, nolazy, noraz. Used for self-play testing.
var (
	noTT    bool
	noNull  bool
	noPrune bool
	noLMR   bool
	noLazy  bool
	lmrSoft bool
	dev     = true
	ev2     bool
	useCM   = true
	useIID  = true
	useRFP  = true
	useRaz  = true
	// pruning depth limits (tunable)
	futD   = 0 // futility pruning of quiet moves up to this depth (0 = off; lost in A/B)
	seeQD  = 0 // quiet moves with SEE < -10 pruned up to this depth (0 = off; lost in A/B)
	seeCD  = 2 // losing captures pruned up to this depth
	useLMP = true
)

var rootTrace = getenv("TRACE")

func setFeatures(spec string) {
	for _, f := range strings.Split(spec, ",") {
		switch strings.TrimSpace(f) {
		case "nott":
			noTT = true
		case "nonull":
			noNull = true
		case "noprune":
			noPrune = true
		case "nolmr":
			noLMR = true
		case "nolazy":
			noLazy = true
		case "lmrsoft":
			lmrSoft = true
		case "ev2":
			ev2 = true
		case "nocm":
			useCM = false
		case "noiid":
			useIID = false
		case "norfp":
			useRFP = false
		case "dev":
			dev = true
		case "noraz":
			useRaz = false
		case "fut1":
			futD = 1
		case "fut2":
			futD = 2
		case "fut3":
			futD = 3
		case "seq2":
			seeQD = 2
		case "seq3":
			seeQD = 3
		case "seq4":
			seeQD = 4
		case "sec2":
			seeCD = 2
		case "sec3":
			seeCD = 3
		case "sec4":
			seeCD = 4
		case "nolmp":
			useLMP = false
		}
	}
}

type Searcher struct {
	tt       []ttEntry
	ttMask   uint32
	gen      uint8
	nodes    uint64
	stop     bool
	deadline int64

	killers   [MAXPLY][2]uint32
	history   [2][128][128]int32
	counter   [16]uint32 // reply to a move by a given piece type/colour
	lastPiece int8       // piece that made the previous move (for counter moves)
	extLeft   int        // remaining check extensions on the current path

	stack   []Undo
	lastTo  int
	startNS int64

	noiseKey uint64 // per-game salt for tiny leaf score noise (opening variety)
	amp      int32

	ttSave    []ttEntry
	ttScratch []ttEntry

	// root results
	rootScores map[uint32]int32
	depthDone  int
}

func newSearcher(ttMB int) *Searcher {
	entries := 1 << 20
	for entries*12 < ttMB*1024*1024 && entries < 1<<26 {
		entries <<= 1
	}
	return &Searcher{
		tt:         make([]ttEntry, entries),
		ttMask:     uint32(entries - 1),
		rootScores: map[uint32]int32{},
	}
}

func (s *Searcher) tick() bool {
	s.nodes++
	if s.nodes&1023 == 0 && nanotime() > s.deadline {
		s.stop = true
	}
	return s.stop
}

func (s *Searcher) ttProbe(key uint64) *ttEntry {
	e := &s.tt[uint32(key)&s.ttMask]
	if e.flag == 0 || e.key != uint32(key>>32) {
		return nil
	}
	return e
}

func (s *Searcher) ttStore(key uint64, move uint32, score int32, depth int, flag int, ply int) {
	e := &s.tt[uint32(key)&s.ttMask]
	if e.flag != 0 && e.key == uint32(key>>32) && e.gen == s.gen && int(e.depth) > depth && flag != ttExact {
		return
	}
	sc := score
	if sc > MATE_BOUND {
		sc += int32(ply)
	} else if sc < -MATE_BOUND {
		sc -= int32(ply)
	}
	if move == 0 {
		move = e.move
	}
	e.key = uint32(key >> 32)
	e.move = move
	e.score = int16(sc)
	e.depth = int8(depth)
	e.flag = uint8(flag)
	e.gen = s.gen
}

func (s *Searcher) ttScore(e *ttEntry, ply int) int32 {
	sc := int32(e.score)
	if sc > MATE_BOUND {
		sc -= int32(ply)
	} else if sc < -MATE_BOUND {
		sc += int32(ply)
	}
	return sc
}

func (s *Searcher) scoreMoves(p *Pos, moves []uint32, scores []int32, ttMove uint32, ply int) {
	k0, k1 := s.killers[ply][0], s.killers[ply][1]
	cm := uint32(0)
	if useCM && s.lastPiece != Empty {
		cm = s.counter[s.lastPiece]
	}
	side := p.side
	for i, m := range moves {
		switch {
		case m == ttMove:
			scores[i] = 1 << 26
		case isCapture(m):
			see := p.see(m)
			base := int32(1 << 16)
			if see >= 0 {
				base = 1 << 24
			}
			scores[i] = base + int32(see)*4 + int32(typeOf(p.bd[mTo(m)]))*4 - int32(typeOf(p.bd[mFrom(m)]))
		case mPromo(m) == 5:
			scores[i] = 1<<24 - 1
		case m == k0:
			scores[i] = 1<<23 + 1
		case m == k1:
			scores[i] = 1 << 23
		case m == cm:
			scores[i] = 1<<22 + 1
		default:
			scores[i] = 8*1024 + s.history[side][mFrom(m)][mTo(m)]
		}
	}
}

func pickMove(moves []uint32, scores []int32, i int) {
	best := i
	for j := i + 1; j < len(moves); j++ {
		if scores[j] > scores[best] {
			best = j
		}
	}
	if best != i {
		moves[i], moves[best] = moves[best], moves[i]
		scores[i], scores[best] = scores[best], scores[i]
	}
}

func (s *Searcher) isRepetition(p *Pos) bool {
	n := p.halfmove
	if len(s.stack) < n {
		n = len(s.stack)
	}
	st := s.stack
	for i := len(st) - 1; i >= len(st)-n; i-- {
		if st[i].key == p.key {
			return true
		}
	}
	return false
}

// quiescence search
func (s *Searcher) qsearch(p *Pos, alpha, beta int32, ply int) int32 {
	if s.tick() {
		return 0
	}
	if ply >= MAXPLY-1 {
		return p.evaluate()
	}
	inCheck := p.inCheck()
	if !inCheck && !noLazy {
		if sc := p.lazyScore(); sc+250 <= beta {
			return sc + 125
		}
	}
	var moves [256]uint32
	var scores [256]int32

	if !inCheck {
		stand := p.evaluate()
		if s.amp > 0 {
			// tiny pseudo-random jitter (hash of the position) so equal-looking
			// moves are not always chosen in the same order across games
			stand += int32(uint8((p.key^s.noiseKey)>>32))*s.amp/127 - s.amp
		}
		if stand >= beta {
			return stand
		}
		if stand > alpha {
			alpha = stand
		}
		list := p.genCaptures(moves[:0])
		s.scoreMoves(p, list, scores[:len(list)], 0, ply)
		best := stand
		for i := 0; i < len(list); i++ {
			pickMove(list, scores[:len(list)], i)
			m := list[i]
			if mPromo(m) != 5 && p.see(m) < 0 {
				continue
			}
			if mPromo(m) == 0 && best+int32(seeVal[typeOf(p.bd[mTo(m)])])+200 < alpha {
				continue
			}
			var u Undo
			p.makeMove(m, &u)
			if p.attacked(p.king[p.side^1], p.side) {
				p.unmakeMove(m, &u)
				continue
			}
			s.stack = append(s.stack, u)
			sc := -s.qsearch(p, -beta, -alpha, ply+1)
			s.stack = s.stack[:len(s.stack)-1]
			p.unmakeMove(m, &u)
			if s.stop {
				return 0
			}
			if sc > best {
				best = sc
			}
			if sc > alpha {
				alpha = sc
			}
			if alpha >= beta {
				break
			}
		}
		return best
	}

	list := p.genMoves(moves[:0])
	s.scoreMoves(p, list, scores[:len(list)], 0, ply)
	best := int32(-INF)
	legal := 0
	for i := 0; i < len(list); i++ {
		pickMove(list, scores[:len(list)], i)
		m := list[i]
		var u Undo
		p.makeMove(m, &u)
		if p.attacked(p.king[p.side^1], p.side) {
			p.unmakeMove(m, &u)
			continue
		}
		s.stack = append(s.stack, u)
		sc := -s.qsearch(p, -beta, -alpha, ply+1)
		s.stack = s.stack[:len(s.stack)-1]
		p.unmakeMove(m, &u)
		if s.stop {
			return 0
		}
		legal++
		if sc > best {
			best = sc
		}
		if sc > alpha {
			alpha = sc
		}
		if alpha >= beta {
			break
		}
	}
	if legal == 0 {
		return -int32(MATE) + int32(ply)
	}
	return best
}

var futilityMargin = [5]int32{0, 130, 260, 420, 600}

func (s *Searcher) negamax(p *Pos, depth int, alpha, beta int32, ply int, canNull bool) (score int32) {
	extDone := false
	defer func() {
		if extDone {
			s.extLeft++
		}
	}()
	if s.tick() {
		return 0
	}
	if ply >= MAXPLY-1 {
		return p.evaluate()
	}
	inCheck := p.inCheck()
	if inCheck && s.extLeft > 0 {
		// check extension, funded from a per-path budget so that endless
		// checking lines cannot blow up the tree
		depth++
		s.extLeft--
		extDone = true
	}
	if depth <= 0 {
		return s.qsearch(p, alpha, beta, ply)
	}
	lazyAlpha := alpha - 300
	if inCheck || beta-alpha > 1 {
		lazyAlpha = -INF
	}

	if p.halfmove >= 100 || s.isRepetition(p) {
		return 0
	}

	ttMove := uint32(0)
	if noTT {
		s.ttScratch[0] = ttEntry{}
	}
	if e := s.ttProbe(p.key); e != nil {
		ttMove = e.move
		if int(e.depth) >= depth {
			sc := s.ttScore(e, ply)
			switch e.flag {
			case ttExact:
				return sc
			case ttLower:
				if sc >= beta {
					return sc
				}
				if sc > alpha {
					alpha = sc
				}
			case ttUpper:
				if sc <= alpha {
					return sc
				}
				if sc < beta {
					beta = sc
				}
			}
			if alpha >= beta {
				return sc
			}
		}
	}
	isPV := beta-alpha > 1
	alpha0 := alpha

	// mate distance pruning
	if alpha < -MATE+int32(ply) {
		alpha = -MATE + int32(ply)
	}
	if beta > MATE-int32(ply) {
		beta = MATE - int32(ply)
	}
	if alpha >= beta {
		return alpha
	}

	if lazyAlpha > -INF && !noLazy {
		if sc := p.lazyScore(); sc <= lazyAlpha {
			return sc
		}
	}
	static := p.evaluate()

	// reverse futility pruning: comfortably above beta at shallow depth
	if useRFP && !isPV && !inCheck && depth <= 7 && static-int32(depth)*85 >= beta && beta > -MATE_BOUND {
		return static - int32(depth)*20
	}
	// razoring: far below alpha at low depth, only tactics can help
	if useRaz && !isPV && !inCheck && depth <= 2 && static+int32(depth)*140+120 <= alpha {
		return s.qsearch(p, alpha, beta, ply)
	}
	futile := !inCheck && !isPV && static+int32(depth)*80 <= alpha

	// static exchange pruning of tt move is deliberately not done

	// null move pruning
	if !noNull && canNull && !isPV && !inCheck && depth >= 3 && static >= beta && p.halfmove > 0 && beta < MATE_BOUND &&
		p.np[p.side] > 0 {
		R := 3 + depth/5
		var u Undo
		p.makeNull(&u)
		sc := -s.negamax(p, depth-1-R, -beta, -beta+1, ply+1, false)
		p.unmakeNull(&u)
		if s.stop {
			return 0
		}
		if sc >= beta {
			if sc > MATE_BOUND {
				sc = beta
			}
			if depth < MAXPLY && !noTT {
				s.ttStore(p.key, 0, sc, depth, ttLower, ply)
			}
			return sc
		}
	}

	if useIID && ttMove == 0 && depth >= 5 {
		// internal iterative deepening: a shallow search fills the TT move
		d := depth - 3
		if !isPV {
			d = depth - 5
		}
		s.negamax(p, d, alpha, beta, ply, false)
		if s.stop {
			return 0
		}
		if e := s.ttProbe(p.key); e != nil {
			ttMove = e.move
		}
	}
	var moves [256]uint32
	var scores [256]int32
	list := p.genMoves(moves[:0])
	s.scoreMoves(p, list, scores[:len(list)], ttMove, ply)

	best := int32(-INF)
	bestMove := uint32(0)
	legal := 0
	quietTried := 0
	quietLimit := 5 + depth*depth
	prevLastTo := s.lastTo
	s.lastTo = -1

	for i := 0; i < len(list); i++ {
		pickMove(list, scores[:len(list)], i)
		m := list[i]
		capture := isCapture(m)
		quiet := !capture && mPromo(m) == 0
		if legal > 0 {
			see := 0
			if capture {
				see = p.see(m)
				if see < 0 && depth <= seeCD && mTo(m) != prevLastTo && !inCheck && !noPrune {
					continue
				}
			} else if mPromo(m) == 0 {
				if !inCheck && depth <= seeQD && !noPrune {
					if p.see(m) < -10 {
						continue
					}
				}
				if !inCheck {
					if futile && depth <= futD && !noPrune {
						continue
					}
					if useLMP && quietTried >= quietLimit && !isPV && !noPrune {
						continue
					}
				}
			}
		}
		var u Undo
		p.makeMove(m, &u)
		if p.attacked(p.king[p.side^1], p.side) {
			p.unmakeMove(m, &u)
			continue
		}
		givesCheck := p.inCheck()
		newDepth := depth - 1
		s.stack = append(s.stack, u)
		s.lastTo = mTo(m)
		prevPiece := s.lastPiece
		s.lastPiece = u.moved
		var sc int32
		if legal == 0 {
			sc = -s.negamax(p, newDepth, -beta, -alpha, ply+1, true)
			if sc > alpha && isPV {
				// re-search with full window if alpha was narrowed by TT
				if alpha0 > alpha {
					sc = -s.negamax(p, newDepth, -beta, -alpha0, ply+1, true)
				}
			}
		} else {
			reduction := 0
			if quiet && depth >= 3 && legal >= 3 && !inCheck && !givesCheck && !noLMR {
				if lmrSoft {
					reduction = 1 + legal/12 + depth/16
					if !isPV {
						reduction++
					}
				} else {
					reduction = 1 + legal/10 + depth/12
					if !isPV {
						reduction++
					}
					if static <= alpha {
						reduction++
					}
				}
			}
			sc = -s.negamax(p, newDepth-reduction, -alpha-1, -alpha, ply+1, true)
			if reduction > 0 && sc > alpha && !s.stop {
				sc = -s.negamax(p, newDepth, -alpha-1, -alpha, ply+1, true)
			}
			if sc > alpha && sc < beta && !s.stop {
				sc = -s.negamax(p, newDepth, -beta, -alpha, ply+1, true)
			}
		}
		s.stack = s.stack[:len(s.stack)-1]
		p.unmakeMove(m, &u)
		s.lastPiece = prevPiece
		if s.stop {
			s.lastTo = prevLastTo
			return 0
		}
		legal++
		if quiet {
			quietTried++
		}
		if sc > best {
			best = sc
			bestMove = m
			if sc > alpha {
				alpha = sc
			}
			if alpha >= beta {
				if quiet {
					k := s.killers[ply]
					if k[0] != m {
						k[1], k[0] = k[0], m
					}
					if useCM && prevPiece != Empty {
						s.counter[prevPiece] = m
					}
					h := &s.history[p.side^1][mFrom(m)][mTo(m)]
					bonus := int32(depth * depth)
					if *h+bonus > 1<<18 {
						for a := range s.history {
							for b := range s.history[a] {
								for c := range s.history[a][b] {
									s.history[a][b][c] /= 2
								}
							}
						}
					} else {
						*h += bonus
					}
				}
				break
			}
		}
	}
	s.lastTo = prevLastTo
	if legal == 0 {
		// either no legal move, or every move was pruned as hopeless
		any := p.hasLegal()
		if any {
			return static // fail low: the position is bad but not stalemate
		}
		if inCheck {
			return -int32(MATE) + int32(ply)
		}
		return 0
	}
	flag := ttUpper
	if best >= beta {
		flag = ttLower
	} else if best > alpha0 {
		flag = ttExact
	}
	if !noTT {
		s.ttStore(p.key, bestMove, best, depth, flag, ply)
	}
	return best
}

type rootEntry struct {
	m uint32
	s int32
}

// Think searches p for at most budgetNS nanoseconds and returns the best move,
// its score, and the completed depth. rootScores holds the last iteration's
// score of every root move (fail-low moves hold an upper bound).
func (s *Searcher) Think(p *Pos, budgetNS int64, maxDepth int) (uint32, int32, int) {
	s.startNS = nanotime()
	s.deadline = s.startNS + budgetNS
	s.stop = false
	s.gen++
	s.stack = s.stack[:0]
	s.lastTo = -1
	s.lastPiece = Empty
	s.nodes = 0
	for a := range s.history {
		for b := range s.history[a] {
			for c := range s.history[a][b] {
				s.history[a][b][c] /= 2
			}
		}
	}
	for i := range s.killers {
		s.killers[i] = [2]uint32{0, 0}
	}
	var buf [256]uint32
	var scores [256]int32
	legal := p.legalMoves(buf[:0])
	if len(legal) == 0 {
		return 0, 0, 0
	}
	s.scoreMoves(p, legal, scores[:len(legal)], 0, 0)
	root := make([]rootEntry, len(legal))
	for i, m := range legal {
		root[i] = rootEntry{m, scores[i] * 64}
	}
	sort.SliceStable(root, func(i, j int) bool { return root[i].s > root[j].s })
	if len(root) == 1 {
		return root[0].m, 0, 0
	}

	bestMove := root[0].m
	bestScore := int32(0)
	completed := 0
	s.depthDone = 0
	s.rootScores = map[uint32]int32{}

	for depth := 1; depth <= maxDepth; depth++ {
		var iterBest uint32
		var iterScore int32
		firstDone := false
		winAlpha, winBeta := int32(-INF), int32(INF)
		if depth >= 5 && bestScore > -MATE_BOUND && bestScore < MATE_BOUND {
			winAlpha, winBeta = bestScore-30, bestScore+30
		}
		for attempt := 0; attempt < 6; attempt++ {
			iterBest, iterScore = 0, -INF
			firstDone = false
			s.extLeft = 2 + depth/2
			alpha := winAlpha
			beta := winBeta
			for i := range root {
				m := root[i].m
				var u Undo
				p.makeMove(m, &u)
				s.stack = append(s.stack, u)
				s.lastTo = mTo(m)
				var sc int32
				if i == 0 {
					sc = -s.negamax(p, depth, -beta, -alpha, 1, true)
				} else {
					sc = -s.negamax(p, depth, -alpha-1, -alpha, 1, true)
					if sc > alpha && sc < beta && !s.stop {
						sc = -s.negamax(p, depth, -beta, -alpha, 1, true)
					}
				}
				s.stack = s.stack[:len(s.stack)-1]
				p.unmakeMove(m, &u)
				if s.stop {
					break
				}
				if i == 0 {
					firstDone = true
				}
				root[i].s = sc
				if sc > iterScore {
					iterScore, iterBest = sc, m
				}
				if sc > alpha {
					alpha = sc
				}
				if alpha >= beta {
					break
				}
			}
			if s.stop {
				break
			}
			if iterScore <= winAlpha && winAlpha > -INF {
				winAlpha = max32(-INF, winAlpha-200*(1<<attempt))
				continue
			}
			if iterScore >= winBeta && winBeta < INF {
				winBeta = min32(INF, winBeta+200*(1<<attempt))
				continue
			}
			break
		}

		if s.stop {
			if firstDone && iterBest != 0 && iterScore > bestScore {
				bestMove, bestScore = iterBest, iterScore
			}
			break
		}
		if iterBest != 0 {
			bestMove, bestScore = iterBest, iterScore
		}
		completed = depth
		s.depthDone = depth
		if rootTrace != "" {
			rs := append([]rootEntry(nil), root...)
			sort.SliceStable(rs, func(i, j int) bool { return rs[i].s > rs[j].s })
			for i, re := range rs {
				if i < 6 {
					fmt.Printf("  d%d  %-7s %d\n", depth, p.SAN(re.m), re.s)
				}
			}
		}
		for i := range root {
			s.rootScores[root[i].m] = root[i].s
		}
		sort.SliceStable(root, func(i, j int) bool { return root[i].s > root[j].s })
		if bestScore > MATE_BOUND || bestScore < -MATE_BOUND {
			break
		}
		if nanotime()-s.startNS > budgetNS*88/100 {
			break
		}
	}
	return bestMove, bestScore, completed
}

func max32(a, b int32) int32 {
	if a > b {
		return a
	}
	return b
}

func min32(a, b int32) int32 {
	if a < b {
		return a
	}
	return b
}

// plain is a reference alpha-beta (no TT, no pruning, full window per move)
// used by the -cmp self-check to validate the real search.
func (s *Searcher) plain(p *Pos, depth, alpha, beta int32, ply int) int32 {
	s.nodes++
	if depth <= 0 || ply >= MAXPLY-1 {
		return s.qsearch(p, alpha, beta, ply)
	}
	if p.halfmove >= 100 {
		return 0
	}
	var buf [256]uint32
	var u Undo
	best := int32(-INF)
	moves := p.genMoves(buf[:0])
	legal := 0
	for _, m := range moves {
		p.makeMove(m, &u)
		if p.attacked(p.king[p.side^1], p.side) {
			p.unmakeMove(m, &u)
			continue
		}
		s.stack = append(s.stack, u)
		sc := -s.plain(p, depth-1, -beta, -alpha, ply+1)
		s.stack = s.stack[:len(s.stack)-1]
		p.unmakeMove(m, &u)
		legal++
		if sc > best {
			best = sc
		}
		if sc > alpha {
			alpha = sc
		}
		if alpha >= beta {
			break
		}
	}
	if legal == 0 {
		if p.inCheck() {
			return -int32(MATE) + int32(ply)
		}
		return 0
	}
	return best
}

// compare prints the score of every root move from the reference search and
// from the real negamax at the same depth.
func (s *Searcher) compare(p *Pos, depth int) {
	s.stop = false
	s.deadline = nanotime() + int64(600)*int64(time.Second)
	s.stack = s.stack[:0]
	s.lastTo = -1
	s.gen++
	for i := range s.killers {
		s.killers[i] = [2]uint32{0, 0}
	}
	var buf [256]uint32
	var u Undo
	legal := p.legalMoves(buf[:0])
	for _, m := range legal {
		p.makeMove(m, &u)
		s.stack = append(s.stack, u)
		s.nodes = 0
		ref := -s.plain(p, int32(depth-1), -INF, INF, 1)
		nref := s.nodes
		s.nodes = 0
		s.realTT(true)
		got := -s.negamax(p, depth-1, -INF, INF, 1, true)
		ngot := s.nodes
		s.stack = s.stack[:len(s.stack)-1]
		p.unmakeMove(m, &u)
		mark := ""
		if ref != got {
			mark = "   <<< MISMATCH"
		}
		fmt.Printf("%-7s ref %6d (%8d nodes)  got %6d (%8d nodes)%s\n", p.SAN(m), ref, nref, got, ngot, mark)
	}
}

func (s *Searcher) realTT(on bool) {
	if !on {
		s.ttSave, s.tt = s.tt, s.ttScratch
	} else if s.ttSave != nil {
		s.tt, s.ttSave = s.ttSave, nil
	}
}

// rootScoresFull searches every root move with a full window at fixed depth
// (no time limit) and prints the exact scores: a debugging aid (-roots).
func (s *Searcher) rootScoresFull(p *Pos, depth int) {
	s.stop = false
	s.deadline = nanotime() + int64(600)*int64(time.Second)
	s.stack = s.stack[:0]
	s.lastTo = -1
	s.gen++
	for i := range s.killers {
		s.killers[i] = [2]uint32{0, 0}
	}
	var buf [256]uint32
	var u Undo
	type row struct {
		san string
		sc  int32
	}
	var rows []row
	for _, m := range p.legalMoves(buf[:0]) {
		san := p.SAN(m)
		p.makeMove(m, &u)
		s.stack = append(s.stack, u)
		sc := -s.negamax(p, depth-1, -INF, INF, 1, true)
		s.stack = s.stack[:len(s.stack)-1]
		p.unmakeMove(m, &u)
		rows = append(rows, row{san, sc})
	}
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].sc > rows[j].sc })
	for _, r := range rows {
		fmt.Printf("%-7s %d\n", r.san, r.sc)
	}
}
