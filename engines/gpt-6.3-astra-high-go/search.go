package main

import (
	"math"
	"time"
)

const (
	mate      = 31000
	maxPly    = 112
	mateRange = mate - maxPly
	inf       = 32000
	lower     = 1
	upper     = 2
	exact     = 3
	missing   = 32767
)

var reduction [64][256]int

func setupReductions() {
	for d := 1; d < 64; d++ {
		for i := 1; i < 256; i++ {
			reduction[d][i] = int(0.7 + math.Log(float64(i))*math.Log(float64(d))/2.15)
		}
	}
}

type entry struct {
	key         uint64
	move        move
	val, static int16
	depth       uint8
	flags       uint8 // low two bits: bound; high bits: generation
}

func (e entry) score(ply int) int {
	v := int(e.val)
	if v >= mateRange {
		return v - ply
	}
	if v <= -mateRange {
		return v + ply
	}
	return v
}
func (e entry) cuts(v, alpha, beta int) bool {
	return e.flags&3 == exact || e.flags&lower != 0 && v >= beta || e.flags&upper != 0 && v <= alpha
}

type engine struct {
	tt           [1 << 19][2]entry
	pawns        [16384]pawnEntry
	hist         history
	stack        [maxPly + 1]frame
	generation   uint8
	path         []uint64
	root         []move
	nodes, limit int
	deadline     time.Time
	stopped      bool
	depth, score int
}

func (s *engine) probe(key uint64) entry {
	set := &s.tt[key&uint64(len(s.tt)-1)]
	if set[0].key == key {
		return set[0]
	}
	if set[1].key == key {
		return set[1]
	}
	return entry{static: missing}
}
func (s *engine) save(b *board, ply, depth, v, raw, bound int, m move) {
	set := &s.tt[b.key&uint64(len(s.tt)-1)]
	e := &set[0]
	if set[1].key == b.key {
		e = &set[1]
	} else if e.key != b.key {
		a := int(e.depth) - int((s.generation-e.flags)&252)*2
		z := int(set[1].depth) - int((s.generation-set[1].flags)&252)*2
		if z < a {
			e = &set[1]
		}
	}
	if e.key == b.key {
		if int(e.depth) > depth+3 && bound != exact && e.flags&252 == s.generation {
			return
		}
		if m == 0 {
			m = e.move
		}
	}
	if v >= mateRange {
		v += ply
	} else if v <= -mateRange {
		v -= ply
	}
	*e = entry{b.key, m, int16(v), int16(raw), uint8(depth), s.generation | uint8(bound)}
}
func (s *engine) halt() bool {
	s.nodes++
	if s.nodes >= s.limit || s.nodes&511 == 0 && time.Now().After(s.deadline) {
		s.stopped = true
	}
	return s.stopped
}
func (s *engine) draw(b *board, ply int) bool {
	if b.phase == 0 && count(b.pieces[pawn]) == 1 {
		if !b.pawnWins() {
			return true
		}
	} else if b.pieces[pawn] == 0 {
		if b.phase <= 1 {
			return true
		}
		if b.pieces[bishop]|b.pieces[king] == b.occ() {
			const dark uint64 = 0xaa55aa55aa55aa55
			if b.pieces[bishop]&dark == 0 || b.pieces[bishop]&^dark == 0 {
				return true
			}
		}
	}
	if b.half >= 100 {
		return !b.check() || len(b.legal()) > 0
	}
	for d := 4; d <= int(b.half); d += 2 {
		i := ply - d
		if i >= 0 {
			if b.key == s.stack[i].key {
				return true
			}
		} else {
			i += len(s.path)
			if i < 0 {
				break
			}
			if s.path[i] == b.key {
				return true
			}
		}
	}
	return false
}
func (s *engine) static(b *board, e entry) (int, int) {
	raw := int(e.static)
	if raw == missing {
		raw = b.evaluate(&s.pawns)
	}
	return raw, raw + int(s.hist.correction[b.turn][b.pawnKey&16383])/128
}

func (s *engine) quiesce(b *board, ply, alpha, beta int) int {
	if s.halt() || s.draw(b, ply) {
		return 0
	}
	if ply >= maxPly {
		return b.evaluate(&s.pawns)
	}
	f := &s.stack[ply]
	f.key = b.key
	e := s.probe(b.key)
	tv := e.score(ply)
	if e.flags != 0 && e.cuts(tv, alpha, beta) {
		return tv
	}
	inCheck := b.check()
	best, raw, stand := -inf, missing, -inf
	if !inCheck {
		// Stand pat is not a legal option in stalemate. Check this explicitly
		// when the defending side has only a king or blocked pawn moves.
		if b.side[b.turn]&^(b.pieces[pawn]|b.pieces[king]) == 0 && !b.hasMove() {
			return 0
		}
		raw, stand = s.static(b, e)
		best = stand
		if best >= beta {
			if e.flags == 0 {
				s.save(b, ply, 0, best, raw, lower, 0)
			}
			return best
		}
		alpha = max(alpha, best)
	}
	b.generate(&f.moves, !inCheck)
	s.hist.order(b, f, e.move, 0, true)
	var bm move
	bound := upper
	for i := 0; i < f.moves.n; i++ {
		m, _ := f.pick(i)
		if !inCheck && m.promo() == 0 {
			if stand+price[b.victim(m)]+200 < alpha || !b.see(m, 0) {
				continue
			}
		}
		next := *b
		if !next.play(m) {
			continue
		}
		v := -s.quiesce(&next, ply+1, -beta, -alpha)
		if s.stopped {
			return 0
		}
		if v > best {
			best = v
			bm = m
		}
		if v > alpha {
			alpha = v
			bound = exact
			if v >= beta {
				bound = lower
				break
			}
		}
	}
	if best == -inf {
		return ply - mate
	}
	s.save(b, ply, 0, best, raw, bound, bm)
	return best
}

// Non-PV nodes have a one-point window. excluded is nonzero only during
// singular move verification: search the alternatives without caching the
// restricted position as if it represented a full move list.
func (s *engine) search(b *board, depth, ply, alpha, beta int, cut bool, excluded move) int {
	if depth <= 0 {
		return s.quiesce(b, ply, alpha, beta)
	}
	if s.halt() {
		return 0
	}
	root, pv := ply == 0, beta-alpha > 1
	if !root {
		if s.draw(b, ply) {
			return 0
		}
		if ply >= maxPly {
			return b.evaluate(&s.pawns)
		}
		alpha = max(alpha, ply-mate)
		beta = min(beta, mate-ply-1)
		if alpha >= beta {
			return alpha
		}
	}
	f := &s.stack[ply]
	f.key = b.key
	f.best = 0
	e := s.probe(b.key)
	tv := e.score(ply)
	if excluded != 0 {
		e = entry{static: missing}
	} else if !pv && int(e.depth) >= depth && b.half < 90 && e.cuts(tv, alpha, beta) {
		return tv
	}
	inCheck := b.check()
	if inCheck && depth < 64 {
		depth++
	}
	raw, static := missing, missing
	if !inCheck {
		raw, static = s.static(b, e)
	}
	f.static = static
	improving := !inCheck && ply >= 2 && static > s.stack[ply-2].static
	if e.move == 0 && depth >= 5 && !root && excluded == 0 && (pv || cut) {
		depth--
	}
	if !pv && !inCheck && excluded == 0 && abs(beta) < mateRange {
		est := static
		if e.flags&lower != 0 && tv > est || e.flags&upper != 0 && tv < est {
			est = tv
		}
		margin := 85 * depth
		if improving {
			margin -= 40
		}
		if depth <= 7 && est-margin >= beta && est < mateRange {
			return (est + beta) / 2
		}
		if depth <= 2 && est+240*depth < alpha {
			if v := s.quiesce(b, ply, alpha, beta); v <= alpha || s.stopped {
				return v
			}
		}
		// A passed turn can refute a line cheaply. Never assume this in a
		// pawn ending, where the obligation to move is often decisive.
		if depth >= 3 && f.previous != 0 && est >= beta && static >= beta-30*depth && b.side[b.turn]&^(b.pieces[pawn]|b.pieces[king]) != 0 {
			pass := *b
			pass.turn ^= 1
			pass.key ^= zTurn ^ zEp[b.ep]
			pass.ep = 0
			pass.half = 0
			s.stack[ply+1].previous = 0
			r := 3 + depth/4 + min(3, (est-beta)/190)
			v := -s.search(&pass, depth-r, ply+1, -beta, 1-beta, !cut, 0)
			if s.stopped {
				return 0
			}
			if v >= beta {
				if v >= mateRange {
					return beta
				}
				return v
			}
		}
	}
	extend := 0
	if !root && excluded == 0 && !inCheck && depth >= 7 && e.move != 0 && e.flags&lower != 0 && int(e.depth) >= depth-3 && abs(tv) < mateRange && ply < 2*s.depth {
		threshold := tv - 2*depth
		alt := s.search(b, (depth-1)/2, ply, threshold-1, threshold, cut, e.move)
		if s.stopped {
			return 0
		}
		if alt < threshold {
			extend = 1
		} else if threshold >= beta {
			return threshold
		} else if tv >= beta {
			extend = -1
		}
		f.best = 0
		f.static = static
	}
	prev2 := 0
	if ply > 0 {
		prev2 = s.stack[ply-1].previous
	}
	s.stack[ply+1].killers = [2]move{}
	if root {
		f.moves.n = copy(f.moves.moves[:], s.root)
	} else {
		b.generate(&f.moves, false)
	}
	s.hist.order(b, f, e.move, prev2, false)
	best, bound, n, quiets := -inf, upper, 0, 0
	var tried [256]move
	for i := 0; i < f.moves.n; i++ {
		m, rank := f.pick(i)
		if m == excluded {
			continue
		}
		quiet := b.victim(m) == 0 && m.promo() == 0
		next := *b
		if !next.play(m) {
			continue
		}
		check := next.check()
		if !root && best > -mateRange && !inCheck && !check && m.promo() == 0 {
			if quiet && !pv {
				threshold := 3 + depth*depth
				if !improving {
					threshold /= 2
				}
				if depth <= 6 && quiets >= threshold {
					continue
				}
				if depth <= 4 && static+110*depth+65 <= alpha && rank < 8000 {
					continue
				}
				if depth <= 3 && rank < -3500*depth {
					continue
				}
			}
			if depth <= 6 && quiet && !b.see(m, -65*depth) {
				continue
			}
			if depth <= 5 && !quiet && rank < 0 && !b.see(m, -95*depth) {
				continue
			}
		}
		tried[n] = m
		n++
		if quiet {
			quiets++
		}
		s.stack[ply+1].previous = b.index(m)
		nd := depth - 1
		if m == e.move {
			nd += extend
		}
		var v int
		if n == 1 {
			v = -s.search(&next, nd, ply+1, -beta, -alpha, !pv && !cut, 0)
		} else {
			r := 0
			if depth >= 3 && n >= 3 && (quiet || rank < 0) && nd >= 2 {
				r = reduction[min(63, depth)][min(n, 255)]
				if !improving {
					r++
				}
				if pv {
					r--
				}
				if cut {
					r++
				}
				if check || inCheck {
					r--
				}
				if !quiet {
					r--
				} else if rank >= 900000 {
					r -= 2
				} else {
					r -= max(-2, min(2, rank/4700))
				}
				r = max(0, min(nd-1, r))
			}
			v = -s.search(&next, nd-r, ply+1, -alpha-1, -alpha, true, 0)
			if r > 0 && v > alpha {
				v = -s.search(&next, nd, ply+1, -alpha-1, -alpha, !cut, 0)
			}
			if pv && v > alpha && v < beta {
				v = -s.search(&next, nd, ply+1, -beta, -alpha, false, 0)
			}
		}
		if s.stopped {
			return 0
		}
		if v > best {
			best = v
			f.best = m
		}
		if v > alpha {
			alpha = v
			bound = exact
			if v >= beta {
				bound = lower
				if excluded == 0 {
					s.hist.reward(b, f, prev2, m, depth, tried[:n])
				}
				break
			}
		}
	}
	if n == 0 {
		if excluded != 0 {
			return alpha
		}
		if inCheck {
			return ply - mate
		}
		return 0
	}
	if excluded == 0 {
		s.save(b, ply, depth, best, raw, bound, f.best)
		if !inCheck && abs(best) < mateRange && b.victim(f.best) == 0 && f.best.promo() == 0 && (bound != lower || best > static) && (bound != upper || best < static) {
			h := &s.hist.correction[b.turn][b.pawnKey&16383]
			shift := max(-100, min(100, best-static)) * min(12, depth+1)
			adjust(h, shift)
		}
	}
	return best
}

func (s *engine) think(b *board, allowed []move, budget int, deadline time.Time) move {
	s.generation += 4
	s.root = allowed
	s.limit = budget
	s.nodes = 0
	s.deadline = deadline
	s.stopped = false
	s.depth, s.score = 0, 0
	best := allowed[0]
	stable := 0
	for depth := 1; depth <= 48; depth++ {
		lo, hi, window := -inf, inf, 32
		if depth >= 5 {
			lo = s.score - window
			hi = s.score + window
		}
		for {
			v := s.search(b, depth, 0, lo, hi, false, 0)
			if s.stopped {
				return best
			}
			if v <= lo {
				hi = (lo + hi) / 2
				lo = max(-inf, v-window)
			} else if v >= hi {
				hi = min(inf, v+window)
			} else {
				if best == s.stack[0].best {
					stable++
				} else {
					stable = 0
				}
				best = s.stack[0].best
				s.score = v
				s.depth = depth
				break
			}
			window += window / 2
		}
		soft := budget / 2
		if stable >= 3 {
			soft = budget / 3
		}
		if s.nodes >= soft || abs(s.score) >= mateRange {
			break
		}
	}
	return best
}
