# glm-5.4-low-java

A Java chess engine for this repo's sandboxed external-engine protocol
(JSON lines on stdin/stdout, registered as `glm-5.4-low-java` in `external.json`).

## Layout

| Path | What |
|---|---|
| `src/Board.java` | bitboard position, magic move generation, make/unmake, zobrist, SAN |
| `src/Att.java` | attack tables (magics, leapers) |
| `src/Eval.java` | tapered evaluation (material, PST, pawns, rooks, mobility, king shelter) |
| `src/Search.java` | iterative deepening, PVS, transposition table, null move, LMR, quiescence |
| `src/Engine.java` | protocol, game-history tracking, time/CPU budgeting, dev modes |
| `src/Test.java` | dev harness: `perft`, and legal-move listings for cross-checks |
| `engine` | launcher script (what `external.json` runs) |
| `runtime/`, `app.jar`, `app.jsa` | self-contained jlink runtime (JDK 21, `java.base` + `jdk.management`), the program, a CDS archive |
| `build.sh` | rebuilds everything above from `src/` |

The sandbox only exposes `/usr`, `/bin`, `/lib*` and the engine directory, and
there is no Java under `/usr`, so the runtime is shipped inside the directory.

## Rules

The shared verifier owns the rules. The engine's board follows the same rules
(standard castling rights and the through-check test, en passant); earlier
mirroring of two verifier bugs (the d1/d2 castling-rights quirk and unchecked
castling transit squares) was removed after the verifier was corrected.

`Test perft` passes the six classic positions.

## Building and testing

```bash
./build.sh
java -cp build Test perft            # after: javac -d build src/*.java
./engine bench --budget-ms 400       # nodes/s and depth per position
```

## Strength

See the memory notes / server leaderboard for the current rating. "GM level" has
not been verified: the engine is rated only within this repo's pool.
