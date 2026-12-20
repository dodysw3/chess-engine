package main

import (
	"bufio"
	"fmt"
	"math/bits"
	"os"
	"runtime"
	"strings"
	"time"
)

// a1 is bit zero. Piece codes are type + 8*color.
const (
	P    = 1
	N    = 2
	B    = 3
	R    = 4
	Q    = 5
	K    = 6
	mate = 30000
)

type U = uint64

func bit(s int) U  { return 1 << s }
func pop(x *U) int { s := bits.TrailingZeros64(*x); *x &= *x - 1; return s }
func abs(x int) int {
	if x < 0 {
		return -x
	}
	return x
}

var rays [8][65]U
var jumps [7][64]U
var pawn, passed [2][64]U
var adjacent [64]U
var keys [16][64]U
var rights [64]int
var step = [2]int{8, -8}

func init() {
	x := U(456789)
	for i := range keys {
		for s := range keys[i] {
			x ^= x << 13
			x ^= x >> 7
			x ^= x << 17
			keys[i][s] = x
		}
	}
	for s := 0; s < 64; s++ {
		rights[s] = 15
		for d, v := range []int{1, 8, 9, 7, -1, -8, -9, -7} {
			for t := s + v; t >= 0 && t < 64 && abs(t%8-(t-v)%8) <= 1; t += v {
				rays[d][s] |= bit(t)
			}
		}
		for t := 0; t < 64; t++ {
			dx, dy := abs(t%8-s%8), t/8-s/8
			if dx == 1 {
				adjacent[s] |= bit(t)
			}
			if dx*abs(dy) == 2 {
				jumps[N][s] |= bit(t)
			}
			if dx <= 1 && abs(dy) <= 1 && s != t {
				jumps[K][s] |= bit(t)
			}
			if dx <= 1 && dy != 0 {
				c := 0
				if dy < 0 {
					c = 1
				}
				passed[c][s] |= bit(t)
				if dx == 1 && abs(dy) == 1 {
					pawn[c][s] |= bit(t)
				}
			}
		}
	}
	rights[0] = 13
	rights[7] = 14
	rights[4] = 12
	rights[56] = 7
	rights[63] = 11
	rights[60] = 3
}
func slide(s, d int, o U) U {
	var a U
	for i := d; i < d+2; i++ {
		r := rays[i][s]
		a |= r ^ rays[i][bits.TrailingZeros64(r&o)]
		r = rays[i+4][s]
		if b := r & o; b != 0 {
			r ^= rays[i+4][63-bits.LeadingZeros64(b)]
		}
		a |= r
	}
	return a
}
func attacks(p, s int, o U) U {
	switch p {
	case B:
		return slide(s, 2, o)
	case R:
		return slide(s, 0, o)
	case Q:
		return slide(s, 0, o) | slide(s, 2, o)
	}
	return jumps[p][s]
}

type Board struct {
	sq            [64]byte
	side          [2]U
	kind          [7]U
	hash          U
	c, ep, castle int
}

func (b *Board) toggle(s, p int) {
	b.sq[s] ^= byte(p)
	b.side[p>>3] ^= bit(s)
	b.kind[p&7] ^= bit(s)
	b.hash ^= keys[p][s]
}
func parse(f string) Board {
	w := strings.Fields(f)
	b := Board{}
	s := 56
	for _, a := range w[0] {
		if a == '/' {
			s -= 16
		} else if a <= '8' {
			s += int(a - '0')
		} else {
			b.toggle(s, strings.IndexRune(" PNBRQK  pnbrqk", a))
			s++
		}
	}
	if w[1][0] == 'b' {
		b.c = 1
	}
	for i, a := range "KQkq" {
		if strings.ContainsRune(w[2], a) {
			b.castle |= 1 << i
		}
	}
	if w[3] != "-" {
		b.ep = int(w[3][0]-'a') + 8*int(w[3][1]-'1')
	}
	return b
}
func (b *Board) key() U { return b.hash ^ keys[0][b.castle+16*b.c] ^ keys[7][b.ep] }
func (b *Board) hit(s, c int) bool {
	e := b.side[c^1]
	o := e | b.side[c]
	return e&(pawn[c][s]&b.kind[P]|jumps[N][s]&b.kind[N]|jumps[K][s]&b.kind[K]) != 0 || e&(b.kind[R]|b.kind[Q])&slide(s, 0, o) != 0 || e&(b.kind[B]|b.kind[Q])&slide(s, 2, o) != 0
}
func (b *Board) check(c int) bool { return b.hit(bits.TrailingZeros64(b.side[c]&b.kind[K]), c) }

type Move uint16

func (m Move) from() int  { return int(m & 63) }
func (m Move) to() int    { return int(m >> 6 & 63) }
func (m Move) promo() int { return int(m >> 12) }
func (m Move) uci() string {
	f, t := m.from(), m.to()
	s := fmt.Sprintf("%c%d%c%d", 'a'+f%8, 1+f/8, 'a'+t%8, 1+t/8)
	if m.promo() > 0 {
		s += string("  nbrq"[m.promo()])
	}
	return s
}
func (b *Board) play(m Move) bool {
	f, t, c := m.from(), m.to(), b.c
	p, v := int(b.sq[f]), int(b.sq[t])
	b.toggle(f, p)
	if v != 0 {
		b.toggle(t, v)
	}
	ep := 0
	if p&7 == P {
		if t == b.ep && t != 0 {
			b.toggle(t^8, P+8*(1-c))
		}
		if abs(t-f) == 16 {
			ep = (t + f) / 2
		}
		if m.promo() != 0 {
			p = m.promo() + 8*c
		}
	} else if p&7 == K && abs(t-f) == 2 {
		r := f + 3
		if t < f {
			r = f - 4
		}
		b.toggle(r, R+8*c)
		b.toggle((t+f)/2, R+8*c)
	}
	b.toggle(t, p)
	b.ep = ep
	b.castle &= rights[f] & rights[t]
	b.c ^= 1
	return !b.check(c)
}

type List struct {
	moves [256]Move
	score [256]int
	n     int
}

func (l *List) add(f, t, p int) { l.moves[l.n] = Move(f + t*64 + p*4096); l.n++ }
func (b *Board) gen(l *List, tactical bool) {
	c := b.c
	us, them := b.side[c], b.side[1-c]
	o := us | them
	targets := ^us
	if tactical {
		targets = them
	}
	ep := U(0)
	if b.ep != 0 {
		ep = bit(b.ep)
	}
	for us != 0 {
		f := pop(&us)
		p := int(b.sq[f] & 7)
		var a U
		if p == P {
			a = pawn[c][f] & (them | ep)
			t := f + step[c]
			if b.sq[t] == 0 {
				if !tactical || t < 8 || t >= 56 {
					a |= bit(t)
				}
				if !tactical && f/8 == 1+5*c && b.sq[t+step[c]] == 0 {
					a |= bit(t + step[c])
				}
			}
		} else {
			a = attacks(p, f, o) & targets
		}
		for a != 0 {
			t := pop(&a)
			if p == P && (t < 8 || t >= 56) {
				for k := Q; k >= N; k-- {
					l.add(f, t, k)
				}
			} else {
				l.add(f, t, 0)
			}
		}
	}
	if !tactical {
		f := 4 + 56*c
		r := b.castle >> (2 * c)
		if r&3 != 0 && !b.hit(f, c) {
			if r&1 != 0 && o&(6<<f) == 0 && !b.hit(f+1, c) {
				l.add(f, f+2, 0)
			}
			if r&2 != 0 && o&(14<<(f-4)) == 0 && !b.hit(f-1, c) {
				l.add(f, f-2, 0)
			}
		}
	}
}

var value = [7]int{0, 100, 325, 338, 510, 975, 0}

func (b *Board) eval() int {
	mg, eg, phase := 0, 0, 0
	o := b.side[0] | b.side[1]
	for c := 0; c < 2; c++ {
		us := b.side[c]
		own := us & b.kind[P]
		enemy := b.side[c^1] & b.kind[P]
		king := bits.TrailingZeros64(us & b.kind[K])
		zone := jumps[K][king]
		shelter := bits.OnesCount64(zone & own)
		m, e := shelter*15, 0
		if bits.OnesCount64(us&b.kind[B]) >= 2 {
			m += 32
			e += 48
		}
		danger := 0
		for us != 0 {
			s := pop(&us)
			p := int(b.sq[s] & 7)
			r := s / 8
			if c == 1 {
				r = 7 - r
			}
			x, y := abs(2*(s%8)-7), abs(2*r-7)
			center := 8 - x - y
			m += value[p]
			e += value[p]
			file := U(0x0101010101010101) << (s % 8)
			if p >= N && p <= Q {
				phase += [7]int{0, 0, 1, 1, 2, 4, 0}[p]
				a := attacks(p, s, o) &^ b.side[c]
				mob := (bits.OnesCount64(a) - [7]int{0, 0, 4, 6, 7, 12, 0}[p]) * [7]int{0, 0, 5, 5, 3, 1, 0}[p]
				m += mob
				e += mob
				if a&jumps[K][bits.TrailingZeros64(b.side[1-c]&b.kind[K])] != 0 {
					danger += [7]int{0, 0, 2, 2, 3, 5, 0}[p]
				}
				if pawn[c][s]&enemy != 0 {
					m -= 48
					e -= 35
				}
			}
			switch p {
			case P:
				m += center*3 + r*3
				e += r * 6
				if adjacent[s]&own == 0 {
					m -= 13
					e -= 11
				}
				if file&own&^bit(s) != 0 {
					m -= 11
					e -= 16
				}
				if pawn[1-c][s]&own != 0 {
					m += 11
					e += 10
				}
				if passed[c][s]&enemy == 0 && passed[c][s]&file&own == 0 {
					bonus := [8]int{0, 5, 10, 20, 36, 70, 130, 0}[r]
					m += bonus / 2
					e += bonus + 3*r*(4-abs(s%8-king%8)-abs(s/8-king/8))
				}
			case N:
				m += center*6 + r*3
				e += center * 4
				if own&pawn[1-c][s] != 0 && r >= 3 {
					m += 20
				}
			case B:
				m += center * 2
				if r == 0 {
					m -= 14
				}
				e += center * 2
			case R:
				if file&own == 0 {
					m += 15
					if file&enemy == 0 {
						m += 13
					}
				}
				if r == 6 {
					m += 18
					e += 22
				}
			case Q:
				m += center - r*2
				e += center * 2
			case K:
				m += x*6 - r*13
				e += center * 7
			}
		}
		m += danger * danger * 2
		mg = m - mg
		eg = e - eg
	}
	if phase > 24 {
		phase = 24
	}
	return 13 + (2*b.c-1)*(mg*phase+eg*(24-phase))/24
}

// Fail-soft principal variation search. Entries store mate distances relative to the node.
type Entry struct {
	key         U
	move        Move
	score       int16
	depth, flag int8
}

var tt [1 << 20]Entry
var killers [100][2]Move
var history [2][4096]int
var path [100]U
var games = map[U]int{}
var deadline time.Time
var nodes int
var stopped bool
var root Move

func adjust(v, h int) int {
	if v > 29000 {
		return v + h
	}
	if v < -29000 {
		return v - h
	}
	return v
}
func (b *Board) search(d, h, alpha, beta int, null bool) int {
	nodes++
	if nodes >= 85000 || nodes&1023 == 0 && time.Now().After(deadline) {
		stopped = true
		return 0
	}
	if h >= 90 {
		return b.eval()
	}
	key := b.key()
	if h > 0 {
		for i := h - 2; i >= 0; i -= 2 {
			if path[i] == key {
				return 0
			}
		}
		if games[key] >= 2 {
			return 0
		}
		if b.kind[P]|b.kind[R]|b.kind[Q] == 0 && bits.OnesCount64(b.kind[B]|b.kind[N]) <= 1 {
			return 0
		}
	}
	path[h] = key
	check := b.check(b.c)
	if check && d >= 0 {
		d++
	}
	q := d <= 0
	pv := beta-alpha > 1
	old := alpha
	best := -mate + h
	var bm, hash Move
	entry := &tt[key&(1<<20-1)]
	if entry.key == key {
		hash = entry.move
		v := adjust(int(entry.score), -h)
		if !pv && int(entry.depth) >= d && (entry.flag == 0 || entry.flag == 1 && v >= beta || entry.flag == 2 && v <= alpha) {
			return v
		}
	}
	static := 0
	if !check {
		static = b.eval()
		if q {
			best = static
			if best >= beta {
				return best
			}
			if best > alpha {
				alpha = best
			}
		} else if !pv && abs(beta) < 28000 {
			if d <= 6 && static-85*d >= beta {
				return static
			}
			if null && d >= 3 && static >= beta && b.side[b.c]&^(b.kind[K]|b.kind[P]) != 0 {
				n := *b
				n.c ^= 1
				n.ep = 0
				v := -n.search(d-3-d/4, h+1, -beta, 1-beta, false)
				if v >= beta {
					return beta
				}
			}
		}
	}
	var l List
	b.gen(&l, q && !check)
	for i := 0; i < l.n; i++ {
		m := l.moves[i]
		v := int(b.sq[m.to()] & 7)
		a := int(b.sq[m.from()] & 7)
		score := history[b.c][m&4095]
		if m == hash {
			score = 1000000
		} else if v != 0 || m.promo() != 0 || a == P && m.to() == b.ep {
			score = 100000 + value[v]*16 - value[a] + value[m.promo()]*20
			if value[v] < value[a] && pawn[b.c][m.to()]&b.kind[P]&b.side[1-b.c] != 0 {
				score -= 110000
			}
		} else if m == killers[h][0] {
			score = 90000
		} else if m == killers[h][1] {
			score = 80000
		}
		l.score[i] = score
	}
	count := 0
	for i := 0; i < l.n; i++ {
		j := i
		for k := i + 1; k < l.n; k++ {
			if l.score[k] > l.score[j] {
				j = k
			}
		}
		m := l.moves[j]
		l.moves[j], l.score[j] = l.moves[i], l.score[i]
		n := *b
		if !n.play(m) {
			continue
		}
		count++
		quiet := b.sq[m.to()] == 0 && m.promo() == 0 && !(b.sq[m.from()]&7 == P && m.to() == b.ep)
		gives := n.check(n.c)
		if !check && !gives && count > 1 && abs(best) < 28000 {
			if q && m.promo() == 0 && static+value[b.sq[m.to()]&7]+180 < alpha {
				continue
			}
			if !pv && quiet && d <= 3 && (count > 4+d*d || static+110*d+90 < alpha) {
				continue
			}
		}
		var v int
		if count == 1 || q {
			v = -n.search(d-1, h+1, -beta, -alpha, true)
		} else {
			red := 0
			if quiet && !check && !gives && d >= 3 && count >= 4 && m != killers[h][0] {
				red = 1
				if count >= 9 && !pv {
					red++
				}
				if d >= 6 && count >= 15 {
					red++
				}
			}
			v = -n.search(d-1-red, h+1, -alpha-1, -alpha, true)
			if red > 0 && v > alpha {
				v = -n.search(d-1, h+1, -alpha-1, -alpha, true)
			}
			if v > alpha && v < beta {
				v = -n.search(d-1, h+1, -beta, -alpha, true)
			}
		}
		if stopped {
			return 0
		}
		if v > best {
			best = v
			bm = m
			if h == 0 {
				root = m
			}
		}
		if v > alpha {
			alpha = v
			if v >= beta {
				if quiet && !q {
					if killers[h][0] != m {
						killers[h][1] = killers[h][0]
						killers[h][0] = m
					}
					x := &history[b.c][m&4095]
					*x += d * d * (16384 - *x) / 16384
				}
				break
			}
		}
	}
	if count == 0 {
		if check {
			return -mate + h
		}
		if !q {
			return 0
		}
	}
	if !q {
		flag := int8(0)
		if best <= old {
			flag = 2
		} else if best >= beta {
			flag = 1
		}
		*entry = Entry{key, bm, int16(adjust(best, h)), int8(d), flag}
	}
	return best
}

var lastPosition U

func choose(b Board) Move {
	// Fixed node budgets drive normal play; the clock protects against overload.
	deadline = time.Now().Add(450 * time.Millisecond)
	nodes = 0
	stopped = false
	if b.key() != lastPosition {
		games[b.key()]++
	}
	for c := range history {
		for i := range history[c] {
			history[c][i] /= 2
		}
	}
	var answer Move
	score := 0
	for depth := 1; depth <= 40; depth++ {
		a, z := -mate, mate
		if depth >= 5 {
			a, z = score-38, score+38
		}
		score = b.search(depth, 0, a, z, true)
		if !stopped && (score <= a || score >= z) {
			score = b.search(depth, 0, -mate, mate, true)
		}
		if stopped {
			break
		}
		answer = root
		if abs(score) > 29000 || nodes >= 37000 {
			break
		}
	}
	if answer != 0 {
		b.play(answer)
		lastPosition = b.key()
		games[lastPosition]++
	}
	return answer
}
func main() {
	runtime.GOMAXPROCS(1)
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		fmt.Println(choose(parse(in.Text())).uci())
	}
}
