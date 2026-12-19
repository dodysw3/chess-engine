package main
import (
	"fmt"
	"time"
)
func dbg() {
	e := &Engine{}
	initZobrist(e)
	e.LoadFEN("7k/8/8/P7/8/8/8/7K b - - 0 1")
	var ms [128]Move
	all := e.GenMoves(ms[:], false)
	fmt.Println("pseudo:", len(all))
	leg := e.LegalMoves(all)
	fmt.Println("legal:", len(leg))
	fmt.Println("king w:", e.KingSq(WHITE), "king b:", e.KingSq(BLACK))
	fmt.Println("attacked e1 by black:", e.Attacked(60, BLACK)); traceBest(".rb...../..pprk.p/p......p/..n...../......../......../.....K../........ b - - 0 86")
}

func dumpBoard(e *Engine) {
	for r := 0; r < 8; r++ {
		for f := 0; f < 8; f++ {
			fmt.Print(e.Sq[r*8+f], " ")
		}
		fmt.Println()
	}
}

func perftDiv(e *Engine, depth int) {
	var ms [128]Move
	all := e.GenMoves(ms[:], false)
	leg := e.LegalMoves(all)
	for _, m := range leg {
		u := e.MakeMove(m)
		n := perft(e, depth-1)
		e.UnmakeMove(m, u)
		fmt.Printf("%s%s%d: %d\n", sqName(int(m.From)), sqName(int(m.To)), m.Promo, n)
	}
}

func listMoves(e *Engine) {
	var ms [128]Move
	all := e.GenMoves(ms[:], false)
	leg := e.LegalMoves(all)
	for _, m := range leg {
		fmt.Printf("%s%s p%d f%d\n", sqName(int(m.From)), sqName(int(m.To)), m.Promo, m.Flags)
	}
	fmt.Println("count:", len(leg))
}

func pseudoList(e *Engine) {
	var ms [128]Move
	all := e.GenMoves(ms[:], false)
	for _, m := range all {
		fmt.Printf("%d-%d\n", m.From, m.To)
	}
	fmt.Println("count:", len(all))
}

func traceBest(fen string) {
	e := &Engine{BudgetMs: 900}
	initZobrist(e)
	e.TTMask = (1 << 20) - 1
	e.TT = make([]TTEntry, 1<<20)
	e.LoadFEN(fen)
	e.Deadln = time.Now().Add(855 * time.Millisecond)
	var ms [128]Move
	_ = ms
	dump2(".rb...../..pprk.p/p......p/..n...../......../......../.....K../........ b - - 0 86")
	m := e.FindBest()
	fmt.Println("best:", m.From, m.To, m.Promo, m.Flags)
}

func dump2(fen string) {
	e := &Engine{}
	e.LoadFEN(fen)
	for r := 0; r < 8; r++ {
		for c := 0; c < 8; c++ {
			fmt.Print(e.Sq[r*8+c], " ")
		}
		fmt.Println()
	}
}
