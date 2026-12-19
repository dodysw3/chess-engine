// glm-5.4-low-rust: a small alpha-beta chess engine speaking the JSON-lines
// protocol described in ENGINES.md. No external crates.
use std::cell::RefCell;
use std::io::{self, BufRead, Write};
use std::time::{Duration, Instant};

// ---------------------------------------------------------------- constants
const P: i8 = 1;
const N: i8 = 2;
const B: i8 = 3;
const R: i8 = 4;
const Q: i8 = 5;
const K: i8 = 6;

const VALUE: [i32; 7] = [0, 100, 320, 330, 500, 900, 20000];
const PHASE: [i32; 7] = [0, 0, 1, 1, 2, 4, 0];
const INF: i32 = 1_000_000;
const MATE: i32 = 30_000;
const MAX_PLY: usize = 96;
const MAX_DEPTH: i32 = 60;
const TT_BITS: u32 = 20;
const TT_SIZE: usize = 1 << TT_BITS;

const KNIGHT: [i32; 8] = [-33, -31, -18, -14, 14, 18, 31, 33];
const KING: [i32; 8] = [-17, -16, -15, -1, 1, 15, 16, 17];
const BISHOP: [i32; 4] = [-17, -15, 15, 17];
const ROOK: [i32; 4] = [-16, -1, 1, 16];

// move encoding: from | to<<8 | promo<<16 | flags | captured<<22 | piece<<25
const M_PROMO: u32 = 0x70000; // piece type, / 16
const F_CASTLE: u32 = 1 << 19;
const F_EP: u32 = 1 << 20;
const F_DOUBLE: u32 = 1 << 21;
const M_CORE: u32 = 0x3f_ffff; // identity bits, for comparing with TT move

#[inline]
fn m_from(m: u32) -> usize {
    (m & 0xff) as usize
}
#[inline]
fn m_to(m: u32) -> usize {
    ((m >> 8) & 0xff) as usize
}
#[inline]
fn m_cap(m: u32) -> usize {
    ((m >> 22) & 7) as usize
}
#[inline]
fn m_promo(m: u32) -> usize {
    ((m & M_PROMO) >> 16) as usize
}
#[inline]
fn is_quiet(m: u32) -> bool {
    m_cap(m) == 0 && m & M_PROMO == 0 && m & F_EP == 0
}

// TT flags
const TT_NONE: u8 = 0;
const TT_EXACT: u8 = 1;
const TT_LOWER: u8 = 2;
const TT_UPPER: u8 = 3;

#[derive(Clone, Copy)]
struct Undo {
    captured: i8,
    castling: u8,
    ep: i16,
    halfmove: u16,
    hash: u64,
    phk: u64,
}

#[inline]
fn is_pk(p: i8) -> bool {
    let t = t_of(p);
    t == 1 || t == 6
}

#[derive(Clone, Copy)]
struct Ptt {
    key: u64,
    mg: i32,
    eg: i32,
    used: bool,
}

#[derive(Clone, Copy)]
struct TtEntry {
    key: u64,
    mv: u32,
    score: i32,
    depth: i8,
    flag: u8,
}

impl TtEntry {
    const EMPTY: TtEntry = TtEntry { key: 0, mv: 0, score: 0, depth: -1, flag: TT_NONE };
}

#[inline]
fn t_of(p: i8) -> usize {
    (p as i32).unsigned_abs() as usize
}

#[inline]
fn pidx(p: i8) -> usize {
    (p + 6) as usize
}

#[inline]
fn valid(t: i32) -> bool {
    (t & 0x88) == 0
}

fn sq_name(sq: usize) -> String {
    let mut s = String::with_capacity(2);
    s.push((b'a' + (sq & 7) as u8) as char);
    s.push((b'1' + (sq >> 4) as u8) as char);
    s
}

/// splitmix64: returns (next seed, value)
const fn splitmix(mut seed: u64) -> (u64, u64) {
    seed = seed.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = seed;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    (seed, z ^ (z >> 31))
}

const fn zinit() -> ([[u64; 128]; 13], u64, [u64; 16]) {
    let mut seed = 0x1234_5678_9ABC_DEF0u64;
    let mut pc = [[0u64; 128]; 13];
    let mut i = 0;
    while i < 13 {
        let mut j = 0;
        while j < 128 {
            (seed, pc[i][j]) = splitmix(seed);
            j += 1;
        }
        i += 1;
    }
    (seed, _) = splitmix(seed); // reserved
    let side;
    (seed, side) = splitmix(seed);
    let mut castle = [0u64; 16];
    let mut k = 0;
    while k < 16 {
        (seed, castle[k]) = splitmix(seed);
        k += 1;
    }
    (pc, side, castle)
}

// ---------------------------------------------------------------- PSTs
// Written from white's point of view with index 0 = a8.
const PAWN_MG: [i32; 64] = [
    0, 0, 0, 0, 0, 0, 0, 0, 98, 134, 61, 95, 68, 126, 34, -11, -6, 7, 26, 31, 65, 56, 25, -20, -14,
    13, 6, 21, 23, 12, 17, -23, -27, -2, -5, 12, 17, 6, 10, -25, -26, -4, -4, -10, 3, 3, 33, -20,
    -35, -1, -20, -23, -15, 24, 38, -22, 0, 0, 0, 0, 0, 0, 0, 0,
];
const PAWN_EG: [i32; 64] = [
    0, 0, 0, 0, 0, 0, 0, 0, 90, 105, 135, 175, 160, 155, 130, 116, 26, 34, 50, 83, 81, 71, 41, 23,
    0, 10, 16, 48, 56, 34, -3, -4, -10, -2, 8, 32, 42, 25, -8, -13, -14, -3, 5, 24, 29, 9, -6, -16,
    -21, -13, -5, 10, 17, -1, -16, -24, 0, 0, 0, 0, 0, 0, 0, 0,
];
const KNIGHT_MG: [i32; 64] = [
    -167, -89, -34, -49, 61, -97, -15, -107, -73, -41, 72, 36, 23, 62, 7, -17, -47, 60, 37, 65,
    84, 129, 73, 44, -9, 17, 19, 53, 37, 69, 18, 22, -13, 4, 16, 13, 28, 19, 21, -8, -23, -9, 12,
    10, 19, 17, 25, -16, -29, -53, -12, -3, -1, 18, -14, -19, -105, -21, -58, -33, -17, -28, -19,
    -23,
];
const KNIGHT_EG: [i32; 64] = [
    -58, -38, -13, -28, -31, -27, -63, -99, -25, -8, -25, -2, -9, -25, -24, -52, -24, -20, 10, 9,
    -1, -9, -19, -41, -17, 3, 22, 22, 22, 11, 8, -18, -18, -6, 16, 25, 16, 17, 4, -18, -23, -3,
    -1, 15, 10, -3, -20, -22, -42, -20, -10, -5, -2, -4, -19, -34, -29, -26, -12, -14, -9, -12,
    -33, -46,
];
const BISHOP_MG: [i32; 64] = [
    -29, 4, -82, -58, -51, -27, -33, -32, -10, -4, -30, -41, -41, -24, -5, -9, -18, -6, 4, -10,
    -12, -4, -9, -23, -13, -3, 1, -11, -14, -13, -6, -10, -18, -1, -8, -7, -7, -9, -2, -15, -23,
    -1, 4, -3, -1, -3, -11, -19, -26, -5, -10, -9, -8, -10, -10, -22, -38, -14, -16, -20, -22, -21,
    -31, -34,
];
const BISHOP_EG: [i32; 64] = [
    -14, -21, -11, -8, -7, -9, -17, -24, -8, -4, 7, -12, -3, -13, -4, -14, 2, -8, 0, -1, -2, 6, 0,
    -4, -3, 9, 12, 9, 14, 10, 3, 2, -6, 3, 13, 19, 7, 10, -3, -9, -12, -3, 8, 10, 13, 3, -7, -15,
    -14, -18, -7, -1, 4, -9, -15, -27, -23, -9, -23, -5, -9, -16, -5, -17,
];
const ROOK_MG: [i32; 64] = [
    32, 42, 32, 51, 63, 9, 31, 43, 27, 32, 58, 62, 80, 67, 26, 44, -5, 19, 26, 36, 17, 45, 61,
    16, -24, -11, 7, 26, 24, 35, -8, -20, -36, -26, -12, -1, 9, -7, 6, -23, -45, -25, -16, -17, 3,
    0, -5, -33, -44, -16, -20, -9, -1, 11, -6, -71, -19, -13, 1, 17, 16, 7, -37, -26,
];
const ROOK_EG: [i32; 64] = [
    13, 10, 18, 15, 12, 12, 8, 5, 11, 13, 13, 11, -3, 3, 8, 3, 7, 7, 7, 5, 4, -3, -5, -3, 4, 3,
    13, 1, 2, 1, -1, 2, 3, 5, 8, 4, -5, -6, -8, -11, -4, 0, -5, -1, -7, -12, -8, -16, -6, -6, 0,
    2, -9, -9, -11, -3, -9, 2, 3, -1, -5, -13, 4, -20,
];
const QUEEN_MG: [i32; 64] = [
    -28, 0, 29, 12, 59, 44, 43, 45, -24, -39, -5, 1, -16, 57, 28, 54, -13, -17, 7, 8, 29, 56,
    47, 57, -27, -27, -16, -16, -1, 17, -2, 1, -9, -26, -9, -10, -2, -4, 3, -3, -14, 2, -11, -2,
    -5, 2, 14, 5, -35, -8, 11, 2, 8, 15, -3, 1, -1, -18, -9, 10, -15, -25, -31, -50,
];
const QUEEN_EG: [i32; 64] = [
    -9, 22, 22, 27, 27, 19, 10, 20, -17, 20, 32, 41, 58, 25, 30, 0, -20, 6, 9, 49, 47, 35, 19, 9,
    3, 22, 24, 45, 57, 40, 57, 36, -18, 28, 19, 47, 31, 34, 39, 23, -16, -27, 15, 6, 9, 17, 10,
    5, -22, -23, -30, -16, -16, -23, -36, -32, -33, -28, -22, -43, -5, -32, -20, -41,
];
const KING_MG: [i32; 64] = [
    -65, 23, 16, -15, -56, -34, 2, 13, 29, -1, -20, -7, -8, -4, -38, -29, -9, 24, 2, -16, -20,
    6, 22, -22, -17, -20, -12, -27, -30, -25, -14, -36, -49, -1, -27, -39, -46, -44, -33, -51,
    -14, -14, -22, -46, -44, -30, -15, -27, 1, 7, -8, -64, -43, -16, 9, 8, -15, 36, 12, -54, 8,
    -28, 24, 14,
];
const KING_EG: [i32; 64] = [
    -74, -35, -18, -18, -11, 15, 4, -17, -12, 17, 14, 17, 17, 38, 23, 11, 10, 17, 23, 15, 20,
    45, 44, 13, -8, 22, 24, 27, 26, 33, 26, 3, -18, -4, 21, 24, 27, 23, 9, -11, -19, -3, 11, 21,
    23, 16, 7, -9, -27, -11, 4, 13, 14, 4, -5, -17, -53, -34, -21, -11, -28, -14, -24, -43,
];

const PASSED: [i32; 8] = [0, 5, 10, 20, 35, 60, 100, 0];
static ZTABLES: ([[u64; 128]; 13], u64, [u64; 16]) = zinit();

/// pst[phase][piece type][0x88 square], from white's point of view.
const fn build_pst() -> [[[i32; 128]; 7]; 2] {
    let src: [[i32; 64]; 14] = [
        [0; 64], PAWN_MG, KNIGHT_MG, BISHOP_MG, ROOK_MG, QUEEN_MG, KING_MG, [0; 64], PAWN_EG,
        KNIGHT_EG, BISHOP_EG, ROOK_EG, QUEEN_EG, KING_EG,
    ];
    let mut pst = [[[0i32; 128]; 7]; 2];
    let mut t = 1;
    while t < 7 {
        let mut r = 0;
        while r < 8 {
            let mut f = 0;
            while f < 8 {
                let sq = (7 - r) * 16 + f;
                pst[0][t][sq] = src[t][r * 8 + f];
                pst[1][t][sq] = src[t + 7][r * 8 + f];
                f += 1;
            }
            r += 1;
        }
        t += 1;
    }
    pst
}

static PST: [[[i32; 128]; 7]; 2] = build_pst();

fn cr_masks() -> [u8; 128] {
    let mut m = [15u8; 128];
    m[0] = 13; // a1: lose Q
    m[4] = 12; // e1: lose K+Q
    m[7] = 14; // h1: lose K
    m[112] = 7; // a8
    m[116] = 3; // e8
    m[119] = 11; // h8
    m
}

// ---------------------------------------------------------------- board
struct Pos {
    board: [i8; 128],
    side: i8, // 1 = white, -1 = black
    castling: u8,
    ep: i16, // -1 = none
    halfmove: u16,
    king: [usize; 2], // [white, black]
    hash: u64,
    phk: u64, // hash of the pawns and kings only (pawn-cache key)
    hist: Vec<u64>,
    moves: Vec<u32>,
    mask: [u8; 128],
}

impl Pos {
    fn new() -> Pos {
        Pos {
            board: [0; 128],
            side: 1,
            castling: 0,
            ep: -1,
            halfmove: 0,
            king: [4, 116],
            hash: 0,
            phk: 0,
            hist: Vec::with_capacity(1024),
            moves: Vec::with_capacity(1024),
            mask: cr_masks(),
        }
    }

    fn set_fen(&mut self, fen: &str) -> Result<(), String> {
        let f: Vec<&str> = fen.split_whitespace().collect();
        if f.len() < 2 {
            return Err("bad fen".into());
        }
        self.board = [0; 128];
        self.castling = 0;
        self.ep = -1;
        self.halfmove = 0;
        self.hist.clear();
        self.moves.clear();
        let mut r: i32 = 7;
        let mut file: i32 = 0;
        for c in f[0].chars() {
            match c {
                '/' => {
                    r -= 1;
                    file = 0;
                }
                '1'..='8' => file += c as i32 - '0' as i32,
                _ => {
                    let t = match c.to_ascii_uppercase() {
                        'P' => P,
                        'N' => N,
                        'B' => B,
                        'R' => R,
                        'Q' => Q,
                        'K' => K,
                        _ => return Err("bad fen piece".into()),
                    };
                    let p = if c.is_uppercase() { t } else { -t };
                    if r < 0 || file > 7 {
                        return Err("bad fen board".into());
                    }
                    self.board[(r * 16 + file) as usize] = p;
                    file += 1;
                }
            }
        }
        self.side = if f[1].starts_with('w') { 1 } else { -1 };
        if f.len() > 2 && f[2] != "-" {
            for c in f[2].chars() {
                match c {
                    'K' => self.castling |= 1,
                    'Q' => self.castling |= 2,
                    'k' => self.castling |= 4,
                    'q' => self.castling |= 8,
                    _ => {}
                }
            }
        }
        if f.len() > 3 && f[3] != "-" {
            let b = f[3].as_bytes();
            if b.len() == 2 {
                self.ep = ((b[1] - b'1') as i16) * 16 + (b[0] - b'a') as i16;
            }
        }
        if f.len() > 4 {
            self.halfmove = f[4].parse().unwrap_or(0);
        }
        for sq in 0..128usize {
            if sq & 0x88 != 0 {
                continue;
            }
            if self.board[sq] == K {
                self.king[0] = sq;
            } else if self.board[sq] == -K {
                self.king[1] = sq;
            }
        }
        let mut h = 0u64;
        for sq in 0..128usize {
            if sq & 0x88 != 0 {
                continue;
            }
            let p = self.board[sq];
            if p != 0 {
                h ^= self.z(p, sq);
            }
        }
        if self.side < 0 {
            h ^= ZTABLES.1;
        }
        h ^= ZTABLES.2[self.castling as usize];
        self.hash = h;
        let mut pk = 0u64;
        for sq in 0..128usize {
            if sq & 0x88 != 0 {
                continue;
            }
            let p = self.board[sq];
            if is_pk(p) {
                pk ^= self.z(p, sq);
            }
        }
        self.phk = pk;
        Ok(())
    }

    #[inline]
    fn z(&self, p: i8, sq: usize) -> u64 {
        ZTABLES.0[pidx(p)][sq]
    }

    fn attacked(&self, sq: usize, by: i8) -> bool {
        let s = sq as i32;
        let b = &self.board;
        for d in [15, 17] {
            let t = s - d * by as i32;
            if valid(t) && b[t as usize] == P * by {
                return true;
            }
        }
        for d in KNIGHT {
            let t = s + d;
            if valid(t) && b[t as usize] == N * by {
                return true;
            }
        }
        for d in KING {
            let t = s + d;
            if valid(t) && b[t as usize] == K * by {
                return true;
            }
        }
        for d in BISHOP {
            let mut t = s + d;
            while valid(t) {
                let p = b[t as usize];
                if p != 0 {
                    let a = t_of(p);
                    if p * by > 0 && (a == 3 || a == 5) {
                        return true;
                    }
                    break;
                }
                t += d;
            }
        }
        for d in ROOK {
            let mut t = s + d;
            while valid(t) {
                let p = b[t as usize];
                if p != 0 {
                    let a = t_of(p);
                    if p * by > 0 && (a == 4 || a == 5) {
                        return true;
                    }
                    break;
                }
                t += d;
            }
        }
        false
    }

    #[inline]
    fn in_check(&self) -> bool {
        self.attacked(self.king[(self.side < 0) as usize], -self.side)
    }

    /// Pseudo-legal moves (legality is tested by make + king-attack check).
    fn gen_moves(&self, caps_only: bool, out: &mut Vec<u32>) {
        out.clear();
        let s = self.side;
        let b = &self.board;
        let ep = self.ep;
        for from in 0..128usize {
            if from & 0x88 != 0 {
                continue;
            }
            let p = b[from];
            if p * s <= 0 {
                continue;
            }
            let t = t_of(p);
            let f = from as i32;
            let mut push = |to: i32, promo: usize, flags: u32, cap: i8| {
                out.push(
                    from as u32
                        | ((to as u32) << 8)
                        | ((promo as u32) << 16)
                        | flags
                        | ((t_of(cap) as u32) << 22)
                        | ((t as u32) << 25),
                );
            };
            match t {
                1 => {
                    let fwd = 16 * s as i32;
                    let promo_rank = if s > 0 { 7 } else { 0 };
                    let one = f + fwd;
                    if b[one as usize] == 0 && (!caps_only || (one >> 4) == promo_rank) {
                        if (one >> 4) == promo_rank {
                            for pr in [5usize, 4, 3, 2] {
                                push(one, pr, 0, 0);
                            }
                        } else {
                            push(one, 0, 0, 0);
                            let start = if s > 0 { 1 } else { 6 };
                            let two = one + fwd;
                            if (f >> 4) == start && b[two as usize] == 0 {
                                push(two, 0, F_DOUBLE, 0);
                            }
                        }
                    }
                    for d in [fwd - 1, fwd + 1] {
                        let to = f + d;
                        if !valid(to) {
                            continue;
                        }
                        let q = b[to as usize];
                        let is_ep = to as i16 == ep;
                        if q * s < 0 || is_ep {
                            let flags = if is_ep { F_EP } else { 0 };
                            if (to >> 4) == promo_rank {
                                for pr in [5usize, 4, 3, 2] {
                                    push(to, pr, flags, q);
                                }
                            } else {
                                push(to, 0, flags, q);
                            }
                        }
                    }
                }
                2 => {
                    if caps_only {
                        continue;
                    }
                    for d in KNIGHT {
                        let to = f + d;
                        if valid(to) && b[to as usize] * s <= 0 {
                            push(to, 0, 0, b[to as usize]);
                        }
                    }
                }
                6 => {
                    if caps_only {
                        continue;
                    }
                    for d in KING {
                        let to = f + d;
                        if valid(to) && b[to as usize] * s <= 0 {
                            push(to, 0, 0, b[to as usize]);
                        }
                    }
                }
                _ => {
                    let dirs: &[i32] = if t == 3 {
                        &BISHOP
                    } else if t == 4 {
                        &ROOK
                    } else {
                        &KING
                    };
                    for d in dirs {
                        let mut to = f + d;
                        while valid(to) {
                            let q = b[to as usize];
                            if q == 0 {
                                if !caps_only {
                                    push(to, 0, 0, 0);
                                }
                            } else {
                                if q * s < 0 {
                                    push(to, 0, 0, q);
                                }
                                break;
                            }
                            to += d;
                        }
                    }
                }
            }
        }
        if caps_only {
            return;
        }
        // castling
        if s > 0 && b[4] == K {
            if self.castling & 1 != 0
                && b[5] == 0
                && b[6] == 0
                && b[7] == R
                && !self.attacked(4, -s)
                && !self.attacked(5, -s)
                && !self.attacked(6, -s)
            {
                out.push(4 | 6 << 8 | F_CASTLE);
            }
            if self.castling & 2 != 0
                && b[3] == 0
                && b[2] == 0
                && b[1] == 0
                && b[0] == R
                && !self.attacked(4, -s)
                && !self.attacked(3, -s)
                && !self.attacked(2, -s)
            {
                out.push(4 | 2 << 8 | F_CASTLE);
            }
        } else if s < 0 && b[116] == -K {
            if self.castling & 4 != 0
                && b[117] == 0
                && b[118] == 0
                && b[119] == -R
                && !self.attacked(116, -s)
                && !self.attacked(117, -s)
                && !self.attacked(118, -s)
            {
                out.push(116 | 118 << 8 | F_CASTLE);
            }
            if self.castling & 8 != 0
                && b[115] == 0
                && b[114] == 0
                && b[113] == 0
                && b[112] == -R
                && !self.attacked(116, -s)
                && !self.attacked(115, -s)
                && !self.attacked(114, -s)
            {
                out.push(116 | 114 << 8 | F_CASTLE);
            }
        }
    }

    fn make(&mut self, m: u32) -> Undo {
        let from = m_from(m);
        let to = m_to(m);
        let s = self.side;
        let piece = self.board[from];
        let mut h = self.hash;
        let mut phk = self.phk;
        let undo = Undo {
            captured: self.board[to],
            castling: self.castling,
            ep: self.ep,
            halfmove: self.halfmove,
            hash: self.hash,
            phk: self.phk,
        };
        self.hist.push(h);
        self.moves.push(m);
        if undo.captured != 0 {
            h ^= self.z(undo.captured, to);
            if is_pk(undo.captured) {
                phk ^= self.z(undo.captured, to);
            }
        }
        h ^= self.z(piece, from) ^ self.z(piece, to);
        if is_pk(piece) {
            phk ^= self.z(piece, from) ^ self.z(piece, to);
        }
        self.board[from] = 0;
        self.board[to] = piece;
        h ^= ZTABLES.2[self.castling as usize];
        self.castling &= self.mask[from] & self.mask[to];
        h ^= ZTABLES.2[self.castling as usize];
        self.ep = -1;
        if m & F_DOUBLE != 0 {
            self.ep = (from as i16 + 16 * s as i16) as i16;
        } else if m & F_EP != 0 {
            let csq = (to as i32 - 16 * s as i32) as usize;
            h ^= self.z(self.board[csq], csq);
            phk ^= self.z(self.board[csq], csq);
            self.board[csq] = 0;
        } else if m & F_CASTLE != 0 {
            let (rf, rt) = if to > from { (from + 3, from + 1) } else { (from - 4, from - 1) };
            let rook = self.board[rf];
            self.board[rf] = 0;
            self.board[rt] = rook;
            h ^= self.z(rook, rf) ^ self.z(rook, rt);
        }
        let promo = m_promo(m) as i8;
        if promo != 0 {
            let np = s * promo;
            h ^= self.z(piece, to) ^ self.z(np, to);
            phk ^= self.z(piece, to);
            self.board[to] = np;
        }
        if t_of(piece) == 6 {
            self.king[(s < 0) as usize] = to;
        }
        if t_of(piece) == 1 || undo.captured != 0 || m & F_EP != 0 {
            self.halfmove = 0;
        } else {
            self.halfmove += 1;
        }
        self.side = -s;
        h ^= ZTABLES.1;
        self.hash = h;
        self.phk = phk;
        undo
    }

    fn unmake(&mut self, m: u32, u: Undo) {
        let from = m_from(m);
        let to = m_to(m);
        self.side = -self.side;
        let s = self.side;
        let mut piece = self.board[to];
        if m & M_PROMO != 0 {
            piece = s * P;
        }
        self.board[from] = piece;
        self.board[to] = u.captured;
        if m & F_EP != 0 {
            self.board[(to as i32 - 16 * s as i32) as usize] = -s * P;
        } else if m & F_CASTLE != 0 {
            let (rf, rt) = if to > from { (from + 3, from + 1) } else { (from - 4, from - 1) };
            self.board[rf] = self.board[rt];
            self.board[rt] = 0;
        }
        if t_of(piece) == 6 {
            self.king[(s < 0) as usize] = from;
        }
        self.castling = u.castling;
        self.ep = u.ep;
        self.halfmove = u.halfmove;
        self.hash = u.hash;
        self.phk = u.phk;
        self.hist.pop();
        self.moves.pop();
    }

    fn make_null(&mut self) -> i16 {
        self.hist.push(self.hash);
        self.moves.push(0);
        let e = self.ep;
        self.ep = -1;
        self.side = -self.side;
        self.hash ^= ZTABLES.1;
        e
    }

    fn unmake_null(&mut self, e: i16) {
        self.side = -self.side;
        self.hash ^= ZTABLES.1;
        self.ep = e;
        self.hist.pop();
        self.moves.pop();
    }

    fn is_repetition(&self) -> bool {
        let n = self.hist.len();
        if n < 2 {
            return false;
        }
        let lim = (self.halfmove as usize).min(n);
        let mut i = n - 2;
        let mut cnt = 2;
        loop {
            if self.hist[i] == self.hash {
                return true;
            }
            if i < 2 || cnt >= lim {
                return false;
            }
            i -= 2;
            cnt += 2;
        }
    }

    fn has_pieces(&self, s: i8) -> bool {
        for sq in 0..128usize {
            if sq & 0x88 == 0 {
                let p = self.board[sq] * s;
                if p >= 2 && p <= 5 {
                    return true;
                }
            }
        }
        false
    }

    /// Bitboard (0x88-indexed) of pieces of colour `by` attacking `sq`,
    /// given an occupancy bitboard (used by SEE, which does not make moves).
    fn attackers(&self, sq: usize, by: i8, occ: u128) -> u128 {
        let s = sq as i32;
        let b = &self.board;
        let mut atk = 0u128;
        for d in [15, 17] {
            let t = s - d * by as i32;
            if valid(t) && occ >> t & 1 == 1 && b[t as usize] == P * by {
                atk |= 1u128 << t;
            }
        }
        for d in KNIGHT {
            let t = s + d;
            if valid(t) && occ >> t & 1 == 1 && b[t as usize] == N * by {
                atk |= 1u128 << t;
            }
        }
        for d in KING {
            let t = s + d;
            if valid(t) && occ >> t & 1 == 1 && b[t as usize] == K * by {
                atk |= 1u128 << t;
            }
        }
        for d in BISHOP {
            let mut t = s + d;
            while valid(t) {
                if occ >> t & 1 == 1 {
                    let p = b[t as usize];
                    let a = t_of(p);
                    if p * by > 0 && (a == 3 || a == 5) {
                        atk |= 1u128 << t;
                    }
                    break;
                }
                t += d;
            }
        }
        for d in ROOK {
            let mut t = s + d;
            while valid(t) {
                if occ >> t & 1 == 1 {
                    let p = b[t as usize];
                    let a = t_of(p);
                    if p * by > 0 && (a == 4 || a == 5) {
                        atk |= 1u128 << t;
                    }
                    break;
                }
                t += d;
            }
        }
        atk
    }

    /// Static exchange evaluation of a capture or promotion: the material
    /// balance for the side to move if the captures on the target are played out.
    fn see(&self, m: u32) -> i32 {
        let to = m_to(m);
        let mut from = m_from(m);
        let mut occ = 0u128;
        for sq in 0..128usize {
            if sq & 0x88 == 0 && self.board[sq] != 0 {
                occ |= 1u128 << sq;
            }
        }
        let cap_sq = if m & F_EP != 0 {
            (to as i32 - 16 * self.side as i32) as usize
        } else {
            to
        };
        let mut gain = [0i32; 34];
        gain[0] = VALUE[t_of(self.board[cap_sq])]
            + if m & M_PROMO != 0 { VALUE[m_promo(m)] - VALUE[1] } else { 0 };
        occ &= !(1u128 << cap_sq);
        let mut side = self.side;
        let mut d = 0usize;
        loop {
            d += 1;
            occ |= 1u128 << to;
            occ ^= 1u128 << from;
            let ap = self.board[from];
            let mut v = VALUE[t_of(ap)];
            if t_of(ap) == 1 && ((to >> 4) == 7 || (to >> 4) == 0) {
                v += VALUE[5] - VALUE[1];
            }
            gain[d] = v - gain[d - 1];
            if (-gain[d - 1]).max(gain[d]) < 0 {
                break;
            }
            side = -side;
            let atk = self.attackers(to, side, occ);
            if atk == 0 {
                break;
            }
            // least valuable attacker
            let mut best_v = i32::MAX;
            let mut best_sq = from;
            for sq in 0..128usize {
                if atk >> sq & 1 == 1 {
                    let v = VALUE[t_of(self.board[sq])];
                    if v < best_v {
                        best_v = v;
                        best_sq = sq;
                    }
                }
            }
            from = best_sq;
        }
        while d > 0 {
            d -= 1;
            gain[d] = -(-gain[d]).max(gain[d + 1]);
        }
        gain[0]
    }

    /// The 9-square zone around a king (0x88-indexed bitboard).
    fn zone(k: usize) -> u128 {
        let mut z = 1u128 << k;
        for d in KING {
            let t = k as i32 + d;
            if valid(t) {
                z |= 1u128 << t;
            }
        }
        z
    }

    /// Number of squares a knight/bishop/rook/queen reaches (empty or enemy)
    /// and whether any of them lies in `zone`.
    fn piece_attacks(&self, sq: usize, p: i8, zone: u128) -> (i32, bool) {
        let b = &self.board;
        let sgn = if p > 0 { 1 } else { -1 };
        let mut n = 0;
        let mut hit = false;
        let f = sq as i32;
        if t_of(p) == 2 {
            for d in KNIGHT {
                let to = f + d;
                if valid(to) && b[to as usize] * sgn <= 0 {
                    n += 1;
                    hit |= zone >> to & 1 == 1;
                }
            }
            return (n, hit);
        }
        let dirs: &[i32] = if t_of(p) == 3 { &BISHOP } else if t_of(p) == 4 { &ROOK } else { &KING };
        for d in dirs {
            let mut to = f + d;
            while valid(to) {
                let q = b[to as usize];
                if q == 0 {
                    n += 1;
                    hit |= zone >> to & 1 == 1;
                } else {
                    if q * sgn < 0 {
                        n += 1;
                        hit |= zone >> to & 1 == 1;
                    }
                    break;
                }
                to += d;
            }
        }
        (n, hit)
    }

    /// Everything that depends only on pawns and kings: their PSTs, pawn
    /// structure and the king pawn shield. Cached by `phk`.
    fn pawn_eval(&self) -> (i32, i32) {
        let b = &self.board;
        let mut mg = 0i32;
        let mut eg = 0i32;
        let mut pawn_files = [[0i32; 8]; 2];
        for sq in 0..128usize {
            if sq & 0x88 != 0 {
                continue;
            }
            let p = b[sq];
            let t = t_of(p);
            if t != 1 && t != 6 {
                continue;
            }
            let w = p > 0;
            let sg = if w { 1 } else { -1 };
            let psq = if w { sq } else { sq ^ 0x70 };
            if t == 1 {
                pawn_files[!w as usize][sq & 7] += 1;
            }
            mg += sg * PST[0][t][psq];
            eg += sg * PST[1][t][psq];
        }
        for sq in 0..128usize {
            let p = b[sq];
            if sq & 0x88 != 0 || (p != P && p != -P) {
                continue;
            }
            let w = p > 0;
            let s: i32 = if w { 1 } else { -1 };
            let enemy_pawn = if w { -P } else { P };
            let fi = (sq & 7) as usize;
            let r = (sq >> 4) as i32;
            let (lo, hi) = if w { (r + 1, 8) } else { (0, r) };
            let mut blocked = false;
            'outer: for rr in lo..hi {
                for ff in (fi.max(1) - 1)..=(fi.min(6) + 1) {
                    if b[rr as usize * 16 + ff] == enemy_pawn {
                        blocked = true;
                        break 'outer;
                    }
                }
            }
            if !blocked {
                let rel = if w { r } else { 7 - r };
                eg += s * PASSED[rel as usize];
                mg += s * (rel * 4);
            }
            let own = &pawn_files[!w as usize];
            let lf = if fi > 0 { own[fi - 1] } else { 0 };
            let rf = if fi < 7 { own[fi + 1] } else { 0 };
            if lf == 0 && rf == 0 {
                mg -= s * 14;
                eg -= s * 12;
            }
            if own[fi] > 1 {
                mg -= s * 10;
                eg -= s * 10;
            }
        }
        // king pawn shield (middlegame only)
        for ci in 0..2 {
            let ksq = self.king[ci];
            let w = ci == 0;
            let r = (ksq >> 4) as i32;
            let f = (ksq & 7) as i32;
            let fwd = if w { 1 } else { -1 };
            let own_pawn = if w { P } else { -P };
            let mut shield = 0;
            for df in -1..=1 {
                let ff = f + df;
                if ff < 0 || ff > 7 {
                    continue;
                }
                for dr in 1..=2 {
                    let rr = r + fwd * dr;
                    if rr < 0 || rr > 7 {
                        continue;
                    }
                    if b[(rr * 16 + ff) as usize] == own_pawn {
                        shield += 8;
                    }
                }
            }
            mg += if w { shield } else { -shield };
        }
        (mg, eg)
    }

    fn evaluate(&self, ptt: &RefCell<Vec<Ptt>>) -> i32 {
        let b = &self.board;
        let pk = self.phk;
        let pi = (pk.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 48) as usize;
        let (mut mg, mut eg) = {
            let t = ptt.borrow();
            if t[pi].used && t[pi].key == pk {
                (t[pi].mg, t[pi].eg)
            } else {
                drop(t);
                let r = self.pawn_eval();
                let mut t = ptt.borrow_mut();
                t[pi] = Ptt { key: pk, mg: r.0, eg: r.1, used: true };
                r
            }
        };
        let mut phase = 0i32;
        let mut bishops = [0i32; 2];
        let mut danger = [0i32; 2];
        let mut natt = [0i32; 2];
        // zone of the black king (attacked by white) and of the white king
        let zw = Self::zone(self.king[1]);
        let zb = Self::zone(self.king[0]);
        const W: [i32; 7] = [0, 0, 20, 20, 30, 50, 0];
        for sq in 0..128usize {
            if sq & 0x88 != 0 {
                continue;
            }
            let p = b[sq];
            let t = t_of(p);
            if t < 2 || t == 6 {
                continue;
            }
            let w = p > 0;
            let sg = if w { 1 } else { -1 };
            let psq = if w { sq } else { sq ^ 0x70 };
            phase += PHASE[t];
            mg += sg * (VALUE[t] + PST[0][t][psq]);
            eg += sg * (VALUE[t] + PST[1][t][psq]);
            if t == 3 {
                bishops[!w as usize] += 1;
            }
            let (n, hit) = self.piece_attacks(sq, p, if w { zw } else { zb });
            let (bm, be) = match t {
                2 => ((n - 4) * 4, (n - 4) * 4),
                3 => ((n - 6) * 3, (n - 6) * 3),
                4 => ((n - 7) * 2, (n - 7) * 4),
                _ => (n - 14, (n - 14) * 2),
            };
            mg += sg * bm;
            eg += sg * be;
            if hit {
                danger[!w as usize] += W[t];
                natt[!w as usize] += 1;
            }
        }
        // rooks on (semi-)open files
        for sq in 0..128usize {
            if sq & 0x88 != 0 {
                continue;
            }
            let p = b[sq];
            if p != R && p != -R {
                continue;
            }
            let sg = if p > 0 { 1 } else { -1 };
            let file = sq & 7;
            let mut own = 0;
            let mut any = 0;
            for r in 0..8 {
                let q = b[r * 16 + file];
                if q == P || q == -P {
                    any += 1;
                    if q * p > 0 {
                        own += 1;
                    }
                }
            }
            if own == 0 {
                if any == 0 {
                    mg += sg * 22;
                    eg += sg * 12;
                } else {
                    mg += sg * 10;
                    eg += sg * 5;
                }
            }
        }
        for i in 0..2 {
            let s: i32 = if i == 0 { 1 } else { -1 };
            if bishops[i] >= 2 {
                mg += s * 28;
                eg += s * 40;
            }
            // king attack: more attackers make each one worth more
            let d = (danger[i] * (natt[i] + 1) / 2).min(400);
            mg -= s * d;
        }
        let phase = phase.min(24);
        let score = (mg * phase + eg * (24 - phase)) / 24;
        score * self.side as i32 + 10
    }

    /// SAN without check/mate suffix, for a legal move. `legal` = all legal moves.
    fn san(&self, m: u32, legal: &[u32]) -> String {
        if m & F_CASTLE != 0 {
            return if m_to(m) > m_from(m) { "O-O".into() } else { "O-O-O".into() };
        }
        let from = m_from(m);
        let to = m_to(m);
        let t = t_of(self.board[from]);
        let mut s = String::new();
        if t == 1 {
            if self.board[to] != 0 || m & F_EP != 0 {
                s.push((b'a' + (from & 7) as u8) as char);
                s.push('x');
            }
        } else {
            s.push(match t {
                2 => 'N',
                3 => 'B',
                4 => 'R',
                5 => 'Q',
                _ => 'K',
            });
            let rivals: Vec<u32> = legal
                .iter()
                .copied()
                .filter(|&o| {
                    m_from(o) != from && m_to(o) == to && t_of(self.board[m_from(o)]) == t
                })
                .collect();
            if !rivals.is_empty() {
                let other_file = rivals.iter().all(|&o| m_from(o) & 7 != from & 7);
                let other_rank = rivals.iter().all(|&o| m_from(o) >> 4 != from >> 4);
                if other_file {
                    s.push((b'a' + (from & 7) as u8) as char);
                } else if other_rank {
                    s.push((b'1' + (from >> 4) as u8) as char);
                } else {
                    s.push_str(&sq_name(from));
                }
            }
            if self.board[to] != 0 {
                s.push('x');
            }
        }
        s.push_str(&sq_name(to));
        let promo = m_promo(m);
        if promo != 0 {
            s.push('=');
            s.push(match promo {
                5 => 'Q',
                4 => 'R',
                3 => 'B',
                _ => 'N',
            });
        }
        s
    }
}

#[inline]
fn to_tt(s: i32, ply: usize) -> i32 {
    if s > MATE - 1000 {
        s + ply as i32
    } else if s < -MATE + 1000 {
        s - ply as i32
    } else {
        s
    }
}

#[inline]
fn from_tt(s: i32, ply: usize) -> i32 {
    if s > MATE - 1000 {
        s - ply as i32
    } else if s < -MATE + 1000 {
        s + ply as i32
    } else {
        s
    }
}

// ---------------------------------------------------------------- searcher
struct Searcher {
    pos: Pos,
    tt: Vec<TtEntry>,
    killers: [[u32; 2]; MAX_PLY],
    history: Box<[[[i32; 128]; 128]; 2]>, // [side][from][to]
    counter: Box<[[u32; 128]; 7]>,        // [previous mover type][previous to]
    pawn_tt: RefCell<Vec<Ptt>>,
    pool_moves: Vec<Vec<u32>>,
    pool_pairs: Vec<Vec<(i32, u32)>>,
    nodes: u64,
    deadline: Option<Instant>,
    aborted: bool,
    root_moves: Vec<u32>,
    root_scores: Vec<i32>,
    spent_ms: u64,
    base_ms: u64,
    divide: i32,
}

impl Searcher {
    fn new(base_ms: u64) -> Searcher {
        let mut pool_moves = Vec::with_capacity(MAX_PLY + 2);
        let mut pool_pairs = Vec::with_capacity(MAX_PLY + 2);
        for _ in 0..MAX_PLY + 2 {
            pool_moves.push(Vec::with_capacity(64));
            pool_pairs.push(Vec::with_capacity(64));
        }
        Searcher {
            pos: Pos::new(),
            tt: vec![TtEntry::EMPTY; TT_SIZE],
            killers: [[0; 2]; MAX_PLY],
            history: Box::new([[[0; 128]; 128]; 2]),
            counter: Box::new([[0; 128]; 7]),
            pawn_tt: RefCell::new(vec![Ptt { key: 0, mg: 0, eg: 0, used: false }; 1 << 16]),
            pool_moves,
            pool_pairs,
            nodes: 0,
            deadline: None,
            aborted: false,
            root_moves: Vec::new(),
            root_scores: Vec::new(),
            spent_ms: 0,
            base_ms,
            divide: 0,
        }
    }

    #[inline]
    fn tick(&mut self) {
        self.nodes += 1;
        if self.nodes & 2047 == 0 {
            if let Some(d) = self.deadline {
                if Instant::now() >= d {
                    self.aborted = true;
                }
            }
        }
    }

    #[inline]
    fn eval(&self) -> i32 {
        self.pos.evaluate(&self.pawn_tt)
    }

    /// Reply that cut off beta after the move played at the previous ply.
    fn counter_move(&self, ply: usize) -> u32 {
        if ply == 0 || self.pos.moves.len() < ply {
            return 0;
        }
        let p = self.pos.moves[ply - 1];
        self.counter[((p >> 25) & 7) as usize][m_to(p)]
    }

    fn score_move(&self, m: u32, tt_mv: u32, cm: u32, ply: usize) -> i32 {
        if m & M_CORE == tt_mv {
            return 2_000_000;
        }
        let cap = m_cap(m);
        let pc = (m >> 25) as usize;
        let promo = m_promo(m);
        if m & F_EP != 0 {
            800_000 + VALUE[1] * 9
        } else if cap != 0 {
            800_000 + VALUE[cap] * 10 - VALUE[pc] / 10
        } else if promo != 0 {
            700_000 + VALUE[promo]
        } else if m == self.killers[ply][0] {
            600_000
        } else if m == self.killers[ply][1] {
            599_000
        } else if cm != 0 && m & M_CORE == cm {
            598_000
        } else {
            self.history[(self.pos.side < 0) as usize][m_from(m)][m_to(m)]
        }
    }

    fn order(&self, mvs: &mut Vec<u32>, pairs: &mut Vec<(i32, u32)>, tt_mv: u32, ply: usize) {
        let cm = self.counter_move(ply);
        pairs.clear();
        for &m in mvs.iter() {
            pairs.push((self.score_move(m, tt_mv, cm, ply), m));
        }
        pairs.sort_unstable_by(|a, b| b.0.cmp(&a.0));
        mvs.clear();
        mvs.extend(pairs.iter().map(|p| p.1));
    }

    fn quiescence(&mut self, mut alpha: i32, beta: i32, ply: usize) -> i32 {
        self.tick();
        if self.aborted {
            return 0;
        }
        if ply >= MAX_PLY - 2 {
            return self.eval();
        }
        let in_check = self.pos.in_check();
        let mut best = -INF;
        if !in_check {
            best = self.eval();
            if best >= beta {
                return best;
            }
            if best > alpha {
                alpha = best;
            }
        }
        let idx = (self.pos.hash.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> (64 - TT_BITS)) as usize;
        let tt_mv = if self.tt[idx].key == self.pos.hash { self.tt[idx].mv } else { 0 };
        let mut mvs = std::mem::take(&mut self.pool_moves[ply]);
        let mut pairs = std::mem::take(&mut self.pool_pairs[ply]);
        self.pos.gen_moves(!in_check, &mut mvs);
        self.order(&mut mvs, &mut pairs, tt_mv, ply);
        let mut legal = 0;
        for i in 0..mvs.len() {
            let m = mvs[i];
            if !in_check {
                let mut gain = if m_cap(m) != 0 { VALUE[m_cap(m)] } else { 100 };
                if m_promo(m) != 0 {
                    gain += VALUE[m_promo(m)] - 100;
                }
                if best + gain + 180 < alpha {
                    continue;
                }
                // skip captures that lose material
                if m & M_CORE != tt_mv && self.pos.see(m) < 0 {
                    continue;
                }
            }
            let mover_king = (self.pos.side < 0) as usize;
            let u = self.pos.make(m);
            if self.pos.attacked(self.pos.king[mover_king], self.pos.side) {
                self.pos.unmake(m, u);
                continue;
            }
            legal += 1;
            let s = -self.quiescence(-beta, -alpha, ply + 1);
            self.pos.unmake(m, u);
            if self.aborted {
                break;
            }
            if s > best {
                best = s;
                if s > alpha {
                    alpha = s;
                    if alpha >= beta {
                        break;
                    }
                }
            }
        }
        self.pool_moves[ply] = mvs;
        self.pool_pairs[ply] = pairs;
        if self.aborted {
            return 0;
        }
        if in_check && legal == 0 {
            return -MATE + ply as i32;
        }
        best
    }

    fn search(&mut self, depth0: i32, mut alpha: i32, beta: i32, ply: usize) -> i32 {
        self.tick();
        if self.aborted {
            return 0;
        }
        if ply >= MAX_PLY - 3 {
            return self.eval();
        }
        let pv = beta - alpha > 1;
        let in_check = self.pos.in_check();
        if ply > 0 {
            if self.pos.halfmove >= 100 || (!in_check && self.pos.is_repetition()) {
                return 0;
            }
            let a = alpha.max(-MATE + ply as i32);
            let b = beta.min(MATE - ply as i32 - 1);
            if a >= b {
                return a;
            }
            alpha = a;
        }
        let mut depth = depth0;
        if in_check {
            depth += 1;
        }
        let key = self.pos.hash;
        let idx = (key.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> (64 - TT_BITS)) as usize;
        let mut tt_mv = 0;
        {
            let e = self.tt[idx];
            if e.key == key {
                tt_mv = e.mv;
                if e.depth >= depth as i8 && ply > 0 {
                    let s = from_tt(e.score, ply);
                    match e.flag {
                        TT_EXACT => return s,
                        TT_LOWER => {
                            if s >= beta {
                                return s;
                            }
                        }
                        TT_UPPER => {
                            if s <= alpha {
                                return s;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        if depth <= 0 {
            return self.quiescence(alpha, beta, ply);
        }
        // no hash move to order by: search one ply shallower first
        if tt_mv == 0 && depth >= 4 {
            depth -= 1;
        }
        let mut se: Option<i32> = None;
        if !pv && !in_check && ply > 0 {
            let e = self.eval();
            se = Some(e);
            // reverse futility pruning: already comfortably above beta
            if depth <= 7 && e < MATE - 1000 && e - 80 * depth >= beta {
                return e;
            }
            // razoring: hopelessly below alpha at low depth
            if depth <= 2 && e + 160 * depth <= alpha {
                return self.quiescence(alpha, beta, ply);
            }
            // null-move pruning
            if depth >= 2 && e >= beta && beta < MATE - 1000 && self.pos.has_pieces(self.pos.side) {
                let r = (2 + depth / 4 + (e - beta) / 250).min(5);
                let en = self.pos.make_null();
                let s = -self.search(depth - 1 - r, -beta, -beta + 1, ply + 1);
                self.pos.unmake_null(en);
                if self.aborted {
                    return 0;
                }
                if s >= beta {
                    return beta;
                }
            }
        }
        let alpha_orig = alpha;
        let mut mvs = std::mem::take(&mut self.pool_moves[ply]);
        let mut pairs = std::mem::take(&mut self.pool_pairs[ply]);
        self.pos.gen_moves(false, &mut mvs);
        self.order(&mut mvs, &mut pairs, tt_mv, ply);
        let cm = self.counter_move(ply);
        let mut best = -INF;
        let mut best_mv = 0;
        let mut moved = 0;
        let mut legal_count = 0;
        for i in 0..mvs.len() {
            let m = mvs[i];
            let quiet = is_quiet(m);
            let special = m & M_CORE == tt_mv || m == self.killers[ply][0] || m == self.killers[ply][1] || (cm != 0 && m & M_CORE == cm);
            let mut prune = false;
            if !in_check && !pv && !special && moved > 0 {
                if quiet {
                    let e = *se.get_or_insert_with(|| self.eval());
                    if depth <= 2 && e + 100 * depth <= alpha {
                        prune = true; // futility
                    } else if depth <= 4 && moved >= 3 * (1 + depth * depth) {
                        prune = true; // late move pruning
                    }
                } else if depth <= 3 && m & M_CORE != tt_mv && self.pos.see(m) < -25 * depth {
                    prune = true; // capture that loses material
                }
            }
            let mover_king = (self.pos.side < 0) as usize;
            let u = self.pos.make(m);
            if self.pos.attacked(self.pos.king[mover_king], self.pos.side) {
                self.pos.unmake(m, u);
                continue;
            }
            legal_count += 1;
            let gives_check = self.pos.in_check();
            if prune && !gives_check {
                self.pos.unmake(m, u);
                continue;
            }
            moved += 1;
            let new_depth = depth - 1;
            let mut s;
            if moved == 1 {
                s = -self.search(new_depth, -beta, -alpha, ply + 1);
            } else {
                let r = if quiet && depth >= 2 && moved >= 3 && !in_check && !gives_check && !special {
                    (1 + (moved >= 6) as i32 + (depth >= 6) as i32 + (!pv) as i32).min(new_depth - 1)
                } else {
                    0
                };
                s = -self.search(new_depth - r, -alpha - 1, -alpha, ply + 1);
                if s > alpha && r > 0 {
                    s = -self.search(new_depth, -alpha - 1, -alpha, ply + 1);
                }
                if s > alpha && s < beta {
                    s = -self.search(new_depth, -beta, -alpha, ply + 1);
                }
            }
            self.pos.unmake(m, u);
            if self.aborted {
                break;
            }
            if s > best {
                best = s;
                best_mv = m;
                if s > alpha {
                    alpha = s;
                    if alpha >= beta {
                        if quiet {
                            if self.killers[ply][0] != m {
                                self.killers[ply][1] = self.killers[ply][0];
                                self.killers[ply][0] = m;
                            }
                            let si = (self.pos.side < 0) as usize;
                            let h = &mut self.history[si][m_from(m)][m_to(m)];
                            *h += depth * depth;
                            if *h > 500_000 {
                                *h = 500_000;
                            }
                            if ply > 0 {
                                let pr = self.pos.moves[ply - 1];
                                self.counter[((pr >> 25) & 7) as usize][m_to(pr)] = m;
                            }
                        }
                        break;
                    }
                }
            }
        }
        self.pool_moves[ply] = mvs;
        self.pool_pairs[ply] = pairs;
        if self.aborted {
            return 0;
        }
        if moved == 0 {
            // no legal move was searched: checkmate, stalemate, or every
            // legal move pruned (treated as a fail-low)
            if in_check {
                return -MATE + ply as i32;
            }
            return if legal_count > 0 { alpha_orig } else { 0 };
        }
        let flag = if best >= beta {
            TT_LOWER
        } else if best > alpha_orig {
            TT_EXACT
        } else {
            TT_UPPER
        };
        let e = self.tt[idx];
        if e.key != key || depth0 >= e.depth as i32 || flag == TT_EXACT {
            self.tt[idx] = TtEntry {
                key,
                mv: best_mv,
                score: to_tt(best, ply),
                depth: depth0 as i8,
                flag,
            };
        }
        best
    }

    fn perft(&mut self, depth: i32) -> u64 {
        if depth == 0 {
            return 1;
        }
        let mut mvs = std::mem::take(&mut self.pool_moves[0]);
        self.pos.gen_moves(false, &mut mvs);
        let mut n = 0;
        for &m in &mvs {
            let mover_king = (self.pos.side < 0) as usize;
            let name = self.pos.san(m, &mvs);
            let u = self.pos.make(m);
            if !self.pos.attacked(self.pos.king[mover_king], self.pos.side) {
                let c = if depth == 1 { 1 } else { self.perft(depth - 1) };
                if depth == self.divide {
                    eprintln!("{}: {}", name, c);
                }
                n += c;
            }
            self.pos.unmake(m, u);
        }
        self.pool_moves[0] = mvs;
        n
    }

    /// Legal root moves (pool slot 0 is reserved for the root).
    fn root_legal(&mut self) -> Vec<u32> {
        let mut mvs = std::mem::take(&mut self.pool_moves[0]);
        self.pos.gen_moves(false, &mut mvs);
        let mut legal: Vec<u32> = Vec::with_capacity(mvs.len());
        for &m in &mvs {
            let mover_king = (self.pos.side < 0) as usize;
            let u = self.pos.make(m);
            if !self.pos.attacked(self.pos.king[mover_king], self.pos.side) {
                legal.push(m);
            }
            self.pos.unmake(m, u);
        }
        self.pool_moves[0] = mvs;
        legal
    }

    /// Root: iterative deepening over the legal moves. Returns (best, score, depth).
    fn pick_move(&mut self, ply: i64) -> (u32, i32, i32) {
        let start = Instant::now();
        // CPU budget for the whole game is 120 s; taper once a lot is used up.
        let remaining = 95_000u64.saturating_sub(self.spent_ms);
        let expect: u64 = if ply < 60 { 60 } else if ply < 120 { 40 } else { 25 };
        let budget = (remaining / expect).clamp(15, self.base_ms);
        self.deadline = Some(start + Duration::from_millis(budget));
        self.aborted = false;
        self.nodes = 0;

        let legal = self.root_legal();
        if legal.is_empty() {
            self.spent_ms += start.elapsed().as_millis() as u64;
            return (0, 0, 0);
        }
        self.root_moves = legal;
        let n = self.root_moves.len();
        self.root_scores = vec![0; n];
        let mut last_depth = 0;
        let mut prev = 0;
        for depth in 1..=MAX_DEPTH {
            if n == 1 {
                break;
            }
            // an iteration started late is unlikely to finish
            if depth > 2 && start.elapsed().as_millis() as u64 * 100 >= budget * 45 {
                break;
            }
            self.killers = [[0; 2]; MAX_PLY];
            // aspiration window around the previous score
            let mut lo = if depth >= 5 { prev - 30 } else { -INF };
            let mut hi = if depth >= 5 { prev + 30 } else { INF };
            let mut searched_all;
            let mut best;
            loop {
                let mut a = lo;
                best = -INF;
                searched_all = true;
                for i in 0..n {
                    let m = self.root_moves[i];
                    let u = self.pos.make(m);
                    let mut s = -self.search(depth - 1, -a - 1, -a, 1);
                    if !self.aborted && s > a && (i == 0 || s < hi) {
                        s = -self.search(depth - 1, -hi, -a, 1);
                    }
                    self.pos.unmake(m, u);
                    if self.aborted {
                        searched_all = false;
                        break;
                    }
                    self.root_scores[i] = s;
                    if s > best {
                        best = s;
                    }
                    if s > a {
                        a = s;
                    }
                }
                if !searched_all {
                    break;
                }
                if best <= lo && lo > -INF {
                    lo = (lo - (lo - best + 30).max(60)).max(-INF);
                } else if best >= hi && hi < INF {
                    hi = (hi + (best - hi + 30).max(60)).min(INF);
                } else {
                    break;
                }
            }
            // keep the move list ordered best-first for the next iteration
            let mut idx: Vec<usize> = (0..n).collect();
            idx.sort_by(|&x, &y| self.root_scores[y].cmp(&self.root_scores[x]));
            let rm = self.root_moves.clone();
            let rs = self.root_scores.clone();
            for k in 0..n {
                self.root_moves[k] = rm[idx[k]];
                self.root_scores[k] = rs[idx[k]];
            }
            last_depth = depth;
            if !searched_all {
                break;
            }
            prev = best;
            if best.abs() > MATE - 1000 || depth >= MAX_DEPTH {
                break;
            }
        }
        let ms = start.elapsed().as_millis();
        eprintln!(
            "info depth {} score {} nodes {} time {}ms",
            last_depth,
            self.root_scores[0],
            self.nodes,
            ms
        );
        self.spent_ms += ms as u64;
        (self.root_moves[0], self.root_scores[0], last_depth)
    }

    fn choose(&mut self, fen: &str, legal: &[String], ply: i64) -> Result<String, (String, String, char)> {
        if self.pos.set_fen(fen).is_err() {
            return Ok(legal[0].clone());
        }
        let (best, _score, _depth) = self.pick_move(ply);
        if best == 0 {
            return Ok(legal[0].clone());
        }
        let root = self.root_moves.clone();
        let san = self.pos.san(best, &root);
        if !legal.iter().any(|l| l.trim_end_matches(['+', '#']) == san) {
            eprintln!("san mismatch {:?} best {:x} ply {} fen {} legal {:?}", san, best, ply, fen, legal);
        }
        for l in legal {
            if l.trim_end_matches(['+', '#']) == san {
                return Ok(l.clone());
            }
        }
        let promo = match m_promo(best) {
            5 => 'q',
            4 => 'r',
            3 => 'b',
            2 => 'n',
            _ => ' ',
        };
        Err((sq_name(m_from(best)), sq_name(m_to(best)), promo))
    }
}

// ---------------------------------------------------------------- JSON
#[derive(Debug)]
enum Jv {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Jv>),
    Obj(Vec<(String, Jv)>),
}

impl Jv {
    fn get(&self, k: &str) -> Option<&Jv> {
        if let Jv::Obj(o) = self {
            o.iter().find(|(a, _)| a == k).map(|(_, v)| v)
        } else {
            None
        }
    }
    fn as_str(&self) -> Option<&str> {
        if let Jv::Str(s) = self {
            Some(s)
        } else {
            None
        }
    }
}

struct Parser<'a> {
    s: &'a [u8],
    i: usize,
}

impl<'a> Parser<'a> {
    fn ws(&mut self) {
        while self.i < self.s.len() && (self.s[self.i] as char).is_ascii_whitespace() {
            self.i += 1;
        }
    }
    fn value(&mut self) -> Result<Jv, String> {
        self.ws();
        if self.i >= self.s.len() {
            return Err("eof".into());
        }
        match self.s[self.i] {
            b'{' => {
                self.i += 1;
                let mut o = Vec::new();
                self.ws();
                if self.s.get(self.i) == Some(&b'}') {
                    self.i += 1;
                    return Ok(Jv::Obj(o));
                }
                loop {
                    self.ws();
                    let k = match self.value()? {
                        Jv::Str(s) => s,
                        _ => return Err("key".into()),
                    };
                    self.ws();
                    if self.s.get(self.i) != Some(&b':') {
                        return Err("colon".into());
                    }
                    self.i += 1;
                    let v = self.value()?;
                    o.push((k, v));
                    self.ws();
                    match self.s.get(self.i) {
                        Some(b',') => self.i += 1,
                        Some(b'}') => {
                            self.i += 1;
                            return Ok(Jv::Obj(o));
                        }
                        _ => return Err("obj".into()),
                    }
                }
            }
            b'[' => {
                self.i += 1;
                let mut a = Vec::new();
                self.ws();
                if self.s.get(self.i) == Some(&b']') {
                    self.i += 1;
                    return Ok(Jv::Arr(a));
                }
                loop {
                    a.push(self.value()?);
                    self.ws();
                    match self.s.get(self.i) {
                        Some(b',') => self.i += 1,
                        Some(b']') => {
                            self.i += 1;
                            return Ok(Jv::Arr(a));
                        }
                        _ => return Err("arr".into()),
                    }
                }
            }
            b'"' => {
                self.i += 1;
                let mut out = String::new();
                loop {
                    if self.i >= self.s.len() {
                        return Err("str".into());
                    }
                    let c = self.s[self.i];
                    self.i += 1;
                    match c {
                        b'"' => return Ok(Jv::Str(out)),
                        b'\\' => {
                            if self.i >= self.s.len() {
                                return Err("str".into());
                            }
                            let e = self.s[self.i];
                            self.i += 1;
                            match e {
                                b'n' => out.push('\n'),
                                b't' => out.push('\t'),
                                b'r' => out.push('\r'),
                                b'b' => out.push('\u{8}'),
                                b'f' => out.push('\u{c}'),
                                b'u' => {
                                    if self.i + 4 > self.s.len() {
                                        return Err("str".into());
                                    }
                                    let h = std::str::from_utf8(&self.s[self.i..self.i + 4])
                                        .map_err(|_| "hex".to_string())?;
                                    let cp = u32::from_str_radix(h, 16).map_err(|_| "hex".to_string())?;
                                    self.i += 4;
                                    out.push(char::from_u32(cp).unwrap_or('?'));
                                }
                                _ => out.push(e as char),
                            }
                        }
                        _ => out.push(c as char),
                    }
                }
            }
            b't' => {
                self.i += 4;
                Ok(Jv::Bool(true))
            }
            b'f' => {
                self.i += 4;
                Ok(Jv::Bool(false))
            }
            b'n' => {
                self.i += 4;
                Ok(Jv::Null)
            }
            _ => {
                let start = self.i;
                while self.i < self.s.len()
                    && matches!(self.s[self.i], b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')
                {
                    self.i += 1;
                }
                let t = std::str::from_utf8(&self.s[start..self.i]).map_err(|_| "num".to_string())?;
                match t.parse::<f64>() {
                    Ok(n) => Ok(Jv::Num(n)),
                    Err(_) => Err("num".into()),
                }
            }
        }
    }
}

fn json_str(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    o.push('"');
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

// ---------------------------------------------------------------- main
fn main() {
    let mut base_ms = 850u64;
    let args: Vec<String> = std::env::args().collect();
    let mut i = 1;
    while i < args.len() {
        if args[i] == "--budget-ms" {
            if let Some(v) = args.get(i + 1) {
                base_ms = v.parse().unwrap_or(base_ms);
                i += 1;
            }
        }
        i += 1;
    }

    if args.get(1).map(String::as_str) == Some("--perft") {
        // --perft <depth> <fen...>: perft self-test
        let d: i32 = args.get(2).and_then(|v| v.parse().ok()).unwrap_or(3);
        let mut se = Searcher::new(base_ms);
        se.pos.set_fen(&args[3..].join(" ")).unwrap();
        let start = Instant::now();
        let n = se.perft(d);
        println!("perft {} {} ({} ms)", d, n, start.elapsed().as_millis());
        return;
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut se = Searcher::new(base_ms);
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let v = match (Parser { s: line.as_bytes(), i: 0 }).value() {
            Ok(v) => v,
            Err(e) => {
                eprintln!("bad json: {}", e);
                continue;
            }
        };
        if v.get("type").and_then(|t| t.as_str()) != Some("choose") {
            continue;
        }
        let fen = v.get("fen").and_then(|f| f.as_str()).unwrap_or("").to_string();
        let legal: Vec<String> = match v.get("legal_moves") {
            Some(Jv::Arr(a)) => {
                a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect()
            }
            _ => Vec::new(),
        };
        let ply = match v.get("ply") {
            Some(Jv::Num(n)) => *n as i64,
            _ => 0,
        };
        let msg = if legal.is_empty() {
            "{\"type\":\"move\"}".to_string()
        } else if fen.is_empty() {
            format!("{{\"type\":\"move\",\"san\":{}}}", json_str(&legal[0]))
        } else {
            match se.choose(&fen, &legal, ply) {
                Ok(san) => format!("{{\"type\":\"move\",\"san\":{}}}", json_str(&san)),
                Err((from, to, promo)) => {
                    if promo == ' ' {
                        format!(
                            "{{\"type\":\"move\",\"from\":{},\"to\":{}}}",
                            json_str(&from),
                            json_str(&to)
                        )
                    } else {
                        format!(
                            "{{\"type\":\"move\",\"from\":{},\"to\":{},\"promotion\":\"{}\"}}",
                            json_str(&from),
                            json_str(&to),
                            promo
                        )
                    }
                }
            }
        };
        if out.write_all(msg.as_bytes()).is_err() {
            break;
        }
        out.write_all(b"\n").ok();
        let _ = out.flush();
    }
}
