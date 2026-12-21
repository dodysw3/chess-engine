// Command engine is a chess engine speaking the JSON-lines protocol
// documented in ENGINES.md: one request object per stdin line, one
// {"type":"move", ...} object per stdout line.
package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"os"
)

type request struct {
	Type        string   `json:"type"`
	FEN         string   `json:"fen"`
	Turn        string   `json:"turn"`
	LegalMoves  []string `json:"legal_moves"`
	Ply         int      `json:"ply"`
	Error       any      `json:"error"`
}

type response struct {
	Type      string `json:"type"`
	SAN       string `json:"san,omitempty"`
	From      string `json:"from,omitempty"`
	To        string `json:"to,omitempty"`
	Promotion string `json:"promotion,omitempty"`
}

func main() {
	budget := flag.Int("budget-ms", 850, "per-move search budget in milliseconds")
	flag.Parse()
	eng := NewEngine(*budget)
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1024*1024), 1024*1024)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for sc.Scan() {
		line := sc.Bytes()
		if len(line) == 0 {
			continue
		}
		var req request
		if err := json.Unmarshal(line, &req); err != nil {
			fmt.Fprintf(os.Stderr, "bad request: %v\n", err)
			continue
		}
		if req.Type != "choose" || len(req.LegalMoves) == 0 {
			continue
		}
		resp := eng.answer(req)
		_ = json.NewEncoder(out).Encode(resp)
		out.Flush()
	}
}

func (e *Engine) answer(req request) response {
	b, err := parseFEN(req.FEN)
	if err != nil {
		// Fall back to the first offered legal move.
		return response{Type: "move", SAN: req.LegalMoves[0]}
	}
	// Trust the FEN's side to move; the runner always sends a matching turn.
	_ = req.Turn
	m := e.choose(b, req.Ply)
	if m.From == m.To && m.Promo == Empty {
		// No legal move found internally (should not happen): use the
		// runner's first legal SAN.
		return response{Type: "move", SAN: req.LegalMoves[0]}
	}
	// Safety: confirm the chosen move is among the runner's legal moves by
	// regenerating legality from the FEN. choose() already searched only
	// legal moves, so this is just a belt-and-braces check.
	legal := b.genLegal()
	found := false
	for _, lm := range legal {
		if lm == m {
			found = true
			break
		}
	}
	if !found {
		return response{Type: "move", SAN: req.LegalMoves[0]}
	}
	r := response{Type: "move", From: sqName(int(m.From)), To: sqName(int(m.To))}
	if m.Promo != Empty {
		switch m.Promo {
		case WQ:
			r.Promotion = "q"
		case WR:
			r.Promotion = "r"
		case WB:
			r.Promotion = "b"
		case WN:
			r.Promotion = "n"
		}
	}
	return r
}
