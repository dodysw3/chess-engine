// Static evaluation. Returns a score from the side to move's point of view.
//
// evaluate()      full evaluation: incremental material + piece-square tables
//                 plus pawn structure, mobility, outposts, rooks on open files,
//                 king safety (shelter and attacker pressure) and endgame
//                 mop-up. Used at interior search nodes.
// evaluateLazy()  material + piece-square tables only. Used in quiescence stand-pat.

import { Position } from "./board.ts";
import {
  BISHOP, BP, DIRS, KING, KING_OFFS, KNIGHT, KNIGHT_OFFS, PAWN, QUEEN, ROOK,
  TOTAL_PHASE, VAL, WHITE, WP,
} from "./tables.ts";

const TEMPO = 12;

// Passed-pawn bonuses by relative rank (0 = own first rank ... 7 = last rank).
const PASSED_MG = [0, 4, 8, 14, 24, 42, 72, 0];
const PASSED_EG = [0, 12, 20, 36, 62, 102, 160, 0];

// Attack units contributed by each attacking piece type against a king zone.
const ATTACK_WEIGHT = [0, 0, 2, 2, 3, 5, 0];
// Penalty (middlegame) for a total attack-unit count.
const SAFETY = new Int32Array(100);
for (let u = 0; u < 100; u++) SAFETY[u] = Math.min(300, Math.floor(u * u * 0.8));

// Scratch state, reused across calls (evaluation is not re-entrant).
const pawnFile = [new Int32Array(8), new Int32Array(8)];
const wMinRank = new Int32Array(8);
const bMaxRank = new Int32Array(8);
const pAtt = [new Uint8Array(128), new Uint8Array(128)];
const zone = [new Uint8Array(128), new Uint8Array(128)];
const sMg = new Int32Array(2);
const sEg = new Int32Array(2);
const attUnits = new Int32Array(2);
const npm = new Int32Array(2);
const bishops = new Int32Array(2);

export function evaluateLazy(pos: Position): number {
  let ph = pos.phase;
  if (ph > TOTAL_PHASE) ph = TOTAL_PHASE;
  const s = ((pos.mg * ph + pos.eg * (TOTAL_PHASE - ph)) / TOTAL_PHASE) | 0;
  return (pos.stm === WHITE ? s : -s) + TEMPO;
}

function mopUp(win: number, lose: number): number {
  const lr = lose >> 4;
  const lf = lose & 7;
  const wr = win >> 4;
  const wf = win & 7;
  const edge = Math.min(lr, 7 - lr, lf, 7 - lf); // 0 on the rim, 3 in the centre
  const dist = Math.max(Math.abs(lr - wr), Math.abs(lf - wf));
  return (3 - edge) * 10 + (7 - dist) * 6;
}

export function evaluate(pos: Position): number {
  const b = pos.board;

  // Pass 1: pawn counts, extreme ranks per file, and pawn attack maps.
  pawnFile[0].fill(0);
  pawnFile[1].fill(0);
  wMinRank.fill(8);
  bMaxRank.fill(-1);
  pAtt[0].fill(0);
  pAtt[1].fill(0);
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const sq = r * 16 + f;
      const p = b[sq];
      if (p === WP) {
        pawnFile[0][f]++;
        if (r < wMinRank[f]) wMinRank[f] = r;
        if (f > 0 && r < 7) pAtt[0][sq + 15] = 1;
        if (f < 7 && r < 7) pAtt[0][sq + 17] = 1;
      } else if (p === BP) {
        pawnFile[1][f]++;
        if (r > bMaxRank[f]) bMaxRank[f] = r;
        if (f > 0 && r > 0) pAtt[1][sq - 17] = 1;
        if (f < 7 && r > 0) pAtt[1][sq - 15] = 1;
      }
    }
  }

  // Pass 2: pawn structure (doubled, isolated, passed) for each side.
  sMg[0] = 0;
  sMg[1] = 0;
  sEg[0] = 0;
  sEg[1] = 0;
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const sq = r * 16 + f;
      const p = b[sq];
      if (p === WP) {
        const own = pawnFile[0];
        let mg = 0;
        let eg = 0;
        if (own[f] > 1) {
          mg -= 8;
          eg -= 16;
        }
        const leftOwn = f > 0 ? own[f - 1] : 0;
        const rightOwn = f < 7 ? own[f + 1] : 0;
        if (leftOwn === 0 && rightOwn === 0) {
          mg -= 12;
          eg -= 14;
        }
        const bmax = Math.max(f > 0 ? bMaxRank[f - 1] : -1, bMaxRank[f], f < 7 ? bMaxRank[f + 1] : -1);
        if (bmax <= r) {
          mg += PASSED_MG[r];
          eg += PASSED_EG[r];
          if (pAtt[0][sq]) {
            mg += 4;
            eg += 8;
          }
          if (b[sq + 16] !== 0) eg -= 6;
        }
        sMg[0] += mg;
        sEg[0] += eg;
      } else if (p === BP) {
        const own = pawnFile[1];
        let mg = 0;
        let eg = 0;
        if (own[f] > 1) {
          mg -= 8;
          eg -= 16;
        }
        const leftOwn = f > 0 ? own[f - 1] : 0;
        const rightOwn = f < 7 ? own[f + 1] : 0;
        if (leftOwn === 0 && rightOwn === 0) {
          mg -= 12;
          eg -= 14;
        }
        // A white pawn on the same rank does not stop this pawn; only ones in front do.
        const wmin = Math.min(f > 0 ? wMinRank[f - 1] : 8, wMinRank[f], f < 7 ? wMinRank[f + 1] : 8);
        if (wmin >= r) {
          const rel = 7 - r;
          mg += PASSED_MG[rel];
          eg += PASSED_EG[rel];
          if (pAtt[1][sq]) {
            mg += 4;
            eg += 8;
          }
          if (b[sq - 16] !== 0) eg -= 6;
        }
        sMg[1] += mg;
        sEg[1] += eg;
      }
    }
  }

  // Pass 3: king zones and piece activity.
  for (let s = 0; s < 2; s++) {
    const z = zone[s];
    z.fill(0);
    const k = pos.kingSq[s];
    z[k] = 1;
    for (let d = 0; d < 8; d++) {
      const t = k + KING_OFFS[d];
      if (!(t & 0x88)) z[t] = 1;
    }
    attUnits[s] = 0;
    npm[s] = 0;
    bishops[s] = 0;
  }

  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const sq = r * 16 + f;
      const p = b[sq];
      if (p === 0) continue;
      const t = p & 7;
      if (t === PAWN || t === KING) continue;
      const s = p >> 3;
      const e = s ^ 1;
      const ez = zone[e];
      const eAtt = pAtt[e];
      npm[s] += VAL[t];
      let mob = 0;
      let hits = 0;
      if (t === KNIGHT) {
        for (let d = 0; d < 8; d++) {
          const to = sq + KNIGHT_OFFS[d];
          if (to & 0x88) continue;
          hits += ez[to];
          const q = b[to];
          if (q !== 0 && (q >> 3) === s) continue;
          if (!eAtt[to]) mob++;
        }
      } else {
        const d0 = t === BISHOP ? 4 : 0;
        const d1 = t === ROOK ? 4 : 8;
        for (let d = d0; d < d1; d++) {
          const dir = DIRS[d];
          let to = sq + dir;
          while (!(to & 0x88)) {
            hits += ez[to];
            const q = b[to];
            if (q === 0) {
              if (!eAtt[to]) mob++;
            } else {
              if ((q >> 3) === e && !eAtt[to]) mob++;
              break;
            }
            to += dir;
          }
        }
      }
      if (hits > 0) attUnits[s] += ATTACK_WEIGHT[t];

      const rel = s === WHITE ? r : 7 - r;
      if (t === KNIGHT) {
        sMg[s] += (mob - 4) * 4;
        sEg[s] += (mob - 4) * 4;
        if (rel >= 3 && rel <= 5 && pAtt[s][sq] && !eAtt[sq]) {
          sMg[s] += 12;
          sEg[s] += 8;
        }
      } else if (t === BISHOP) {
        bishops[s]++;
        sMg[s] += (mob - 6) * 5;
        sEg[s] += (mob - 6) * 5;
        if (rel >= 3 && rel <= 5 && pAtt[s][sq] && !eAtt[sq]) {
          sMg[s] += 8;
          sEg[s] += 6;
        }
      } else if (t === ROOK) {
        sMg[s] += (mob - 6) * 2;
        sEg[s] += (mob - 6) * 4;
        const ownFile = pawnFile[s][f];
        if (ownFile === 0) {
          if (pawnFile[e][f] === 0) {
            sMg[s] += 18;
            sEg[s] += 8;
          } else {
            sMg[s] += 10;
            sEg[s] += 5;
          }
        }
        if (rel === 6) {
          sMg[s] += 10;
          sEg[s] += 20;
        }
      } else if (t === QUEEN) {
        sMg[s] += mob - 9;
        sEg[s] += (mob - 9) * 2;
      }
    }
  }
  for (let s = 0; s < 2; s++) {
    if (bishops[s] >= 2) {
      sMg[s] += 30;
      sEg[s] += 50;
    }
  }

  // Pass 4: king shelter and attacker pressure (middlegame).
  for (let s = 0; s < 2; s++) {
    const k = pos.kingSq[s];
    const kr = k >> 4;
    const kf = k & 7;
    let shelter = 0;
    for (let f = kf - 1; f <= kf + 1; f++) {
      if (f < 0 || f > 7) continue;
      let found = false;
      if (s === WHITE) {
        for (let dr = 1; dr <= 2 && kr + dr <= 7; dr++) {
          if (b[(kr + dr) * 16 + f] === WP) found = true;
        }
      } else {
        for (let dr = 1; dr <= 2 && kr - dr >= 0; dr++) {
          if (b[(kr - dr) * 16 + f] === BP) found = true;
        }
      }
      if (!found) shelter -= pawnFile[s][f] === 0 ? 18 : 10;
    }
    sMg[s] += shelter;
    const danger = attUnits[s ^ 1] > 99 ? 99 : attUnits[s ^ 1];
    sMg[s] -= SAFETY[danger];
  }

  // Endgame: drive a lone-pawnless king to the edge when clearly ahead.
  const pawnsW = pawnFile[0][0] + pawnFile[0][1] + pawnFile[0][2] + pawnFile[0][3] +
    pawnFile[0][4] + pawnFile[0][5] + pawnFile[0][6] + pawnFile[0][7];
  const pawnsB = pawnFile[1][0] + pawnFile[1][1] + pawnFile[1][2] + pawnFile[1][3] +
    pawnFile[1][4] + pawnFile[1][5] + pawnFile[1][6] + pawnFile[1][7];
  let egAdj = 0;
  const diff = npm[0] - npm[1];
  if (pawnsB === 0 && diff > 200) egAdj += mopUp(pos.kingSq[0], pos.kingSq[1]);
  if (pawnsW === 0 && -diff > 200) egAdj -= mopUp(pos.kingSq[1], pos.kingSq[0]);

  const mgTot = pos.mg + sMg[0] - sMg[1];
  const egTot = pos.eg + sEg[0] - sEg[1] + egAdj;
  let ph = pos.phase;
  if (ph > TOTAL_PHASE) ph = TOTAL_PHASE;
  let score = ((mgTot * ph + egTot * (TOTAL_PHASE - ph)) / TOTAL_PHASE) | 0;
  // Pawnless positions with little material difference are usually drawn.
  if (pawnsW === 0 && pawnsB === 0 && diff < 330 && diff > -330) score = Math.trunc(score / 4);
  return (pos.stm === WHITE ? score : -score) + TEMPO;
}
