//! Compile-time tables: rays, leaper/pawn attacks, file and shield masks,
//! Zobrist keys, castling masks and piece-square tables.
//!
//! Square index: 0 = a1 ... 7 = h1, 8 = a2 ... 63 = h8 (rank * 8 + file).

pub const WHITE: usize = 0;
pub const BLACK: usize = 1;

pub const PAWN: usize = 0;
pub const KNIGHT: usize = 1;
pub const BISHOP: usize = 2;
pub const ROOK: usize = 3;
pub const QUEEN: usize = 4;
pub const KING: usize = 5;

pub const FILE_A: u64 = 0x0101_0101_0101_0101;
pub const FILE_H: u64 = FILE_A << 7;
pub const RANK_1: u64 = 0xFF;
pub const RANK_8: u64 = 0xFF << 56;

/// Direction steps: 0 N, 1 NE, 2 E, 3 SE, 4 S, 5 SW, 6 W, 7 NW.
const DF: [i32; 8] = [0, 1, 1, 1, 0, -1, -1, -1];
const DR: [i32; 8] = [1, 1, 0, -1, -1, -1, 0, 1];
/// Rays whose square index grows along the ray (nearest blocker = lowest set bit).
pub const POSITIVE: [bool; 8] = [true, true, true, false, false, false, false, true];

const fn build_rays() -> [[u64; 64]; 8] {
    let mut rays = [[0u64; 64]; 8];
    let mut d: usize = 0;
    while d < 8 {
        let mut sq: usize = 0;
        while sq < 64 {
            let mut f = (sq % 8) as i32 + DF[d];
            let mut r = (sq / 8) as i32 + DR[d];
            let mut bb = 0u64;
            while f >= 0 && f < 8 && r >= 0 && r < 8 {
                bb |= 1u64 << (r * 8 + f);
                f += DF[d];
                r += DR[d];
            }
            rays[d][sq] = bb;
            sq += 1;
        }
        d += 1;
    }
    rays
}
pub const RAYS: [[u64; 64]; 8] = build_rays();

const fn build_steps(df: [i32; 8], dr: [i32; 8]) -> [u64; 64] {
    let mut t = [0u64; 64];
    let mut sq: usize = 0;
    while sq < 64 {
        let f = (sq % 8) as i32;
        let r = (sq / 8) as i32;
        let mut bb = 0u64;
        let mut d: usize = 0;
        while d < 8 {
            let nf = f + df[d];
            let nr = r + dr[d];
            if nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
                bb |= 1u64 << (nr * 8 + nf);
            }
            d += 1;
        }
        t[sq] = bb;
        sq += 1;
    }
    t
}
pub const KNIGHT_ATT: [u64; 64] =
    build_steps([1, 2, 2, 1, -1, -2, -2, -1], [2, 1, -1, -2, -2, -1, 1, 2]);
pub const KING_ATT: [u64; 64] = build_steps(DF, DR);

const fn build_pawn_att() -> [[u64; 64]; 2] {
    let mut t = [[0u64; 64]; 2];
    let mut sq: usize = 0;
    while sq < 64 {
        let f = (sq % 8) as i32;
        let r = (sq / 8) as i32;
        let mut up = 0u64;
        let mut down = 0u64;
        if r < 7 {
            if f > 0 {
                up |= 1u64 << ((r + 1) * 8 + f - 1);
            }
            if f < 7 {
                up |= 1u64 << ((r + 1) * 8 + f + 1);
            }
        }
        if r > 0 {
            if f > 0 {
                down |= 1u64 << ((r - 1) * 8 + f - 1);
            }
            if f < 7 {
                down |= 1u64 << ((r - 1) * 8 + f + 1);
            }
        }
        t[WHITE][sq] = up;
        t[BLACK][sq] = down;
        sq += 1;
    }
    t
}
/// `PAWN_ATT[c][sq]` = squares attacked by a pawn of colour `c` standing on `sq`.
pub const PAWN_ATT: [[u64; 64]; 2] = build_pawn_att();

const fn build_files() -> [u64; 8] {
    let mut t = [0u64; 8];
    let mut f: usize = 0;
    while f < 8 {
        t[f] = FILE_A << f;
        f += 1;
    }
    t
}
pub const FILES: [u64; 8] = build_files();

const fn build_adj_files() -> [u64; 8] {
    let mut t = [0u64; 8];
    let mut f: usize = 0;
    while f < 8 {
        let mut m = 0u64;
        if f > 0 {
            m |= FILE_A << (f - 1);
        }
        if f < 7 {
            m |= FILE_A << (f + 1);
        }
        t[f] = m;
        f += 1;
    }
    t
}
pub const ADJ_FILES: [u64; 8] = build_adj_files();

/// Squares on the same or adjacent files strictly ahead of `sq` (for passed-pawn tests).
const fn build_passed() -> [[u64; 64]; 2] {
    let mut t = [[0u64; 64]; 2];
    let mut sq: usize = 0;
    while sq < 64 {
        let f = (sq % 8) as i32;
        let r = (sq / 8) as i32;
        let mut rr: i32 = 0;
        while rr < 8 {
            let mut ff: i32 = f - 1;
            while ff <= f + 1 {
                if ff >= 0 && ff < 8 {
                    if rr > r {
                        t[WHITE][sq] |= 1u64 << (rr * 8 + ff);
                    }
                    if rr < r {
                        t[BLACK][sq] |= 1u64 << (rr * 8 + ff);
                    }
                }
                ff += 1;
            }
            rr += 1;
        }
        sq += 1;
    }
    t
}
pub const PASSED: [[u64; 64]; 2] = build_passed();

/// Pawn-shield squares: the two ranks in front of a king on `sq`, files f-1..f+1.
const fn build_shield() -> [[u64; 64]; 2] {
    let mut t = [[0u64; 64]; 2];
    let mut sq: usize = 0;
    while sq < 64 {
        let f = (sq % 8) as i32;
        let r = (sq / 8) as i32;
        let mut rr: i32 = 0;
        while rr < 8 {
            let mut ff: i32 = f - 1;
            while ff <= f + 1 {
                if ff >= 0 && ff < 8 {
                    if rr == r + 1 || rr == r + 2 {
                        t[WHITE][sq] |= 1u64 << (rr * 8 + ff);
                    }
                    if rr == r - 1 || rr == r - 2 {
                        t[BLACK][sq] |= 1u64 << (rr * 8 + ff);
                    }
                }
                ff += 1;
            }
            rr += 1;
        }
        sq += 1;
    }
    t
}
pub const SHIELD: [[u64; 64]; 2] = build_shield();

const fn mix(x: u64) -> u64 {
    let mut z = x;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}
const fn rnd(i: u64) -> u64 {
    mix(i.wrapping_mul(0x9E37_79B9_7F4A_7C15).wrapping_add(0x2545_F491_4F6C_DD1D))
}

const fn build_piece_keys() -> [[[u64; 64]; 6]; 2] {
    let mut t = [[[0u64; 64]; 6]; 2];
    let mut c: usize = 0;
    while c < 2 {
        let mut k: usize = 0;
        while k < 6 {
            let mut s: usize = 0;
            while s < 64 {
                t[c][k][s] = rnd((c * 384 + k * 64 + s) as u64 + 1);
                s += 1;
            }
            k += 1;
        }
        c += 1;
    }
    t
}
pub const PIECE_KEYS: [[[u64; 64]; 6]; 2] = build_piece_keys();
pub const SIDE_KEY: u64 = rnd(1000);

const fn build_castle_keys() -> [u64; 16] {
    let mut t = [0u64; 16];
    let mut i: usize = 0;
    while i < 16 {
        t[i] = rnd(2000 + i as u64);
        i += 1;
    }
    t
}
pub const CASTLE_KEYS: [u64; 16] = build_castle_keys();

const fn build_ep_keys() -> [u64; 8] {
    let mut t = [0u64; 8];
    let mut i: usize = 0;
    while i < 8 {
        t[i] = rnd(3000 + i as u64);
        i += 1;
    }
    t
}
pub const EP_KEYS: [u64; 8] = build_ep_keys();

/// Castling-rights bits: 1 = K, 2 = Q, 4 = k, 8 = q. Mask applied per touched square.
const fn build_castle_mask() -> [u8; 64] {
    let mut t = [15u8; 64];
    t[0] = 15 & !2;
    t[7] = 15 & !1;
    t[4] = 15 & !3;
    t[56] = 15 & !8;
    t[63] = 15 & !4;
    t[60] = 15 & !12;
    t
}
pub const CASTLE_MASK: [u8; 64] = build_castle_mask();

pub const MG_VAL: [i32; 6] = [82, 337, 365, 477, 1025, 0];
pub const EG_VAL: [i32; 6] = [94, 281, 297, 512, 936, 0];
pub const PHASE_W: [i32; 6] = [0, 1, 1, 2, 4, 0];

// Piece-square tables, written rank 8 first (visual order). White reads index
// sq ^ 56, black reads index sq.

pub const MG_PST: [[i32; 64]; 6] = [PAWN_MG, KNIGHT_MG, BISHOP_MG, ROOK_MG, QUEEN_MG, KING_MG];
pub const EG_PST: [[i32; 64]; 6] = [PAWN_EG, KNIGHT_EG, BISHOP_EG, ROOK_EG, QUEEN_EG, KING_EG];

const PAWN_MG: [i32; 64] = [
    0, 0, 0, 0, 0, 0, 0, 0, //
    98, 134, 61, 95, 68, 126, 34, -11, //
    -6, 7, 26, 31, 65, 56, 25, -20, //
    -14, 13, 6, 21, 23, 12, 17, -23, //
    -27, -2, -5, 12, 17, 6, 10, -25, //
    -26, -4, -4, -10, 3, 3, 33, -12, //
    -35, -1, -20, -23, -15, 24, 38, -22, //
    0, 0, 0, 0, 0, 0, 0, 0,
];
const PAWN_EG: [i32; 64] = [
    0, 0, 0, 0, 0, 0, 0, 0, //
    178, 173, 158, 134, 147, 132, 165, 187, //
    94, 100, 85, 67, 56, 53, 82, 84, //
    32, 24, 13, 5, -2, 4, 17, 17, //
    13, 9, -3, -7, -7, -8, 3, -1, //
    4, 7, -6, 1, 0, -5, -1, -8, //
    13, 8, 8, 10, 13, 0, 2, -7, //
    0, 0, 0, 0, 0, 0, 0, 0,
];
const KNIGHT_MG: [i32; 64] = [
    -167, -89, -34, -49, 61, -97, -15, -107, //
    -73, -41, 72, 36, 23, 62, 7, -17, //
    -47, 60, 37, 65, 84, 129, 73, 44, //
    -9, 17, 19, 53, 37, 69, 18, 22, //
    -13, 4, 16, 13, 28, 19, 21, -8, //
    -23, -9, 12, 10, 19, 17, 25, -16, //
    -29, -53, -12, -3, -1, 18, -14, -19, //
    -105, -21, -58, -33, -17, -28, -19, -23,
];
const KNIGHT_EG: [i32; 64] = [
    -50, -40, -30, -30, -30, -30, -40, -50, //
    -40, -20, 0, 5, 5, 0, -20, -40, //
    -30, 5, 10, 15, 15, 10, 5, -30, //
    -30, 0, 15, 20, 20, 15, 0, -30, //
    -30, 5, 15, 20, 20, 15, 5, -30, //
    -30, 0, 10, 15, 15, 10, 0, -30, //
    -40, -20, 0, 0, 0, 0, -20, -40, //
    -50, -40, -30, -30, -30, -30, -40, -50,
];
const BISHOP_MG: [i32; 64] = [
    -29, 4, -82, -37, -25, -42, 7, -8, //
    -26, 16, -18, -13, 30, 59, 18, -47, //
    -16, 37, 43, 40, 35, 50, 37, -2, //
    -4, 5, 19, 50, 37, 37, 7, -2, //
    -6, 13, 13, 26, 34, 12, 10, 4, //
    0, 15, 15, 15, 14, 27, 18, 10, //
    4, 15, 16, 0, 7, 21, 33, 1, //
    -33, -3, -14, -21, -13, -12, -39, -21,
];
const BISHOP_EG: [i32; 64] = [
    -14, -21, -11, -8, -7, -9, -17, -24, //
    -8, -4, 7, -12, -3, -13, -4, -14, //
    2, -8, 0, -1, -2, 6, 0, 4, //
    -3, 9, 12, 9, 14, 10, 3, 2, //
    -6, 3, 13, 19, 7, 10, -3, -9, //
    -12, -3, 8, 10, 13, 3, -7, -15, //
    -14, -18, -7, -1, 4, -9, -15, -27, //
    -23, -9, -23, -5, -9, -16, -5, -17,
];
const ROOK_MG: [i32; 64] = [
    32, 42, 32, 51, 63, 9, 31, 43, //
    27, 32, 58, 62, 80, 67, 26, 44, //
    -5, 19, 26, 36, 17, 45, 61, 16, //
    -24, -11, 7, 26, 24, 35, -8, -20, //
    -36, -26, -12, -1, 9, -7, 6, -23, //
    -45, -25, -16, -17, 3, 0, -5, -33, //
    -44, -16, -20, -9, -1, 11, -6, -71, //
    -19, -13, 1, 17, 16, 7, -37, -26,
];
const ROOK_EG: [i32; 64] = [
    13, 10, 18, 15, 12, 12, 8, 5, //
    11, 13, 13, 11, -3, 3, 8, 3, //
    7, 7, 7, 5, 4, -3, -5, -3, //
    4, 3, 13, 1, 2, 1, -1, 2, //
    3, 5, 8, 4, -5, -6, -8, -11, //
    -4, 0, -5, -1, -7, -12, -8, -16, //
    -6, -6, 0, 2, -9, -9, -11, -3, //
    -9, 2, 3, -1, -5, -13, 4, -20,
];
const QUEEN_MG: [i32; 64] = [
    -28, 0, 29, 12, 59, 44, 43, 45, //
    -24, -39, -5, 1, -16, 57, 28, 54, //
    -13, -17, 7, 8, 29, 56, 47, 57, //
    -27, -27, -16, -16, -1, 17, -2, 1, //
    -9, -26, -9, -10, -2, -4, 3, -3, //
    -14, 2, -11, -2, -5, 2, 14, 5, //
    -35, -8, 11, 2, 8, 15, -3, 1, //
    -1, -18, -9, 10, -15, -25, -31, -50,
];
const QUEEN_EG: [i32; 64] = [
    -9, 22, 22, 27, 27, 19, 10, 20, //
    -17, 20, 32, 41, 58, 25, 30, 0, //
    -20, 6, 9, 49, 47, 35, 19, 9, //
    3, 22, 24, 45, 57, 40, 57, 36, //
    -18, 28, 19, 47, 31, 34, 39, 23, //
    -16, -27, 15, 6, 9, 17, 10, 5, //
    -22, -23, -30, -16, -16, -23, -36, -32, //
    -33, -28, -22, -43, -5, -32, -20, -41,
];
const KING_MG: [i32; 64] = [
    -65, 23, 16, -15, -56, -34, 2, 13, //
    29, -1, -20, -7, -8, -4, -38, -29, //
    -9, 24, 2, -16, -20, 6, 22, -22, //
    -17, -20, -12, -27, -30, -25, -14, -36, //
    -49, -1, -27, -39, -46, -44, -33, -51, //
    -14, -14, -22, -46, -44, -30, -15, -27, //
    1, 7, -8, -64, -43, -16, 9, 8, //
    -15, 36, 12, -54, 8, -28, 24, 14,
];
const KING_EG: [i32; 64] = [
    -74, -35, -18, -18, -11, 15, 4, -17, //
    -12, 17, 14, 17, 17, 38, 23, 11, //
    10, 17, 23, 15, 20, 45, 44, 13, //
    -8, 22, 24, 27, 26, 33, 26, 3, //
    -18, -4, 21, 24, 27, 23, 9, -11, //
    -19, -3, 11, 21, 23, 16, 7, -9, //
    -27, -11, 4, 13, 14, 4, -5, -17, //
    -53, -34, -21, -11, -28, -14, -24, -43,
];
