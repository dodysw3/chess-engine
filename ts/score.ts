// Neutral viewer evaluation, in centipawns from White's perspective. The engine
// battle CLI uses the same piece-square tables and tapered evaluation.
import tables from "./piece-square.json" with { type: "json" };

const value = [100, 320, 330, 500, 900, 0];
const weights = [0, 1, 1, 2, 4, 0];
const pst = [tables.P, tables.N, tables.B, tables.R, tables.Q, tables.K_MG];
const knights = [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]];
const diag = [[-1,-1],[-1,1],[1,-1],[1,1]], orth = [[-1,0],[1,0],[0,-1],[0,1]];
const directions = [[], knights, diag, orth, [...diag, ...orth], []];
const passedMG = [0, 4, 8, 16, 32, 58, 100, 0], passedEG = [0, 8, 16, 32, 60, 100, 160, 0];

export function evaluate(board: (string | null)[]) {
  let mg = 0, eg = 0, phase = 0, mobility = 0;
  const pawns = Array.from({ length: 2 }, () => Array.from({ length: 8 }, (): number[] => []));
  const bishops = [0, 0], kings = [-1, -1], fileBonusPieces: number[][] = [[], []];
  for (const [sq, p] of board.entries()) {
    if (!p) continue;
    const side = p === p.toUpperCase() ? 0 : 1, sign = side ? -1 : 1;
    const i = "PNBRQK".indexOf(p.toUpperCase()), idx = side ? sq ^ 56 : sq;
    const r = sq >> 3, f = sq % 8;
    mg += sign * (value[i] + pst[i][idx]);
    eg += sign * (value[i] + (i === 5 ? tables.K_EG : pst[i])[idx]);
    phase += weights[i];
    if (i === 0) pawns[side][f].push(r);
    if (i === 2) bishops[side]++;
    // Preserve the existing viewer scale: the offline evaluator applies
    // the file/rank terms to unit 5 (the queen), despite naming them rooks.
    if (i === 4) fileBonusPieces[side].push(sq);
    if (i === 5) kings[side] = sq;
    for (const [dr, df] of directions[i]) {
      for (let y = r + dr, x = f + df; y >= 0 && y < 8 && x >= 0 && x < 8; y += dr, x += df) {
        mobility += sign;
        if (i === 1 || board[8 * y + x]) break;
      }
    }
  }
  for (const side of [0, 1]) {
    const sign = side ? -1 : 1, own = pawns[side], foe = pawns[1 - side];
    const bonus = (middle: number, end = 0) => { mg += sign * middle; eg += sign * end; };
    if (bishops[side] >= 2) bonus(30, 40);
    for (const [file, rows] of own.entries()) {
      const n = rows.length;
      if (!n) continue;
      bonus(-10 * (n - 1), -20 * (n - 1));
      if (!own[file - 1]?.length && !own[file + 1]?.length) bonus(-12 * n, -18 * n);
      for (const r of rows) {
        if ([file - 1, file, file + 1].some(f => foe[f]?.some(y => (r - y) * sign > 0))) continue;
        const advance = side ? r : 7 - r;
        bonus(passedMG[advance], passedEG[advance]);
      }
    }
    for (const sq of fileBonusPieces[side]) {
      const file = sq % 8;
      if (!own[file].length) foe[file].length ? bonus(7) : bonus(14, 8);
      if ((sq >> 3) === (side ? 6 : 1)) bonus(15, 10);
    }
    const k = kings[side];
    if (k < 0) continue;
    let shield = 0;
    for (let f = k % 8 - 1; f <= k % 8 + 1; f++) {
      if (f < 0 || f > 7) continue;
      if (!own[f].length && !foe[f].length) bonus(-8);
      for (const d of [1, 2]) {
        const p = board[((k >> 3) - d * sign) * 8 + f];
        if (p && (p === p.toUpperCase()) === !side) shield++;
      }
    }
    bonus(shield >= 3 ? 10 : shield === 2 ? 0 : shield === 1 ? -12 : -25);
  }
  phase = Math.min(phase, 24);
  mg += Math.floor(mobility / 2);
  eg += Math.floor(mobility / 4);
  return Math.floor((mg * phase + eg * (24 - phase)) / 24);
}

export function score(cp: number) {
  const white = Math.round(10000 / (1 + 10 ** (-cp / 400))) / 10000;
  return { cp, white, black: Math.round((1 - white) * 10000) / 10000 };
}
