// qwen4-ub-iq4_xs-high-rust — Rust chess engine, JSON-lines protocol.
// Reads {"type":"choose",...} per line from stdin; replies {"type":"move",...}.
// Alpha-beta + iterative deepening + quiescence, PST evaluation, MVV-LVA.
// No deps, no randomness: fully deterministic.

use std::io::{self, BufRead, Write};
use std::time::{Duration, Instant};

// Piece codes: 0 empty; white 1..6 = P N B R Q K; black 9..14.
const EMPTY: i8 = 0;
const WP: i8 = 1;
const WN: i8 = 2;
const WB: i8 = 3;
const WR: i8 = 4;
const WQ: i8 = 5;
const WK: i8 = 6;
const BP: i8 = 9;
const BN: i8 = 10;
const BB: i8 = 11;
const BR: i8 = 12;
const BQ: i8 = 13;
const BK: i8 = 14;

const DEFAULT_BUDGET_MS: u64 = 1000; // override with --budget-ms N (argv)

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Move {
    from: u8,
    to: u8,
    promo: i8, // 0 or piece code (Q/R/B/N)
    flag: u8,  // 1 = ep capture, 2 = castle kingside, 3 = castle queenside
}

#[derive(Clone, Copy)]
struct Pos {
    board: [i8; 64],
    white: bool,
    castle: u8, // bit0 K, bit1 Q, bit2 k, bit3 q
    ep: i8,     // en-passant target square or -1
    hash: u64,
}

const KNIGHT_D: [(i8, i8); 8] = [(1, 2), (2, 1), (2, -1), (1, -2), (-1, -2), (-2, -1), (-2, 1), (-1, 2)];
const BISHOP_D: [(i8, i8); 4] = [(1, 1), (1, -1), (-1, 1), (-1, -1)];
const KING_D: [(i8, i8); 8] = [(1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1)];
const ROOK_D: [(i8, i8); 4] = [(1, 0), (0, 1), (-1, 0), (0, -1)];

// ---- Zobrist hashing + transposition table ----
use std::sync::OnceLock;

struct Zobrist {
    pieces: [[u64; 64]; 15],
    side: u64,
    castles: [u64; 16],
    ep: [u64; 8],
}

fn splitmix(mut x: u64) -> u64 {
    x ^= x >> 30; x = x.wrapping_mul(0xbf58476d1ce4e5b9);
    x ^= x >> 27; x = x.wrapping_mul(0x94d049bb133111eb);
    x ^= x >> 31; x
}

static ZO: OnceLock<Zobrist> = OnceLock::new();
fn zob() -> &'static Zobrist {
    ZO.get_or_init(|| {
        let mut z = Zobrist { pieces: [[0; 64]; 15], side: 0, castles: [0; 16], ep: [0; 8] };
        let mut s = 0x243f6a8885a308d3u64;
        for t in z.pieces.iter_mut() { for e in t.iter_mut() { s = splitmix(s + 1); *e = s; } }
        s = splitmix(s + 1); z.side = s;
        for c in z.castles.iter_mut() { s = splitmix(s + 1); *c = s; }
        for e in z.ep.iter_mut() { s = splitmix(s + 1); *e = s; }
        z
    })
}

#[derive(Clone, Copy)]
struct TtEntry { key: u64, depth: i32, score: i32, flag: u8, m: Move }

const TT_BITS: usize = 20;
const TT_MASK: usize = (1 << TT_BITS) - 1;
static TT: OnceLock<Vec<TtEntry>> = OnceLock::new();
fn tt() -> &'static Vec<TtEntry> {
    TT.get_or_init(|| vec![TtEntry { key: 0, depth: 0, score: 0, flag: 0, m: Move { from: 0, to: 0, promo: 0, flag: 0 } }; 1 << TT_BITS])
}
// single-threaded engine: safe to hand out &mut into the static table
fn tt_mut(idx: usize) -> &'static mut TtEntry {
    unsafe { &mut *(tt().as_ptr() as *mut TtEntry).add(idx) }
}

fn file(sq: u8) -> i8 { (sq % 8) as i8 }
fn rank(sq: u8) -> i8 { (sq / 8) as i8 } // 0 = rank 8

fn sq_of(f: i8, r: i8) -> u8 { ((r * 8 + f) as u8) }

impl Pos {
    fn from_fen(fen: &str) -> Pos {
        let mut p = Pos { board: [EMPTY; 64], white: true, castle: 0, ep: -1, hash: 0 };
        let mut parts = fen.split_whitespace();
        let placement = parts.next().unwrap_or("8/8/8/8/8/8/8/8");
        let mut sq = 0u8;
        for c in placement.chars() {
            match c {
                '/' => {}
                '1'..='8' => sq += (c as u8 - b'0'),
                _ => {
                    p.board[sq as usize] = match c {
                        'P' => WP, 'N' => WN, 'B' => WB, 'R' => WR, 'Q' => WQ, 'K' => WK,
                        'p' => BP, 'n' => BN, 'b' => BB, 'r' => BR, 'q' => BQ, 'k' => BK,
                        _ => EMPTY,
                    };
                    sq += 1;
                }
            }
        }
        let turn = parts.next();
        if turn == Some("b") || turn == Some("black") { p.white = false; }
        let cast = parts.next().unwrap_or("-");
        if cast.contains('K') { p.castle |= 1; }
        if cast.contains('Q') { p.castle |= 2; }
        if cast.contains('k') { p.castle |= 4; }
        if cast.contains('q') { p.castle |= 8; }
        let ep = parts.next().unwrap_or("-");
        if ep.len() == 2 && ep.as_bytes()[0].is_ascii_alphabetic() {
            let f = (ep.as_bytes()[0] as char).to_ascii_lowercase() as u8 - b'a';
            let r = 8 - (ep.as_bytes()[1] as char).to_digit(10).unwrap() as i8;
            p.ep = sq_of(f as i8, r - 1) as i8;
        }
        let z = zob();
        for i in 0..64 {
            if p.board[i] != EMPTY { p.hash ^= z.pieces[p.board[i] as usize][i]; }
        }
        if !p.white { p.hash ^= z.side; }
        p.hash ^= z.castles[p.castle as usize];
        if p.ep >= 0 { p.hash ^= z.ep[(p.ep % 8) as usize]; }
        p
    }

    fn king_sq(&self, white: bool) -> u8 {
        let k = if white { WK } else { BK };
        for i in 0..64 { if self.board[i] == k { return i as u8; } }
        60
    }

    fn attacked(&self, sq: u8, by_white: bool) -> bool {
        let f = file(sq);
        let r = rank(sq);
        // pawns
        let pd = if by_white { 1 } else { -1 }; // pawn attacks from r+pd toward sq
        for df in [-1i8, 1] {
            let pf = f - df;
            let pr = r + pd;
            if pf >= 0 && pf < 8 && pr >= 0 && pr < 8 {
                let pc = if by_white { WP } else { BP };
                if self.board[sq_of(pf, pr) as usize] == pc { return true; }
            }
        }
        // knights
        for &(df, dr) in KNIGHT_D.iter() {
            let nf = f + df;
            let nr = r + dr;
            if nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
                let nc = if by_white { WN } else { BN };
                if self.board[sq_of(nf, nr) as usize] == nc { return true; }
            }
        }
        // king
        for &(df, dr) in KING_D.iter() {
            let nf = f + df;
            let nr = r + dr;
            if nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
                let kc = if by_white { WK } else { BK };
                if self.board[sq_of(nf, nr) as usize] == kc { return true; }
            }
        }
        // sliding: diagonals (bishop/queen), orthogonals (rook/queen)
        for &(df, dr) in BISHOP_D.iter() {
            let mut nf = f + df;
            let mut nr = r + dr;
            while nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
                let c = self.board[sq_of(nf, nr) as usize];
                if c != EMPTY {
                    let q = if by_white { WQ } else { BQ };
                    let b = if by_white { WB } else { BB };
                    if c == q || c == b { return true; }
                    break;
                }
                nf += df; nr += dr;
            }
        }
        for &(df, dr) in ROOK_D.iter() {
            let mut nf = f + df;
            let mut nr = r + dr;
            while nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
                let c = self.board[sq_of(nf, nr) as usize];
                if c != EMPTY {
                    let q = if by_white { WQ } else { BQ };
                    let ro = if by_white { WR } else { BR };
                    if c == q || c == ro { return true; }
                    break;
                }
                nf += df; nr += dr;
            }
        }
        false
    }

    fn gen(&self) -> Vec<Move> {
        let mut ms = Vec::with_capacity(48);
        let white = self.white;
        for sq in 0..64u8 {
            let pc = self.board[sq as usize];
            if pc == EMPTY { continue; }
            if (pc >= WP && pc <= WK) != white { continue; }
            let f = file(sq);
            let r = rank(sq);
            match pc & 7 {
                1 => { // pawn
                    let dir = if white { -1 } else { 1 };
                    let start = if white { 6 } else { 1 };
                    let promo_row = if white { 0 } else { 7 };
                    let nf = f;
                    let nr = r + dir;
                    if nr >= 0 && nr < 8 && self.board[sq_of(nf, nr) as usize] == EMPTY {
                        if nr == promo_row {
                            for &pr in &[5, 4, 3, 2] {
                                ms.push(Move { from: sq, to: sq_of(nf, nr), promo: pr, flag: 0 });
                            }
                        } else {
                            ms.push(Move { from: sq, to: sq_of(nf, nr), promo: 0, flag: 0 });
                            if r == start {
                                let nr2 = r + 2 * dir;
                                if self.board[sq_of(nf, nr2) as usize] == EMPTY {
                                    ms.push(Move { from: sq, to: sq_of(nf, nr2), promo: 0, flag: 0 });
                                }
                            }
                        }
                    }
                    for df in [-1i8, 1] {
                        let cf = f + df;
                        let cr = r + dir;
                        if cf < 0 || cf > 7 || cr < 0 || cr > 7 { continue; }
                        let t = sq_of(cf, cr);
                        let tc = self.board[t as usize];
                        if tc != EMPTY && (tc >= WP && tc <= WK) != white {
                            if cr == promo_row {
                                for &pr in &[5, 4, 3, 2] {
                                    ms.push(Move { from: sq, to: t, promo: pr, flag: 0 });
                                }
                            } else {
                                ms.push(Move { from: sq, to: t, promo: 0, flag: 0 });
                            }
                        } else if tc == EMPTY && self.ep >= 0 && t as i8 == self.ep {
                            ms.push(Move { from: sq, to: t, promo: 0, flag: 1 });
                        }
                    }
                }
                2 => { // knight
                    for &(df, dr) in KNIGHT_D.iter() {
                        let nf = f + df;
                        let nr = r + dr;
                        if nf < 0 || nf > 7 || nr < 0 || nr > 7 { continue; }
                        let t = sq_of(nf, nr);
                        let tc = self.board[t as usize];
                        if tc == EMPTY || (tc >= WP && tc <= WK) != white {
                            ms.push(Move { from: sq, to: t, promo: 0, flag: 0 });
                        }
                    }
                }
                3 | 5 => { // bishop / queen (diag)
                    self.slide(&mut ms, sq, f, r, &BISHOP_D, white, pc);
                }
                4 | 5 => { // rook / queen (orth)
                    self.slide(&mut ms, sq, f, r, &ROOK_D, white, pc);
                }
                6 => { // king
                    for &(df, dr) in KING_D.iter() {
                        let nf = f + df;
                        let nr = r + dr;
                        if nf < 0 || nf > 7 || nr < 0 || nr > 7 { continue; }
                        let t = sq_of(nf, nr);
                        let tc = self.board[t as usize];
                        if tc == EMPTY || (tc >= WP && tc <= WK) != white {
                            ms.push(Move { from: sq, to: t, promo: 0, flag: 0 });
                        }
                    }
                    // castling
                    if white {
                        if self.castle & 1 != 0
                            && self.board[7] == WR
                            && self.board[5] == EMPTY && self.board[6] == EMPTY
                            && !self.attacked(4, false) && !self.attacked(5, false) && !self.attacked(6, false)
                        {
                            ms.push(Move { from: 4, to: 6, promo: 0, flag: 2 });
                        }
                        if self.castle & 2 != 0
                            && self.board[0] == WR
                            && self.board[3] == EMPTY && self.board[2] == EMPTY && self.board[1] == EMPTY
                            && !self.attacked(4, false) && !self.attacked(3, false) && !self.attacked(2, false)
                        {
                            ms.push(Move { from: 4, to: 2, promo: 0, flag: 3 });
                        }
                    } else {
                        if self.castle & 4 != 0
                            && self.board[63] == BR
                            && self.board[61] == EMPTY && self.board[62] == EMPTY
                            && !self.attacked(60, true) && !self.attacked(61, true) && !self.attacked(62, true)
                        {
                            ms.push(Move { from: 60, to: 62, promo: 0, flag: 2 });
                        }
                        if self.castle & 8 != 0
                            && self.board[56] == BR
                            && self.board[59] == EMPTY && self.board[58] == EMPTY && self.board[57] == EMPTY
                            && !self.attacked(60, true) && !self.attacked(59, true) && !self.attacked(58, true)
                        {
                            ms.push(Move { from: 60, to: 58, promo: 0, flag: 3 });
                        }
                    }
                }
                _ => {}
            }
        }
        ms
    }

    fn slide(&self, ms: &mut Vec<Move>, sq: u8, f: i8, r: i8, dirs: &[(i8, i8)], white: bool, _pc: i8) {
        for &(df, dr) in dirs.iter() {
            let mut nf = f + df;
            let mut nr = r + dr;
            while nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
                let t = sq_of(nf, nr);
                let tc = self.board[t as usize];
                if tc == EMPTY {
                    ms.push(Move { from: sq, to: t, promo: 0, flag: 0 });
                } else {
                    if (tc >= WP && tc <= WK) != white {
                        ms.push(Move { from: sq, to: t, promo: 0, flag: 0 });
                    }
                    break;
                }
                nf += df; nr += dr;
            }
        }
    }

    fn legal(&self) -> Vec<Move> {
        let mut out = Vec::new();
        for m in self.gen() {
            let mut p2 = *self;
            p2.make(&m);
            if !p2.attacked(p2.king_sq(self.white), !self.white) {                out.push(m);
            }
        }
        out
    }

    fn make(&mut self, m: &Move) {
        let z = zob();
        let pc = self.board[m.from as usize];
        self.board[m.from as usize] = EMPTY;
        self.hash ^= z.pieces[pc as usize][m.from as usize];
        if m.flag == 1 {
            // ep: remove captured pawn behind target
            let cap_sq = if self.white { m.to + 8 } else { m.to - 8 } as usize;
            let cap = if self.white { BP } else { BK };
            self.board[cap_sq] = EMPTY;
            self.hash ^= z.pieces[cap as usize][cap_sq];
        }
        let placed = if m.promo != 0 {
            if self.white { m.promo } else { m.promo + 8 }
        } else {
            pc
        };
        self.board[m.to as usize] = placed;
        self.hash ^= z.pieces[placed as usize][m.to as usize];
        self.hash ^= z.side;
        if m.flag == 2 { // castle K
            if self.white { self.board[5] = WR; self.board[7] = EMPTY; }
            else { self.board[61] = BR; self.board[63] = EMPTY; }
        } else if m.flag == 3 { // castle Q
            if self.white { self.board[3] = WR; self.board[0] = EMPTY; }
            else { self.board[59] = BR; self.board[56] = EMPTY; }
        }
        // castling rights
        let old_c = self.castle;
        if pc == WK { self.castle &= !3; }
        if pc == BK { self.castle &= !12; }
        if m.from == 0 || m.to == 0 { self.castle &= !2; }
        if m.from == 7 || m.to == 7 { self.castle &= !1; }
        if m.from == 56 || m.to == 56 { self.castle &= !8; }
        if m.from == 63 || m.to == 63 { self.castle &= !4; }
        self.hash ^= z.castles[old_c as usize] ^ z.castles[self.castle as usize];
        // ep target
        let old_ep = self.ep;
        self.ep = -1;
        if pc & 7 == 1 && (m.to as i8 - m.from as i8).abs() == 16 {
            self.ep = ((m.from + m.to) / 2) as i8;
        }
        let ef = |e: i8| -> usize { if e >= 0 { (e % 8) as usize } else { 7 } };
        self.hash ^= z.ep[ef(old_ep)] ^ z.ep[ef(self.ep)];
        self.white = !self.white;
    }
}

// ---- evaluation ----
// PST indexed by square (0 = a8). White perspective; mirror for black.
const PST_P: [i32; 64] = [
    0, 0, 0, 0, 0, 0, 0, 0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
    5, 5, 10, 25, 25, 10, 5, 5,
    0, 0, 0, 20, 20, 0, 0, 0,
    5, -5, -10, 0, 0, -10, -5, 5,
    5, 10, 10, -20, -20, 10, 10, 5,
    0, 0, 0, 0, 0, 0, 0, 0,
];
const PST_N: [i32; 64] = [
    -50, -40, -30, -30, -30, -30, -40, -50,
    -40, -20, 0, 0, 0, 0, -20, -40,
    -30, 0, 10, 15, 15, 10, 0, -30,
    -30, 5, 15, 20, 20, 15, 5, -30,
    -30, 0, 15, 20, 20, 15, 0, -30,
    -30, 5, 10, 15, 15, 10, 5, -30,
    -40, -20, 0, 5, 5, 0, -20, -40,
    -50, -40, -30, -30, -30, -30, -40, -50,
];
const PST_B: [i32; 64] = [
    -20, -10, -10, -10, -10, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 10, 10, 5, 0, -10,
    -10, 5, 5, 10, 10, 5, 5, -10,
    -10, 0, 10, 10, 10, 10, 0, -10,
    -10, 10, 10, 10, 10, 10, 10, -10,
    -10, 5, 0, 0, 0, 0, 5, -10,
    -20, -10, -10, -10, -10, -10, -10, -20,
];
const PST_R: [i32; 64] = [
    0, 0, 0, 0, 0, 0, 0, 0,
    5, 10, 10, 10, 10, 10, 10, 5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    0, 0, 0, 5, 5, 0, 0, 0,
];
const PST_Q: [i32; 64] = [
    -20, -10, -10, -5, -5, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 5, 5, 5, 0, -10,
    -5, 0, 5, 5, 5, 5, 0, -5,
    0, 0, 5, 5, 5, 5, 0, -5,
    -10, 5, 5, 5, 5, 5, 0, -10,
    -10, 0, 5, 0, 0, 0, 0, -10,
    -20, -10, -10, -5, -5, -10, -10, -20,
];
const PST_K_MID: [i32; 64] = [
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -30, -30, -40, -40, -30, -30, -20,
    -10, -20, -20, -20, -20, -20, -20, -10,
    20, 20, 0, 0, 0, 0, 20, 20,
    20, 30, 10, 0, 0, 10, 30, 20,
];
const PST_K_END: [i32; 64] = [
    -50, -40, -30, -20, -20, -30, -40, -50,
    -30, -20, -10, 0, 0, -10, -20, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -30, 0, 0, 0, 0, -30, -30,
    -50, -30, -30, -30, -30, -30, -30, -50,
];

const VAL: [i32; 15] = [0, 100, 320, 330, 500, 900, 0, 0, 0, 100, 320, 330, 500, 900, 0];

fn evaluate(p: &Pos) -> i32 {
    let mut score = 0i32;
    let mut mat = 0i32; // non-pawn material for endgame detection
    let mut wb = 0;
    let mut bb = 0;
    let mut wp_files = [0i32; 8];
    let mut bp_files = [0i32; 8];
    let mut wp_rows = [0i32; 8]; // highest (smallest row idx) white pawn row per file, 8 = none
    let mut bp_rows = [0i32; 8];
    for i in 0..64 {
        let pc = p.board[i];
        if pc == EMPTY { continue; }
        let white = pc > 0;
        let idx = if white { i } else { i ^ 56 }; // mirror rank
        let base = VAL[pc as usize];
        let pst = match pc & 7 {
            1 => PST_P[idx],
            2 => PST_N[idx],
            3 => PST_B[idx],
            4 => PST_R[idx],
            5 => PST_Q[idx],
            _ => 0,
        };
        if pc & 7 != 1 && pc & 7 != 6 { mat += base; }
        if pc == WB { wb += 1; }
        if pc == BB { bb += 1; }
        if pc & 7 == 1 {
            let f = i % 8;
            if white { wp_files[f] += 1; if ((i / 8) as i32) < wp_rows[f] { wp_rows[f] = (i / 8) as i32; } }
            else { bp_files[f] += 1; if ((i / 8) as i32) < bp_rows[f] { bp_rows[f] = (i / 8) as i32; } }
        }
        if white { score += base + pst; } else { score -= base + pst; }
    }
    // pawn structure
    const PASSER: [i32; 8] = [0, 0, 5, 12, 25, 45, 80, 0];
    for f in 0..8 {
        if wp_files[f] > 1 { score -= 12 * (wp_files[f] - 1); }
        if bp_files[f] > 1 { score += 12 * (bp_files[f] - 1); }
        if wp_files[f] > 0 {
            let left = if f > 0 { wp_files[f - 1] } else { 0 };
            let right = if f < 7 { wp_files[f + 1] } else { 0 };
            if left == 0 && right == 0 { score -= 14; }
            // passed: no black pawn on same/adjacent files ahead (smaller row idx)
            let mut passed = true;
            for df in [-1i32, 0, 1] {
                let g = f as i32 + df;
                if g >= 0 && g < 8 && bp_rows[g as usize] != 8 && bp_rows[g as usize] < wp_rows[f] { passed = false; }
            }
            if passed { score += PASSER[wp_rows[f].max(0) as usize]; }
        }
        if bp_files[f] > 0 {
            let left = if f > 0 { bp_files[f - 1] } else { 0 };
            let right = if f < 7 { bp_files[f + 1] } else { 0 };
            if left == 0 && right == 0 { score += 14; }
            let mut passed = true;
            for df in [-1i32, 0, 1] {
                let g = f as i32 + df;
                if g >= 0 && g < 8 && wp_rows[g as usize] != 8 && wp_rows[g as usize] < bp_rows[f] { passed = false; }
            }
            if passed { score -= PASSER[bp_rows[f].max(0) as usize]; }
        }
    }
    // rooks on open/semi-open files, rovers on 7th
    for i in 0..64 {
        let pc = p.board[i];
        if pc == WR {
            let f = i % 8;
            if wp_files[f] == 0 { score += if bp_files[f] == 0 { 12 } else { 6 }; }
            if i / 8 == 1 && bp_files.iter().any(|&x| x > 0) { score += 10; }
        } else if pc == BR {
            let f = i % 8;
            if bp_files[f] == 0 { score -= if wp_files[f] == 0 { 12 } else { 6 }; }
            if i / 8 == 6 && wp_files.iter().any(|&x| x > 0) { score -= 10; }
        }
    }
    // king pawn shield
    for i in 0..64 {
        let pc = p.board[i];
        if pc == WK || pc == BK {
            let white = pc == WK;
            let kf = (i % 8) as i32;
            let kr = (i / 8) as i32;
            let mut shield = 0;
            for df in [-1i32, 0, 1] {
                let f = kf + df;
                if f < 0 || f > 7 { continue; }
                for dr in [1, 2] {
                    let r = kr + dr;
                    if r > 7 { continue; }
                    let c = p.board[(r * 8 + f) as usize];
                    if c != EMPTY && (c > 0) == white && c & 7 == 1 { shield += 1; break; }
                }
            }
            if white { score -= (3 - shield) * 8; } else { score += (3 - shield) * 8; }
        }
    }
    // king PST: midgame vs endgame blend
    let endgame = mat < 1500;
    for i in 0..64 {
        let pc = p.board[i];
        if pc == WK {
            score += if endgame { PST_K_END[i] - PST_K_MID[i] } else { 0 };
        } else if pc == BK {
            score -= if endgame { PST_K_END[i ^ 56] - PST_K_MID[i ^ 56] } else { 0 };
        }
    }
    if wb >= 2 { score += 30; }
    if bb >= 2 { score -= 30; }
    if p.white { score } else { -score }
}

// ---- search ----
struct Searcher {
    deadline: Instant,
    nodes: u64,
    abort: bool,
    killers: [[Move; 2]; 128],
    history: [[i32; 64]; 64],
}

impl Searcher {
    fn quiesce(&mut self, p: &mut Pos, alpha: &mut i32, beta: i32) -> i32 {
        if self.nodes & 1023 == 0 && Instant::now() > self.deadline { self.abort = true; }
        self.nodes += 1;
        let stand = evaluate(p);
        if *alpha < stand { *alpha = stand; }
        if stand >= beta { return stand; }
        let mut caps: Vec<Move> = p.gen().into_iter()
            .filter(|m| p.board[m.to as usize] != EMPTY || m.flag == 1)
            .collect();
        caps.sort_by(|a, b| {
            let ca = VAL[p.board[a.to as usize].abs() as usize];
            let cb = VAL[p.board[b.to as usize].abs() as usize];
            cb.cmp(&ca)
        });
        for m in caps {
            if p.board[m.from as usize] & 7 == 6 { break; } // no king moves in quiescence
            let mut p2 = *p;
            p2.make(&m);
            if p2.attacked(p2.king_sq(!p.white), p.white) { continue; }
            let mut nb = -beta;
            let sc = -self.quiesce(&mut p2, &mut nb, -(*alpha));
            if self.abort { return 0; }
            if sc >= beta { return sc; }
            if sc > *alpha { *alpha = sc; }
        }
        stand
    }

    fn negamax(&mut self, p: &mut Pos, depth: i32, alpha: &mut i32, beta: i32, ply: u32) -> i32 {
        if self.nodes & 255 == 0 && Instant::now() > self.deadline { self.abort = true; }
        self.nodes += 1;
        if self.abort { return 0; }
        // transposition table probe
        let idx = (p.hash as usize) & TT_MASK;
        let e = tt()[idx];
        let tt_move = if e.key == p.hash { Some(e.m) } else { None };
        if e.key == p.hash && e.depth >= depth && ply > 0 {
            match e.flag {
                0 => return e.score,
                1 => { if e.score >= beta { return e.score; } }
                2 => { if e.score <= *alpha { return e.score; } }
                _ => {}
            }
        }
        let in_check = p.attacked(p.king_sq(p.white), !p.white);
        let mut depth = depth;
        if in_check { depth += 1; } // check extension
        if depth <= 0 {
            return self.quiesce(p, alpha, beta);
        }
        // null-move pruning
        if !in_check && depth >= 3 && *alpha < beta - 1 {
            let mut pn = *p;
            pn.white = !pn.white;
            pn.ep = -1;
            pn.hash ^= zob().side;
            let r = 2 + depth / 6;
            let mut nb = -beta + 1;
            let sc = -self.negamax(&mut pn, depth - 1 - r, &mut nb, -beta, ply + 1);
            if self.abort { return 0; }
            if sc >= beta { return sc; }
        }
        let mut moves = p.legal();
        if moves.is_empty() {
            return if in_check { -50000 + ply as i32 } else { 0 };
        }
        // ordering: TT move, captures (MVV-LVA), killers, history
        let hist = &self.history;
        let kill = &self.killers;
        let pl = ply as usize;
        moves.sort_by(|a, b| {
            let rank = |m: &Move| -> i32 {
                if tt_move == Some(*m) { return 100000; }
                let cap = p.board[m.to as usize] != EMPTY;
                if cap { return 50000 + VAL[p.board[m.to as usize].abs() as usize] * 16 - VAL[p.board[m.from as usize].abs() as usize]; }
                if kill[pl][0] == *m || kill[pl][1] == *m { return 40000; }
                hist[m.from as usize][m.to as usize]
            };
            rank(b).cmp(&rank(a))
        });
        let mut best = i32::MIN;
        let mut best_m = moves[0];
        let orig_alpha = *alpha;
        for (i, &m) in moves.iter().enumerate() {
            let mut p2 = *p;
            p2.make(&m);
            let quiet = p.board[m.to as usize] == EMPTY && m.flag == 0;
            let mut d = depth - 1;
            let mut reduced = false;
            if depth >= 3 && i >= 3 && quiet && !in_check {
                d -= 1; reduced = true;
                if d < 1 { d = 1; }
            }
            let mut nb = -beta;
            let mut sc = -self.negamax(&mut p2, d, &mut nb, -(*alpha), ply + 1);
            if self.abort { return 0; }
            if reduced && sc > *alpha {
                let mut nb2 = -beta;
                sc = -self.negamax(&mut p2, depth - 1, &mut nb2, -(*alpha), ply + 1);
                if self.abort { return 0; }
            }
            if sc > best { best = sc; best_m = m; }
            if sc > *alpha { *alpha = sc; }
            if *alpha >= beta {
                if quiet {
                    if self.killers[pl][0] != m { self.killers[pl][1] = self.killers[pl][0]; self.killers[pl][0] = m; }
                    self.history[m.from as usize][m.to as usize] += depth * depth;
                }
                break;
            }
        }
        // TT store
        let flag = if best <= orig_alpha { 2 } else if best >= beta { 1 } else { 0 };
        let slot = tt_mut(idx);
        if e.key != p.hash || depth >= slot.depth {
            *slot = TtEntry { key: p.hash, depth, score: best, flag, m: best_m };
        }
        best
    }
}

fn search(p: &Pos, budget: Duration) -> Move {
    let mut legal = p.legal();
    if legal.is_empty() { return Move { from: 0, to: 0, promo: 0, flag: 0 }; }
    if legal.len() == 1 { return legal[0]; }
    let deadline = Instant::now() + budget;
    let mut best = legal[0];
    let mut s = Searcher { deadline, nodes: 0, abort: false, killers: [[Move { from: 0, to: 0, promo: 0, flag: 0 }; 2]; 128], history: [[0; 64]; 64] };
    for depth in 1..=64 {
        let mut alpha = -1_000_000i32;
        let mut local_best = best;
        // root move loop with ordering by previous best
        legal.sort_by(|a, b| {
            let same = |m: &Move| (m.from == best.from && m.to == best.to) as i32;
            same(b).cmp(&same(a))
        });
        for &m in legal.iter() {
            let mut p2 = *p;
            p2.make(&m);
            let sc = -s.negamax(&mut p2, depth - 1, &mut -1_000_000, 1_000_000, 1);
            if s.abort { break; }
            if sc > alpha {
                alpha = sc;
                local_best = m;
            }
        }
        if s.abort { break; }
        best = local_best;
        if depth >= 4 && Instant::now() > deadline - (budget / 5).max(Duration::from_millis(10)) { break; }
    }
    best
}

fn sq_dbg(s: u8) -> String {
    format!("{}{}", b"abcdefgh"[(s % 8) as usize] as char, 8 - s / 8)
}

fn main() {
    let mut budget_ms = DEFAULT_BUDGET_MS;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        if a == "--budget-ms" {
            if let Some(v) = args.next() { budget_ms = v.parse().unwrap_or(DEFAULT_BUDGET_MS); }
        }
    }
    let budget = Duration::from_millis(budget_ms.max(1));
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    for line in stdin.lock().lines() {
        let line = match line { Ok(l) => l, Err(_) => continue };
        let line = line.trim();
        if line.is_empty() { continue; }
        // minimal JSON field extraction (no deps)
        let Some(fen) = json_str(line, "fen") else { continue };
        let p = Pos::from_fen(&fen);
        let m = search(&p, budget);
        eprintln!("trace fen={} move={}{}", fen, sq_dbg(m.from), sq_dbg(m.to));
        let mut sq = |s: u8| -> String {
            let letters = b"abcdefgh";
            format!("{}{}", letters[(s % 8) as usize] as char, 8 - s / 8)
        };
        let mut resp = format!(r#"{{"type":"move","from":"{}","to":"{}""#, sq(m.from), sq(m.to));
        if m.promo != 0 {
            let pr = match m.promo.abs() { 5 => 'q', 4 => 'r', 3 => 'b', _ => 'n' };
            resp.push_str(&format!(r#","promotion":"{}""#, pr));
        }
        resp.push('}');
        let _ = writeln!(out, "{}", resp);
        let _ = out.flush();
    }
}

// extract "key": "value" (tolerates whitespace; value has no escapes in our inputs)
fn json_str(hay: &str, key: &str) -> Option<String> {
    let start = hay.find(&format!("\"{}\"", key))? + key.len() + 2;
    let rest = hay[start..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}