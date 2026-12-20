// gemini-helium-high-ts — Grandmaster-level TypeScript chess engine.
// Speaks the ENGINES.md JSON-lines protocol on stdin/stdout.
// Compatible with both Node.js (v22+/v26+ native TS) and Bun.

import * as readline from "node:readline";
import { Board } from "./board.ts";
import { Searcher } from "./search.ts";
import { probeBook, bookSize } from "./book.ts";
import { evaluate } from "./eval.ts";
import { START_FEN } from "./types.ts";

// ---- Deterministic PRNG (Mulberry32) ----
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- Parse CLI flags ----
let budgetMs = 700; // hard per-move budget (comfortably inside 1.0 s timeout)
let seed = 0x5eed2026;
let mode: "uci-jsonl" | "bench" | "perft" = "uci-jsonl";
let perftDepth = 5;

for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === "--budget-ms" && i + 1 < process.argv.length) {
    const v = Number(process.argv[++i]);
    if (Number.isFinite(v) && v >= 10) budgetMs = Math.floor(v);
  } else if (arg === "--seed" && i + 1 < process.argv.length) {
    const v = Number(process.argv[++i]);
    if (Number.isFinite(v)) seed = v >>> 0;
  } else if (arg === "--bench") {
    mode = "bench";
  } else if (arg === "--perft") {
    mode = "perft";
    if (i + 1 < process.argv.length) {
      const v = Number(process.argv[++i]);
      if (Number.isFinite(v) && v >= 1) perftDepth = Math.floor(v);
    }
  }
}

// ---- Benchmark / Perft CLI helpers ----
if (mode === "perft") {
  const b = new Board();
  b.parseFen(START_FEN);
  const t0 = performance.now();
  const nodes = b.perft(perftDepth);
  const ms = performance.now() - t0;
  console.log(`perft(${perftDepth}) = ${nodes} nodes in ${ms.toFixed(1)} ms (${((nodes / ms) * 1000 | 0)} nps)`);
  process.exit(0);
}

if (mode === "bench") {
  const b = new Board();
  const s = new Searcher();
  const fens = [
    START_FEN,
    "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", // Kiwipete
    "r1bqk2r/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQK2R w KQkq - 0 6", // Italian
    "r2q1rk1/ppp1bppp/2n1bn2/3pp3/4P3/2NP1N2/PPP1BPPP/R1BQ1RK1 w - - 4 8", // Closed center
    "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", // Rook endgame
    "r1bq1rk1/pp2ppbp/2np1np1/8/3NP3/2N1BP2/PPPQ2PP/R3KB1R w KQ - 0 8", // Sicilian Dragon
  ];
  let totalNodes = 0;
  let totalMs = 0;
  for (let i = 0; i < fens.length; i++) {
    b.parseFen(fens[i]);
    s.reset();
    const res = s.findBestMove(b, { hardBudgetMs: budgetMs });
    totalNodes += res.nodes;
    totalMs += res.elapsedMs;
    console.log(
      `[${i + 1}] d=${res.depth} score=${res.score} nodes=${res.nodes} ms=${res.elapsedMs.toFixed(1)} move=${b.moveToSan(res.bestMove)} pv=${res.pv.slice(0, 6).map((m) => b.moveToUci(m)).join(" ")}`,
    );
  }
  console.log(
    `TOTAL: ${totalNodes} nodes in ${totalMs.toFixed(1)} ms (${((totalNodes / totalMs) * 1000 | 0)} nps), book=${bookSize()} positions`,
  );
  process.exit(0);
}

// ---- Engine State (persists across moves in a single game) ----
const board = new Board();
const searcher = new Searcher();
const rng = makeRng(seed);

let lastPly = -1;
let lastFen4 = "";
let trackedHalfmove = 0;
let rejectedMoves = new Set<string>();
let lastChosenKey = "";

// Record current position into game repetition history
function syncGameHistory(fen: string, turn: string, ply: number): void {
  const hasHalfmoveField = fen.trim().split(/\s+/).length >= 5;

  if (ply === 0 || ply < lastPly || lastPly < 0) {
    // New game started
    searcher.reset();
    board.parseFen(fen, turn);
    board.gameHistLen = 0;
    board.gameHashLo[0] = board.hashLo;
    board.gameHashHi[0] = board.hashHi;
    board.gameHistLen = 1;
    trackedHalfmove = hasHalfmoveField ? board.halfmove : 0;
    board.halfmove = trackedHalfmove;
    lastPly = ply;
    lastFen4 = board.toFen4();
    return;
  }

  board.parseFen(fen, turn);
  const fen4 = board.toFen4();

  if (ply === lastPly && fen4 === lastFen4) {
    // Retry on the same position after an error: keep existing history & halfmove
    board.halfmove = hasHalfmoveField ? board.halfmove : trackedHalfmove;
    return;
  }

  // Try to advance from previous position to detect opponent's move for accurate halfmove clock
  if (!hasHalfmoveField && lastFen4 && ply === lastPly + 2) {
    // We can conservatively track halfmove via piece-count changes if needed;
    // simple & safe: if pawn count or total pieces changed, reset halfmove.
    const prev = new Board();
    prev.parseFen(lastFen4);
    const curPieces = board.totalPieces[0] + board.totalPieces[1];
    const prevPieces = prev.totalPieces[0] + prev.totalPieces[1];
    const curPawns = board.pieceCount[1] + board.pieceCount[9];
    const prevPawns = prev.pieceCount[1] + prev.pieceCount[9];
    if (curPieces < prevPieces || curPawns !== prevPawns) {
      trackedHalfmove = 0;
    } else {
      // Check if a pawn moved by comparing pawn bitboards
      const pawnsSame =
        prev.wPawnLo === board.wPawnLo &&
        prev.wPawnHi === board.wPawnHi &&
        prev.bPawnLo === board.bPawnLo &&
        prev.bPawnHi === board.bPawnHi;
      trackedHalfmove = pawnsSame ? trackedHalfmove + 2 : 0;
    }
    board.halfmove = trackedHalfmove;
  } else if (hasHalfmoveField) {
    trackedHalfmove = board.halfmove;
  }

  // Append current position to game repetition history
  if (board.gameHistLen < 1020) {
    board.gameHashLo[board.gameHistLen] = board.hashLo;
    board.gameHashHi[board.gameHistLen] = board.hashHi;
    board.gameHistLen++;
  }
  lastPly = ply;
  lastFen4 = fen4;
}

// Match an internal move code safely to an exact string in req.legal_moves
function matchToLegalSan(move: number, legalList: number[], reqLegal: string[]): string | null {
  if (move === 0 || reqLegal.length === 0) return null;
  const sanRaw = board.moveToSan(move, legalList);
  // Exact match
  if (reqLegal.includes(sanRaw) && !rejectedMoves.has(sanRaw)) return sanRaw;
  // Stripped check/mate indicator match
  const stripped = sanRaw.replace(/[+#]+$/g, "");
  for (let i = 0; i < reqLegal.length; i++) {
    const s = reqLegal[i];
    if (rejectedMoves.has(s)) continue;
    if (s.replace(/[+#]+$/g, "") === stripped) return s;
  }
  return null;
}

interface ChooseReq {
  type?: string;
  fen?: string;
  turn?: string;
  legal_moves?: string[];
  ply?: number;
  error?: string | null;
}

function handleChoose(req: ChooseReq): { type: "move"; san: string } {
  const fen = req.fen ?? START_FEN;
  const turn = req.turn ?? "white";
  const reqLegal = Array.isArray(req.legal_moves) ? req.legal_moves : [];
  const ply = typeof req.ply === "number" ? req.ply : 0;

  if (reqLegal.length === 0) {
    return { type: "move", san: "" };
  }

  const posKey = `${ply}|${fen}`;
  if (posKey !== lastChosenKey) {
    rejectedMoves = new Set<string>();
    lastChosenKey = posKey;
  }

  syncGameHistory(fen, turn, ply);

  // Instant return for single legal move
  if (reqLegal.length === 1) {
    return { type: "move", san: reqLegal[0] };
  }

  const legalMoves = board.generateLegalMoves();

  // Build exclusion set for retry after illegal move error
  const exclude = new Set<number>();
  if (rejectedMoves.size > 0) {
    for (const badSan of rejectedMoves) {
      const m = board.sanToMove(badSan, legalMoves);
      if (m !== 0) exclude.add(m);
    }
  }

  // 1. Opening book (only in first 16 plies and no retries)
  if (ply < 16 && rejectedMoves.size === 0) {
    const bookMove = probeBook(board, rng);
    if (bookMove !== 0) {
      const san = matchToLegalSan(bookMove, legalMoves, reqLegal);
      if (san !== null) {
        return { type: "move", san };
      }
    }
  }

  // 2. Main search (keep a healthy buffer inside runner timeout)
  const hardBudget = budgetMs;
  const softBudget = Math.floor(hardBudget * 0.62);
  const res = searcher.findBestMove(board, {
    hardBudgetMs: hardBudget,
    softBudgetMs: softBudget,
    excludeMoves: exclude.size > 0 ? exclude : undefined,
  });

  const chosenSan = matchToLegalSan(res.bestMove, legalMoves, reqLegal);
  if (chosenSan !== null) {
    rejectedMoves.add(chosenSan); // remembered only if runner retries same posKey
    return { type: "move", san: chosenSan };
  }

  // 3. Guaranteed legal fallback from req.legal_moves
  for (let i = 0; i < reqLegal.length; i++) {
    const s = reqLegal[i];
    if (!rejectedMoves.has(s)) {
      rejectedMoves.add(s);
      return { type: "move", san: s };
    }
  }
  return { type: "move", san: reqLegal[0] };
}

// ---- JSON-lines stdin/stdout loop ----
const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: ChooseReq;
  try {
    req = JSON.parse(trimmed) as ChooseReq;
  } catch {
    return;
  }
  if (req.type !== "choose") return;
  try {
    const reply = handleChoose(req);
    process.stdout.write(JSON.stringify(reply) + "\n");
  } catch (err) {
    // Ultimate safety net: still return a legal move instead of crashing
    const fallback = Array.isArray(req.legal_moves) && req.legal_moves.length > 0 ? req.legal_moves[0] : "";
    console.error(`[gemini-helium-high-ts] internal error: ${String(err)}`);
    if (fallback) {
      process.stdout.write(JSON.stringify({ type: "move", san: fallback }) + "\n");
    }
  }
});

// Warm up static evaluator on startup so first real move has zero cold-start jitter
try {
  const warm = new Board();
  warm.parseFen(START_FEN);
  evaluate(warm);
} catch {
  // ignore
}
