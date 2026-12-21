package main

import (
	"fmt"
	"math/rand"
	"runtime/debug"
	"testing"
	"time"
)

func fenOf(b *Board) string {
	return "todo"
}

func TestFuzzChoose(t *testing.T) {
	for game := 0; game < 4; game++ {
		func() {
			defer func() {
				if r := recover(); r != nil {
					fmt.Printf("PANIC game %d: %v\n%s\n", game, r, debug.Stack())
					t.Fatalf("panic game %d: %v", game, r)
				}
			}()
			rng := rand.New(rand.NewSource(int64(1000 + game)))
			b, _ := parseFEN("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
			e := NewEngine(60)
			for ply := 0; ply < 200; ply++ {
				moves := b.genLegal()
				if len(moves) == 0 {
					return
				}
				if rng.Intn(3) == 0 {
					b.make(moves[rng.Intn(len(moves))])
					continue
				}
				t0 := time.Now()
				m := e.choose(b, ply)
				if dt := time.Since(t0); dt > 150*time.Millisecond {
					t.Fatalf("choose took %v game %d ply %d", dt, game, ply)
				}
				if m.From == m.To {
					t.Fatalf("choose returned empty move game %d ply %d", game, ply)
				}
				b.make(m)
			}
		}()
	}
}
