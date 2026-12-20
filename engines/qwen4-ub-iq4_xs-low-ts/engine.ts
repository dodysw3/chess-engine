// qwen4-ub-iq4_xs-low-ts — TypeScript chess engine (bun engine.ts)
// Negamax + alpha-beta, iterative deepening, quiescence, TT, killers,
// history, MVV-LVA, tapered PST eval. JSON-lines protocol on stdio.

const BUDGET_MS = (() => {
  const i = process.argv.indexOf("--budget-ms");
  return i > 0 ? parseInt(process.argv[i + 1], 10) : 900;
})();

// ---------- board ----------
// mailbox: sq = rank*16 + file, rank 0 = rank8. off-board iff sq & 0x88.
// piece: color*8 + type; type 1=P 2=N 3=B 4=R 5=Q 6=K; color 0=W 1=B.
const P = 1, N = 2, B = 3, R = 4, Q = 5, K = 6;
const W = 0, Bk = 1;

// move: {f,t,pr,fl} fl bits: 1=ep, 2=castle, 4=double-push, 8=capture
interface Mv { f: number; t: number; pr: number; fl: number; }

const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

function sqOf(s: string): number {
  return (56 - s.charCodeAt(1)) * 16 + (s.charCodeAt(0) - 97);
}
function sqName(sq: number): string {
  return String.fromCharCode(97 + (sq & 15)) + String(8 - (sq >> 4));
}

const CHAR2PC: Record<string, number> = {
  P: 1, N: 2, B: 3, R: 4, Q: 5, K: 6,
  p: 9, n: 10, b: 11, r: 12, q: 13, k: 14,
};

interface Pos {
  bd: Int8Array;          // 128
  side: number;           // 0 white, 1 black
  cast: number;           // bits: 1 WK, 2 WQ, 4 BK, 8 BQ
  ep: number;             // ep target square or -1
  half: number;
  ks: [number, number];   // king squares
}

function parseFen(fen: string): Pos {
  const p: Pos = { bd: new Int8Array(128), side: 0, cast: 0, ep: -1, half: 0, ks: [0, 0] };
  const parts = fen.split(/\s+/);
  let sq = 0;
  for (const ch of parts[0]) {
    if (ch === "/") { sq += 8; continue; }
    if (ch >= "1" && ch <= "8") { sq += ch.charCodeAt(0) - 48; continue; }
    const pc = CHAR2PC[ch];
    p.bd[sq] = pc;
    if (pc === 6) p.ks[0] = sq;
    if (pc === 14) p.ks[1] = sq;
    sq++;
  }
  p.side = parts[1] && parts[1][0] === "b" ? 1 : 0;
  const c = parts[2] || "-";
  if (c.includes("K")) p.cast |= 1;
  if (c.includes("Q")) p.cast |= 2;
  if (c.includes("k")) p.cast |= 4;
  if (c.includes("q")) p.cast |= 8;
  p.ep = parts[3] && parts[3] !== "-" ? sqOf(parts[3]) : -1;
  p.half = parts[4] ? parseInt(parts[4], 10) : 0;
  return p;
}

// ---------- zobrist ----------
let zs = 123456789;
function rnd(): number { zs ^= zs << 13; zs ^= zs >>> 17; zs ^= zs << 5; return zs >>> 0; }
const ZP = new Int32Array(15 * 128);
for (let i = 0; i < ZP.length; i++) ZP[i] = rnd();
const ZSIDE = rnd(), ZCAST = new Int32Array(16), ZEP = new Int32Array(8);
for (let i = 0; i < 16; i++) ZCAST[i] = rnd();
for (let i = 0; i < 8; i++) ZEP[i] = rnd();

function hashOf(p: Pos): number {
  let h = 0;
  for (let sq = 0; sq < 128; sq++) {
    const pc = p.bd[sq];
    if (pc && !(sq & 0x88)) h ^= ZP[pc * 128 + sq];
  }
  if (p.side) h ^= ZSIDE;
  h ^= ZCAST[p.cast];
  if (p.ep >= 0) h ^= ZEP[p.ep & 15];
  return h;
}

// ---------- move gen ----------
const OFF = [31, 33, -31, -33, 16, -16, 1, -1]; // N W E S + knight offsets below
const KN = [33, 31, 18, 14, -33, -31, -18, -14];
const KG = [17, 15, 16, 1, -17, -15, -16, -1];
const BI = [17, 15, -17, -15];
const RO = [16, -16, 1, -1];

function genMoves(p: Pos, caps: boolean): Mv[] {
  const mv: Mv[] = [];
  const us = p.side, them = 1 - us;
  const dir = us === W ? -16 : 16;
  const startR = us === W ? 6 : 1; // rank index of pawn home row
  const promoR = us === W ? 0 : 14;
  for (let sq = 0; sq < 128; sq++) {
    if (sq & 0x88) { sq += 7; continue; }
    const pc = p.bd[sq];
    if (!pc || (pc >> 3) !== us) continue;
    const t = pc & 7;
    if (t === P) {
      const f = sq & 15;
      const one = sq + dir;
      if (!(one & 0x88) && !p.bd[one]) {
        if (!caps) {
          mv.push({ f: sq, t: one, pr: 0, fl: 0 });
          if (one >> 4 === promoR) { mv.push({ f: sq, t: one, pr: Q, fl: 0 }, { f: sq, t: one, pr: N, fl: 0 }, { f: sq, t: one, pr: R, fl: 0 }, { f: sq, t: one, pr: B, fl: 0 }); }
          const two = sq + dir * 2;
          if (sq >> 4 === startR && !p.bd[two]) mv.push({ f: sq, t: two, pr: 0, fl: 4 });
        } else if (one >> 4 === promoR) {
          mv.push({ f: sq, t: one, pr: Q, fl: 8 }, { f: sq, t: one, pr: N, fl: 8 }, { f: sq, t: one, pr: R, fl: 8 }, { f: sq, t: one, pr: B, fl: 8 });
        }
      }
      for (const df of [-1, 1]) {
        const c = sq + dir + df;
        if (c & 0x88 || (c & 15) !== f + df) continue;
        const tgt = p.bd[c];
        if (tgt && (tgt >> 3) === them) {
          if (c >> 4 === promoR) mv.push({ f: sq, t: c, pr: Q, fl: 9 }, { f: sq, t: c, pr: N, fl: 9 }, { f: sq, t: c, pr: R, fl: 9 }, { f: sq, t: c, pr: B, fl: 9 });
          else mv.push({ f: sq, t: c, pr: 0, fl: 8 });
        } else if (c === p.ep) mv.push({ f: sq, t: c, pr: 0, fl: 1 });
      }
    } else if (t === N || t === K) {
      const offs = t === N ? KN : KG;
      for (const o of offs) {
        const c = sq + o;
        if (c & 0x88 || c & 8) continue;
        const tgt = p.bd[c];
        if (!tgt) { if (!caps) mv.push({ f: sq, t: c, pr: 0, fl: 0 }); }
        else if ((tgt >> 3) === them) mv.push({ f: sq, t: c, pr: 0, fl: 8 });
      }
    } else {
      const offs = t === B ? BI : t === R ? RO : KG;
      for (const o of offs) {
        let c = sq + o;
        while (!(c & 0x88) && !(c & 8)) {
          const tgt = p.bd[c];
          if (!tgt) { if (!caps) mv.push({ f: sq, t: c, pr: 0, fl: 0 }); }
          else { if ((tgt >> 3) === them) mv.push({ f: sq, t: c, pr: 0, fl: 8 }); break; }
          c += o;
        }
      }
    }
  }
  if (!caps) {
    // castling
    if (us === W) {
      if ((p.cast & 1) && p.bd[116] === K && !p.bd[117] && !p.bd[118] && !attacked(p, 116, Bk) && !attacked(p, 117, Bk) && !attacked(p, 118, Bk))
        mv.push({ f: 116, t: 118, pr: 0, fl: 2 });
      if ((p.cast & 2) && p.bd[116] === K && !p.bd[115] && !p.bd[114] && !p.bd[113] && !attacked(p, 116, Bk) && !attacked(p, 115, Bk) && !attacked(p, 114, Bk))
        mv.push({ f: 116, t: 114, pr: 0, fl: 2 });
    } else {
      if ((p.cast & 4) && p.bd[4] === 8 + K && !p.bd[5] && !p.bd[6] && !attacked(p, 4, W) && !attacked(p, 5, W) && !attacked(p, 6, W))
        mv.push({ f: 4, t: 6, pr: 0, fl: 2 });
      if ((p.cast & 8) && p.bd[4] === 8 + K && !p.bd[3] && !p.bd[2] && !p.bd[1] && !attacked(p, 4, W) && !attacked(p, 3, W) && !attacked(p, 2, W))
        mv.push({ f: 4, t: 2, pr: 0, fl: 2 });
    }
  }
  return mv;
}

function attacked(p: Pos, sq: number, by: number): boolean {
  // pawn attacks
  const dir = by === W ? 16 : -16; // pawn of color `by` attacks toward smaller rank if white
  for (const df of [-1, 1]) {
    const c = sq + dir + df;
    if (!(c & 0x88) && (c & 15) === (sq & 15) + df) {
      const pc = p.bd[c];
      if (pc === (by * 8 + P)) return true;
    }
  }
  for (const o of KN) {
    const c = sq + o;
    if (!(c & 0x88) && p.bd[c] === by * 8 + N) return true;
  }
  for (const o of KG) {
    const c = sq + o;
    if (!(c & 0x88) && p.bd[c] === by * 8 + K) return true;
  }
  for (const o of BI) {
    let c = sq + o;
    while (!(c & 0x88) && !(c & 8)) {
      const pc = p.bd[c];
      if (pc) { if ((pc >> 3) === by && ((pc & 7) === B || (pc & 7) === Q)) return true; break; }
      c += o;
    }
  }
  for (const o of RO) {
    let c = sq + o;
    while (!(c & 0x88) && !(c & 8)) {
      const pc = p.bd[c];
      if (pc) { if ((pc >> 3) === by && ((pc & 7) === R || (pc & 7) === Q)) return true; break; }
      c += o;
    }
  }
  return false;
}

// ---------- make / unmake ----------
interface Undo { cap: number; capSq: number; cast: number; ep: number; half: number; hs: number; }

function make(p: Pos, m: Mv, u: Undo): number {
  u.cap = p.bd[m.t]; u.capSq = m.t; u.cast = p.cast; u.ep = p.ep; u.half = p.half; u.hs = hashOf(p);
  const pc = p.bd[m.f];
  const us = pc >> 3;
  p.bd[m.f] = 0;
  if (m.fl & 1) { // ep
    const cs = us === W ? m.t + 16 : m.t - 16;
    u.cap = p.bd[cs]; u.capSq = cs; p.bd[cs] = 0;
  }
  p.bd[m.t] = m.pr ? us * 8 + m.pr : pc;
  if (m.fl & 2) { // castle: move rook
    if (m.t === 118) { p.bd[119] = 0; p.bd[117] = W * 8 + R; }
    else if (m.t === 114) { p.bd[112] = 0; p.bd[115] = W * 8 + R; }
    else if (m.t === 6) { p.bd[7] = 0; p.bd[5] = Bk * 8 + R; }
    else if (m.t === 2) { p.bd[0] = 0; p.bd[3] = Bk * 8 + R; }
  }
  if ((pc & 7) === K) {
    p.ks[us] = m.t;
    if (us === W) p.cast &= ~3; else p.cast &= ~12;
  }
  if (pc === W * 8 + R) { if (m.f === 119) p.cast &= ~1; if (m.f === 112) p.cast &= ~2; }
  if (pc === Bk * 8 + R) { if (m.f === 7) p.cast &= ~4; if (m.f === 0) p.cast &= ~8; }
  if (m.t === 119) p.cast &= ~1; if (m.t === 112) p.cast &= ~2;
  if (m.t === 7) p.cast &= ~4; if (m.t === 0) p.cast &= ~8;
  p.ep = m.fl & 4 ? (m.f + m.t) >> 1 : -1;
  p.half = (pc & 7) === P || u.cap ? 0 : p.half + 1;
  p.side = 1 - p.side;
  return u.hs;
}

function unmake(p: Pos, m: Mv, u: Undo, hs: number) {
  p.side = 1 - p.side;
  const us = p.side;
  const pc = m.pr ? us * 8 + m.pr : p.bd[m.t];
  p.bd[m.f] = pc;
  p.bd[m.t] = m.fl & 1 ? 0 : u.cap;
  if (m.fl & 1) p.bd[u.capSq] = u.cap;
  if (m.fl & 2) {
    if (m.t === 118) { p.bd[117] = 0; p.bd[119] = W * 8 + R; }
    else if (m.t === 114) { p.bd[115] = 0; p.bd[112] = W * 8 + R; }
    else if (m.t === 6) { p.bd[5] = 0; p.bd[7] = Bk * 8 + R; }
    else if (m.t === 2) { p.bd[3] = 0; p.bd[0] = Bk * 8 + R; }
  }
  if ((pc & 7) === K) {
    p.ks[us] = m.f;
    if (us === W) p.cast |= 3; else p.cast |= 12;
  }
  p.cast = u.cast; p.ep = u.ep; p.half = u.half;
}

function legalMoves(p: Pos): Mv[] {
  const out: Mv[] = [];
  const ms = genMoves(p, false);
  const u: Undo = { cap: 0, capSq: 0, cast: 0, ep: -1, half: 0, hs: 0 };
  for (const m of ms) {
    make(p, m, u);
    if (!attacked(p, p.ks[1 - p.side], p.side)) out.push(m);
    unmake(p, m, u, u.hs);
  }
  return out;
}

// ---------- eval ----------
// PSTs from white view, index 0=a8..63=h1; black mirrors via 119-sq mapping.
const PST_P = [
  0,0,0,0,0,0,0,0,
  50,50,50,50,50,50,50,50,
  10,10,20,30,30,20,10,10,
  5,5,10,25,25,10,5,5,
  0,0,0,20,20,0,0,0,
  5,-5,-10,0,0,-10,-5,5,
  5,10,10,-20,-20,10,10,5,
  0,0,0,0,0,0,0,0];
const PST_N = [
  -50,-40,-30,-30,-30,-30,-40,-50,
  -40,-20,0,0,0,0,-20,-40,
  -30,0,10,15,15,10,0,-30,
  -30,5,15,20,20,15,5,-30,
  -30,0,15,20,20,15,0,-30,
  -30,5,10,15,15,10,5,-30,
  -40,-20,0,5,5,0,-20,-40,
  -50,-40,-30,-30,-30,-30,-40,-50];
const PST_B = [
  -20,-10,-10,-10,-10,-10,-10,-20,
  -10,0,0,0,0,0,0,-10,
  -10,0,5,10,10,5,0,-10,
  -10,5,5,10,10,5,5,-10,
  -10,0,10,10,10,10,0,-10,
  -10,10,10,10,10,10,10,-10,
  -10,5,0,0,0,0,5,-10,
  -20,-10,-10,-10,-10,-10,-10,-20];
const PST_R = [
  0,0,0,0,0,0,0,0,
  5,10,10,10,10,10,10,5,
  -5,0,0,0,0,0,0,-5,
  -5,0,0,0,0,0,0,-5,
  -5,0,0,0,0,0,0,-5,
  -5,0,0,0,0,0,0,-5,
  -5,0,0,0,0,0,0,-5,
  0,0,0,5,5,0,0,0];
const PST_Q = [
  -20,-10,-10,-5,-5,-10,-10,-20,
  -10,0,0,0,0,0,0,-10,
  -10,0,5,5,5,5,0,-10,
  -5,0,5,5,5,5,0,-5,
  0,0,5,5,5,5,0,-5,
  -10,5,5,5,5,5,0,-10,
  -10,0,5,0,0,0,0,-10,
  -20,-10,-10,-5,-5,-10,-10,-20];
const PST_KM = [
  -30,-40,-40,-50,-50,-40,-40,-30,
  -30,-40,-40,-50,-50,-40,-40,-30,
  -30,-40,-40,-50,-50,-40,-40,-30,
  -30,-40,-40,-50,-50,-40,-40,-30,
  -20,-30,-30,-40,-40,-30,-30,-20,
  -10,-20,-20,-20,-20,-20,-20,-10,
  20,20,0,0,0,0,20,20,
  20,30,10,0,0,10,30,20];
const PST_KE = [
  -50,-40,-30,-20,-20,-30,-40,-50,
  -30,-20,-10,0,0,-10,-20,-30,
  -30,-10,20,30,30,20,-10,-30,
  -30,-10,30,40,40,30,-10,-30,
  -30,-10,30,40,40,30,-10,-30,
  -30,-10,20,30,30,20,-10,-30,
  -30,-30,0,0,0,0,-30,-30,
  -50,-30,-30,-30,-30,-30,-30,-50];
const PSTS = [null, PST_P, PST_N, PST_B, PST_R, PST_Q, PST_KM];
const VAL = [0, 100, 320, 330, 500, 900, 0];
const PRCH: Record<number, string | undefined> = { 2: "n", 3: "b", 4: "r", 5: "q" };

function pst(t: number, sq: number, us: number, end: boolean): number {
  const row = us === W ? sq >> 4 : 7 - (sq >> 4);
  const i = row * 8 + (sq & 15);
  const tab = t === K ? (end ? PST_KE : PST_KM) : PSTS[t]!;
  return tab[i];
}

function evaluate(p: Pos): number {
  let phase = 0;
  let wb = 0, bb = 0;
  const wPawnSq: number[] = [], bPawnSq: number[] = [];
  let score = 0;
  for (let sq = 0; sq < 128; sq++) {
    if (sq & 0x88) { sq += 7; continue; }
    const t = p.bd[sq] & 7;
    if (t === N || t === B) phase += 1;
    else if (t === R) phase += 2;
    else if (t === Q) phase += 4;
  }
  for (let sq = 0; sq < 128; sq++) {
    if (sq & 0x88) { sq += 7; continue; }
    const pc = p.bd[sq];
    if (!pc) continue;
    const us = pc >> 3, t = pc & 7;
    const m = pst(t, sq, us, false);
    const e = pst(t, sq, us, true);
    const val = VAL[t] + (m * phase + e * (24 - phase)) / 24;
    score += us === W ? val : -val;
    if (t === P) (us === W ? wPawnSq : bPawnSq).push(sq & 15);
    if (t === B) (us === W ? wb++ : bb++);
  }
  if (wb >= 2) score += 30;
  if (bb >= 2) score -= 30;
  // pawn structure
  for (const f of wPawnSq) {
    let dup = 0, iso = true;
    for (const g of wPawnSq) { if (g !== f && Math.abs(g - f) <= 1) dup++; if (Math.abs(g - f) <= 1) iso = false; }
    if (dup) score -= 10 * dup;
    if (iso) score -= 12;
  }
  for (const f of bPawnSq) {
    let dup = 0, iso = true;
    for (const g of bPawnSq) { if (g !== f && Math.abs(g - f) <= 1) dup++; if (Math.abs(g - f) <= 1) iso = false; }
    if (dup) score += 10 * dup;
    if (iso) score += 12;
  }
  if (p.half >= 100) score = 0;
  return p.side === W ? score : -score;
}

// ---------- search ----------
const MATE = 100000;
const ttSize = 1 << 20;
const ttKey = new Int32Array(ttSize);
const ttVal = new Int32Array(ttSize);
const ttDep = new Int8Array(ttSize);
const ttFlag = new Int8Array(ttSize); // 0 exact, 1 lower, 2 upper
const ttMv = new Int32Array(ttSize);
let ttUsed = 0;

const killers: number[][] = [];
const hist = new Int32Array(128 * 128);

function ttStore(hs: number, d: number, sc: number, fl: number, mv: number) {
  const i = hs & (ttSize - 1);
  if (ttKey[i] !== hs || ttDep[i] <= d || fl === 0) {
    ttKey[i] = hs; ttVal[i] = sc; ttDep[i] = d; ttFlag[i] = fl; ttMv[i] = mv;
    if (!ttUsed) ttUsed++;
  }
}
function ttProbe(hs: number): number { return ttKey[hs & (ttSize - 1)] === hs ? hs : -1; }

let deadline = 0;
let stop = false;
let nodes = 0;

function orderScore(p: Pos, m: Mv, hs: number, ply: number): number {
  if (ttProbe(hs) >= 0 && ttMv[hs & (ttSize - 1)] === (m.f * 128 + m.t)) return 1e9;
  const cap = p.bd[m.t] || (m.fl & 1);
  if (cap) {
    const vt = VAL[(p.bd[m.t] & 7) || P];
    return 1e6 + vt * 10 - VAL[p.bd[m.f] & 7];
  }
  const k = killers[ply];
  if (k && k[0] === m.f * 128 + m.t) return 9e5;
  if (k && k[1] === m.f * 128 + m.t) return 8e5;
  return hist[m.f * 128 + m.t];
}

function qsearch(p: Pos, alpha: number, beta: number): number {
  nodes++;
  if ((nodes & 1023) === 0 && performance.now() > deadline) stop = true;
  if (stop) return alpha;
  let stand = evaluate(p);
  if (stand >= beta) return beta;
  if (stand > alpha) alpha = stand;
  const ms = genMoves(p, true).sort((a, b) =>
    (VAL[(p.bd[b.t] & 7) || P] * 10 - VAL[p.bd[b.f] & 7]) - (VAL[(p.bd[a.t] & 7) || P] * 10 - VAL[p.bd[a.f] & 7]));
  const u: Undo = { cap: 0, capSq: 0, cast: 0, ep: -1, half: 0, hs: 0 };
  for (const m of ms) {
    const vt = p.bd[m.t] ? VAL[p.bd[m.t] & 7] : 100;
    if (stand + vt + 150 < alpha) continue; // delta prune
    const hs = make(p, m, u);
    const sc = -qsearch(p, -beta, -alpha);
    unmake(p, m, u, hs);
    if (stop) return alpha;
    if (sc >= beta) return beta;
    if (sc > alpha) alpha = sc;
  }
  return alpha;
}

function negamax(p: Pos, depth: number, alpha: number, beta: number, ply: number): number {
  nodes++;
  if ((nodes & 1023) === 0 && performance.now() > deadline) stop = true;
  if (stop) return 0;
  const hs = hashOf(p);
  const tti = process.env.NOTT ? -1 : hs & (ttSize - 1);
  let ttmv = 0;
  if (!process.env.NOTT && ttKey[tti] === hs) {
    ttmv = ttMv[tti];
    if (ttDep[tti] >= depth) {
      const v = ttVal[tti];
      if (ttFlag[tti] === 0) return v;
      if (ttFlag[tti] === 1 && v >= beta) return v;
      if (ttFlag[tti] === 2 && v <= alpha) return v;
    }
  }
  if (depth <= 0) return process.env.NOQS ? evaluate(p) : qsearch(p, alpha, beta);
  if (p.half >= 100) return 0;

  const inCheck = attacked(p, p.ks[p.side], 1 - p.side);
  if (inCheck) depth++;
  const alpha0 = alpha;

  const ms = genMoves(p, false);
  // order: tt move first, then captures, killers, history
  ms.sort((a, b) => orderScore(p, b, hs, ply) - orderScore(p, a, hs, ply));

  const u: Undo = { cap: 0, capSq: 0, cast: 0, ep: -1, half: 0, hs: 0 };
  let best = -MATE * 2, bestMv = 0, legal = 0;
  for (const m of ms) {
    const h2 = make(p, m, u);
    if (attacked(p, p.ks[1 - p.side], p.side)) { unmake(p, m, u, h2); continue; }
    legal++;
    let sc;
    if (legal === 1) {
      sc = -negamax(p, depth - 1, -beta, -alpha, ply + 1);
    } else {
      // LMP: skip quiet moves late when deep
      const quiet = !p.bd[m.t] && !(m.fl & 1);
      if (quiet && depth <= 3 && legal > 3 + depth * depth) { unmake(p, m, u, h2); continue; }
      else sc = -negamax(p, depth - 1, -alpha - 1, -alpha, ply + 1);
      if (sc > alpha && sc < beta) sc = -negamax(p, depth - 1, -beta, -alpha, ply + 1);
    }
    unmake(p, m, u, h2);
    if (stop) return 0;
    if (sc > best) { best = sc; bestMv = m.f * 128 + m.t; }
    if (sc > alpha) alpha = sc;
    if (alpha >= beta) {
      if (!p.bd[m.t] && !(m.fl & 1)) {
        if (!killers[ply]) killers[ply] = [0, 0];
        if (killers[ply][0] !== bestMv) { killers[ply][1] = killers[ply][0]; killers[ply][0] = bestMv; }
        hist[m.f * 128 + m.t] += depth * depth;
      }
      break;
    }
  }
  if (!legal) return inCheck ? -MATE + ply : 0;
  const fl = best >= beta ? 1 : best > alpha0 ? 0 : 2;
  ttStore(hs, depth, best, fl, bestMv);
  return best;
}

// ---------- root ----------
function chooseMove(fen: string): { from: string; to: string; promotion?: string } {
  const p = parseFen(fen);
  const rootMs = legalMoves(p);
  if (!rootMs.length) return { from: "a1", to: "a1" };
  if (rootMs.length === 1) { const m = rootMs[0]; return { from: sqName(m.f), to: sqName(m.t), promotion: PRCH[m.pr] }; }

  const start = performance.now();
  deadline = start + BUDGET_MS;
  stop = false; nodes = 0;
  let bestMv = rootMs[0];
  let bestSc = -MATE * 2;
  let depthLast = 0;
  const u: Undo = { cap: 0, capSq: 0, cast: 0, ep: -1, half: 0, hs: 0 };
  for (let depth = 1; depth <= 60; depth++) {
    let alpha = -MATE * 2, localBest = bestMv, localSc = -MATE * 2;
    // order root moves: previous best first
    rootMs.sort((a, b) => {
      const ka = a.f * 128 + a.t === bestMv.f * 128 + bestMv.t ? 1 : 0;
      const kb = b.f * 128 + b.t === bestMv.f * 128 + bestMv.t ? 1 : 0;
      return kb - ka;
    });
    for (const m of rootMs) {
      const h2 = make(p, m, u);
      const sc = -negamax(p, depth - 1, -MATE * 2, -alpha, 1);
      unmake(p, m, u, h2);
      if (stop) break;
      if (sc > localSc) { localSc = sc; localBest = m; }
      if (sc > alpha) alpha = sc;
    }
    if (!stop) { bestMv = localBest; bestSc = localSc; depthLast = depth; }
    if (stop || Math.abs(bestSc) > MATE - 100) break;
    if (performance.now() - start > BUDGET_MS * 0.5 && depth >= 4) break;
  }
  if (process.env.DEP) console.error("depth", depthLast, "mv", sqName(bestMv.f) + sqName(bestMv.t), "sc", bestSc, "ms", (performance.now() - start).toFixed(0));
  const m = bestMv;
  return { from: sqName(m.f), to: sqName(m.t), promotion: PRCH[m.pr] };
}

// ---------- protocol ----------
if (process.argv.includes("--perft")) {
  const a = process.argv; const p = parseFen(a[a.indexOf("--perft") + 1]); const d = parseInt(a[a.indexOf("--perft") + 2], 10);
  function go(pos: Pos, depth: number): number {
    if (depth === 0) return 1;
    let n = 0; const u: Undo = { cap: 0, capSq: 0, cast: 0, ep: -1, half: 0, hs: 0 };
    for (const m of genMoves(pos, false)) {
      const h = make(pos, m, u);
      if (!attacked(pos, pos.ks[1 - pos.side], pos.side)) n += go(pos, depth - 1);
      unmake(pos, m, u, h);
    }
    return n;
  }
  console.log(go(p, d));
} else if (process.argv.includes("--bd")) {
  const p = parseFen(process.argv[process.argv.indexOf("--bd") + 1]);
  for (let r = 0; r < 8; r++) { let line = ""; for (let f = 0; f < 8; f++) line += p.bd[r*16+f] || "."; console.log(r, line); }
} else if (process.argv.includes("--evdbg")) {
  const p = parseFen(process.argv[process.argv.indexOf("--evdbg") + 1]);
  let phase = 0;
  for (let sq = 0; sq < 128; sq++) { if (sq & 0x88) { sq += 7; continue; } const t = p.bd[sq] & 7; if (t === N || t === B) phase += 1; else if (t === R) phase += 2; else if (t === Q) phase += 4; }
  console.log("phase", phase);
  for (let sq = 0; sq < 128; sq++) { if (sq & 0x88) { sq += 7; continue; } const pc = p.bd[sq]; if (!pc) continue; const us = pc >> 3, t = pc & 7; const m = pst(t, sq, us, false), e = pst(t, sq, us, true); const val = VAL[t] + (m * phase + e * (24 - phase)) / 24; console.log(sqName(sq), pc, (us === W ? val : -val).toFixed(1)); }
  let acc = 0; for (let sq2 = 0; sq2 < 128; sq2++) { if (sq2 & 0x88) { sq2 += 7; continue; } const pc2 = p.bd[sq2]; if (!pc2) continue; const us2 = pc2 >> 3, t2 = pc2 & 7; const m2 = pst(t2, sq2, us2, false), e2 = pst(t2, sq2, us2, true); acc += us2 === W ? VAL[t2] + (m2 * phase + e2 * (24 - phase)) / 24 : -(VAL[t2] + (m2 * phase + e2 * (24 - phase)) / 24); } console.log("acc", acc, "total", evaluate(p));
} else if (process.argv.includes("--pv")) {
  const a = process.argv; const p = parseFen(a[a.indexOf("--pv") + 1]); const d = parseInt(a[a.indexOf("--pv") + 2], 10);
  deadline = performance.now() + 8000;
  const u: Undo = { cap: 0, capSq: 0, cast: 0, ep: -1, half: 0, hs: 0 };
  let best = null, bs = -MATE * 2;
  for (const m of legalMoves(p)) { const h = make(p, m, u); const sc = -negamax(p, d - 1, -MATE * 2, MATE * 2, 1); unmake(p, m, u, h); if (sc > bs) { bs = sc; best = m; } }
  const line = [sqName(best.f) + sqName(best.t) + (PRCH[best.pr] || "")];
  const h = make(p, best, u);
  for (let i = 1; i < d; i++) { const tti = hashOf(p) & (ttSize - 1); if (ttKey[tti] !== hashOf(p)) break; const mv = ttMv[tti]; const f = mv >> 7, t = mv & 127; line.push(sqName(f) + sqName(t)); const mm = { f, t, pr: 0, fl: 0 }; make(p, mm, u); }
  console.log(bs, line.join(" "));
} else if (process.argv.includes("--eval")) {
  console.log(evaluate(parseFen(process.argv[process.argv.indexOf("--eval") + 1])));
} else if (process.argv.includes("--root")) {
  const p = parseFen(process.argv[process.argv.indexOf("--root") + 1]);
  const u: Undo = { cap: 0, capSq: 0, cast: 0, ep: -1, half: 0, hs: 0 };
  deadline = performance.now() + 5000;
  for (const m of legalMoves(p)) {
    const h = make(p, m, u);
    const sc = -negamax(p, parseInt(process.argv[process.argv.indexOf("--root") + 2] || "3", 10), -MATE * 2, MATE * 2, 1);
    unmake(p, m, u, h);
    console.log(sqName(m.f) + sqName(m.t), sc);
  }
} else if (process.argv.includes("--lm")) {
  console.log(JSON.stringify(legalMoves(parseFen(process.argv[process.argv.indexOf("--lm")+1])).map(m=>sqName(m.f)+sqName(m.t))));
} else if (process.argv.includes("--perft1")) {
  const a = process.argv; const p0 = parseFen(a[a.indexOf("--perft1") + 1]);
  const u: Undo = { cap: 0, capSq: 0, cast: 0, ep: -1, half: 0, hs: 0 };
  for (const m of genMoves(p0, false)) {
    const h = make(p0, m, u);
    if (attacked(p0, p0.ks[1 - p0.side], p0.side)) { unmake(p0, m, u, h); continue; }
    function go(pos: Pos, depth: number): number {
      if (depth === 0) return 1;
      let n = 0; const u2: Undo = { cap: 0, capSq: 0, cast: 0, ep: -1, half: 0, hs: 0 };
      for (const mm of genMoves(pos, false)) {
        const hh = make(pos, mm, u2);
        if (!attacked(pos, pos.ks[1 - pos.side], pos.side)) n += go(pos, depth - 1);
        unmake(pos, mm, u2, hh);
      }
      return n;
    }
    console.log(sqName(m.f) + sqName(m.t), go(p0, parseInt(a[a.indexOf("--perft1") + 2] || "1", 10)));
    unmake(p0, m, u, h);
  }
} else if (process.argv.includes("--dbg")) {
  const p = parseFen(process.argv[process.argv.indexOf("--dbg")+1]);
  const ms=genMoves(p,false); console.log(JSON.stringify(ms.length));
} else if (process.argv.includes("--dump")) {
  // read FENs from stdin, print legal moves as from-to-promo JSON lines
  let b = "";
  process.stdin.on("data", (d: Buffer) => {
    b += d.toString();
    let i: number;
    while ((i = b.indexOf("\n")) >= 0) {
      const fen = b.slice(0, i).trim(); b = b.slice(i + 1);
      if (!fen) continue;
      const ms = legalMoves(parseFen(fen));
      process.stdout.write(JSON.stringify(ms.map(m => sqName(m.f) + sqName(m.t) + (PRCH[m.pr] || ""))) + "\n");
    }
  });
} else {
let buf = "";
process.stdin.on("data", (d: Buffer) => {
  buf += d.toString();
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let req: any;
    try { req = JSON.parse(line); } catch { continue; }
    if (req.type !== "choose") continue;
    let res;
    try { res = chooseMove(req.fen); }
    catch { res = { from: "a1", to: "a1" }; }
    process.stdout.write(JSON.stringify({ type: "move", ...res }) + "\n");
  }
});
process.stdin.resume();
}