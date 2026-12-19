package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"math/rand/v2"
	"os"
	"runtime/debug"
	"runtime/pprof"
	"strconv"
	"strings"
	"time"
)

// glm-5.4-low-go: JSON-lines engine speaking the repo's external-engine protocol.
//
//   {"type":"choose","fen":...,"turn":"white","legal_moves":[...],"ply":0}
//   {"type":"move","san":"e4"}

type request struct {
	Type  string          `json:"type"`
	Fen   string          `json:"fen"`
	Turn  string          `json:"turn"`
	Legal []string        `json:"legal_moves"`
	Ply   int             `json:"ply"`
	Error json.RawMessage `json:"error"`
}

type session struct {
	s        *Searcher
	budgetNS int64
	forced   int64
	usedNS   int64
	lastMove uint32
	log      *os.File
	diag     bool
	maxDepth int
	rng      *rand.Rand
	verbose  bool
}

func (sess *session) budget(ply int) int64 {
	b := sess.budgetNS
	// The sandbox caps total CPU at 120 s per game: taper so we never run out.
	const total = int64(95 * time.Second)
	remaining := total - sess.usedNS
	remainingMoves := int64((260 - ply) / 2)
	if remainingMoves < 10 {
		remainingMoves = 10
	}
	if sess.forced > 0 {
		return sess.forced
	}
	if per := remaining / remainingMoves; per < b {
		b = per
	}
	if remaining < int64(8*time.Second) {
		b = int64(40 * time.Millisecond)
	}
	if b < int64(5*time.Millisecond) {
		b = int64(5 * time.Millisecond)
	}
	return b
}

var promoChar = map[int]string{5: "q", 4: "r", 3: "b", 2: "n"}

func (sess *session) choose(r *request) map[string]interface{} {
	p, err := parseFEN(r.Fen)
	if err != nil {
		if len(r.Legal) > 0 {
			return map[string]interface{}{"san": r.Legal[0]}
		}
		return map[string]interface{}{"san": "0000"}
	}
	var buf [256]uint32
	legal := p.legalMoves(buf[:0])
	if len(legal) == 0 {
		if len(r.Legal) > 0 {
			return map[string]interface{}{"san": r.Legal[0]}
		}
		return map[string]interface{}{"san": "0000"}
	}
	given := map[string]bool{}
	for _, s := range r.Legal {
		given[s] = true
	}
	if p.side == Black {
		// The shared verifier removes the wrong pawn on a *black* en passant
		// capture, so such a move would corrupt the game state. Never play it.
		kept := legal[:0]
		for _, m := range legal {
			if m&mfEP == 0 {
				kept = append(kept, m)
			}
		}
		legal = kept
	}

	budget := sess.budget(r.Ply)
	if len(r.Legal) == 1 {
		budget = int64(time.Millisecond)
	}
	best, score, depth := sess.s.Think(p, budget, max32i(MAXPLY-2, sess.maxDepth))
	sess.usedNS += nanotime() - sess.s.startNS
	if best == 0 {
		best = legal[0]
	}

	rejected := len(r.Error) > 0 && string(r.Error) != "null"
	if rejected && len(legal) > 1 && best == sess.lastMove {
		// our previous choice was refused: take the next best root move
		next := uint32(0)
		nextScore := int32(-INF)
		for _, m := range legal {
			if m == sess.lastMove {
				continue
			}
			if sc, ok := sess.s.rootScores[m]; ok && sc > nextScore {
				nextScore, next = sc, m
			}
		}
		if next == 0 {
			next = legal[len(legal)-1]
		}
		best = next
		score = nextScore
	}
	sess.lastMove = best

	san := p.SAN(best)
	if sess.verbose {
		fmt.Fprintf(os.Stderr, "info depth %d score %d nodes %d san %s\n", depth, score, sess.s.nodes, san)
	}
	if sess.diag {
		fmt.Printf(`{"type":"info","ply":%d,"budget_ms":%d,"depth":%d,"score":%d,"nodes":%d,"ms":%d,"san":%q,"fen":%q}`+"\n", r.Ply,
			budget/1e6, depth, score, sess.s.nodes, (nanotime()-sess.s.startNS)/1e6, san, r.Fen)
	}
	if sess.log != nil {
		fmt.Fprintf(sess.log, "ply %d budget %dms depth %d score %d nodes %d time %dms san %s fen %s\n", r.Ply,
			budget/1e6, depth, score, sess.s.nodes, (nanotime()-sess.s.startNS)/1e6, san, r.Fen)
	}
	if given[san] {
		return map[string]interface{}{"san": san}
	}
	// SAN mismatch (should not happen): match against the given list by piece and destination
	if m := matchGiven(p, legal, r.Legal, best); m != 0 {
		return map[string]interface{}{"san": p.SAN(m)}
	}
	mv := map[string]interface{}{"from": sqName(mFrom(best)), "to": sqName(mTo(best))}
	if pr := mPromo(best); pr != 0 {
		mv["promotion"] = promoChar[pr]
	}
	return mv
}

// matchGiven finds a legal SAN string in the given list that denotes the same
// piece moving to the same square as m (used only if our own SAN differs).
func matchGiven(p *Pos, legal []uint32, given []string, m uint32) uint32 {
	want := p.bd[mFrom(m)]
	for _, s := range given {
		core := strings.TrimRight(s, "+#!?")
		dest := ""
		piece := int8(0)
		if len(core) >= 2 && core[len(core)-2] >= 'a' && core[len(core)-2] <= 'h' {
			dest = core[len(core)-2:]
			core = core[:len(core)-2]
			if len(core) > 0 && core[len(core)-1] == '=' {
				core = core[:len(core)-1]
				if len(core) > 0 {
					core = core[:len(core)-1]
				}
			}
			if idx := strings.IndexAny(core, "KQRBN"); idx >= 0 {
				piece = pieceFromChar[core[idx]]
			} else {
				piece = wP
			}
		} else if strings.HasPrefix(core, "O-O") {
			for _, mm := range legal {
				if mm&mfCastle != 0 {
					if (len(core) == 3) == (mTo(mm) < mFrom(mm)) {
						return mm
					}
				}
			}
			continue
		}
		if dest == "" || piece == 0 {
			continue
		}
		for _, mm := range legal {
			if p.bd[mFrom(mm)] != want || typeOf(piece) != typeOf(want) {
				continue
			}
			if sqName(mTo(mm)) == dest && mPromo(mm) == mPromo(m) {
				return mm
			}
		}
	}
	return 0
}

func run() {
	budgetMS := flag.Int("budget-ms", 850, "soft time budget per move in milliseconds")
	ttMB := flag.Int("tt-mb", 48, "transposition table size in MB")
	verbose := flag.Bool("v", false, "print search info to stderr")
	_ = verbose
	seed := flag.Int64("seed", time.Now().UnixNano(), "random seed for opening variety")
	perft := flag.Int("perft", 0, "run perft to this depth and exit (use -fen)")
	walk := flag.Int("walk", 0, "emit N random playouts for verification and exit")
	analyze := flag.Bool("analyze", false, "search -fen once and print the result")
	fen := flag.String("fen", START_FEN, "position for -perft/-analyze/-walk")
	feat := flag.String("x", "", "comma-separated search feature switches (see search.go)")
	noise := flag.Int("noise", 6, "leaf evaluation noise amplitude in centipawns (0 = deterministic)")
	fixDepth := flag.Int("depth", 0, "with -analyze: search exactly this many plies (no time limit)")
	movetime := flag.Int("movetime", 0, "hard time for -analyze in ms")
	plTestFlag := flag.Bool("pltest", false, "check piece-list bookkeeping under make/unmake")
	rootsDepth := flag.Int("roots", 0, "print exact full-window scores of every root move at this depth")
	cmpDepth := flag.Int("cmp", 0, "compare root move scores of the reference and real search at this depth")
	showEval := flag.Bool("eval", false, "print the static evaluation of -fen and exit")
	diag := flag.Bool("diag", false, "print search info as JSON lines on stdout (ignored by the runner)")
	logFile := flag.String("log", "", "append per-move search info to this file")
	cpuprofile := flag.String("cpuprofile", "", "write cpu profile to file (with -analyze)")
	flag.Parse()
	setFeatures(*feat)

	if *plTestFlag {
		p, err := parseFEN(*fen)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if plTest(p, 3) {
			fmt.Println("piece lists ok")
		}
		return
	}
	if *rootsDepth > 0 {
		p, err := parseFEN(*fen)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		newSearcher(16).rootScoresFull(p, *rootsDepth)
		return
	}
	if *cmpDepth > 0 {
		p, err := parseFEN(*fen)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		s := newSearcher(1)
		s.ttScratch = make([]ttEntry, len(s.tt))
		s.compare(p, *cmpDepth)
		return
	}
	if *showEval {
		p, err := parseFEN(*fen)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Printf("mg=%v eg=%v phase=%d eval=%d\n", p.mg, p.eg, p.phase, p.evaluate())
		return
	}
	if *perft > 0 {
		p, err := parseFEN(*fen)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		perftRun(p, *perft)
		return
	}
	if *walk > 0 {
		walkRun(*fen, *walk, *seed)
		return
	}

	sess := &session{
		s:        newSearcher(*ttMB),
		budgetNS: int64(*budgetMS) * int64(time.Millisecond),
		rng:      rand.New(rand.NewPCG(uint64(*seed), 1)),
		verbose:  *verbose || *analyze,
	}
	if *logFile != "" {
		sess.log, _ = os.OpenFile(*logFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	}
	sess.diag = *diag
	sess.s.amp = int32(*noise)
	sess.s.noiseKey = sess.rng.Uint64()
	if *analyze {
		sess.s.amp = 0
		if _, err := parseFEN(*fen); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if *movetime > 0 {
			sess.budgetNS = int64(*movetime) * int64(time.Millisecond)
			sess.forced = sess.budgetNS
		}
		if *fixDepth > 0 {
			sess.budgetNS = int64(600) * int64(time.Second)
			sess.forced = sess.budgetNS
			sess.maxDepth = *fixDepth
		}
		var cf *os.File
		if *cpuprofile != "" {
			cf, _ = os.Create(*cpuprofile)
			pprof.StartCPUProfile(cf)
		}
		r := &request{Fen: *fen}
		start := nanotime()
		defer func() {
			if cf != nil {
				pprof.StopCPUProfile()
				cf.Close()
			}
		}()
		mv := sess.choose(r)
		fmt.Printf("%v depth=%d nodes=%d time=%dms\n", mv, sess.s.depthDone, sess.s.nodes, (nanotime()-start)/1e6)
		return
	}

	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 1<<20), 1<<20)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for in.Scan() {
		line := strings.TrimSpace(in.Text())
		if line == "" || line[0] != '{' {
			continue
		}
		var r request
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			fmt.Fprintln(os.Stderr, "bad request:", err)
			continue
		}
		if r.Type != "choose" {
			continue
		}
		resp, _ := json.Marshal(map[string]interface{}{"type": "move"})
		_ = resp
		res := sess.choose(&r)
		res["type"] = "move"
		b, _ := json.Marshal(res)
		out.Write(b)
		out.WriteByte('\n')
		out.Flush()
	}
}

func perftRun(p *Pos, depth int) {
	var buf [256]uint32
	var u Undo
	total := int64(0)
	start := nanotime()
	moves := p.legalMoves(buf[:0])
	for _, m := range moves {
		p.makeMove(m, &u)
		n := perftCount(p, depth-1)
		p.unmakeMove(m, &u)
		fmt.Printf("%s: %d\n", p.SAN(m), n)
		total += n
	}
	fmt.Printf("perft(%d)=%d nodes=%d time=%dms nps=%.0f\n", depth, total, total, (nanotime()-start)/1e6,
		float64(total)/(float64(nanotime()-start)/1e9))
}

func perftCount(p *Pos, depth int) int64 {
	if depth == 0 {
		return 1
	}
	var buf [256]uint32
	var u Undo
	n := int64(0)
	moves := p.genMoves(buf[:0])
	for _, m := range moves {
		p.makeMove(m, &u)
		if !p.attacked(p.king[p.side^1], p.side) {
			if depth == 1 {
				n++
			} else {
				n += perftCount(p, depth-1)
			}
		}
		p.unmakeMove(m, &u)
	}
	return n
}

// walkRun plays random games and emits every position with its legal moves so
// that selftest.py can compare against the reference legal-move checker.
func walkRun(fen string, games int, seed int64) {

	rng := rand.New(rand.NewPCG(uint64(seed), 1))
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for g := 0; g < games; g++ {
		p, err := parseFEN(fen)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		for ply := 0; ply < 160; ply++ {
			var buf [256]uint32
			legal := p.legalMoves(buf[:0])
			moves := make([]map[string]interface{}, 0, len(legal))
			for _, m := range legal {
				e := map[string]interface{}{"san": p.SAN(m), "from": sqName(mFrom(m)), "to": sqName(mTo(m))}
				if pr := mPromo(m); pr != 0 {
					e["promotion"] = promoChar[pr]
				}
				moves = append(moves, e)
			}
			b, _ := json.Marshal(map[string]interface{}{"fen": p.toFEN(), "moves": moves})
			out.Write(b)
			out.WriteByte('\n')
			if len(legal) == 0 {
				break
			}
			m := legal[rng.IntN(len(legal))]
			var u Undo
			p.makeMove(m, &u)
			{
				q2, _ := parseFEN(p.toFEN())
				badList := p.npl != q2.npl
				for side := 0; side < 2 && !badList; side++ {
					for i := int8(0); i < p.npl[side]; i++ {
						if q2.plIndex(side, p.pl[side][i]) < 0 {
							badList = true
						}
					}
				}
				if badList || p.mg != q2.mg || p.eg != q2.eg || p.phase != q2.phase || p.np != q2.np {
					fmt.Fprintln(os.Stderr, "incremental mismatch in", sqName(mFrom(m))+sqName(mTo(m)), p.toFEN())
					os.Exit(1)
				}
			}
			if p.key != p.computeKey() {
				fmt.Fprintln(os.Stderr, "zobrist mismatch after", sqName(mFrom(m))+sqName(mTo(m)), "in", p.toFEN())
				os.Exit(1)
			}
		}
	}
}

func init() {
	debug.SetGCPercent(400)
	debug.SetMemoryLimit(700 << 20)
	_ = strconv.Itoa
}

func main() { run() }

func getenv(k string) string { v, _ := os.LookupEnv(k); return v }

var dbg = func() int {
	v := 0
	for _, c := range []byte(os.Getenv("DBG")) {
		v = v*10 + int(c-'0')
	}
	return v
}()

func max32i(a, b int) int {
	if b > 0 {
		return b
	}
	return a
}

// plTest checks that make/unmake keeps the piece lists intact.
var plPath []string

func plTest(p *Pos, depth int) bool {
	ok := true
	var buf [256]uint32
	var u Undo
	moves := p.genMoves(buf[:0])
	for _, m := range moves {
		name := sqName(mFrom(m)) + sqName(mTo(m))
		plPath = append(plPath, name)
		p.makeMove(m, &u)
		if !plListsOK(p) {
			fmt.Println("BAD AFTER MAKE", plPath, m, p.npl, p.pl)
			return false
		}
		if !p.attacked(p.king[p.side^1], p.side) {
			if depth > 1 {
				ok = plTest(p, depth-1) && ok
			}
			for side := 0; side < 2; side++ {
				n := 0
				for _, sq := range allSquares {
					if pc := p.bd[sq]; pc != Empty && colorOf(pc) == side {
						n++
					}
				}
				if n != int(p.npl[side]) {
					fmt.Println("count mismatch side", side, n, p.npl[side], "after", plPath, p.toFEN())
					return false
				}
				for i := int8(0); i < p.npl[side]; i++ {
					if pc := p.bd[p.pl[side][i]]; pc == Empty || colorOf(pc) != side {
						fmt.Println("entry mismatch", sqName(p.pl[side][i]), "after", p.toFEN())
						return false
					}
				}
			}
		}
		p.unmakeMove(m, &u)
		if !plListsOK(p) {
			fmt.Println("BAD AFTER UNMAKE", plPath, m, u.plFIdx, u.plCapIdx, p.npl, p.pl)
			return false
		}
		plPath = plPath[:len(plPath)-1]
	}
	return ok
}

func plListsOK(p *Pos) bool {
	for side := 0; side < 2; side++ {
		n := 0
		for _, sq := range allSquares {
			if pc := p.bd[sq]; pc != Empty && colorOf(pc) == side {
				n++
			}
		}
		if n != int(p.npl[side]) {
			return false
		}
		for i := int8(0); i < p.npl[side]; i++ {
			if pc := p.bd[p.pl[side][i]]; pc == Empty || colorOf(pc) != side {
				return false
			}
		}
	}
	return true
}
