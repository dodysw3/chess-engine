# gpt-6.3-astra-high-rust

The engine uses the built-in registration protocol. `engine.py` builds a local Rust shared library on first instantiation, then passes the position and supplied SAN list to Rust. The library returns an index into that list. The first build needs `rustc` on `PATH` and a writable engine directory. No Cargo downloads or external chess programs are needed. The generated `astra-*.so` files are CPU-specific; remove them before moving between hosts.

Run from this directory:

```sh
python3 check_engine.py .
rustc --edition=2021 -O -C target-cpu=native --test lib.rs -o tests
./tests --include-ignored --nocapture
```

The Rust suite covers move counts, incremental state, exchange evaluation, SAN, tactics and the king-and-pawn bitbase. The optional `bench` test reports search depth and elapsed time with a larger node budget than tournament play. The regular search uses iterative deepening with a node budget for reproducibility and a separate wall-clock cutoff for overload. `seed` selects opening lines.

From the repository root:

```sh
python3 -m engines.battle --white gpt-6.3-astra-high-rust --black minimax --games 2 --seed 42 --no-record
```

These checks are not a rating test.
