# gpt-6.3-astra-high-ts

`engine.ts` runs one game per process and speaks the `choose` / `move` JSON-lines protocol. `engine.py` registers the name for Python discovery and keeps a Node worker alive between calls. It needs Node 22.18+ with native TypeScript support. No npm install is needed.

Run from this directory:

```sh
node engine.ts --selftest       # six perft positions and five tactics
python3 check_engine.py .       # contract, timing, replay
node engine.ts                  # JSON lines on standard input
```

The default target is 34,000 nodes per move. Iterative deepening spends more on unstable choices, less on stable ones. For deeper analysis use `node engine.ts --nodes=150000` or `Astra(nodes=150000)`; a 520 ms search deadline still applies. `--debug` sends search statistics to stderr.

## Standalone sandbox deployment

The sandbox does not have to provide Node or a TypeScript loader. Build a native launcher with the Bun runtime included (tested with Bun 1.4.4):

```sh
bun build --compile --minify --outfile ./astra engine.ts
BUN_JSC_jitMemoryReservationSize=67108864 ./astra --selftest
```

The executable is a local build product. Rebuild after changing `engine.ts`. The adjacent `external.json` is a registration fragment for a host using external engines **instead of** Python discovery. An operator must add its engine entry to the host manifest for that deployment, without registering the same name twice. The command limits the JIT reservation to 64 MiB so compilation works within the sandbox's 1 GiB address-space limit.

These checks test rules, tactics, and performance, not Elo. A strength estimate requires rated games against a calibrated field.
