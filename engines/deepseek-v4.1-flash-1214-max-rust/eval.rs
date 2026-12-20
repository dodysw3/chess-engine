use crate::board::Board;
use crate::tables::*;

const PASSED_MG: [i32; 8] = [0, 2, 4, 9, 18, 34, 60, 0];
const PASSED_EG: [i32; 8] = [0, 6, 12, 24, 45, 78, 125, 0];
const MOB_MG: [i32; 6] = [0, 3, 3, 2, 1, 0];
const MOB_EG: [i32; 6] = [0, 3, 4, 3, 1, 0];
const ATTACK_WEIGHT: [i32; 6] = [0, 2, 2, 3, 4, 0];
const KING_DANGER: [i32; 11] = [0, 0, 0, 4, 10, 20, 35, 55, 80, 110, 145];

#[inline]
pub fn evaluate(board: &Board) -> i32 {
    if board.insufficient_material() {
        return 0;
    }
    let t = tables();
    let mut mg = 0i32;
    let mut eg = 0i32;
    let mut phase = 0i32;

    let mut pawn_att = [0u64; 2];
    for color in 0..2 {
        let mut bb = board.bb[color * 6 + PAWN];
        let mut att = 0u64;
        while bb != 0 {
            let sq = bb.trailing_zeros() as usize;
            bb &= bb - 1;
            att |= t.pawn_attacks[color][sq];
        }
        pawn_att[color] = att;
    }

    let mut danger = [0i32; 2];

    for color in 0..2 {
        let sign = if color == 0 { 1 } else { -1 };
        let enemy = color ^ 1;
        let base = color * 6;
        let pst_flip = if color == 0 { 56 } else { 0 };
        let enemy_pawns = board.bb[enemy * 6 + PAWN];
        let own_pawns = board.bb[base + PAWN];
        let enemy_pawn_att = pawn_att[enemy];
        let own_occ = board.occ[color];

        if own_pawns != 0 {
            let mut files = [0i32; 8];
            let mut bb = own_pawns;
            while bb != 0 {
                let sq = bb.trailing_zeros() as usize;
                bb &= bb - 1;
                let idx = sq ^ pst_flip;
                mg += sign * t.pst_mg[PAWN][idx];
                eg += sign * t.pst_eg[PAWN][idx];
                files[sq % 8] += 1;
                let rank = if color == 0 { sq / 8 } else { 7 - sq / 8 };
                if enemy_pawns & t.passed_mask[color][sq] == 0 {
                    mg += sign * PASSED_MG[rank];
                    eg += sign * PASSED_EG[rank];
                    let f = sq % 8;
                    let promo_sq = if color == 0 { 56 + f } else { f };
                    let own_king = board.king_sq[color] as usize;
                    let enemy_king = board.king_sq[enemy] as usize;
                    eg += sign
                        * ((7 - t.dist[own_king][sq] as i32) * 2
                            + t.dist[enemy_king][promo_sq] as i32 * 2);
                }
                if t.pawn_attacks[enemy][sq] & own_pawns != 0 {
                    mg += sign * 6;
                    eg += sign * 5;
                }
            }
            for f in 0..8 {
                let cf = files[f];
                if cf > 1 {
                    mg -= sign * 12 * (cf - 1);
                    eg -= sign * 18 * (cf - 1);
                }
                if cf > 0 && own_pawns & t.adjacent_files[f] == 0 {
                    mg -= sign * 14 * cf;
                    eg -= sign * 16 * cf;
                }
            }
        }

        if board.bb[base + BISHOP].count_ones() >= 2 {
            mg += sign * 25;
            eg += sign * 45;
        }

        let mut minor_att = 0u64;
        let mut rook_att = 0u64;
        for p in [KNIGHT, BISHOP, ROOK, QUEEN] {
            let mut bb = board.bb[base + p];
            if bb == 0 {
                continue;
            }
            phase += PHASE_VALUE[p] * bb.count_ones() as i32;
            while bb != 0 {
                let sq = bb.trailing_zeros() as usize;
                bb &= bb - 1;
                let idx = sq ^ pst_flip;
                mg += sign * t.pst_mg[p][idx];
                eg += sign * t.pst_eg[p][idx];
                let att = match p {
                    KNIGHT => t.knight_attacks[sq],
                    BISHOP => t.bishop_attacks(sq, board.all),
                    ROOK => t.rook_attacks(sq, board.all),
                    _ => t.bishop_attacks(sq, board.all) | t.rook_attacks(sq, board.all),
                };
                let mobility = (att & !own_occ & !enemy_pawn_att).count_ones() as i32;
                mg += sign * MOB_MG[p] * mobility;
                eg += sign * MOB_EG[p] * mobility;
                if p == KNIGHT || p == BISHOP {
                    minor_att |= att;
                } else if p == ROOK {
                    rook_att |= att;
                }

                if att & t.king_ring[board.king_sq[enemy] as usize] != 0 {
                    danger[enemy] += ATTACK_WEIGHT[p];
                }

                if p == ROOK {
                    let f = sq % 8;
                    if own_pawns & t.file_mask[f] == 0 {
                        if enemy_pawns & t.file_mask[f] == 0 {
                            mg += sign * 18;
                            eg += sign * 8;
                        } else {
                            mg += sign * 9;
                            eg += sign * 4;
                        }
                    }
                    let rel_rank = if color == 0 { sq / 8 } else { 7 - sq / 8 };
                    if rel_rank == 6 {
                        mg += sign * 18;
                        eg += sign * 28;
                    }
                } else if p == KNIGHT {
                    let rel_rank = if color == 0 { sq / 8 } else { 7 - sq / 8 };
                    if (3..=5).contains(&rel_rank)
                        && enemy_pawn_att & (1u64 << sq) == 0
                        && t.pawn_attacks[enemy][sq] & own_pawns != 0
                    {
                        mg += sign * 14;
                        eg += sign * 8;
                    }
                }
            }
        }

        let eb = enemy * 6;
        let enemy_minors = board.bb[eb + KNIGHT] | board.bb[eb + BISHOP];
        let enemy_rooks = board.bb[eb + ROOK];
        let enemy_queens = board.bb[eb + QUEEN];
        let pawn_minor = (pawn_att[color] & enemy_minors).count_ones() as i32;
        let pawn_rook = (pawn_att[color] & enemy_rooks).count_ones() as i32;
        let pawn_queen = (pawn_att[color] & enemy_queens).count_ones() as i32;
        let minor_rook = (minor_att & enemy_rooks).count_ones() as i32;
        let minor_queen = (minor_att & enemy_queens).count_ones() as i32;
        let rook_queen = (rook_att & enemy_queens).count_ones() as i32;
        mg += sign
            * (pawn_minor * 25
                + pawn_rook * 45
                + pawn_queen * 55
                + minor_rook * 25
                + minor_queen * 20
                + rook_queen * 15);
        eg += sign
            * (pawn_minor * 15
                + pawn_rook * 30
                + pawn_queen * 35
                + minor_rook * 20
                + minor_queen * 15
                + rook_queen * 10);

        let ksq = board.king_sq[color] as usize;
        let kidx = ksq ^ pst_flip;
        mg += sign * t.pst_mg[KING][kidx];
        eg += sign * t.pst_eg[KING][kidx];
    }
    let phase = phase.min(24);

    for color in 0..2 {
        let sign = if color == 0 { 1 } else { -1 };
        let enemy = color ^ 1;
        let king = board.king_sq[color] as usize;
        let ring = t.king_ring[king];
        let pawn_attackers = (pawn_att[enemy] & ring).count_ones() as i32;
        let d = (danger[color] + pawn_attackers).clamp(0, 10) as usize;
        mg -= sign * KING_DANGER[d];

        let kr = king / 8;
        let kf = king % 8;
        let rel_rank = if color == 0 { kr } else { 7 - kr };
        if rel_rank <= 2 {
            let dir: i32 = if color == 0 { 1 } else { -1 };
            let own_pawns = board.bb[color * 6 + PAWN];
            let enemy_pawns = board.bb[enemy * 6 + PAWN];
            let mut pen = 0i32;
            for df in -1i32..=1 {
                let f = kf as i32 + df;
                if !(0..8).contains(&f) {
                    continue;
                }
                let f = f as usize;
                let r1 = kr as i32 + dir;
                let r2 = kr as i32 + 2 * dir;
                let mut has1 = false;
                let mut has2 = false;
                if (0..8).contains(&r1) {
                    let sq = r1 as usize * 8 + f;
                    has1 = own_pawns & (1u64 << sq) != 0;
                }
                if (0..8).contains(&r2) {
                    let sq = r2 as usize * 8 + f;
                    has2 = own_pawns & (1u64 << sq) != 0;
                }
                if has1 {
                } else if has2 {
                    pen += 8;
                } else {
                    pen += 18;
                }
                if own_pawns & t.file_mask[f] == 0 {
                    if enemy_pawns & t.file_mask[f] == 0 {
                        pen += 18;
                    } else {
                        pen += 8;
                    }
                }
            }
            mg -= sign * pen;
        }
    }

    let score = (mg * phase + eg * (24 - phase)) / 24;
    if board.side == WHITE {
        score + 10
    } else {
        -score + 10
    }
}
