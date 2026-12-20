// claude-haiku-5.5-xhigh-go: an alpha-beta chess engine speaking the
// ENGINES.md external JSON-lines protocol on stdin/stdout.
//
// Search: iterative deepening with aspiration windows, principal-variation
// search, transposition table, null-move and late-move reductions, futility
// and late-move pruning, check extensions, quiescence with SEE, killer and
// history heuristics. Evaluation: tapered material, piece-square tables,
// mobility, pawn structure, king shelter and a lone-king mop-up term.
package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"
)

const defaultMoveTimeMs = 800

type request struct {
	Type       string   `json:"type"`
	FEN        string   `json:"fen"`
	Turn       string   `json:"turn"`
	LegalMoves []string `json:"legal_moves"`
	Ply        int      `json:"ply"`
	Error      *string  `json:"error"`
}

type reply struct {
	Type      string `json:"type"`
	From      string `json:"from,omitempty"`
	To        string `json:"to,omitempty"`
	Promotion string `json:"promotion,omitempty"`
	SAN       string `json:"san,omitempty"`
}

type engine struct {
	budget   time.Duration
	tt       *transTable
	s        *searcher
	hist     []uint64 // keys of positions seen at earlier choose calls in this game
	lastPly  int
	lastKey  uint64
	lastMove Move
	hasLast  bool
	lastPos  *Position // position at the previous call (our turn)
	lastHalf int16     // halfmove clock at the previous call
}

func newEngine(budget time.Duration) *engine {
	tt := newTransTable(21)
	return &engine{budget: budget, tt: tt, s: &searcher{tt: tt}}
}

var verboseFlag bool

func moveReply(m Move) reply {
	r := reply{Type: "move", From: sqName(m.From()), To: sqName(m.To())}
	if pr := m.Promo(); pr != 0 {
		r.Promotion = string(rune("nbrq"[pr-1]))
	}
	return r
}

// fallback answers from the engine's own legal-move list when the position
// cannot be searched. It is only used for malformed input or generator bugs.
func fallback(req *request) reply {
	if len(req.LegalMoves) == 0 {
		return reply{}
	}
	i := 0
	if req.Error != nil && len(req.LegalMoves) > 1 {
		i = 1
	}
	return reply{Type: "move", SAN: req.LegalMoves[i]}
}

// clockFor returns the halfmove clock for p. The runner's FEN has only four
// fields, so the clock is rebuilt from the previous call: two plies have passed
// (our move, then the opponent's), and each is either irreversible (pawn move
// or capture, detected from the piece bitboards) or not.
func (e *engine) clockFor(p *Position, ply int, retry bool) int16 {
	if !e.hasLast || e.lastPos == nil {
		return 0
	}
	if retry && ply == e.lastPly && p.key == e.lastKey {
		return e.lastHalf
	}
	if ply != e.lastPly+2 {
		return 0
	}
	prev := e.lastPos
	ourIrrev := prev.board[e.lastMove.To()] >= 0 || e.lastMove.IsEP() ||
		int(prev.board[e.lastMove.From()])%6 == Pawn
	mid := *prev
	mid.doMove(e.lastMove)
	oppIrrev := (mid.bb[Pawn]|mid.bb[6+Pawn]) != (p.bb[Pawn]|p.bb[6+Pawn]) ||
		popcnt(mid.all) != popcnt(p.all)
	if oppIrrev {
		return 0
	}
	if ourIrrev {
		return 1
	}
	return e.lastHalf + 2
}

func (e *engine) choose(req *request) reply {
	p, err := parseFEN(req.FEN)
	if err != nil {
		fmt.Fprintln(os.Stderr, "claude-haiku-5.5-xhigh-go: bad FEN:", err)
		return fallback(req)
	}
	switch strings.ToLower(req.Turn) {
	case "white":
		if p.stm != White {
			p.stm = White
			p.key = computeKey(p)
		}
	case "black":
		if p.stm != Black {
			p.stm = Black
			p.key = computeKey(p)
		}
	}

	retry := req.Error != nil

	// A new game starts at ply 0 (or restarts with a lower ply count).
	if req.Ply == 0 || req.Ply < e.lastPly {
		e.hist = e.hist[:0]
		e.hasLast = false
	}
	if len(strings.Fields(req.FEN)) < 5 {
		p.half = e.clockFor(p, req.Ply, retry)
	}
	e.lastPly = req.Ply

	// A retry after an illegal move: never repeat the move the server rejected.
	var exclude Move
	if retry && e.hasLast && e.lastKey == p.key {
		exclude = e.lastMove
	}

	mv := e.s.run(p, e.hist, exclude, e.budget)
	if mv == 0 {
		return fallback(req)
	}
	if n := len(e.hist); n == 0 || e.hist[n-1] != p.key {
		e.hist = append(e.hist, p.key)
	}
	cp := *p
	e.lastPos, e.lastHalf = &cp, p.half
	e.lastKey, e.lastMove, e.hasLast = p.key, mv, true
	return moveReply(mv)
}

func main() {
	ms := flag.Int("movetime", defaultMoveTimeMs, "per-move time budget in milliseconds (1-950)")
	flag.BoolVar(&verboseFlag, "info", false, "print search progress to stderr")
	flag.Parse()
	if *ms < 1 {
		*ms = 1
	}
	if *ms > 950 {
		*ms = 950
	}
	eng := newEngine(time.Duration(*ms) * time.Millisecond)
	eng.s.verbose = verboseFlag

	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 64*1024), 1024*1024)
	out := bufio.NewWriter(os.Stdout)
	for in.Scan() {
		line := strings.TrimSpace(in.Text())
		if line == "" {
			continue
		}
		var req request
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			fmt.Fprintln(os.Stderr, "claude-haiku-5.5-xhigh-go: bad JSON:", err)
			continue
		}
		if req.Type != "choose" {
			continue
		}
		rep := eng.choose(&req)
		if rep.Type == "" && rep.SAN == "" {
			continue
		}
		b, err := json.Marshal(rep)
		if err != nil {
			continue
		}
		out.Write(b)
		out.WriteByte('\n')
		out.Flush()
	}
}
