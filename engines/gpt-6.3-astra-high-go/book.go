package main

import "strings"

// Short, hand-selected development lines. First line to reach a position
// determines the reply; later lines add alternatives for the opponent.
var book = map[uint64]move{}

func setupBook() {
	for _, line := range []string{
		"e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3",
		"e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Nxe4 d4 b5 Bb3 d5 dxe5 Be6",
		"e4 e5 Nf3 Nc6 Bb5 Nf6 O-O Nxe4 d4 Nd6 Bxc6 dxc6 dxe5 Nf5 Qxd8 Kxd8",
		"e4 e5 Nf3 Nc6 Bb5 Bc5 c3 Nf6 O-O O-O d4 Bb6 Re1",
		"e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O Re1 a6",
		"e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d4 exd4 cxd4 Bb4 Bd2 Bxd2 Nbxd2 d5",
		"e4 e5 Nf3 Nc6 Bc4 Bc5 O-O Nf6 d3 d6 c3 O-O",
		"e4 e5 Nf3 Nc6 Bc4 Bc5 d3 Nf6 Nc3 d6",
		"e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6 Nxc6 bxc6 e5 Qe7",
		"e4 e5 Nf3 Nc6 Nc3 Nf6 Bb5 Bb4 O-O O-O d3 d6",
		"e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4 d4 d5 Bd3 Be7 O-O",
		"e4 e5 Nf3 d6 d4 exd4 Nxd4 Nf6 Nc3",
		"e4 e5 Nc3 Nf6 f4 d5 fxe5 Nxe4",
		"e4 e5 Bc4 Nf6 d3 Bc5",
		"e4 e5 f4 exf4 Nf3 d5",
		"e4 e5 d4 exd4 Qxd4 Nc6",
		"e4 e5 Qh5 Nc6 Bc4 g6 Qf3 Nf6",
		"e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3",
		"e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6 Be3 Bg7 f3 O-O Qd2",
		"e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 e5 Ndb5 d6 Bg5",
		"e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 g6 c4 Bg7 Be3",
		"e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nc6 Nc3 Qc7 Be3",
		"e4 e6 d4 d5 Nc3 Nf6 e5 Nfd7 f4 c5 Nf3",
		"e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3 Bxc3 bxc3",
		"e4 e6 d4 d5 Nc3 dxe4 Nxe4 Nd7 Nf3",
		"e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5 O-O",
		"e4 d5 exd5 Qxd5 Nc3 Qa5 d4 Nf6 Nf3",
		"e4 d6 d4 Nf6 Nc3 g6 Nf3 Bg7 Be2",
		"e4 g6 d4 Bg7 Nc3 d6 Nf3",
		"e4 Nf6 e5 Nd5 d4 d6 Nf3",
		"d4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5 O-O Nc6",
		"d4 Nf6 c4 e6 Nc3 Bb4 Qc2 O-O a3 Bxc3 Qxc3 d5",
		"d4 Nf6 c4 e6 Nf3 d5 Nc3 Be7 Bg5 O-O e3 h6",
		"d4 Nf6 c4 e6 g3 d5 Bg2 Be7 Nf3 O-O O-O dxc4",
		"d4 Nf6 Nf3 d5 c4 e6 Nc3 Be7",
		"d4 Nf6 Nf3 d5 Bf4 c5 e3 Nc6 c3 Qb6",
		"d4 Nf6 Bf4 d5 e3 c5 c3 Nc6",
		"d4 Nf6 Nc3 d5 Bf4 c5",
		"c4 e5 Nc3 Nf6 Nf3 Nc6 g3 d5",
		"c4 e5 g3 Nf6 Bg2 d5",
		"Nf3 d5 d4 Nf6 c4 e6",
		"Nf3 d5 g3 Nf6 Bg2 c6",
		"Nf3 d5 c4 e6 d4 Nf6",
		"g3 d5 Bg2 e5", "b3 e5 Bb2 Nc6", "f4 d5 Nf3 Nf6", "Nc3 d5 e4 d4",
	} {
		b := parse(initial)
		for _, san := range strings.Fields(line) {
			legal := b.legal()
			var selected move
			for _, m := range legal {
				if b.san(m, legal) == san {
					selected = m
					break
				}
			}
			if selected == 0 {
				panic("invalid book move " + san + " in " + line)
			}
			if book[b.key] == 0 {
				book[b.key] = selected
			}
			b.play(selected)
		}
	}
}
