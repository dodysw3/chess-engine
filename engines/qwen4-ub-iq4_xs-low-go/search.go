package main

import (
	"fmt"
	"os"
	"time"
)

const (
	MATE   = 100000
	INFIN  = 1000000
	TTSize = 1 << 20
)

type TTEntry struct {
	Key   uint64
	Move  Move
	Depth int16
	Score int32
	Flag  uint8 // 0=exact,1=lower,2=upper
}

type Search struct {
	P        Pos
	Deadline time.Time
	Nodes    int
	TT       []TTEntry
	Killers  [128][2]Move
	History  [13][128]int
	zob      [16][128]uint64
	zobSide  uint64
	zobCast  [16]uint64
	zobEp    [8]uint64
	stopped  bool
	bestMove Move
}

func initZob() [16][128]uint64 {
	var z [16][128]uint64
	s := uint64(0x243F6A8885A308D3)
	next := func() uint64 {
		s ^= s << 13
		s ^= s >> 7
		s ^= s << 17
		return s
	}
	for i := range z {
		for j := range z[i] {
			z[i][j] = next()
		}
	}
	return z
}

func initZobSide() uint64 {
	s := uint64(0x9E3779B97F4A7C15)
	s ^= s << 13
	s ^= s >> 7
	s ^= s << 17
	return s
}

func (sr *Search) hash() uint64 {
	var h uint64
	for s := 0; s < 128; s++ {
		if !onBoard(s) { continue }
		pc := sr.P.Sq[s]
		if pc != EMPTY { h ^= sr.zob[pc][s] }
	}
	if sr.P.Side == Black { h ^= sr.zobSide }
	h ^= sr.zobCast[sr.P.Cast]
	if sr.P.Ep >= 0 { h ^= sr.zobEp[fileOf(int(sr.P.Ep))] }
	return h
}

func (sr *Search) timeUp() bool {
	sr.Nodes++
	if sr.Nodes&1023 == 0 && time.Now().After(sr.Deadline) {
		sr.stopped = true
	}
	return sr.stopped
}

func mvvLva(p *Pos, m Move) int {
	v := 0
	if m.Promo != 0 { v += 800 + matM[m.Promo] }
	t := int(m.To)
	if p.Sq[t] != EMPTY { v += matM[typeOf(p.Sq[t])]*16 - matM[typeOf(p.Sq[m.From])] }
	return v
}

var dbgStack [][128]int8

func dbgMake(p *Pos) {
	if os.Getenv("DBG") != "" { dbgStack = append(dbgStack, p.Sq) }
}
func dbgUnmake(p *Pos, m Move) {
	if os.Getenv("DBG") == "" { return }
	n := len(dbgStack)
	want := dbgStack[n-1]
	dbgStack = dbgStack[:n-1]
	for s := 0; s < 128; s++ {
		if onBoard(s) && p.Sq[s] != want[s] {
			fmt.Printf("MISMATCH move %d->%d f%d sq %d now %d want %d\n", m.From, m.To, m.Flag, s, p.Sq[s], want[s])
			return
		}
	}
}

func (sr *Search) qsearch(alpha, beta int, ply int) int {
	if sr.timeUp() { return alpha }
	stand := evaluate(&sr.P)
	if sr.P.Side == Black { stand = -stand }
	if stand >= beta { return beta }
	if stand > alpha { alpha = stand }
	caps := genMoves(&sr.P, true)
	for i := 1; i < len(caps); i++ {
		for j := i; j > 0 && mvvLva(&sr.P, caps[j]) > mvvLva(&sr.P, caps[j-1]); j-- {
			caps[j], caps[j-1] = caps[j-1], caps[j]
		}
	}
	for _, m := range caps {
		if m.Promo == 0 {
			cap := sr.P.Sq[m.To]
			if cap == EMPTY && m.Flag != 1 { continue }
			if stand + matM[typeOf(cap)] + 200 < alpha { continue }
		}
		dbgMake(&sr.P)
		u := makeMove(&sr.P, m)
		if attacked(&sr.P, int(sr.P.Kings[sr.P.Side.other()]), sr.P.Side) {
			unmakeMove(&sr.P, m, u)
			dbgUnmake(&sr.P, m)
			continue
		}
		sc := -sr.qsearch(-beta, -alpha, ply+1)
		unmakeMove(&sr.P, m, u)
		dbgUnmake(&sr.P, m)
		if sr.stopped { return alpha }
		if sc >= beta { return beta }
		if sc > alpha { alpha = sc }
	}
	return alpha
}

func (sr *Search) search(depth int, alpha, beta int, ply int, canNull bool) int {
	if sr.timeUp() { return alpha }
	h := sr.hash()
	tte := &sr.TT[h&uint64(TTSize-1)]
	var ttMove Move
	hasTT := false
	if tte.Key == h {
		ttMove = tte.Move
		hasTT = true
		if tte.Depth >= int16(depth) {
			if tte.Flag == 0 { return int(tte.Score) }
			if tte.Flag == 1 && int(tte.Score) >= beta { return int(tte.Score) }
			if tte.Flag == 2 && int(tte.Score) <= alpha { return int(tte.Score) }
		}
	}
	check := inCheck(&sr.P, sr.P.Side)
	if check { depth++ }
	if depth <= 0 {
		return sr.qsearch(alpha, beta, ply)
	}
	// null move
	if canNull && !check && depth >= 3 && os.Getenv("NONULL") == "" {
		hasMat := false
		for s := 0; s < 128; s++ {
			if !onBoard(s) { continue }
			pc := sr.P.Sq[s]
			if pc != EMPTY && colorOf(pc) == sr.P.Side && typeOf(pc) != PAWN && typeOf(pc) != KING {
				hasMat = true
				break
			}
		}
		if hasMat {
			oldEp := sr.P.Ep
			sr.P.Ep = -1
			sr.P.Side = sr.P.Side.other()
			sr.P.Ply++
			sc := -sr.search(depth-3, -beta, -beta+1, ply+1, false)
			sr.P.Side = sr.P.Side.other()
			sr.P.Ep = oldEp
			sr.P.Ply--
			if sr.stopped { return alpha }
			if sc >= beta { return beta }
		}
	}
	moves := genMoves(&sr.P, false)
	type scored struct {
		m  Move
		sc int
	}
	var sm []scored
	for _, m := range moves {
		sc := 0
		if hasTT && m.From == ttMove.From && m.To == ttMove.To {
			sc = 1 << 30
		} else if sr.P.Sq[m.To] != EMPTY || m.Flag == 1 {
			sc = (1 << 20) + mvvLva(&sr.P, m)
		} else if m == sr.Killers[ply][0] {
			sc = 1 << 19
		} else if m == sr.Killers[ply][1] {
			sc = 1 << 18
		} else {
			sc = sr.History[sr.P.Side][m.To]
		}
		sm = append(sm, scored{m, sc})
	}
	for i := 1; i < len(sm); i++ {
		for j := i; j > 0 && sm[j].sc > sm[j-1].sc; j-- {
			sm[j], sm[j-1] = sm[j-1], sm[j]
		}
	}
	best := -INFIN
	bestM := Move{}
	flag := uint8(2) // upper
	for i, s := range sm {
		m := s.m
		dbgMake(&sr.P)
		u := makeMove(&sr.P, m)
		if attacked(&sr.P, int(sr.P.Kings[sr.P.Side.other()]), sr.P.Side) {
			unmakeMove(&sr.P, m, u)
			continue
		}
		var sc int
		newDepth := depth - 1
		if false && i > 3 && depth >= 3 && s.sc < (1 << 19) && sr.P.Sq[m.To] == EMPTY && m.Promo == 0 {
			red := 1
			if i > 8 { red = 2 }
			newDepth -= red
		}
		if newDepth <= 0 {
			sc = -sr.qsearch(-beta, -alpha, ply+1)
		} else {
			sc = -sr.search(newDepth, -beta, -alpha, ply+1, true)
		}
		unmakeMove(&sr.P, m, u)
		dbgUnmake(&sr.P, m)
		if sr.stopped { return alpha }
		if sc > best {
			best = sc
			bestM = m
			if ply == 0 { sr.bestMove = m }
			if sc > alpha {
				alpha = sc
				flag = 0
				if sc >= beta {
					flag = 1
					if sr.P.Sq[m.To] == EMPTY && m.Flag != 1 && m.Promo == 0 {
						sr.Killers[ply][1] = sr.Killers[ply][0]
						sr.Killers[ply][0] = m
						sr.History[sr.P.Side][m.To] += depth * depth
					}
					break
				}
			}
		}
	}
	if best == -INFIN {
		if check { return -MATE + ply }
		return 0
	}
	tte.Key = h
	if bestM.From != 0 || bestM.To != 0 {
		tte.Move = bestM
	} else {
		tte.Move = ttMove
	}
	tte.Depth = int16(depth)
	tte.Score = int32(best)
	tte.Flag = flag
	return best
}

// Run iterative deepening; returns best move.
func (sr *Search) Run(budget time.Duration) Move {
	sr.Deadline = time.Now().Add(budget)
	sr.bestMove = Move{}
	for depth := 1; depth <= 60; depth++ {
		sr.search(depth, -INFIN, INFIN, 0, true)
		if sr.stopped { break }
	}
	return sr.bestMove
}
