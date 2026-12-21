package main

import (
	"bufio"
	"encoding/json"
	"os"
	"strings"
	"time"
)

func init() {
	setupBoard()
	setupEval()
	setupKPK()
	setupReductions()
	setupBook()
}

func square(s int) string { return string([]byte{byte('a' + s%8), byte('1' + s/8)}) }

// Only the SAN stem is needed: the runner supplies the exact check suffix.
func (b *board) san(m move, legal []move) string {
	a, t := m.from(), m.to()
	p := b.sq[a]
	if p == king && abs(t-a) == 2 {
		if t > a {
			return "O-O"
		}
		return "O-O-O"
	}
	var text string
	if p == pawn {
		if a%8 != t%8 {
			text = square(a)[:1] + "x"
		}
	} else {
		text = letters[p : p+1]
		rival, file, rank := false, false, false
		for _, other := range legal {
			x := other.from()
			if x != a && other.to() == t && b.sq[x] == p {
				rival = true
				file = file || x%8 == a%8
				rank = rank || x/8 == a/8
			}
		}
		if rival {
			if !file {
				text += square(a)[:1]
			} else if !rank {
				text += square(a)[1:]
			} else {
				text += square(a)
			}
		}
		if b.sq[t] != empty {
			text += "x"
		}
	}
	text += square(t)
	if pr := m.promo(); pr != 0 {
		text += "=" + letters[pr:pr+1]
	}
	return text
}

type request struct {
	Fen   string   `json:"fen"`
	Turn  string   `json:"turn"`
	Legal []string `json:"legal_moves"`
	Ply   int      `json:"ply"`
}

type game struct {
	engine
	last  int
	after board
}

// Reconstruct the intervening ply when this process plays one color. The
// checker can also use one instance for both sides, or supply a new puzzle.
func (g *game) sync(b *board, ply int) {
	if len(g.path) == 0 {
		return
	}
	if ply == g.last+1 && g.after.key == b.key {
		b.half = g.after.half
		g.path = g.path[:len(g.path)-1]
		return
	}
	if ply == g.last+2 {
		var l moveList
		g.after.generate(&l, false)
		for _, m := range l.moves[:l.n] {
			next := g.after
			if next.play(m) && next.key == b.key {
				b.half = next.half
				return
			}
		}
	}
	g.path = nil
}

// Fixed node counts keep iteration boundaries reproducible; the wall clock
// is a separate guard against contention rather than a source of variation.
const nodeBudget = 118000

func (g *game) choose(req request) string {
	deadline := time.Now().Add(300 * time.Millisecond)
	if len(req.Legal) == 0 {
		return ""
	}
	b := parse(req.Fen)
	if req.Turn != "" && (req.Turn == "black" || req.Turn == "b") != (b.turn == 1) {
		b.turn ^= 1
		b.key ^= zTurn
	}
	g.sync(&b, req.Ply)
	legal := b.legal()
	names := make(map[string]string, len(req.Legal))
	for _, name := range req.Legal {
		names[strings.TrimRight(strings.ReplaceAll(name, "0", "O"), "+#")] = name
	}
	allowed := make([]move, 0, len(legal))
	san := make(map[move]string, len(legal))
	var pick move
	for _, m := range legal {
		if name, ok := names[b.san(m, legal)]; ok {
			allowed = append(allowed, m)
			san[m] = name
			if strings.HasSuffix(name, "#") {
				pick = m
			}
		}
	}
	if len(allowed) == 0 {
		return req.Legal[0]
	}
	if len(allowed) == 1 {
		pick = allowed[0]
	}
	if bookMove := book[b.key]; pick == 0 && san[bookMove] != "" {
		pick = bookMove
	}
	if pick == 0 {
		pick = g.think(&b, allowed, nodeBudget, deadline)
	}
	g.last = req.Ply
	g.after = b
	g.after.play(pick)
	if g.after.half == 0 {
		g.path = g.path[:0]
	}
	g.path = append(g.path, b.key, g.after.key)
	return san[pick]
}

func main() {
	g := new(game)
	input := bufio.NewScanner(os.Stdin)
	output := json.NewEncoder(os.Stdout)
	for input.Scan() {
		var req request
		if json.Unmarshal(input.Bytes(), &req) != nil || len(req.Legal) == 0 {
			continue
		}
		if err := output.Encode(map[string]string{"type": "move", "san": g.choose(req)}); err != nil {
			return
		}
	}
}
