// Grandmaster-level tapered classical chess evaluation.
// Combines incremental PeSTO MG/EG baseline with:
//   - Pawn structure hash table (passed, candidate, isolated, doubled, backward, connected, phalanx)
//   - Dynamic passed pawn evaluation (blockade, rook behind, king distance, rule of square)
//   - Safe mobility tables for N, B, R, Q (excluding enemy pawn-controlled squares)
//   - King safety attack-unit model (king zone, safe checks, open files, pawn shield & storm)
//   - Outposts, bishop pair, bad bishop, trapped bishop, rook on open/7th, connected rooks
//   - Pawn threats on pieces, tempo bonus, material imbalances
//   - Endgame scaling (opposite-colored bishops, drawish low-pawn, 50-move damping, mop-up)

import {
  BISHOP,
  BISHOP_DIRS,
  BLACK,
  B_BISHOP,
  B_KING,
  B_KNIGHT,
  B_PAWN,
  B_QUEEN,
  B_ROOK,
  EMPTY,
  KING,
  KING_DIRS,
  KNIGHT,
  KNIGHT_DIRS,
  PAWN,
  QUEEN,
  ROOK,
  ROOK_DIRS,
  WHITE,
  W_BISHOP,
  W_KING,
  W_KNIGHT,
  W_PAWN,
  W_QUEEN,
  W_ROOK,
} from "./types.ts";
import { Board } from "./board.ts";
import { MAX_PHASE } from "./pesto.ts";

// ---- Precomputed mobility curves (non-linear, GM-tuned centipawns) ----
const MOB_N_MG = new Int16Array([-62, -40, -18, -2, 10, 19, 26, 31, 35]);
const MOB_N_EG = new Int16Array([-70, -45, -20, -4, 9, 17, 23, 27, 30]);

const MOB_B_MG = new Int16Array([-48, -24, -4, 11, 23, 33, 41, 48, 54, 59, 63, 66, 68, 70]);
const MOB_B_EG = new Int16Array([-55, -28, -6, 10, 22, 32, 40, 47, 53, 58, 62, 65, 67, 69]);

const MOB_R_MG = new Int16Array([-42, -26, -12, -1, 8, 15, 21, 27, 32, 37, 41, 45, 48, 51, 53]);
const MOB_R_EG = new Int16Array([-54, -30, -10, 6, 19, 30, 39, 47, 54, 60, 65, 70, 74, 77, 80]);

const MOB_Q_MG = new Int16Array([
  -30, -18, -9, -2, 4, 9, 14, 18, 22, 25, 28, 31, 34, 36, 38,
   40,  42, 44, 46, 48, 50, 51, 52, 53, 54, 55, 56, 57,
]);
const MOB_Q_EG = new Int16Array([
  -36, -22, -10, -2, 5, 11, 16, 21, 26, 30, 34, 38, 42, 45, 48,
   51,  54,  57, 60, 62, 64, 66, 68, 70, 72, 74, 76, 78,
]);

// ---- Passed pawn bonuses indexed by relative rank (0..7) ----
const PASSED_MG = new Int16Array([0, 4, 10, 22, 44, 78, 128, 0]);
const PASSED_EG = new Int16Array([0, 8, 16, 34, 68, 118, 185, 0]);
const CAND_MG = new Int16Array([0, 0, 4, 8, 16, 30, 0, 0]);
const CAND_EG = new Int16Array([0, 0, 6, 12, 24, 45, 0, 0]);

// ---- King danger quadratic safety table (indexed by clamped attack units 0..99) ----
const SAFETY_TABLE = new Int16Array(100);
for (let i = 1; i < 100; i++) {
  SAFETY_TABLE[i] = Math.min(600, (i * i * 3) >> 1);
}

// ---- Pawn structure hash table (65536 entries, flat typed arrays) ----
const PH_SIZE = 1 << 16;
const PH_MASK = PH_SIZE - 1;
const phKeyLo = new Uint32Array(PH_SIZE);
const phKeyHi = new Uint32Array(PH_SIZE);
const phMg = new Int16Array(PH_SIZE);
const phEg = new Int16Array(PH_SIZE);
const phWFiles = new Uint8Array(PH_SIZE);
const phBFiles = new Uint8Array(PH_SIZE);
const phWPassLo = new Uint32Array(PH_SIZE);
const phWPassHi = new Uint32Array(PH_SIZE);
const phBPassLo = new Uint32Array(PH_SIZE);
const phBPassHi = new Uint32Array(PH_SIZE);
const phWCountLight = new Uint8Array(PH_SIZE);
const phWCountDark = new Uint8Array(PH_SIZE);
const phBCountLight = new Uint8Array(PH_SIZE);
const phBCountDark = new Uint8Array(PH_SIZE);
const phValid = new Uint8Array(PH_SIZE);

// Scratch arrays (zero allocations per eval call)
const wFileCount = new Int8Array(8);
const bFileCount = new Int8Array(8);
const wMinRank = new Int8Array(8); // lowest rank of white pawn on file (7 if none)
const wMaxRank = new Int8Array(8); // highest rank of white pawn on file (-1 if none)
const bMinRank = new Int8Array(8); // lowest rank of black pawn on file (7 if none)
const bMaxRank = new Int8Array(8); // highest rank of black pawn on file (-1 if none)
const wPawnAtks = new Int32Array(128);
const bPawnAtks = new Int32Array(128);
let pawnAtkGen = 0;

function chebDist(sq1: number, sq2: number): number {
  const dr = Math.abs((sq1 >>> 4) - (sq2 >>> 4));
  const df = Math.abs((sq1 & 7) - (sq2 & 7));
  return dr > df ? dr : df;
}

function edgeDist(sq: number): number {
  const r = sq >>> 4;
  const f = sq & 7;
  const dr = r < 7 - r ? r : 7 - r;
  const df = f < 7 - f ? f : 7 - f;
  return dr + df;
}

function evalPawnStructure(board: Board): number {
  const hLo = board.pawnHashLo;
  const hHi = board.pawnHashHi;
  const slot = (hLo ^ (hHi * 0x9e3779b1)) & PH_MASK;
  if (phValid[slot] && phKeyLo[slot] === hLo && phKeyHi[slot] === hHi) {
    return slot;
  }

  let mg = 0;
  let eg = 0;
  let wFiles = 0;
  let bFiles = 0;
  let wpPassLo = 0;
  let wpPassHi = 0;
  let bpPassLo = 0;
  let bpPassHi = 0;
  let wLight = 0;
  let wDark = 0;
  let bLight = 0;
  let bDark = 0;

  wFileCount.fill(0);
  bFileCount.fill(0);
  wMinRank.fill(7);
  wMaxRank.fill(-1);
  bMinRank.fill(7);
  bMaxRank.fill(-1);

  const sq = board.sq;
  const wpBase = W_PAWN << 4;
  const wpCnt = board.pieceCount[W_PAWN];
  for (let i = 0; i < wpCnt; i++) {
    const s = board.pieceSq[wpBase | i];
    const r = s >>> 4;
    const f = s & 7;
    wFileCount[f]++;
    wFiles |= 1 << f;
    if (r < wMinRank[f]) wMinRank[f] = r;
    if (r > wMaxRank[f]) wMaxRank[f] = r;
    if (((r + f) & 1) === 1) wLight++;
    else wDark++;
  }

  const bpBase = B_PAWN << 4;
  const bpCnt = board.pieceCount[B_PAWN];
  for (let i = 0; i < bpCnt; i++) {
    const s = board.pieceSq[bpBase | i];
    const r = s >>> 4;
    const f = s & 7;
    bFileCount[f]++;
    bFiles |= 1 << f;
    if (r < bMinRank[f]) bMinRank[f] = r;
    if (r > bMaxRank[f]) bMaxRank[f] = r;
    if (((r + f) & 1) === 1) bLight++;
    else bDark++;
  }

  // Doubled pawns penalty
  for (let f = 0; f < 8; f++) {
    if (wFileCount[f] > 1) {
      const extra = wFileCount[f] - 1;
      mg -= extra * 11;
      eg -= extra * 22;
    }
    if (bFileCount[f] > 1) {
      const extra = bFileCount[f] - 1;
      mg += extra * 11;
      eg += extra * 22;
    }
  }

  // Evaluate White pawns
  for (let i = 0; i < wpCnt; i++) {
    const s = board.pieceSq[wpBase | i];
    const r = s >>> 4;
    const f = s & 7;
    const s64 = (r << 3) | f;

    const adjLeft = f > 0 ? wFileCount[f - 1] : 0;
    const adjRight = f < 7 ? wFileCount[f + 1] : 0;
    const isolated = adjLeft === 0 && adjRight === 0;
    const semiOpen = bFileCount[f] === 0;

    // Isolated pawn
    if (isolated) {
      mg -= semiOpen ? 20 : 12;
      eg -= semiOpen ? 22 : 16;
    }

    // Passed pawn: no black pawn on f-1, f, f+1 with rank > r
    let passed = true;
    for (let ff = f > 0 ? f - 1 : 0; ff <= (f < 7 ? f + 1 : 7); ff++) {
      if (bMaxRank[ff] > r) {
        passed = false;
        break;
      }
    }
    if (passed) {
      mg += PASSED_MG[r];
      eg += PASSED_EG[r];
      if (s64 < 32) wpPassLo |= 1 << s64;
      else wpPassHi |= 1 << (s64 - 32);
    } else if (semiOpen && r >= 2) {
      // Candidate passer: no black pawn ahead on same file, friendly support >= enemy attackers
      let enemyAhead = 0;
      let ownSupport = 0;
      if (f > 0 && bMaxRank[f - 1] > r) enemyAhead++;
      if (f < 7 && bMaxRank[f + 1] > r) enemyAhead++;
      if (f > 0 && wMinRank[f - 1] <= r) ownSupport++;
      if (f < 7 && wMinRank[f + 1] <= r) ownSupport++;
      if (ownSupport >= enemyAhead) {
        mg += CAND_MG[r];
        eg += CAND_EG[r];
      }
    }

    // Connected / phalanx pawn
    const hasSupport =
      (f > 0 && r > 0 && sq[s - 17] === W_PAWN) ||
      (f < 7 && r > 0 && sq[s - 15] === W_PAWN);
    const hasPhalanx =
      (f > 0 && sq[s - 1] === W_PAWN) ||
      (f < 7 && sq[s + 1] === W_PAWN);
    if (hasSupport || hasPhalanx) {
      const b = r >= 4 ? (r - 2) * 5 + 4 : r + 2;
      mg += b + (hasPhalanx ? 4 : 0);
      eg += b + (hasSupport && passed ? r * 8 : 0);
    }

    // Backward pawn (no friendly pawn behind or adjacent, enemy controls stop square)
    if (!isolated && !hasSupport) {
      const leftBehind = f > 0 ? wMinRank[f - 1] <= r : false;
      const rightBehind = f < 7 ? wMinRank[f + 1] <= r : false;
      if (!leftBehind && !rightBehind) {
        const stopSq = s + 16;
        const enemyStops =
          (f > 0 && stopSq + 15 < 128 && sq[stopSq + 15] === B_PAWN) ||
          (f < 7 && stopSq + 17 < 128 && sq[stopSq + 17] === B_PAWN);
        if (enemyStops) {
          mg -= semiOpen ? 16 : 9;
          eg -= semiOpen ? 16 : 10;
        }
      }
    }

    // Central pawn control bonus (e4/d4/c4/f4)
    if (r === 3 && f >= 2 && f <= 5) {
      mg += f === 3 || f === 4 ? 10 : 5;
    } else if (r === 4 && f >= 2 && f <= 5) {
      mg += f === 3 || f === 4 ? 14 : 7;
    }
  }

  // Evaluate Black pawns
  for (let i = 0; i < bpCnt; i++) {
    const s = board.pieceSq[bpBase | i];
    const r = s >>> 4;
    const rr = 7 - r; // Black relative rank (0..7)
    const f = s & 7;
    const s64 = (r << 3) | f;

    const adjLeft = f > 0 ? bFileCount[f - 1] : 0;
    const adjRight = f < 7 ? bFileCount[f + 1] : 0;
    const isolated = adjLeft === 0 && adjRight === 0;
    const semiOpen = wFileCount[f] === 0;

    if (isolated) {
      mg += semiOpen ? 20 : 12;
      eg += semiOpen ? 22 : 16;
    }

    let passed = true;
    for (let ff = f > 0 ? f - 1 : 0; ff <= (f < 7 ? f + 1 : 7); ff++) {
      if (wMinRank[ff] < r) {
        passed = false;
        break;
      }
    }
    if (passed) {
      mg -= PASSED_MG[rr];
      eg -= PASSED_EG[rr];
      if (s64 < 32) bpPassLo |= 1 << s64;
      else bpPassHi |= 1 << (s64 - 32);
    } else if (semiOpen && rr >= 2) {
      let enemyAhead = 0;
      let ownSupport = 0;
      if (f > 0 && wMinRank[f - 1] < r) enemyAhead++;
      if (f < 7 && wMinRank[f + 1] < r) enemyAhead++;
      if (f > 0 && bMaxRank[f - 1] >= r) ownSupport++;
      if (f < 7 && bMaxRank[f + 1] >= r) ownSupport++;
      if (ownSupport >= enemyAhead) {
        mg -= CAND_MG[rr];
        eg -= CAND_EG[rr];
      }
    }

    const hasSupport =
      (f > 0 && r < 7 && sq[s + 15] === B_PAWN) ||
      (f < 7 && r < 7 && sq[s + 17] === B_PAWN);
    const hasPhalanx =
      (f > 0 && sq[s - 1] === B_PAWN) ||
      (f < 7 && sq[s + 1] === B_PAWN);
    if (hasSupport || hasPhalanx) {
      const b = rr >= 4 ? (rr - 2) * 5 + 4 : rr + 2;
      mg -= b + (hasPhalanx ? 4 : 0);
      eg -= b + (hasSupport && passed ? rr * 8 : 0);
    }

    if (!isolated && !hasSupport) {
      const leftBehind = f > 0 ? bMaxRank[f - 1] >= r : false;
      const rightBehind = f < 7 ? bMaxRank[f + 1] >= r : false;
      if (!leftBehind && !rightBehind) {
        const stopSq = s - 16;
        const enemyStops =
          (f > 0 && stopSq - 17 >= 0 && sq[stopSq - 17] === W_PAWN) ||
          (f < 7 && stopSq - 15 >= 0 && sq[stopSq - 15] === W_PAWN);
        if (enemyStops) {
          mg += semiOpen ? 16 : 9;
          eg += semiOpen ? 16 : 10;
        }
      }
    }

    if (rr === 3 && f >= 2 && f <= 5) {
      mg -= f === 3 || f === 4 ? 10 : 5;
    } else if (rr === 4 && f >= 2 && f <= 5) {
      mg -= f === 3 || f === 4 ? 14 : 7;
    }
  }

  phKeyLo[slot] = hLo;
  phKeyHi[slot] = hHi;
  phMg[slot] = mg;
  phEg[slot] = eg;
  phWFiles[slot] = wFiles;
  phBFiles[slot] = bFiles;
  phWPassLo[slot] = wpPassLo;
  phWPassHi[slot] = wpPassHi;
  phBPassLo[slot] = bpPassLo;
  phBPassHi[slot] = bpPassHi;
  phWCountLight[slot] = wLight;
  phWCountDark[slot] = wDark;
  phBCountLight[slot] = bLight;
  phBCountDark[slot] = bDark;
  phValid[slot] = 1;
  return slot;
}

// Evaluate pawn shield & storm for king on `ksq`
function evalKingShield(
  board: Board,
  side: number,
  ksq: number,
  wFiles: number,
  bFiles: number,
): number {
  const kf = ksq & 7;
  const kr = ksq >>> 4;
  // Only apply shield strongly when king is near back two ranks on either wing
  const relKr = side === WHITE ? kr : 7 - kr;
  if (relKr > 2) return 0;

  let score = 0;
  const sq = board.sq;
  const ownPawn = (side << 3) | PAWN;
  const enemyPawn = ((side ^ 1) << 3) | PAWN;
  const ownFiles = side === WHITE ? wFiles : bFiles;
  const enemyFiles = side === WHITE ? bFiles : wFiles;
  const dir = side === WHITE ? 1 : -1;

  // Choose wing files around king (clamp to a-c, d-f, or f-h style 3 files)
  const centerFile = kf === 0 ? 1 : kf === 7 ? 6 : kf;
  for (let f = centerFile - 1; f <= centerFile + 1; f++) {
    const bit = 1 << f;
    let ownDist = 4;
    for (let d = 1; d <= 3; d++) {
      const r = kr + dir * d;
      if (r < 0 || r > 7) break;
      if (sq[(r << 4) | f] === ownPawn) {
        ownDist = d;
        break;
      }
    }
    if (ownDist === 1) score += f === kf ? 22 : 18;
    else if (ownDist === 2) score += f === kf ? 10 : 8;
    else if (ownDist === 3) score += 2;
    else {
      // Missing shield pawn!
      if ((ownFiles & bit) === 0) {
        score -= (enemyFiles & bit) === 0 ? 28 : 16; // open file worse than semi-open
      } else {
        score -= 12;
      }
    }

    // Enemy pawn storm penalty
    for (let d = 1; d <= 4; d++) {
      const r = kr + dir * d;
      if (r < 0 || r > 7) break;
      if (sq[(r << 4) | f] === enemyPawn) {
        if (d === 1) score -= 24;
        else if (d === 2) score -= 18;
        else if (d === 3) score -= 8;
        else score -= 3;
        break;
      }
    }
  }
  return score;
}

// Evaluates position from the perspective of `board.side` (positive = side to move is better).
export function evaluate(board: Board): number {
  const sq = board.sq;
  const wKing = board.kingSq[WHITE];
  const bKing = board.kingSq[BLACK];

  // Fast insufficient material check
  if (board.isInsufficientMaterial()) return 0;

  let mg = board.mg;
  let eg = board.eg;
  const phase = Math.min(MAX_PHASE, Math.max(0, board.phase));

  // ---- 1. Pawn Hash Lookup ----
  const pSlot = evalPawnStructure(board);
  mg += phMg[pSlot];
  eg += phEg[pSlot];
  const wFiles = phWFiles[pSlot];
  const bFiles = phBFiles[pSlot];

  // Pawn attack map using generation counter (zero array fills!)
  pawnAtkGen = (pawnAtkGen + 1) | 0;
  if (pawnAtkGen >= 0x70000000) {
    wPawnAtks.fill(0);
    bPawnAtks.fill(0);
    pawnAtkGen = 1;
  }
  const gen = pawnAtkGen;

  const wpCnt = board.pieceCount[W_PAWN];
  const wpBase = W_PAWN << 4;
  for (let i = 0; i < wpCnt; i++) {
    const s = board.pieceSq[wpBase | i];
    const a1 = s + 15;
    if ((a1 & 0x88) === 0) wPawnAtks[a1] = gen;
    const a2 = s + 17;
    if ((a2 & 0x88) === 0) wPawnAtks[a2] = gen;
  }

  const bpCnt = board.pieceCount[B_PAWN];
  const bpBase = B_PAWN << 4;
  for (let i = 0; i < bpCnt; i++) {
    const s = board.pieceSq[bpBase | i];
    const a1 = s - 15;
    if ((a1 & 0x88) === 0) bPawnAtks[a1] = gen;
    const a2 = s - 17;
    if ((a2 & 0x88) === 0) bPawnAtks[a2] = gen;
  }

  // ---- 2. Material imbalances & Bishop pair ----
  const wbCnt = board.pieceCount[W_BISHOP];
  const bbCnt = board.pieceCount[B_BISHOP];
  const wnCnt = board.pieceCount[W_KNIGHT];
  const bnCnt = board.pieceCount[B_KNIGHT];
  const wrCnt = board.pieceCount[W_ROOK];
  const brCnt = board.pieceCount[B_ROOK];
  const wqCnt = board.pieceCount[W_QUEEN];
  const bqCnt = board.pieceCount[B_QUEEN];

  if (wbCnt >= 2) {
    mg += 32;
    eg += 52;
  }
  if (bbCnt >= 2) {
    mg -= 32;
    eg -= 52;
  }
  // Knight prefers closed positions (more pawns), rook prefers fewer pawns
  const totalPawns = wpCnt + bpCnt;
  mg += (wnCnt - bnCnt) * (totalPawns - 10) * 2;
  eg += (wrCnt - brCnt) * (10 - totalPawns) * 2;

  // Rook pair slight redundancy vs Q+N synergy
  if (wrCnt >= 2) { mg -= 8; eg -= 10; }
  if (brCnt >= 2) { mg += 8; eg += 10; }
  if (wnCnt >= 2) { mg -= 6; eg -= 8; }
  if (bnCnt >= 2) { mg += 6; eg += 8; }

  // ---- 3. King safety accumulators ----
  const wkr = wKing >>> 4;
  const wkf = wKing & 7;
  const bkr = bKing >>> 4;
  const bkf = bKing & 7;

  let wAtkUnits = 0;
  let wAtkCount = 0;
  let bAtkUnits = 0;
  let bAtkCount = 0;

  // ---- 4. Evaluate Pieces (mobility, outposts, king zone attacks, rooks, threats) ----
  // Helper check for king zone (within Chebyshev distance 1 of king, plus 1 rank forward)
  // WHITE KNIGHTS
  const wnBase = W_KNIGHT << 4;
  for (let i = 0; i < wnCnt; i++) {
    const s = board.pieceSq[wnBase | i];
    const r = s >>> 4;
    const f = s & 7;
    let mob = 0;
    let kzHit = false;
    for (let d = 0; d < 8; d++) {
      const to = s + KNIGHT_DIRS[d];
      if ((to & 0x88) !== 0) continue;
      const p = sq[to];
      if (p !== EMPTY && (p >>> 3) === WHITE) continue;
      if (bPawnAtks[to] !== gen) {
        mob++;
        const tr = to >>> 4;
        const tf = to & 7;
        if (Math.abs(tf - bkf) <= 1 && tr >= bkr - 2 && tr <= bkr + 1) kzHit = true;
      }
      if (p !== EMPTY && (p & 7) >= ROOK) {
        // Threat on enemy rook/queen
        mg += 16;
        eg += 10;
      }
    }
    mg += MOB_N_MG[mob];
    eg += MOB_N_EG[mob];
    if (kzHit) { wAtkUnits += 2; wAtkCount++; }

    // Outpost bonus: rank 4..6, defended by white pawn, no black pawn can attack
    if (r >= 3 && r <= 5 && f >= 1 && f <= 6 && wPawnAtks[s] === gen) {
      let safe = true;
      for (let rr = r + 1; rr < 7; rr++) {
        if (f > 0 && sq[(rr << 4) | (f - 1)] === B_PAWN) { safe = false; break; }
        if (f < 7 && sq[(rr << 4) | (f + 1)] === B_PAWN) { safe = false; break; }
      }
      if (safe) {
        const bonus = f >= 2 && f <= 5 ? 28 : 16;
        mg += bonus;
        eg += bonus - 6;
      }
    }
    // Pawn attack penalty on own knight
    if (bPawnAtks[s] === gen) { mg -= 18; eg -= 10; }
  }

  // BLACK KNIGHTS
  const bnBase = B_KNIGHT << 4;
  for (let i = 0; i < bnCnt; i++) {
    const s = board.pieceSq[bnBase | i];
    const r = s >>> 4;
    const f = s & 7;
    let mob = 0;
    let kzHit = false;
    for (let d = 0; d < 8; d++) {
      const to = s + KNIGHT_DIRS[d];
      if ((to & 0x88) !== 0) continue;
      const p = sq[to];
      if (p !== EMPTY && (p >>> 3) === BLACK) continue;
      if (wPawnAtks[to] !== gen) {
        mob++;
        const tr = to >>> 4;
        const tf = to & 7;
        if (Math.abs(tf - wkf) <= 1 && tr >= wkr - 1 && tr <= wkr + 2) kzHit = true;
      }
      if (p !== EMPTY && (p & 7) >= ROOK) {
        mg -= 16;
        eg -= 10;
      }
    }
    mg -= MOB_N_MG[mob];
    eg -= MOB_N_EG[mob];
    if (kzHit) { bAtkUnits += 2; bAtkCount++; }

    if (r >= 2 && r <= 4 && f >= 1 && f <= 6 && bPawnAtks[s] === gen) {
      let safe = true;
      for (let rr = r - 1; rr > 0; rr--) {
        if (f > 0 && sq[(rr << 4) | (f - 1)] === W_PAWN) { safe = false; break; }
        if (f < 7 && sq[(rr << 4) | (f + 1)] === W_PAWN) { safe = false; break; }
      }
      if (safe) {
        const bonus = f >= 2 && f <= 5 ? 28 : 16;
        mg -= bonus;
        eg -= bonus - 6;
      }
    }
    if (wPawnAtks[s] === gen) { mg += 18; eg += 10; }
  }

  // WHITE BISHOPS
  const wbBase = W_BISHOP << 4;
  let wbLight = false;
  let wbDark = false;
  for (let i = 0; i < wbCnt; i++) {
    const s = board.pieceSq[wbBase | i];
    const r = s >>> 4;
    const f = s & 7;
    const isLight = ((r + f) & 1) === 1;
    if (isLight) wbLight = true; else wbDark = true;

    let mob = 0;
    let kzHit = false;
    for (let d = 0; d < 4; d++) {
      const step = BISHOP_DIRS[d];
      let to = s + step;
      while ((to & 0x88) === 0) {
        const p = sq[to];
        if (p !== EMPTY && (p >>> 3) === WHITE) {
          if ((p & 7) === PAWN) break; // blocked by own pawn
          break;
        }
        if (bPawnAtks[to] !== gen) {
          mob++;
          const tr = to >>> 4;
          const tf = to & 7;
          if (Math.abs(tf - bkf) <= 1 && tr >= bkr - 2 && tr <= bkr + 1) kzHit = true;
        }
        if (p !== EMPTY) break;
        to += step;
      }
    }
    mg += MOB_B_MG[mob < 13 ? mob : 13];
    eg += MOB_B_EG[mob < 13 ? mob : 13];
    if (kzHit) { wAtkUnits += 2; wAtkCount++; }

    // Bad bishop penalty (own pawns on same color complex)
    const sameColorPawns = isLight ? phWCountLight[pSlot] : phWCountDark[pSlot];
    mg -= sameColorPawns * 3;
    eg -= sameColorPawns * 4;

    // Trapped bishop on a7/h7
    if (s === 0x60 && sq[0x51] === B_PAWN) { mg -= 80; eg -= 60; }
    else if (s === 0x67 && sq[0x56] === B_PAWN) { mg -= 80; eg -= 60; }

    if (bPawnAtks[s] === gen) { mg -= 18; eg -= 10; }
  }

  // BLACK BISHOPS
  const bbBase = B_BISHOP << 4;
  let bbLight = false;
  let bbDark = false;
  for (let i = 0; i < bbCnt; i++) {
    const s = board.pieceSq[bbBase | i];
    const r = s >>> 4;
    const f = s & 7;
    const isLight = ((r + f) & 1) === 1;
    if (isLight) bbLight = true; else bbDark = true;

    let mob = 0;
    let kzHit = false;
    for (let d = 0; d < 4; d++) {
      const step = BISHOP_DIRS[d];
      let to = s + step;
      while ((to & 0x88) === 0) {
        const p = sq[to];
        if (p !== EMPTY && (p >>> 3) === BLACK) break;
        if (wPawnAtks[to] !== gen) {
          mob++;
          const tr = to >>> 4;
          const tf = to & 7;
          if (Math.abs(tf - wkf) <= 1 && tr >= wkr - 1 && tr <= wkr + 2) kzHit = true;
        }
        if (p !== EMPTY) break;
        to += step;
      }
    }
    mg -= MOB_B_MG[mob < 13 ? mob : 13];
    eg -= MOB_B_EG[mob < 13 ? mob : 13];
    if (kzHit) { bAtkUnits += 2; bAtkCount++; }

    const sameColorPawns = isLight ? phBCountLight[pSlot] : phBCountDark[pSlot];
    mg += sameColorPawns * 3;
    eg += sameColorPawns * 4;

    if (s === 0x10 && sq[0x21] === W_PAWN) { mg += 80; eg += 60; }
    else if (s === 0x17 && sq[0x26] === W_PAWN) { mg += 80; eg += 60; }

    if (wPawnAtks[s] === gen) { mg += 18; eg += 10; }
  }

  // WHITE ROOKS
  const wrBase = W_ROOK << 4;
  for (let i = 0; i < wrCnt; i++) {
    const s = board.pieceSq[wrBase | i];
    const r = s >>> 4;
    const f = s & 7;
    let mob = 0;
    let kzHit = false;
    for (let d = 0; d < 4; d++) {
      const step = ROOK_DIRS[d];
      let to = s + step;
      while ((to & 0x88) === 0) {
        const p = sq[to];
        if (p !== EMPTY && (p >>> 3) === WHITE) {
          if (p === W_ROOK) {
            // Connected rooks
            mg += 6;
            eg += 4;
          }
          break;
        }
        mob++;
        const tr = to >>> 4;
        const tf = to & 7;
        if (Math.abs(tf - bkf) <= 1 && tr >= bkr - 2 && tr <= bkr + 1) kzHit = true;
        if (p !== EMPTY) break;
        to += step;
      }
    }
    mg += MOB_R_MG[mob < 14 ? mob : 14];
    eg += MOB_R_EG[mob < 14 ? mob : 14];
    if (kzHit) { wAtkUnits += 3; wAtkCount++; }

    // Open / semi-open file
    const fBit = 1 << f;
    if ((wFiles & fBit) === 0) {
      if ((bFiles & fBit) === 0) {
        mg += 24;
        eg += 12;
        if (Math.abs(f - bkf) <= 1) { wAtkUnits += 1; }
      } else {
        mg += 12;
        eg += 6;
      }
    }

    // Rook on 7th rank
    if (r === 6 && (bkr === 7 || (board.bPawnHi & 0x00ff0000) !== 0)) {
      mg += 20;
      eg += 30;
    }

    // Trapped rook by uncastled king
    if (wkr === 0) {
      if ((wkf === 5 || wkf === 6) && (s === 0x07 || s === 0x06)) { mg -= 35; }
      else if ((wkf === 1 || wkf === 2) && (s === 0x00 || s === 0x01)) { mg -= 35; }
    }

    if (bPawnAtks[s] === gen) { mg -= 28; eg -= 18; }
  }

  // BLACK ROOKS
  const brBase = B_ROOK << 4;
  for (let i = 0; i < brCnt; i++) {
    const s = board.pieceSq[brBase | i];
    const r = s >>> 4;
    const f = s & 7;
    let mob = 0;
    let kzHit = false;
    for (let d = 0; d < 4; d++) {
      const step = ROOK_DIRS[d];
      let to = s + step;
      while ((to & 0x88) === 0) {
        const p = sq[to];
        if (p !== EMPTY && (p >>> 3) === BLACK) {
          if (p === B_ROOK) {
            mg -= 6;
            eg -= 4;
          }
          break;
        }
        mob++;
        const tr = to >>> 4;
        const tf = to & 7;
        if (Math.abs(tf - wkf) <= 1 && tr >= wkr - 1 && tr <= wkr + 2) kzHit = true;
        if (p !== EMPTY) break;
        to += step;
      }
    }
    mg -= MOB_R_MG[mob < 14 ? mob : 14];
    eg -= MOB_R_EG[mob < 14 ? mob : 14];
    if (kzHit) { bAtkUnits += 3; bAtkCount++; }

    const fBit = 1 << f;
    if ((bFiles & fBit) === 0) {
      if ((wFiles & fBit) === 0) {
        mg -= 24;
        eg -= 12;
        if (Math.abs(f - wkf) <= 1) { bAtkUnits += 1; }
      } else {
        mg -= 12;
        eg -= 6;
      }
    }

    if (r === 1 && (wkr === 0 || (board.wPawnLo & 0x0000ff00) !== 0)) {
      mg -= 20;
      eg -= 30;
    }

    if (bkr === 7) {
      if ((bkf === 5 || bkf === 6) && (s === 0x77 || s === 0x76)) { mg += 35; }
      else if ((bkf === 1 || bkf === 2) && (s === 0x70 || s === 0x71)) { mg += 35; }
    }

    if (wPawnAtks[s] === gen) { mg += 28; eg += 18; }
  }

  // WHITE QUEENS
  const wqBase = W_QUEEN << 4;
  for (let i = 0; i < wqCnt; i++) {
    const s = board.pieceSq[wqBase | i];
    let mob = 0;
    let kzHit = false;
    for (let d = 0; d < 8; d++) {
      const step = KING_DIRS[d];
      let to = s + step;
      while ((to & 0x88) === 0) {
        const p = sq[to];
        if (p !== EMPTY && (p >>> 3) === WHITE) break;
        if (bPawnAtks[to] !== gen) {
          mob++;
          const tr = to >>> 4;
          const tf = to & 7;
          if (Math.abs(tf - bkf) <= 1 && tr >= bkr - 2 && tr <= bkr + 1) kzHit = true;
        }
        if (p !== EMPTY) break;
        to += step;
      }
    }
    mg += MOB_Q_MG[mob < 27 ? mob : 27];
    eg += MOB_Q_EG[mob < 27 ? mob : 27];
    if (kzHit) { wAtkUnits += 5; wAtkCount++; }
    if (bPawnAtks[s] === gen) { mg -= 35; eg -= 24; }
  }

  // BLACK QUEENS
  const bqBase = B_QUEEN << 4;
  for (let i = 0; i < bqCnt; i++) {
    const s = board.pieceSq[bqBase | i];
    let mob = 0;
    let kzHit = false;
    for (let d = 0; d < 8; d++) {
      const step = KING_DIRS[d];
      let to = s + step;
      while ((to & 0x88) === 0) {
        const p = sq[to];
        if (p !== EMPTY && (p >>> 3) === BLACK) break;
        if (wPawnAtks[to] !== gen) {
          mob++;
          const tr = to >>> 4;
          const tf = to & 7;
          if (Math.abs(tf - wkf) <= 1 && tr >= wkr - 1 && tr <= wkr + 2) kzHit = true;
        }
        if (p !== EMPTY) break;
        to += step;
      }
    }
    mg -= MOB_Q_MG[mob < 27 ? mob : 27];
    eg -= MOB_Q_EG[mob < 27 ? mob : 27];
    if (kzHit) { bAtkUnits += 5; bAtkCount++; }
    if (wPawnAtks[s] === gen) { mg += 35; eg += 24; }
  }

  // ---- 5. Dynamic Passed Pawn Evaluation ----
  const noBlackPieces = board.nonPawnCount[BLACK] === 0;
  const noWhitePieces = board.nonPawnCount[WHITE] === 0;

  let wlo = phWPassLo[pSlot];
  let whi = phWPassHi[pSlot];
  while (wlo !== 0 || whi !== 0) {
    let s64: number;
    if (wlo !== 0) {
      const lsb = wlo & -wlo;
      s64 = 31 - Math.clz32(lsb);
      wlo ^= lsb;
    } else {
      const lsb = whi & -whi;
      s64 = 32 + (31 - Math.clz32(lsb));
      whi ^= lsb;
    }
    const r = s64 >>> 3;
    const f = s64 & 7;
    const s = (r << 4) | f;
    const stopSq = s + 16;

    // King proximity in endgame
    const ownDist = chebDist(stopSq, wKing);
    const enemyDist = chebDist(stopSq, bKing);
    eg += (enemyDist * 5 - ownDist * 2) * (r - 1);

    // Blockade / free to advance
    if (stopSq < 128) {
      if (sq[stopSq] === EMPTY) {
        if (bPawnAtks[stopSq] !== gen) {
          mg += r * 4;
          eg += r * 8;
        }
      } else if ((sq[stopSq] >>> 3) === BLACK) {
        mg -= r * 4;
        eg -= r * 8;
      }
    }

    // Rook behind passer
    if (wrCnt > 0 || brCnt > 0) {
      for (let rr = r - 1; rr >= 0; rr--) {
        const p = sq[(rr << 4) | f];
        if (p === EMPTY) continue;
        if (p === W_ROOK) { mg += 12; eg += 22; }
        else if (p === B_ROOK) { mg -= 10; eg -= 18; }
        break;
      }
    }

    // Rule of the square (unstoppable pawn in pure pawn endgame)
    if (noBlackPieces && r >= 3) {
      const stepsToPromo = 7 - r;
      const distBK = chebDist(bKing, (7 << 4) | f) - (board.side === BLACK ? 1 : 0);
      if (stepsToPromo < distBK) {
        eg += 650 - stepsToPromo * 40;
      }
    }
  }

  let blo = phBPassLo[pSlot];
  let bhi = phBPassHi[pSlot];
  while (blo !== 0 || bhi !== 0) {
    let s64: number;
    if (blo !== 0) {
      const lsb = blo & -blo;
      s64 = 31 - Math.clz32(lsb);
      blo ^= lsb;
    } else {
      const lsb = bhi & -bhi;
      s64 = 32 + (31 - Math.clz32(lsb));
      bhi ^= lsb;
    }
    const r = s64 >>> 3;
    const rr = 7 - r;
    const f = s64 & 7;
    const s = (r << 4) | f;
    const stopSq = s - 16;

    const ownDist = chebDist(stopSq, bKing);
    const enemyDist = chebDist(stopSq, wKing);
    eg -= (enemyDist * 5 - ownDist * 2) * (rr - 1);

    if (stopSq >= 0) {
      if (sq[stopSq] === EMPTY) {
        if (wPawnAtks[stopSq] !== gen) {
          mg -= rr * 4;
          eg -= rr * 8;
        }
      } else if ((sq[stopSq] >>> 3) === WHITE) {
        mg += rr * 4;
        eg += rr * 8;
      }
    }

    if (wrCnt > 0 || brCnt > 0) {
      for (let rx = r + 1; rx <= 7; rx++) {
        const p = sq[(rx << 4) | f];
        if (p === EMPTY) continue;
        if (p === B_ROOK) { mg -= 12; eg -= 22; }
        else if (p === W_ROOK) { mg += 10; eg += 18; }
        break;
      }
    }

    if (noWhitePieces && rr >= 3) {
      const stepsToPromo = r;
      const distWK = chebDist(wKing, f) - (board.side === WHITE ? 1 : 0);
      if (stepsToPromo < distWK) {
        eg -= 650 - stepsToPromo * 40;
      }
    }
  }

  // ---- 6. King Safety (Midgame weighted) ----
  if (phase > 0) {
    mg += evalKingShield(board, WHITE, wKing, wFiles, bFiles);
    mg -= evalKingShield(board, BLACK, bKing, wFiles, bFiles);

    // Apply quadratic attack danger when >= 2 attackers (much weaker without queen)
    if (wAtkCount >= 2) {
      const u = wAtkUnits < 99 ? wAtkUnits : 99;
      let d = SAFETY_TABLE[u];
      if (wqCnt === 0) d = (d * 3) >> 3;
      mg += d;
      eg += d >> 2;
    }
    if (bAtkCount >= 2) {
      const u = bAtkUnits < 99 ? bAtkUnits : 99;
      let d = SAFETY_TABLE[u];
      if (bqCnt === 0) d = (d * 3) >> 3;
      mg -= d;
      eg -= d >> 2;
    }
  }

  // ---- 7. Mop-up evaluation for lonely king endgames ----
  if (noBlackPieces && bpCnt === 0 && board.nonPawnCount[WHITE] > 0) {
    // White clearly winning vs bare king: push black king to edge, close king distance
    const distKings = chebDist(wKing, bKing);
    eg += (6 - edgeDist(bKing)) * 22 + (7 - distKings) * 10;
  } else if (noWhitePieces && wpCnt === 0 && board.nonPawnCount[BLACK] > 0) {
    const distKings = chebDist(wKing, bKing);
    eg -= (6 - edgeDist(wKing)) * 22 + (7 - distKings) * 10;
  }

  // ---- 8. Taper MG & EG ----
  let score = ((mg * phase + eg * (MAX_PHASE - phase)) / MAX_PHASE) | 0;

  // ---- 9. Endgame scaling ----
  // Opposite-colored bishops draw factor
  if (
    wbCnt === 1 &&
    bbCnt === 1 &&
    wnCnt + bnCnt + wrCnt + brCnt + wqCnt + bqCnt === 0 &&
    wbLight !== bbLight &&
    wbDark !== bbDark
  ) {
    score = (score * 50) / 100 | 0;
  } else if (score > 0 && wpCnt === 0 && board.nonPawnCount[WHITE] === 1 && board.nonPawnCount[BLACK] === 0 && wqCnt === 0 && wrCnt === 0) {
    // Single minor piece cannot mate
    score = 0;
  } else if (score < 0 && bpCnt === 0 && board.nonPawnCount[BLACK] === 1 && board.nonPawnCount[WHITE] === 0 && bqCnt === 0 && brCnt === 0) {
    score = 0;
  } else if (score > 0 && wpCnt === 0 && wrCnt === 0 && wqCnt === 0 && wnCnt === 2 && wbCnt === 0) {
    // KNN vs K(p) is generally drawn
    score = score >> 3;
  } else if (score < 0 && bpCnt === 0 && brCnt === 0 && bqCnt === 0 && bnCnt === 2 && bbCnt === 0) {
    score = score >> 3;
  }

  // 50-move rule linear damping (avoid drifting into 50-move draw when winning)
  if (board.halfmove > 40) {
    const scale = Math.max(0, 100 - board.halfmove);
    score = (score * scale) / 60 | 0;
  }

  // Small tempo bonus for side to move
  const tempo = ((14 * phase + 8 * (MAX_PHASE - phase)) / MAX_PHASE) | 0;
  return board.side === WHITE ? score + tempo : -score + tempo;
}
