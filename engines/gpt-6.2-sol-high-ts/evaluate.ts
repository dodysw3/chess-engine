import { P, N, B, R, Q, K, STEPS, distance, Position } from './position.ts';

const PASS_MG = [0, 0, 4, 10, 22, 42, 77, 0];
const PASS_EG = [0, 0, 9, 18, 37, 71, 130, 0];
const MOB_MG = [0, 0, 5, 4, 2, 2], MOB_EG = [0, 0, 3, 4, 4, 3];
const MOB_BASE = [0, 0, 4, 6, 7, 12];
const ATTACK = [0, 0, 3, 3, 4, 6];
const PAWN_SIZE = 8192;
const PAWN_MASK = PAWN_SIZE - 1;
const zone = new Uint8Array(128 * 128);
for (let k = 0; k < 128; k++) if (!(k & 0x88)) {
    for (let to = 0; to < 128; to++) if (!(to & 0x88)) {
        const df = Math.abs((k & 7) - (to & 7)), dr = Math.abs((k >> 4) - (to >> 4));
        zone[(k << 7) + to] = df < 2 && dr < 2 ? 2 : df < 2 && dr === 2 ? 1 : 0;
    }
}
const attackedByPawn = (b: Int8Array, sq: number, side: number): boolean => {
    const f = sq & 7, origin = sq + (side ? 16 : -16), p = P | (side << 3);
    return (f > 0 && b[origin - 1] === p) || (f < 7 && b[origin + 1] === p);
};

export class Evaluator {
    private readonly pawnKey = new Int32Array(PAWN_SIZE);
    private readonly valid = new Uint8Array(PAWN_SIZE);
    private readonly pawnMg = new Int16Array(PAWN_SIZE);
    private readonly pawnEg = new Int16Array(PAWN_SIZE);
    private readonly pawnFileMask = new Uint16Array(PAWN_SIZE);
    private readonly passLow = new Int32Array(PAWN_SIZE);
    private readonly passHigh = new Int32Array(PAWN_SIZE);
    private readonly fileRanks = new Uint8Array(20);

    private pawns(pos: Position, index: number): void {
        const b = pos.board, ranks = this.fileRanks, loc = pos.locations;
        ranks.fill(0);
        let files = 0, mg = 0, eg = 0, low = 0, high = 0;
        for (let side = 0; side < 2; side++) {
            const pawn = P | (side << 3), base = side * 10 + 1;
            for (let i = side * 16 + 1; i < pos.end[side]; i++) {
                const sq = loc[i];
                if (sq < 0 || b[sq] !== pawn) continue;
                const f = sq & 7;
                ranks[base + f] |= 1 << (sq >> 4); files |= 1 << (side * 8 + f);
            }
        }
        for (let side = 0; side < 2; side++) {
            const pawn = P | (side << 3), sign = side ? -1 : 1, step = 16 * sign;
            const base = side * 10 + 1, enemy = (side ^ 1) * 10 + 1;
            for (let i = side * 16 + 1; i < pos.end[side]; i++) {
                const sq = loc[i];
                if (sq < 0 || b[sq] !== pawn) continue;
                const file = sq & 7, r = sq >> 4, rr = side ? 7 - r : r, f = base + file;
                const bit = 1 << r, ahead = side ? bit - 1 : 255 ^ (bit + bit - 1);
                const adjacent = ranks[f - 1] | ranks[f + 1];
                const doubled = ranks[f] & ahead;
                const e = enemy + file, enemies = ranks[e - 1] | ranks[e] | ranks[e + 1];
                let m = 0, g = 0;
                if (doubled) { m -= adjacent ? 10 : 16; g -= 21; }
                if (!adjacent) { m -= ranks[e] ? 12 : 18; g -= 14; }
                else if (!(adjacent & (255 ^ ahead)) && attackedByPawn(b, sq + step, side ^ 1)) { m -= 12; g -= 8; }
                if (adjacent & bit) { m += 3 + rr * 3; g += 2 + rr * 2; }
                if (attackedByPawn(b, sq, side)) { m += 7 + rr; g += 5 + rr; }
                if (!doubled && !(enemies & ahead)) {
                    m += PASS_MG[rr]; g += PASS_EG[rr];
                    const s64 = (r << 3) + file;
                    if (s64 < 32) low |= 1 << s64; else high |= 1 << (s64 - 32);
                } else if (!doubled && !ranks[e] && rr >= 3 && !(enemies & (ahead & ~(side ? bit >> 1 : bit << 1)))
                    && (adjacent & (bit | (side ? bit << 1 : bit >> 1)))) {
                    g += 8 + rr * 2;
                }
                mg += sign * m; eg += sign * g;
            }
        }
        this.valid[index] = 1; this.pawnKey[index] = pos.pawn;
        this.pawnMg[index] = mg; this.pawnEg[index] = eg; this.pawnFileMask[index] = files;
        this.passLow[index] = low; this.passHigh[index] = high;
    }

    evaluate(pos: Position): number {
        const index = pos.pawn & PAWN_MASK;
        if (!this.valid[index] || this.pawnKey[index] !== pos.pawn) this.pawns(pos, index);
        const b = pos.board, loc = pos.locations, counts = pos.counts, files = this.pawnFileMask[index];
        const passLow = this.passLow[index], passHigh = this.passHigh[index];
        let mg = pos.mg + this.pawnMg[index], eg = pos.eg + this.pawnEg[index];
        const phase = Math.min(24, pos.phase);
        for (let side = 0; side < 2; side++) {
            const c = side << 3, sign = side ? -1 : 1, d = 16 * sign;
            const ownFiles = (files >> c) & 255, enemyFiles = (files >> ((side ^ 1) << 3)) & 255;
            const ownKing = pos.kings[side], enemyKing = pos.kings[side ^ 1];
            const ownDist = ownKing << 7, enemyDist = enemyKing << 7;
            const ownPawn = c | P, enemyPawn = ownPawn ^ 8;
            let m = 0, g = 0, attackers = 0, pressure = 0, bishopColors = 0, bishopSq = 0;
            for (let id = 1 + side * 16; id < pos.end[side]; id++) {
                const sq = loc[id];
                if (sq < 0) continue;
                const type = b[sq] & 7, file = sq & 7, rank = sq >> 4, rr = side ? 7 - rank : rank;
                if (type === P) {
                    const s64 = (rank << 3) + file;
                    if ((s64 < 32 ? passLow : passHigh) & (1 << (s64 & 31))) {
                        const stop = sq + d;
                        if (stop & 0x88) continue;
                        const theirDist = distance[enemyDist + stop], ourDist = distance[ownDist + stop];
                        const advance = rr - 1;
                        g += advance * (theirDist * 4 - ourDist * 3);
                        const blocker = b[stop];
                        if (blocker) { m -= advance * 2; g -= advance * 4; }
                        else if (!pos.phase && theirDist > 8 - rr - (pos.side === side ? 1 : 0)) g += 48 + rr * 7;
                        if (blocker === (K | (c ^ 8))) g -= 8;
                    }
                    // Lever against the enemy king and central space.
                    if (rr >= 3 && file > 1 && file < 6) m += 3 + (file > 2 && file < 5 ? 3 : 0);
                    if (rr >= 4 && distance[enemyDist + sq] <= 2) pressure += 3;
                    continue;
                }
                if (type === K) continue;
                if (type === B) { bishopSq = sq; bishopColors |= 1 << ((file + rank) & 1); }
                if (type === N || type === B) {
                    const neighborFiles = ((1 << file) << 1) | ((1 << file) >> 1);
                    if (rr >= 3 && rr <= 5 && file > 0 && file < 7 && attackedByPawn(b, sq, side)) {
                        const vulnerable = enemyFiles & neighborFiles;
                        if (!vulnerable) { m += type === N ? 26 : 15; g += 13; }
                        else if (!attackedByPawn(b, sq, side ^ 1)) { m += type === N ? 10 : 6; g += 4; }
                    }
                }
                if (type === R) {
                    if (!(ownFiles & (1 << file))) {
                        if (!(enemyFiles & (1 << file))) { m += 23; g += 10; }
                        else { m += 12; g += 6; }
                    }
                    if (rr === 6 && (side ? enemyKing < 32 : enemyKing >= 96)) { m += 18; g += 24; }
                    // Doubled rooks and rooks supporting an advanced passer.
                    if ((passLow | passHigh) || counts[c | R] > 1) {
                        for (let target = sq + d; !(target & 0x88); target += d) {
                            if (!b[target]) continue;
                            if (b[target] === ownPawn) {
                                const s64 = ((target >> 4) << 3) + file;
                                if ((s64 < 32 ? passLow : passHigh) & (1 << (s64 & 31))) g += 13;
                            } else if (b[target] === (c | R)) { m += 9; g += 6; }
                            break;
                        }
                    }
                }
                if (type === Q && phase >= 20 && rr >= 2 && (b[(side ? 112 : 0) + 1] === (c | N)
                    || b[(side ? 112 : 0) + 6] === (c | N))) m -= 10;
                const dirs = STEPS[type], slider = type !== N;
                let mob = 0, hits = 0;
                for (let i = 0; i < dirs.length; i++) {
                    const step = dirs[i];
                    for (let to = sq + step; !(to & 0x88); to += step) {
                        const piece = b[to];
                        if (piece && (piece & 8) === c) break;
                        if (!attackedByPawn(b, to, side ^ 1)) mob++;
                        hits += zone[enemyDist + to];
                        if (piece || !slider) break;
                    }
                }
                m += MOB_MG[type] * (mob - MOB_BASE[type]); g += MOB_EG[type] * (mob - MOB_BASE[type]);
                if (hits) { attackers++; pressure += ATTACK[type] * hits; }
                if (type === B && mob < 4 && b[sq + d - 1] === ownPawn && b[sq + d + 1] === ownPawn) m -= 10;
            }
            if (bishopColors === 3) { m += 31; g += 54; }
            if (phase >= 5) {
                const kfile = ownKing & 7;
                let shelter = 0;
                for (let file = Math.max(0, kfile - 1); file <= Math.min(7, kfile + 1); file++) {
                    const s = ownKing - kfile + file, weight = file === kfile ? 2 : 1;
                    if (b[s + d] === ownPawn) shelter += 9 * weight;
                    else if (b[s + 2 * d] === ownPawn) shelter += 4 * weight;
                    else if (!(ownFiles & (1 << file))) shelter -= (enemyFiles & (1 << file) ? 6 : 10) * weight;
                    if (b[s + 2 * d] === enemyPawn) shelter -= 13 * weight;
                    else if (b[s + 3 * d] === enemyPawn) shelter -= 7 * weight;
                }
                const enemyQueen = counts[(c ^ 8) | Q];
                m += enemyQueen ? shelter : shelter >> 1;
                if (attackers > 1) {
                    const danger = Math.min(150, pressure * Math.min(attackers + 1, 6));
                    m += counts[c | Q] ? (danger * danger / 117 + danger * 0.26) | 0 : danger >> 2;
                }
            }
            if (!counts[enemyPawn] && !counts[(c ^ 8) | N]
                && !counts[(c ^ 8) | B] && !counts[(c ^ 8) | R] && !counts[(c ^ 8) | Q]
                && (counts[c | Q] || counts[c | R] || bishopColors === 3 || (bishopColors && counts[c | N]))) {
                const f = enemyKing & 7, r = enemyKing >> 4;
                const edge = Math.min(f, r, 7 - f, 7 - r);
                const centerDist = Math.min(f, 7 - f) + Math.min(r, 7 - r);
                g += 85 - 22 * edge - 5 * centerDist + 9 * (7 - distance[ownDist + enemyKing]);
                if (!counts[c | Q] && !counts[c | R] && bishopColors !== 3) {
                    const corner = ((bishopSq + (bishopSq >> 4)) & 1) ? 7 : 0;
                    g += 95 - 16 * Math.min(distance[enemyDist + corner], distance[enemyDist + (119 ^ corner)]);
                }
            }
            mg += sign * m; eg += sign * g;
        }
        return ((mg * phase + eg * (24 - phase)) * (pos.side ? -1 : 1) / 24 | 0) + 12;
    }
}
