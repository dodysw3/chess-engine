package main

import (
	"bufio"
	"encoding/json"
	"os"
	"sort"
	"strings"
	"testing"
)

// TestAgainstVerifier compares our legal moves and SAN strings with the list the
// repo's verifier (verify.py) produced. It runs only when HGO_SAN_FIXTURE points
// at a JSONL fixture: {"fen","turn","legal":[...]} per line.
func TestAgainstVerifier(t *testing.T) {
	path := os.Getenv("HGO_SAN_FIXTURE")
	if path == "" {
		t.Skip("HGO_SAN_FIXTURE not set")
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	positions, mismatches := 0, 0
	for sc.Scan() {
		var rec struct {
			FEN   string   `json:"fen"`
			Turn  string   `json:"turn"`
			Legal []string `json:"legal"`
		}
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil {
			t.Fatal(err)
		}
		positions++
		p, err := parseFEN(rec.FEN)
		if err != nil {
			t.Fatalf("parse %q: %v", rec.FEN, err)
		}
		p.setSide(map[string]int{"white": White, "black": Black}[rec.Turn])

		moves := p.legalMoves()
		got := make([]string, 0, len(moves))
		for _, m := range moves {
			got = append(got, sanFor(p, m, moves))
		}
		want := append([]string(nil), rec.Legal...)
		sort.Strings(got)
		sort.Strings(want)
		if strings.Join(got, " ") != strings.Join(want, " ") {
			mismatches++
			if mismatches <= 5 {
				t.Errorf("mismatch at %s\n got:  %v\n want: %v", rec.FEN, got, want)
			}
		}
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	t.Logf("checked %d positions, mismatches: %d", positions, mismatches)
}
