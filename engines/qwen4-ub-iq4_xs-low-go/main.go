package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"
)

type Req struct {
	Type    string   `json:"type"`
	FEN     string   `json:"fen"`
	Turn    string   `json:"turn"`
	Legal   []string `json:"legal_moves"`
	Ply     int      `json:"ply"`
	Error   *string  `json:"error"`
}

type Resp struct {
	Type string `json:"type"`
	SAN  string `json:"san,omitempty"`
	From string `json:"from,omitempty"`
	To   string `json:"to,omitempty"`
	Promo string `json:"promotion,omitempty"`
}

func sqName(s int) string {
	return string(rune('a'+fileOf(s))) + string(rune('1'+rankOf(s)))
}

func main() {
	budget := flag.Int("budget-ms", 900, "search budget per move")
	flag.Parse()

	sr := &Search{TT: make([]TTEntry, TTSize)}
	sr.zob = initZob()
	sr.zobSide = initZobSide()
	for i := range sr.zobCast {
		s := uint64(0xD6E8FEB86659FD93) ^ uint64(i)*0x9E3779B97F4A7C15
		sr.zobCast[i] = s
	}
	for i := range sr.zobEp {
		s := uint64(0xBF58476D1CE4E5B9) ^ uint64(i)*0x94D049BB133111EB
		sr.zobEp[i] = s
	}

	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	w := bufio.NewWriter(os.Stdout)
	defer w.Flush()

	for sc.Scan() {
		line := sc.Bytes()
		if len(line) == 0 { continue }
		var r Req
		if err := json.Unmarshal(line, &r); err != nil { continue }
		if r.Type == "perft" {
			p := ParseFEN(r.FEN)
			n := len(legalMoves(&p))
			b, _ := json.Marshal(map[string]any{"type": "perft", "n": n})
			w.Write(b)
			w.WriteByte('\n')
			w.Flush()
			continue
		}
		if r.Type != "choose" { continue }

		p := ParseFEN(r.FEN)
		sr.P = p
		sr.Nodes = 0
		sr.stopped = false
		for i := range sr.Killers { sr.Killers[i] = [2]Move{} }
		for i := range sr.History { for j := range sr.History[i] { sr.History[i][j] = 0 } }

		moves := legalMoves(&p)
		var m Move
		if len(moves) == 1 {
			m = moves[0]
		} else {
			m = sr.Run(time.Duration(*budget) * time.Millisecond)
			if m.From == 0 && m.To == 0 { m = moves[0] }
		}

		resp := Resp{Type: "move", From: sqName(int(m.From)), To: sqName(int(m.To))}
		if m.Promo != 0 {
			resp.Promo = string("qrbn"[m.Promo-2])
		}
		b, _ := json.Marshal(resp)
		w.Write(b)
		w.WriteByte('\n')
		w.Flush()
		fmt.Fprintln(os.Stderr, "nodes", sr.Nodes, "fen", r.FEN, "turn", r.Turn)
	}
}
