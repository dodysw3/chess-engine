//! Hand-written, tapered evaluation. Score is from the side to move's view.
//!
//! Terms: material + piece-square tables (incremental in `Board`), bishop pair,
//! pawn structure (isolated, doubled, passed), mobility, rooks on open and
//! 7th-rank files, king pawn shield, attacks on the enemy king zone, a tempo
//! bonus, and a mop-up term for winning endgames.

use crate::board::{bishop_attacks, rook_attacks, Board};
use crate::tables::*;

const TEMPO: i32 = 12;
const PASSED_MG: [i32; 8] = [0, 5, 10, 18, 32, 55, 90, 0];
const PASSED_EG: [i32; 8] = [0, 12, 22, 38, 65, 105, 165, 0];
/// Mobility weights per piece kind (index = kind), and the "baseline" count subtracted.
const MOB_MG: [i32; 6] = [0, 4, 5, 2, 1, 0];
const MOB_EG: [i32; 6] = [0, 4, 5, 3, 2, 0];
const MOB_BASE: [i32; 6] = [0, 4, 6, 6, 9, 0];
/// Weight of a piece's attack on the enemy king zone.
const ATTACK_W: [i32; 6] = [0, 2, 2, 3, 5, 0];

#[derive(Default)]
struct Side {
    mg: i32,
    eg: i32,
    att_n: i32,
    att_u: i32,
}

#[inline]
fn pawn_attack_set(pawns: u64, c: usize) -> u64 {
    if c == WHITE {
        ((pawns << 7) & !FILE_H) | ((pawns << 9) & !FILE_A)
    } else {
        ((pawns >> 7) & !FILE_A) | ((pawns >> 9) & !FILE_H)
    }
}

fn side_terms(b: &Board, us: usize) -> Side {
    let them = us ^ 1;
    let own_pawns = b.bb[us][PAWN];
    let their_pawns = b.bb[them][PAWN];
    let own_occ = b.occ[us];
    let occ = b.all();
    let their_pawn_att = pawn_attack_set(their_pawns, them);
    let ek = b.king_sq(them);
    let zone = KING_ATT[ek] | (1u64 << ek);

    let mut s = Side::default();
    if b.bb[us][BISHOP].count_ones() >= 2 {
        s.mg += 30;
        s.eg += 50;
    }

    // Pawns
    let mut p = own_pawns;
    while p != 0 {
        let sq = p.trailing_zeros() as usize;
        p &= p - 1;
        let f = sq % 8;
        let rel = if us == WHITE { sq / 8 } else { 7 - sq / 8 };
        if own_pawns & ADJ_FILES[f] == 0 {
            s.mg -= 10;
            s.eg -= 15;
        }
        if own_pawns & FILES[f] & !(1u64 << sq) != 0 {
            s.mg -= 6;
            s.eg -= 12;
        }
        if their_pawns & PASSED[us][sq] == 0 {
            s.mg += PASSED_MG[rel];
            s.eg += PASSED_EG[rel];
        }
    }

    // Pieces
    for kind in [KNIGHT, BISHOP, ROOK, QUEEN] {
        let mut pcs = b.bb[us][kind];
        while pcs != 0 {
            let sq = pcs.trailing_zeros() as usize;
            pcs &= pcs - 1;
            let att = match kind {
                KNIGHT => KNIGHT_ATT[sq],
                BISHOP => bishop_attacks(sq, occ),
                ROOK => rook_attacks(sq, occ),
                _ => bishop_attacks(sq, occ) | rook_attacks(sq, occ),
            };
            let mob = (att & !own_occ & !their_pawn_att).count_ones() as i32 - MOB_BASE[kind];
            s.mg += MOB_MG[kind] * mob;
            s.eg += MOB_EG[kind] * mob;

            let hit = att & zone;
            if hit != 0 {
                s.att_n += 1;
                s.att_u += ATTACK_W[kind] * hit.count_ones() as i32;
            }

            if kind == ROOK {
                let f = sq % 8;
                let rel = if us == WHITE { sq / 8 } else { 7 - sq / 8 };
                if own_pawns & FILES[f] == 0 {
                    if their_pawns & FILES[f] == 0 {
                        s.mg += 22;
                        s.eg += 10;
                    } else {
                        s.mg += 10;
                        s.eg += 6;
                    }
                }
                if rel == 6 {
                    s.mg += 8;
                    s.eg += 18;
                }
            }
        }
    }

    // King shelter (only while the king sits on its own back two ranks)
    let ks = b.king_sq(us);
    let rel_k = if us == WHITE { ks / 8 } else { 7 - ks / 8 };
    if rel_k <= 2 {
        let shield = (own_pawns & SHIELD[us][ks]).count_ones() as i32;
        s.mg += 12 * shield.min(3) - if shield == 0 { 20 } else { 0 };
    }
    s
}

#[inline]
fn attack_bonus(n: i32, u: i32) -> i32 {
    if n >= 2 {
        u * u / 4
    } else {
        0
    }
}

fn npm(b: &Board, c: usize) -> i32 {
    b.bb[c][KNIGHT].count_ones() as i32 * 320
        + b.bb[c][BISHOP].count_ones() as i32 * 330
        + b.bb[c][ROOK].count_ones() as i32 * 500
        + b.bb[c][QUEEN].count_ones() as i32 * 900
}

/// Pushes the defender's king to the edge and brings the attacker's king closer.
fn mop_up(b: &Board) -> i32 {
    let (wm, bm) = (npm(b, WHITE), npm(b, BLACK));
    let (winner, loser) = if wm - bm >= 300 && b.bb[BLACK][PAWN] == 0 {
        (WHITE, BLACK)
    } else if bm - wm >= 300 && b.bb[WHITE][PAWN] == 0 {
        (BLACK, WHITE)
    } else {
        return 0;
    };
    let wk = b.king_sq(winner);
    let lk = b.king_sq(loser);
    let (wf, wr) = ((wk % 8) as i32, (wk / 8) as i32);
    let (lf, lr) = ((lk % 8) as i32, (lk / 8) as i32);
    let cdist = (2 * lf - 7).abs().max((2 * lr - 7).abs());
    let kdist = (wf - lf).abs() + (wr - lr).abs();
    let v = 10 * cdist + 4 * (14 - kdist);
    if winner == WHITE {
        v
    } else {
        -v
    }
}

/// True when neither side can checkmate with the material on the board.
pub fn insufficient_material(b: &Board) -> bool {
    let heavy = b.bb[WHITE][PAWN]
        | b.bb[BLACK][PAWN]
        | b.bb[WHITE][ROOK]
        | b.bb[BLACK][ROOK]
        | b.bb[WHITE][QUEEN]
        | b.bb[BLACK][QUEEN];
    if heavy != 0 {
        return false;
    }
    let knights = (b.bb[WHITE][KNIGHT] | b.bb[BLACK][KNIGHT]).count_ones();
    let bishops = b.bb[WHITE][BISHOP] | b.bb[BLACK][BISHOP];
    if knights + bishops.count_ones() <= 1 {
        return true;
    }
    if knights == 0 {
        // Bishops only: drawn when every bishop sits on one colour.
        const LIGHT: u64 = 0x55AA_55AA_55AA_55AA;
        return bishops & LIGHT == 0 || bishops & !LIGHT == 0;
    }
    false
}

pub fn evaluate(b: &Board) -> i32 {
    let w = side_terms(b, WHITE);
    let k = side_terms(b, BLACK);
    let mg = b.mg + w.mg - k.mg + attack_bonus(w.att_n, w.att_u) - attack_bonus(k.att_n, k.att_u);
    let eg = b.eg + w.eg - k.eg + mop_up(b);
    let phase = b.phase.clamp(0, 24);
    let white_pov = (mg * phase + eg * (24 - phase)) / 24;
    if b.side == WHITE {
        white_pov + TEMPO
    } else {
        -white_pov + TEMPO
    }
}
