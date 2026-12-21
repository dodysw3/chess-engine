# gpt-6.3-astra-high-c

A C11 engine loaded by the repository's built-in registry. `engine.py` compiles the shared library on first construction, owns one C search state per game and returns a SAN string from the supplied list. Requires Python 3, a GCC- or Clang-compatible `cc`, pthreads and libm. No external chess engine, network, weights or tablebase files are required.

`astra.c` searches with iterative deepening, principal variation search, aspiration windows, a two-way transposition table, history heuristics, selective extensions, reductions and quiescence. The normal limit is a deterministic node budget; an independent monotonic deadline guards against stalls. `board.h` supplies bitboards, incremental position keys and static exchange tests. `eval.h` blends middlegame and endgame evaluation, `book.h` supplies opening lines, and `kpk.h` solves king-and-pawn versus king at initialization.

From this directory:

```sh
python3 check_engine.py . --games 3 --seed 42
python3 test_positions.py
cc -std=c11 -O3 -march=native perft.c -o perft && ./perft
```

From the repository root:

```sh
python3 -m engines.battle --white gpt-6.3-astra-high-c --black minimax --games 2 --seed 42 --no-record
```

These are correctness and smoke tests, not an Elo calibration.
