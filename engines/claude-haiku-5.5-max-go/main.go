// claude-haiku-5.5-max-go: a UCI-free chess engine that speaks the chess-engine
// JSON-lines protocol (see ENGINES.md, "Wire protocol").
//
// Each request is one JSON line:  {"type":"choose","fen":...,"turn":...,"legal_moves":[...],"ply":N,"error":null}
// Each reply is one JSON line:    {"type":"move","san":"<exact string from legal_moves>"}
// Anything else on stdout would be ignored by the runner, so logs go to stderr.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"runtime"
	"time"
)

type request struct {
	Type       string          `json:"type"`
	FEN        string          `json:"fen"`
	Turn       string          `json:"turn"`
	LegalMoves []string        `json:"legal_moves"`
	Ply        float64         `json:"ply"`
	Error      json.RawMessage `json:"error"`
}

type response struct {
	Type string `json:"type"`
	SAN  string `json:"san"`
}

// engineState persists across requests. The runner gives each game its own
// process, but a reset on a ply rollback keeps this safe if it does not.
type engineState struct {
	search  *Searcher
	history []uint64 // keys of positions seen this game (for repetition draws)
	lastPly int
	lastSAN string // last move returned, excluded if the runner reports it illegal
	budget  time.Duration
	verbose bool

	// The 50-move clock is tracked from consecutive requests, because the
	// runner's FEN may not carry an accurate halfmove field.
	haveClock   bool
	clockPly    int
	clockHalf   int
	clockPawns  uint64
	clockPieces int
}

// trackHalfmove sets p.halfmove from the request sequence when it can. A
// pawn move or capture since the last request resets the clock; otherwise
// it advances by the number of plies in between.
func (e *engineState) trackHalfmove(p *Position, ply int) {
	pawns := p.bb[White][ptPawn] | p.bb[Black][ptPawn]
	pieces := popcount(p.occ[White] | p.occ[Black])
	if e.haveClock && ply >= e.clockPly && ply-e.clockPly <= 4 {
		if pawns == e.clockPawns && pieces == e.clockPieces {
			p.halfmove = e.clockHalf + (ply - e.clockPly)
		} else {
			p.halfmove = 0
		}
	}
	e.haveClock = true
	e.clockPly = ply
	e.clockHalf = p.halfmove
	e.clockPawns = pawns
	e.clockPieces = pieces
}

func (e *engineState) logf(format string, args ...any) {
	if e.verbose {
		fmt.Fprintf(os.Stderr, format+"\n", args...)
	}
}

// choose returns one entry of req.LegalMoves, chosen by search.
func (e *engineState) choose(req *request) string {
	list := req.LegalMoves
	if len(list) == 0 {
		return ""
	}
	fallback := list[0]

	pos, err := parseFEN(req.FEN)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bad FEN %q: %v; replying with the first legal move\n", req.FEN, err)
		return fallback
	}
	switch req.Turn {
	case "white":
		pos.setSide(White)
	case "black":
		pos.setSide(Black)
	}

	ply := int(req.Ply)
	if ply < e.lastPly || ply == 0 {
		e.history = e.history[:0]
	}
	e.lastPly = ply
	e.trackHalfmove(pos, ply)
	if n := len(e.history); n == 0 || e.history[n-1] != pos.key {
		e.history = append(e.history, pos.key)
	}

	legal := pos.legalMoves()
	if len(legal) == 0 {
		return fallback
	}

	// Map each of our legal moves onto the exact string the runner sent.
	// Check suffixes are ignored in the comparison, and the reply always uses
	// the runner's own spelling.
	byName := make(map[string]string, len(list))
	for _, s := range list {
		key := stripCheckSuffix(s)
		if _, dup := byName[key]; !dup {
			byName[key] = s
		}
	}
	var roots []rootMove
	for _, m := range legal {
		san := sanFor(pos, m, legal)
		if orig, ok := byName[stripCheckSuffix(san)]; ok {
			roots = append(roots, rootMove{m: m, san: orig})
		} else {
			e.logf("move %s not in legal_moves; ignored", san)
		}
	}
	if len(roots) == 0 {
		e.logf("no SAN overlap with legal_moves; using fallback")
		return fallback
	}

	if len(req.Error) > 0 && string(req.Error) != "null" && e.lastSAN != "" && len(roots) > 1 {
		kept := roots[:0]
		for _, r := range roots {
			if r.san != e.lastSAN {
				kept = append(kept, r)
			}
		}
		if len(kept) > 0 {
			roots = kept
		}
	}
	if len(roots) == 1 {
		e.lastSAN = roots[0].san
		return roots[0].san
	}

	e.search.path = append(e.search.path[:0], e.history...)
	best := e.search.think(pos, roots)
	e.lastSAN = best.san
	return best.san
}

// safeChoose turns a panic inside the engine into a legal fallback move, so a
// bug never leaves the runner without a reply.
func (e *engineState) safeChoose(req *request) (san string) {
	defer func() {
		if r := recover(); r != nil {
			fmt.Fprintf(os.Stderr, "panic in choose: %v\n", r)
			san = ""
			if len(req.LegalMoves) > 0 {
				san = req.LegalMoves[0]
			}
		}
	}()
	return e.choose(req)
}

func (e *engineState) handleLine(line []byte, w *bufio.Writer) {
	var req request
	if err := json.Unmarshal(line, &req); err != nil {
		fmt.Fprintf(os.Stderr, "ignoring non-JSON line: %v\n", err)
		return
	}
	if req.Type != "choose" {
		return
	}
	san := e.safeChoose(&req)
	if san == "" {
		return
	}
	out, err := json.Marshal(response{Type: "move", SAN: san})
	if err != nil {
		return
	}
	w.Write(out)
	w.WriteByte('\n')
	w.Flush()
}

func main() {
	movetime := flag.Int("movetime", 700, "time budget per move, in milliseconds (the runner's hard limit is 1000)")
	hashMB := flag.Int("hash", 64, "transposition table size in MiB")
	verbose := flag.Bool("v", false, "log search progress to stderr")
	flag.Parse()

	// Single-threaded: keeps the thread count low under the sandbox limits and
	// makes results independent of how busy the host is.
	runtime.GOMAXPROCS(1)

	st := &engineState{
		search:  newSearcher(*hashMB),
		budget:  time.Duration(*movetime) * time.Millisecond,
		verbose: *verbose,
	}
	st.search.budget = st.budget
	st.search.verbose = *verbose

	reader := bufio.NewReaderSize(os.Stdin, 1<<16)
	writer := bufio.NewWriter(os.Stdout)
	for {
		line, err := reader.ReadBytes('\n')
		if trimmed := bytes.TrimSpace(line); len(trimmed) > 0 {
			st.handleLine(trimmed, writer)
		}
		if err != nil {
			if err != io.EOF {
				fmt.Fprintln(os.Stderr, "read error:", err)
			}
			return
		}
	}
}
