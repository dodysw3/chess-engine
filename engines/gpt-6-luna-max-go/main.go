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

type chooseRequest struct {
	Type       string   `json:"type"`
	FEN        string   `json:"fen"`
	Turn       string   `json:"turn"`
	LegalMoves []string `json:"legal_moves"`
	Ply        int      `json:"ply"`
}

type moveResponse struct {
	Type string `json:"type"`
	SAN  string `json:"san"`
}

func choose(req chooseRequest, search *Search, maxDepth int) (string, int, int) {
	if len(req.LegalMoves) == 0 {
		return "", 0, 0
	}
	fallback := req.LegalMoves[0]
	b, err := parseFEN(req.FEN)
	if err != nil {
		return fallback, 0, 0
	}
	legal := b.legalMoves()
	if len(legal) == 0 {
		return fallback, 0, 0
	}
	given := make(map[string]string, len(req.LegalMoves))
	for _, san := range req.LegalMoves {
		given[normalizeSAN(san)] = san
	}
	search.notePosition(b.key, req.Ply)
	rootNames := make(map[Move]string, len(legal))
	for _, m := range legal {
		if san, ok := given[normalizeSAN(moveSAN(b, m, legal))]; ok {
			rootNames[m] = san
		}
	}
	best, score, depth := search.searchRoot(b, maxDepth)
	if san, ok := rootNames[best]; ok {
		return san, score, depth
	}
	// The host's legal list is authoritative; if our SAN formatter ever differs,
	// prefer a known legal SAN rather than risking an invalid external move.
	return fallback, score, depth
}

func main() {
	budgetMS := flag.Int("budget-ms", 820, "search time per move in milliseconds")
	ttMB := flag.Int("tt-mb", 24, "transposition-table size in MiB")
	maxDepth := flag.Int("max-depth", 64, "maximum iterative-deepening depth")
	perftDepth := flag.Int("perft", 0, "run a perft count instead of the JSON-lines protocol")
	fenArg := flag.String("fen", "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "FEN used by -perft")
	verbose := flag.Bool("v", false, "write search diagnostics to stderr")
	flag.Parse()

	if *budgetMS < 10 {
		*budgetMS = 10
	}
	if *ttMB < 1 {
		*ttMB = 1
	}
	if *maxDepth < 1 {
		*maxDepth = 1
	}
	if *perftDepth > 0 {
		b, err := parseFEN(*fenArg)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
		fmt.Println(perft(b, *perftDepth))
		return
	}

	search := newSearch(time.Duration(*budgetMS)*time.Millisecond, *ttMB)
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 4096), 4*1024*1024)
	writer := bufio.NewWriter(os.Stdout)
	defer writer.Flush()
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req chooseRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			if *verbose {
				fmt.Fprintln(os.Stderr, "invalid request:", err)
			}
			_ = json.NewEncoder(writer).Encode(moveResponse{Type: "move", SAN: ""})
			_ = writer.Flush()
			continue
		}
		started := time.Now()
		san, score, depth := choose(req, search, *maxDepth)
		if *verbose {
			fmt.Fprintf(os.Stderr, "info depth %d score cp %d nodes %d time %dms\n", depth, score, search.nodes, time.Since(started).Milliseconds())
		}
		if err := json.NewEncoder(writer).Encode(moveResponse{Type: "move", SAN: san}); err != nil {
			return
		}
		if writer.Flush() != nil {
			return
		}
	}
}

func perft(b Board, depth int) uint64 {
	if depth == 0 {
		return 1
	}
	var nodes uint64
	for _, m := range b.legalMoves() {
		nodes += perft(b.makeMove(m), depth-1)
	}
	return nodes
}
