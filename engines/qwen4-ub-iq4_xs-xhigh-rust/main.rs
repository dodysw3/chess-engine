// qwen4-ub-iq4_xs-xhigh-rust — GM-track chess engine, single file, no crates.
//
// Protocol (JSON lines, stdin/stdout):
//   in : {"type":"choose","fen":"...","turn":"w|b","legal_moves":[...],"ply":N,"error":null}
//   out: {"type":"move","from":"e2","to":"e4"[,"promotion":"q"]}
//
// Features: 0x88-free 64-sq bitboards, iterative deepening alpha-beta,
// zobrist TT (depth preferred), null-move pruning, late-move reduction,
// killer + history move ordering, MVV-LVA, check extension, quiescence with
// delta pruning, repetition/50-move draw detection, tapered eval (PST, pawn
// structure, passed pawns, bishop pair, rooks on open files, mobility,
// king shield, king tropism in endgames).
//
// Usage: ./engine [--budget-ms N] | ./engine --perft N [fen]

use std::io::{Read, Write};
use std::time::{Duration, Instant};

const MATE: i32 = 30000;
const INF: i32 = 32000;
const MAXPLY: usize = 128;

// piece codes: type 1=P 2=N 3=B 4=R 5=Q 6=K ; side bit 3 (0 white, 1 black)
#[inline(always)]
fn pc(t: u8, side: u8) -> u8 { t | (side << 3) }
#[inline(always)]
fn ptype(p: u8) -> u8 { p & 7 }
#[inline(always)]
fn pside(p: u8) -> u8 { p >> 3 }

// square indexing: 0=a8 .. 7=h8, 56=a1 .. 63=h1 (FEN order)
#[inline(always)]
fn sq_name(s: u32) -> String {
    let f = (b'a' + (s & 7) as u8) as char;
    let r = (8 - (s >> 3)) as u8;
    format!("{}{}", f, r)
}
#[inline(always)]
fn name_sq(s: &str) -> u32 {
    let f = s.as_bytes()[0] - b'a';
    let r = 8 - (s.as_bytes()[1] - b'0');
    (r as u32 * 8 + f as u32)
}

// ---------------------------------------------------------------- zobrist
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13; x ^= x >> 7; x ^= x << 17;
        self.0 = x; x.wrapping_mul(0x2545F4914F6CDD1D)
    }
}

struct Zobrist {
    piece: [[u64; 64]; 15],
    side: u64,
    castle: [u64; 16],
    ep: [u64; 8],
}
impl Zobrist {
    fn new() -> Self {
        let mut r = Rng(0x9E3779B97F4A7C15);
        let mut z = Zobrist {
            piece: [[0; 64]; 15], side: 0, castle: [0; 16], ep: [0; 8],
        };
        for p in z.piece.iter_mut() { for e in p.iter_mut() { *e = r.next(); } }
        z.side = r.next();
        for c in z.castle.iter_mut() { *c = r.next(); }
        for e in z.ep.iter_mut() { *e = r.next(); }
        z
    }
}

// ---------------------------------------------------------------- position
struct Pos {
    bb: [u64; 12],   // (type-1)*2 + side
    occ: u64,
    sq: [u8; 64],
    side: u8,        // 0 white, 1 black
    castle: u8,      // 1 WK, 2 WQ, 4 BK, 8 BQ
    ep: i8,          // en passant target square, -1 none
    half: u32,       // halfmove clock
    key: u64,
}

impl Pos {
    fn new() -> Self {
        Pos { bb: [0; 12], occ: 0, sq: [0; 64], side: 0, castle: 15, ep: -1, half: 0, key: 0 }
    }
    fn from_fen(z: &Zobrist, fen: &str) -> Pos {
        let mut p = Pos::new();
        let mut it = fen.split_whitespace();
        let board = it.next().unwrap_or("8/8/8/8/8/8/8/8");
        let mut sq = 0u32;
        for c in board.chars() {
            match c {
                '/' => {}
                '0'..='9' => sq += c as u32 - '0' as u32,
                _ => {
                    let t = "pnbrqk".find(c.to_ascii_lowercase()).unwrap() as u8 + 1;
                    let side = if c.is_uppercase() { 0 } else { 1 };
                    p.set_piece(sq, pc(t, side));
                    sq += 1;
                }
            }
        }
        p.side = match it.next() { Some(s) if s.starts_with('b') => 1, _ => 0 };
        p.castle = match it.next() {
            Some(c) => {
                let mut m = 0;
                if c.contains('K') { m |= 1; }
                if c.contains('Q') { m |= 2; }
                if c.contains('k') { m |= 4; }
                if c.contains('q') { m |= 8; }
                m
            }
            None => 0,
        };
        p.ep = match it.next() {
            Some(s) if s != "-" => name_sq(s) as i8,
            _ => -1,
        };
        p.half = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        p.rekey(z);
        p
    }
    #[inline]
    fn set_piece(&mut self, sq: u32, p: u8) {
        self.sq[sq as usize] = p;
        if p != 0 {
            self.bb[((ptype(p) - 1) * 2 + pside(p)) as usize] |= 1u64 << sq;
            self.occ |= 1u64 << sq;
        }
    }
    #[inline]
    fn clear_piece(&mut self, sq: u32) -> u8 {
        let p = self.sq[sq as usize];
        self.sq[sq as usize] = 0;
        if p != 0 {
            self.bb[((ptype(p) - 1) * 2 + pside(p)) as usize] &= !(1u64 << sq);
            self.occ &= !(1u64 << sq);
        }
        p
    }
    #[inline]
    fn move_piece(&mut self, from: u32, to: u32) -> u8 {
        let p = self.clear_piece(from);
        self.set_piece(to, p);
        p
    }
    fn rekey(&mut self, z: &Zobrist) {
        let mut k = 0u64;
        for t in 1..=6u8 {
            for s in 0..2u8 {
                let mut b = self.bb[((t - 1) * 2 + s) as usize];
                while b != 0 {
                    let sq = b.trailing_zeros() as usize;
                    k ^= z.piece[pc(t, s) as usize][sq];
                    b &= b - 1;
                }
            }
        }
        if self.side == 1 { k ^= z.side; }
        k ^= z.castle[self.castle as usize];
        if self.ep >= 0 { k ^= z.ep[self.ep as usize & 7]; }
        self.key = k;
    }
    #[inline]
    fn king_sq(&self, side: u8) -> u32 {
        self.bb[(5 * 2 + side) as usize].trailing_zeros()
    }
}

#[derive(Clone, Copy)]
struct Undo {
    sq: [u8; 64],
    bb: [u64; 12],
    occ: u64,
    side: u8,
    castle: u8,
    ep: i8,
    half: u32,
    key: u64,
}

#[inline(always)]
fn castle_mask(sq: u32) -> u8 {
    match sq {
        63 => !1u8, 60 => !3u8,   // g1, e1
        58 => !2u8,               // c1
        7 => !4u8, 4 => !12u8,    // g8, e8
        0 => !8u8,                // c8
        _ => 0xFF,
    }
}

#[allow(dead_code)]
fn u_cap_store(_u: &mut Undo, _c: u8) {}

fn make(z: &Zobrist, p: &mut Pos, mv: u32) -> Undo {
    let from = (mv & 63) as u32;
    let to = ((mv >> 6) & 63) as u32;
    let promo = (mv >> 12) & 7;
    let flag = (mv >> 15) & 7; // 1 cap, 2 ep, 4 castle, 8 double
    let mut u = Undo { sq: p.sq, bb: p.bb, occ: p.occ, side: p.side, castle: p.castle, ep: p.ep, half: p.half, key: p.key };
    let side = p.side;
    let mut k = p.key;
    let mut cap_any = false;

    // en passant capture removes pawn behind
    let mut cap_sq = to;
    if flag & 2 != 0 {
        cap_sq = if side == 0 { to + 8 } else { to - 8 };
        let c = p.clear_piece(cap_sq); u_cap_store(&mut u, c);
        k ^= z.piece[c as usize][cap_sq as usize];
        cap_any = true;
    } else if flag & 1 != 0 {
        let c = p.sq[to as usize]; u_cap_store(&mut u, c);
        if c != 0 {
            k ^= z.piece[c as usize][to as usize];
            p.clear_piece(to);
            cap_any = true;
        }
    }

    let mut mover = p.clear_piece(from);
    if promo != 0 { mover = pc(promo as u8, side); }
    p.set_piece(to, mover);
    k ^= z.piece[pc(ptype(mover), side) as usize][from as usize];
    k ^= z.piece[pc(ptype(mover), side) as usize][to as usize];

    // castling rook
    if flag & 4 != 0 {
        if side == 0 {
            if to == 62 { let r = p.clear_piece(63); p.set_piece(61, r); k ^= z.piece[r as usize][63] ^ z.piece[r as usize][61]; }
            else { let r = p.clear_piece(56); p.set_piece(59, r); k ^= z.piece[r as usize][56] ^ z.piece[r as usize][59]; }
        } else {
            if to == 6 { let r = p.clear_piece(7); p.set_piece(5, r); k ^= z.piece[r as usize][7] ^ z.piece[r as usize][5]; }
            else { let r = p.clear_piece(0); p.set_piece(3, r); k ^= z.piece[r as usize][0] ^ z.piece[r as usize][3]; }
        }
    }

    // castling rights
    let m = castle_mask(from) & castle_mask(to);
    if m != 0xFF { k ^= z.castle[p.castle as usize]; p.castle &= m; k ^= z.castle[p.castle as usize]; }

    // ep square
    if flag & 8 != 0 {
        let e = if side == 0 { from + 8 } else { from - 8 };
        if p.ep >= 0 { k ^= z.ep[p.ep as usize & 7]; }
        p.ep = e as i8;
        k ^= z.ep[p.ep as usize & 7];
    } else if p.ep >= 0 {
        k ^= z.ep[p.ep as usize & 7];
        p.ep = -1;
    }

    // halfmove
    if ptype(mover) == 1 || cap_any { p.half = 0 } else { p.half += 1; }

    // side
    k ^= z.side;
    p.side ^= 1;
    u.key = k;
    p.key = k;
    u
}

fn unmake(z: &Zobrist, p: &mut Pos, mv: u32, u: Undo) {
    let _ = (z, mv);
    p.sq = u.sq;
    p.bb = u.bb;
    p.occ = u.occ;
    p.side = u.side;
    p.castle = u.castle;
    p.ep = u.ep;
    p.half = u.half;
    p.key = u.key;
}

// ---------------------------------------------------------------- attacks
const KNIGHT_ATK: [u64; 64] = build_knight();
const KING_ATK: [u64; 64] = build_king();
// rays: per square, per direction (0=N,1=NE,2=E,3=SE,4=S,5=SW,6=W,7=NW) list of squares to edge
const RAYS: [[u8; 8]; 64] = build_rays();
const DIRS: [(i32, i32); 8] = [(-1,0),(-1,1),(0,1),(1,1),(1,0),(1,-1),(0,-1),(-1,-1)];

const fn build_knight() -> [u64; 64] {
    let mut t = [0u64; 64];
    let mut i = 0;
    while i < 64 {
        let f = (i & 7) as i32; let r = (i >> 3) as i32;
        let mut b = 0u64;
        let ds = [(-2,-1),(-2,1),(-1,-2),(-1,2),(1,-2),(1,2),(2,-1),(2,1)];
        let mut j = 0;
        while j < 8 {
            let nf = f + ds[j].1; let nr = r + ds[j].0;
            if nf >= 0 && nf < 8 && nr >= 0 && nr < 8 { b |= 1u64 << (nr * 8 + nf); }
            j += 1;
        }
        t[i] = b; i += 1;
    }
    t
}
const fn build_king() -> [u64; 64] {
    let mut t = [0u64; 64];
    let mut i = 0;
    while i < 64 {
        let f = (i & 7) as i32; let r = (i >> 3) as i32;
        let mut b = 0u64;
        let mut dr = -1i32;
        while dr <= 1 {
            let mut df = -1i32;
            while df <= 1 {
                if !(dr == 0 && df == 0) {
                    let nf = f + df; let nr = r + dr;
                    if nf >= 0 && nf < 8 && nr >= 0 && nr < 8 { b |= 1u64 << (nr * 8 + nf); }
                }
                df += 1;
            }
            dr += 1;
        }
        t[i] = b; i += 1;
    }
    t
}
const fn build_rays() -> [[u8; 8]; 64] {
    let mut t = [[0u8; 8]; 64];
    let mut i = 0;
    while i < 64 {
        let f = (i & 7) as i32; let r = (i >> 3) as i32;
        let mut d = 0;
        while d < 8 {
            let mut n = 0;
            let mut nf = f + DIRS[d].0; let mut nr = r + DIRS[d].1;
            let mut nf = f + DIRS[d].1; let mut nr = r + DIRS[d].0;
            while nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
                n += 1;
                nf += DIRS[d].1; nr += DIRS[d].0;
            }
            t[i][d] = n as u8;
            d += 1;
        }
        i += 1;
    }
    t
}
// ray squares: RAYQ[sq][dir][k]
const RAYQ: [[[u8; 8]; 8]; 64] = build_rayq();
const fn build_rayq() -> [[[u8; 8]; 8]; 64] {
    let mut t = [[[0u8; 8]; 8]; 64];
    let mut i = 0;
    while i < 64 {
        let f = (i & 7) as i32; let r = (i >> 3) as i32;
        let mut d = 0;
        while d < 8 {
            let mut nf = f + DIRS[d].1; let mut nr = r + DIRS[d].0;
            let mut k = 0;
            while nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
                t[i][d][k] = (nr * 8 + nf) as u8;
                k += 1; nf += DIRS[d].1; nr += DIRS[d].0;
            }
            d += 1;
        }
        i += 1;
    }
    t
}

fn attacked(p: &Pos, sq: u32, by: u8) -> bool {
    let s = sq as usize;
    if KNIGHT_ATK[s] & p.bb[(1 * 2 + by) as usize] != 0 { return true; }
    if KING_ATK[s] & p.bb[(5 * 2 + by) as usize] != 0 { return true; }
    // pawns: a white pawn at sq attacks sq+7, sq+9 (wrapping handled by file mask)
    let f = sq & 7;
    let mut pm = 0u64;
    if by == 0 {
        if f > 0 { pm |= 1u64 << (s as u32 + 7); }
        if f < 7 { pm |= 1u64 << (s as u32 + 9); }
    } else {
        if f < 7 { pm |= 1u64 << (s as u32 - 7); }
        if f > 0 { pm |= 1u64 << (s as u32 - 9); }
    }
    if pm & p.bb[(0 * 2 + by) as usize] != 0 { return true; }
    // sliders
    let kf = (sq & 7) as i32; let kr = (sq >> 3) as i32;
    for d in 0..8 {
        let dr = DIRS[d].0; let df = DIRS[d].1;
        let mut nf = kf + df; let mut nr = kr + dr;
        let diag = d & 1 == 1;
        while nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
            let t = p.sq[(nr * 8 + nf) as usize];
            if t != 0 {
                if pside(t) == by {
                    let tt = ptype(t);
                    if tt == 5 || (diag && tt == 3) || (!diag && tt == 4) { return true; }
                }
                break;
            }
            nf += df; nr += dr;
        }
    }
    false
}

// ---------------------------------------------------------------- moves
// mv: from(6) | to(6)<<6 | promo(3)<<12 | flags<<15 ; flags: 1 cap, 2 ep, 4 castle, 8 dp
#[inline(always)]
fn mk(from: u32, to: u32, promo: u8, flag: u32) -> u32 {
    from | (to << 6) | ((promo as u32) << 12) | (flag << 15)
}

fn gen_moves(p: &Pos, caps_only: bool) -> Vec<u32> {
    let mut v = Vec::with_capacity(64);
    let us = p.side;
    let them = us ^ 1;
    let our = p.occ;
    let their = p.occ; // same
    let _ = their;
    let pawns = p.bb[(0 * 2 + us) as usize];
    let mut b = pawns;
    while b != 0 {
        let from = b.trailing_zeros();
        b &= b - 1;
        let f = (from & 7) as i32;
        let dir: i32 = if us == 0 { -8 } else { 8 };
        let one = (from as i32 + dir) as u32;
        if one > 63 { continue; }
        if !caps_only && p.sq[one as usize] == 0 {
            if one < 8 || one >= 56 {
                for &pr in &[4u8, 2, 3, 1] { v.push(mk(from, one, pr, 0)); }
            } else {
                v.push(mk(from, one, 0, 0));
                let start = if us == 0 { 51 } else { 11 };
                if from >> 3 == (if us == 0 { 6 } else { 1 }) {
                    let two = one as i32 + dir;
                    if p.sq[two as usize] == 0 { v.push(mk(from, two as u32, 0, 8)); }
                }
                let _ = start;
            }
        }
        // captures
        for df in [-1i32, 1] {
            let nf = f + df;
            if nf < 0 || nf > 7 { continue; }
            let to = (from as i32 + dir + df) as u32;
            let t = p.sq[to as usize];
            if t != 0 && pside(t) == them {
                if to < 8 || to >= 56 {
                    for &pr in &[4u8, 2, 3, 1] { v.push(mk(from, to, pr, 1)); }
                } else { v.push(mk(from, to, 0, 1)); }
            } else if t == 0 && p.ep >= 0 && to as i8 == p.ep {
                v.push(mk(from, to, 0, 2));
            }
        }
    }
    // knights
    let mut own = 0u64;
    for i in 0..6 { own |= p.bb[(i * 2 + us) as usize]; }
    let mut b = p.bb[(1 * 2 + us) as usize];
    while b != 0 {
        let from = b.trailing_zeros(); b &= b - 1;
        let mut a = KNIGHT_ATK[from as usize] & !own;
        while a != 0 {
            let to = a.trailing_zeros(); a &= a - 1;
            let t = p.sq[to as usize];
            let flag = if t != 0 && pside(t) == them { 1 } else { 0 };
            if !caps_only || flag == 1 { v.push(mk(from, to, 0, flag)); }
        }
    }
    // bishops, rooks, queens, king
    for t in 3u8..=5 {
        let dirs: &[usize] = match t { 3 => &[1, 3, 5, 7], 4 => &[0, 2, 4, 6], _ => &[0, 1, 2, 3, 4, 5, 6, 7] };
        let mut b = p.bb[((t - 1) * 2 + us) as usize];
        while b != 0 {
            let from = b.trailing_zeros(); b &= b - 1;
            let kf = (from & 7) as i32; let kr = (from >> 3) as i32;
            for &d in dirs.iter() {
                let mut nf = kf + DIRS[d].1; let mut nr = kr + DIRS[d].0;
                while nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
                    let to = (nr * 8 + nf) as u32;
                    let tt = p.sq[to as usize];
                    if tt == 0 {
                        if !caps_only { v.push(mk(from, to, 0, 0)); }
                    } else if pside(tt) == them {
                        v.push(mk(from, to, 0, 1));
                    }
                    if tt != 0 { break; }
                    nf += DIRS[d].1; nr += DIRS[d].0;
                }
            }
        }
    }
    // king
    {
        let from = p.king_sq(us);
        let mut a = if from > 63 { 0 } else { KING_ATK[from as usize] & !own };
        while a != 0 {
            let to = a.trailing_zeros(); a &= a - 1;
            let t = p.sq[to as usize];
            let flag = if t != 0 && pside(t) == them { 1 } else { 0 };
            if !caps_only || flag == 1 { v.push(mk(from, to, 0, flag)); }
        }
        if !caps_only {
            let them2 = them;
            if us == 0 {
                if p.castle & 1 != 0 && p.sq[61] == 0 && p.sq[62] == 0
                    && !attacked(p, 60, them2) && !attacked(p, 61, them2) && !attacked(p, 62, them2) {
                    v.push(mk(60, 62, 0, 4));
                }
                if p.castle & 2 != 0 && p.sq[59] == 0 && p.sq[58] == 0 && p.sq[57] == 0
                    && !attacked(p, 60, them2) && !attacked(p, 59, them2) && !attacked(p, 58, them2) {
                    v.push(mk(60, 58, 0, 4));
                }
            } else {
                if p.castle & 4 != 0 && p.sq[5] == 0 && p.sq[6] == 0
                    && !attacked(p, 4, them2) && !attacked(p, 5, them2) && !attacked(p, 6, them2) {
                    v.push(mk(4, 6, 0, 4));
                }
                if p.castle & 8 != 0 && p.sq[3] == 0 && p.sq[2] == 0 && p.sq[1] == 0
                    && !attacked(p, 4, them2) && !attacked(p, 3, them2) && !attacked(p, 2, them2) {
                    v.push(mk(4, 2, 0, 4));
                }
            }
        }
    }
    v
}

fn legal_moves(z: &Zobrist, p: &mut Pos) -> Vec<u32> {
    let mut out = Vec::new();
    for &mv in &gen_moves(p, false) {
        let u = make(z, p, mv);
        let ks = p.king_sq(p.side ^ 1); // side flipped in make; king of mover
        if !attacked(p, ks, p.side) { out.push(mv); }
        unmake(z, p, mv, u);
    }
    out
}

// ---------------------------------------------------------------- eval
// PSTs indexed 0=a8..63=h1 (white view; black mirrors by sq^56)
const PST_P_MG: [i32; 64] = [
     0,  0,  0,  0,  0,  0,  0,  0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
     5,  5, 10, 25, 25, 10,  5,  5,
     0,  0,  0, 20, 20,  0,  0,  0,
     5, -5,-10,  0,  0,-10, -5,  5,
     5, 10, 10,-20,-20, 10, 10,  5,
     0,  0,  0,  0,  0,  0,  0,  0];
const PST_P_EG: [i32; 64] = [
     0,  0,  0,  0,  0,  0,  0,  0,
    70, 70, 70, 70, 70, 70, 70, 70,
    30, 30, 30, 30, 30, 30, 30, 30,
    15, 15, 15, 15, 15, 15, 15, 15,
     7,  7,  7,  7,  7,  7,  7,  7,
     0,  0,  0,  0,  0,  0,  0,  0,
     0,  0,  0,  0,  0,  0,  0,  0,
     0,  0,  0,  0,  0,  0,  0,  0];
const PST_N_MG: [i32; 64] = [
   -50,-40,-30,-30,-30,-30,-40,-50,
   -40,-20,  0,  0,  0,  0,-20,-40,
   -30,  0, 10, 15, 15, 10,  0,-30,
   -30,  5, 15, 20, 20, 15,  5,-30,
   -30,  0, 15, 20, 20, 15,  0,-30,
   -30,  5, 10, 15, 15, 10,  5,-30,
   -40,-20,  0,  5,  5,  0,-20,-40,
   -50,-40,-30,-30,-30,-30,-40,-50];
const PST_N_EG: [i32; 64] = PST_N_MG;
const PST_B_MG: [i32; 64] = [
   -20,-10,-10,-10,-10,-10,-10,-20,
   -10,  0,  0,  0,  0,  0,  0,-10,
   -10,  0,  5, 10, 10,  5,  0,-10,
   -10,  5,  5, 10, 10,  5,  5,-10,
   -10,  0, 10, 10, 10, 10,  0,-10,
   -10, 10, 10, 10, 10, 10, 10,-10,
   -10,  5,  0,  0,  0,  0,  5,-10,
   -20,-10,-10,-10,-10,-10,-10,-20];
const PST_B_EG: [i32; 64] = [
   -20,-10,-10,-10,-10,-10,-10,-20,
   -10,  0,  0,  0,  0,  0,  0,-10,
   -10,  0,  5,  5,  5,  5,  0,-10,
   -10,  5,  5,  5,  5,  5,  5,-10,
   -10,  0,  5,  5,  5,  5,  0,-10,
   -10, 10,  5,  5,  5,  5, 10,-10,
   -10,  5,  0,  0,  0,  0,  5,-10,
   -20,-10,-10,-10,-10,-10,-10,-20];
const PST_R_MG: [i32; 64] = [
     0,  0,  0,  0,  0,  0,  0,  0,
     5, 10, 10, 10, 10, 10, 10,  5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
     0,  0,  0,  5,  5,  0,  0,  0];
const PST_R_EG: [i32; 64] = [
    0,  0,  0,  0,  0,  0,  0,  0,
    5,  5,  5,  5,  5,  5,  5,  5,
    0,  0,  0,  0,  0,  0,  0,  0,
    0,  0,  0,  0,  0,  0,  0,  0,
    0,  0,  0,  0,  0,  0,  0,  0,
    0,  0,  0,  0,  0,  0,  0,  0,
    0,  0,  0,  0,  0,  0,  0,  0,
    0,  0,  0,  5,  5,  0,  0,  0];
const PST_Q_MG: [i32; 64] = [
   -20,-10,-10, -5, -5,-10,-10,-20,
   -10,  0,  0,  0,  0,  0,  0,-10,
   -10,  0,  5,  5,  5,  5,  0,-10,
    -5,  0,  5,  5,  5,  5,  0, -5,
     0,  0,  5,  5,  5,  5,  0, -5,
   -10,  5,  5,  5,  5,  5,  0,-10,
   -10,  0,  5,  0,  0,  0,  0,-10,
   -20,-10,-10, -5, -5,-10,-10,-20];
const PST_Q_EG: [i32; 64] = PST_Q_MG;
const PST_K_MG: [i32; 64] = [
   -30,-40,-40,-50,-50,-40,-40,-30,
   -30,-40,-40,-50,-50,-40,-40,-30,
   -30,-40,-40,-50,-50,-40,-40,-30,
   -30,-40,-40,-50,-50,-40,-40,-30,
   -20,-30,-30,-40,-40,-30,-30,-20,
   -10,-20,-20,-20,-20,-20,-20,-10,
    20, 20,  0,  0,  0,  0, 20, 20,
    20, 30, 10,  0,  0, 10, 30, 20];
const PST_K_EG: [i32; 64] = [
   -50,-40,-30,-20,-20,-30,-40,-50,
   -30,-20,-10,  0,  0,-10,-20,-30,
   -30,-10, 20, 30, 30, 20,-10,-30,
   -30,-10, 30, 40, 40, 30,-10,-30,
   -30,-10, 30, 40, 40, 30,-10,-30,
   -30,-10, 20, 30, 30, 20,-10,-30,
   -30,-30,  0,  0,  0,  0,-30,-30,
   -50,-30,-30,-30,-30,-30,-30,-50];

const VAL: [i32; 7] = [0, 100, 320, 335, 505, 950, 0];
const PHASE_W: [i32; 7] = [0, 0, 1, 1, 2, 4, 0];

fn eval(z: &Zobrist, p: &Pos) -> i32 {
    let _ = z;
    let mut mg = [0i32; 2];
    let mut eg = [0i32; 2];
    let mut phase = 0i32;
    let mut nb = [0i32; 2];
    let mut nr = [0i32; 2];
    let mut nq = [0i32; 2];

    for side in 0..2u8 {
        // pieces
        for t in 1..=6u8 {
            let mut b = p.bb[((t - 1) * 2 + side) as usize];
            while b != 0 {
                let sq = b.trailing_zeros() as usize;
                b &= b - 1;
                let m = if side == 0 { sq } else { sq ^ 56 };
                mg[side as usize] += VAL[t as usize] + PST_MG(t, m);
                eg[side as usize] += VAL[t as usize] + PST_EG(t, m);
                phase += PHASE_W[t as usize];
                match t { 2 => nb[side as usize] += 1, 4 => nr[side as usize] += 1, 5 => nq[side as usize] += 1, _ => {} }
            }
        }
        // pawns
        let mut pawnfile = [0i32; 8];
        let mut b = p.bb[(side as usize)];
        while b != 0 {
            let sq = b.trailing_zeros();
            b &= b - 1;
            pawnfile[sq as usize & 7] += 1;
        }
        let _ = 0u64;
        for f in 0..8usize {
            let mut b = p.bb[(side as usize)] & (0x0101010101010101u64 << f);
            while b != 0 {
                let sq = b.trailing_zeros() as usize;
                b &= b - 1;
                if pawnfile[f] == 1 {
                    // isolated
                    mg[side as usize] -= 14; eg[side as usize] -= 18;
                }
                if pawnfile[f] > 1 {
                    mg[side as usize] -= 10; eg[side as usize] -= 18;
                }
                // passed?
                if !enemy_pawns_above(p, side, f, sq) {
                    let rank = if side == 0 { 7 - (sq >> 3) } else { sq >> 3 };
                    let bonus = [0i32, 5, 10, 20, 40, 70, 120, 0][rank as usize];
                    eg[side as usize] += bonus;
                    mg[side as usize] += bonus / 2;
                }
            }
        }
    }

    // bishop pair
    if p.bb[(2 * 2 + 0) as usize].count_ones() >= 2 { mg[0] += 30; eg[0] += 50; }
    if p.bb[(2 * 2 + 1) as usize].count_ones() >= 2 { mg[1] += 30; eg[1] += 50; }

    // rooks on open/semi-open files
    for side in 0..2u8 {
        let mut b = p.bb[(3 * 2 + side) as usize];
        while b != 0 {
            let sq = b.trailing_zeros() as usize;
            b &= b - 1;
            let f = sq & 7;
            let filemask = 0x0101010101010101u64 << f;
            let any_pawn = (p.bb[0] | p.bb[1]) & filemask;
            if any_pawn == 0 { mg[side as usize] += 18; eg[side as usize] += 10; }
            else {
                let own = p.bb[(side as usize)];
                if own & filemask == 0 { mg[side as usize] += 9; eg[side as usize] += 5; }
            }
        }
    }

    // mobility (knights + bishops + rooks + queens)
    for side in 0..2u8 {
        let our = p.occ;
        let mut b = p.bb[(1 * 2 + side) as usize];
        while b != 0 {
            let sq = b.trailing_zeros() as usize; b &= b - 1;
            let m = (KNIGHT_ATK[sq] & !our).count_ones() as i32;
            mg[side as usize] += (m - 4) * 4;
            eg[side as usize] += (m - 4) * 4;
        }
        for t in 3u8..=5 {
            let w: i32 = match t { 3 => 4, 4 => 3, _ => 2 };
            let dirs: &[usize] = match t { 3 => &[1, 3, 5, 7], 4 => &[0, 2, 4, 6], _ => &[0, 1, 2, 3, 4, 5, 6, 7] };
            let mut b = p.bb[((t - 1) * 2 + side) as usize];
            while b != 0 {
                let sq = b.trailing_zeros() as usize; b &= b - 1;
                let kf = (sq & 7) as i32; let kr = (sq >> 3) as i32;
                let mut m = 0i32;
                for &d in dirs.iter() {
                    let mut nf = kf + DIRS[d].1; let mut nr = kr + DIRS[d].0;
                    while nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
                        let t2 = p.sq[(nr * 8 + nf) as usize];
                        if t2 == 0 { m += 1; } else {
                            if pside(t2) != side { m += 1; }
                            break;
                        }
                        nf += DIRS[d].1; nr += DIRS[d].0;
                    }
                }
                mg[side as usize] += (m - 7) * w;
                eg[side as usize] += (m - 7) * w;
            }
        }
    }

    // king safety: pawn shield
    for side in 0..2u8 {
        let ks = p.king_sq(side) as usize;
        let kf = ks & 7;
        let kr = ks >> 3;
        let pr = if side == 0 { kr as i32 + 1 } else { kr as i32 - 1 };
        if pr >= 0 && pr < 8 {
            let mut shield = 0;
            for df in [-1i32, 0, 1] {
                let f = kf as i32 + df;
                if f < 0 || f > 7 { continue; }
                if p.sq[(pr * 8 + f) as usize] == pc(1, side) { shield += 1; }
            }
            mg[side as usize] += shield * 10 - 10;
            if shield == 0 { mg[side as usize] -= 15; }
        }
    }

    // king tropism in endgame: toward nearest pawn
    let eg_only = phase <= 6;
    if eg_only {
        for side in 0..2u8 {
            let ks = p.king_sq(side) as usize;
            let mut best = 999i32;
            let mut b = p.bb[(side as usize)];
            while b != 0 {
                let sq = b.trailing_zeros() as usize; b &= b - 1;
                let d = (ks as i32 - sq as i32).abs() + ((ks as i32 >> 3) - (sq as i32 >> 3)).abs();
                if d < best { best = d; }
            }
            if best < 999 { eg[side as usize] += (14 - best) * 6; }
        }
    }

    let ph = if phase > 24 { 24 } else { phase };
    let t = ph as i32;
    let score = (mg[0] * t + eg[0] * (24 - t)) - (mg[1] * t + eg[1] * (24 - t));
    score / 24 + 10 // tempo
}

#[inline(always)]
fn PST_MG(t: u8, m: usize) -> i32 {
    match t { 1 => PST_P_MG[m], 2 => PST_N_MG[m], 3 => PST_B_MG[m], 4 => PST_R_MG[m], 5 => PST_Q_MG[m], _ => PST_K_MG[m] }
}
#[inline(always)]
fn PST_EG(t: u8, m: usize) -> i32 {
    match t { 1 => PST_P_EG[m], 2 => PST_N_EG[m], 3 => PST_B_EG[m], 4 => PST_R_EG[m], 5 => PST_Q_EG[m], _ => PST_K_EG[m] }
}

// enemy pawns on files f-1..f+1 strictly "ahead" of sq for side
fn enemy_pawns_above(p: &Pos, side: u8, f: usize, sq: usize) -> bool {
    let them = side ^ 1;
    let lo = if f > 0 { f - 1 } else { 0 };
    let hi = if f < 7 { f + 1 } else { 7 };
    for ff in lo..=hi {
        let mut b = p.bb[(0 * 2 + them) as usize] & (0x0101010101010101u64 << ff);
        while b != 0 {
            let s = b.trailing_zeros() as usize;
            b &= b - 1;
            let ahead = if side == 0 { s < sq } else { s > sq };
            if ahead { return true; }
        }
    }
    false
}

// ---------------------------------------------------------------- search state
#[derive(Clone, Copy)]
struct TTEnt { key: u64, score: i32, depth: i16, flag: u8, ply: i16, mv: u32 }
const TT_BITS: u32 = 22;
const TT_SIZE: usize = 1 << TT_BITS;

struct S {
    z: Zobrist,
    tt: Vec<TTEnt>,
    killers: [[u32; 2]; MAXPLY],
    hist: [[i32; 64]; 64],
    path: Vec<u64>,
    nodes: u64,
    deadline: Instant,
    timeout: bool,
}

impl S {
    fn new() -> S {
        S {
            z: Zobrist::new(),
            tt: vec![TTEnt { key: 0, score: 0, depth: -1, flag: 0, ply: 0, mv: 0 }; TT_SIZE],
            killers: [[0; 2]; MAXPLY],
            hist: [[0; 64]; 64],
            path: Vec::with_capacity(MAXPLY + 8),
            nodes: 0,
            deadline: Instant::now() + Duration::from_secs(10),
            timeout: false,
        }
    }
    #[inline(always)]
    fn tick(&mut self) -> bool {
        self.nodes += 1;
        if self.nodes & 1023 == 0 && Instant::now() >= self.deadline { self.timeout = true; }
        self.timeout
    }
}

const FLAG_EXACT: u8 = 1;
const FLAG_BETA: u8 = 2;
const FLAG_ALPHA: u8 = 4;

fn mvv_lva(p: &Pos, mv: u32) -> i32 {
    let to = ((mv >> 6) & 63) as usize;
    let t = p.sq[to];
    let from = (mv & 63) as usize;
    let m = p.sq[from];
    if t != 0 { VAL[ptype(t) as usize] * 16 - VAL[ptype(m) as usize] } else { 0 }
}

fn score_move(s: &S, p: &Pos, mv: u32, ply: usize, ttmv: u32, hist: &[[i32; 64]; 64]) -> i32 {
    if mv == ttmv { return 1_000_000; }
    let flag = (mv >> 15) & 7;
    if flag & 1 != 0 || flag & 2 != 0 { return 500_000 + mvv_lva(p, mv); }
    if mv == s.killers[ply][0] { return 400_000; }
    if mv == s.killers[ply][1] { return 390_000; }
    hist[((mv & 63) as usize)][(((mv >> 6) & 63) as usize)]
}

fn qsearch(s: &mut S, p: &mut Pos, alpha: i32, beta: i32) -> i32 {
    let mut alpha = alpha;
    if s.tick() { return alpha; }
    let mut best = eval(&s.z, p);
    if best >= beta { return best; }
    if best > alpha { alpha = best; }
    let mut moves = gen_moves(p, true);
    let ttmv = 0u32;
    moves.sort_by(|a, b| score_move(s, p, *b, 0, ttmv, &s.hist).cmp(&score_move(s, p, *a, 0, ttmv, &s.hist)));
    for &mv in &moves {
        let flag = (mv >> 15) & 7;
        // delta pruning
        if flag & 1 == 0 && flag & 2 == 0 {
            let to = ((mv >> 6) & 63) as usize;
            let promo = (mv >> 12) & 7;
            if promo == 0 {
                let t = p.sq[to];
                if best + VAL[ptype(t) as usize] + 150 < alpha { continue; }
            }
        }
        let u = make(&s.z, p, mv);
        let sc = -qsearch(s, p, -beta, -alpha);
        unmake(&s.z, p, mv, u);
        if s.timeout { return alpha; }
        if sc >= beta { return sc; }
        if sc > alpha { alpha = sc; }
    }
    alpha
}

fn alpha_beta(s: &mut S, p: &mut Pos, depth: i32, alpha: i32, beta: i32, ply: usize, can_null: bool) -> i32 {
    let mut alpha = alpha;
    let mut depth = depth;
    if s.tick() { return alpha; }
    let in_check = attacked(p, p.king_sq(p.side), p.side ^ 1);
    if in_check && ply < MAXPLY - 4 { depth += 1; }
    if depth <= 0 { return qsearch(s, p, alpha, beta); }

    // draw detection
    if p.half >= 100 { return 0; }
    let n = s.path.len();
    let mut i = n;
    while i >= 2 && n - i < 80 {
        if s.path[i - 2] == p.key { return 0; }
        i -= 2;
    }

    // TT probe
    let idx = (p.key as usize) & (TT_SIZE - 1);
    let ttmv = {
        let e = &s.tt[idx];
        if e.key == p.key && e.depth as i32 >= depth {
            let mut sc = e.score;
            if sc > MATE - 1000 { sc += e.ply as i32; }
            else if sc < -MATE + 1000 { sc -= e.ply as i32; }
            if e.flag == FLAG_EXACT { return sc; }
            if e.flag == FLAG_BETA && sc >= beta { return sc; }
            if e.flag == FLAG_ALPHA && sc <= alpha { return sc; }
        }
        if e.key == p.key { e.mv } else { 0 }
    };

    s.path.push(p.key);
    let mut best = -INF;
    let mut flag = FLAG_ALPHA;
    let mut moves = gen_moves(p, false);
    moves.sort_by(|a, b| score_move(s, p, *b, ply, ttmv, &s.hist).cmp(&score_move(s, p, *a, ply, ttmv, &s.hist)));

    let mut best_mv = 0u32;
    let mut searched = 0;
    let mut non_pawn = 0;
    for i in 2..12 { non_pawn += p.bb[i].count_ones(); }

    for mi in 0..moves.len() {
        let mv = moves[mi];
        let u = make(&s.z, p, mv);
        let ks = p.king_sq(p.side ^ 1);
        if attacked(p, ks, p.side) { unmake(&s.z, p, mv, u); continue; }
        searched += 1;
        let flag_mv = (mv >> 15) & 7;
        let quiet = flag_mv & 7 == 0;

        // LMR
        let mut d2 = depth - 1;
        if depth >= 3 && quiet && searched > 3 && !in_check {
            d2 = depth - 2;
        }
        let mut sc;
        if d2 < 0 { d2 = 0; }
        sc = -alpha_beta(s, p, d2, -beta, -alpha, ply + 1, true);
        if !s.timeout && sc > alpha && d2 < depth - 1 && searched <= 12 {
            sc = -alpha_beta(s, p, depth - 1, -beta, -alpha, ply + 1, true);
        }
        unmake(&s.z, p, mv, u);
        if s.timeout { s.path.pop(); return alpha; }
        if sc > best { best = sc; best_mv = mv; }
        if sc > alpha {
            alpha = sc;
            flag = FLAG_EXACT;
            if sc >= beta {
                flag = FLAG_BETA;
                if quiet {
                    s.killers[ply][1] = s.killers[ply][0];
                    s.killers[ply][0] = mv;
                    let (f, t) = ((mv & 63) as usize, ((mv >> 6) & 63) as usize);
                    s.hist[f][t] += depth * depth;
                }
                break;
            }
        }
    }

    if searched == 0 {
        // checkmate or stalemate
        best = if in_check { -MATE + ply as i32 } else { 0 };
        flag = FLAG_EXACT;
    }

    // null move
    if !s.timeout && can_null && best < alpha && !in_check && depth >= 3 && non_pawn > 0 {
        let R = 2 + depth / 8;
        // null make
        let saved_ep = p.ep;
        if p.ep >= 0 { p.key ^= s.z.ep[p.ep as usize & 7]; }
        p.ep = -1;
        p.key ^= s.z.side;
        p.side ^= 1;
        let sc = -alpha_beta(s, p, depth - R, -beta, -beta + 1, ply + 1, false);
        p.side ^= 1;
        p.key ^= s.z.side;
        if saved_ep >= 0 { p.ep = saved_ep; p.key ^= s.z.ep[saved_ep as usize & 7]; }
        if s.timeout { s.path.pop(); return alpha; }
        if sc >= beta {
            s.path.pop();
            return sc;
        }
    }

    // TT store
    let mut sc = best;
    if sc > MATE - 1000 { sc -= ply as i32; }
    else if sc < -MATE + 1000 { sc += ply as i32; }
    let e = &mut s.tt[idx];
    if e.key != p.key || e.depth as i32 <= depth {
        *e = TTEnt { key: p.key, score: sc, depth: depth as i16, flag, ply: ply as i16, mv: best_mv };
    }
    s.path.pop();
    best
}

fn root_search(s: &mut S, p: &mut Pos, depth: i32, moves: &mut Vec<u32>, scores: &mut Vec<i32>) -> i32 {
    let mut alpha = -INF;
    let beta = INF;
    let ttmv = {
        let idx = (p.key as usize) & (TT_SIZE - 1);
        let e = &s.tt[idx];
        if e.key == p.key { e.mv } else { 0 }
    };
    // order by previous scores
    let mut order: Vec<usize> = (0..moves.len()).collect();
    order.sort_by(|a, b| scores[*b].cmp(&scores[*a]));
    let mut best = -INF;
    let mut best_i = 0;
    s.path.push(p.key);
    for &oi in &order {
        let mv = moves[oi];
        let u = make(&s.z, p, mv);
        let sc = -alpha_beta(s, p, depth - 1, -beta, -alpha, 1, true);
        unmake(&s.z, p, mv, u);
        scores[oi] = sc;
        if s.timeout { s.path.pop(); return best; }
        if sc > best { best = sc; best_i = oi; }
        if sc > alpha { alpha = sc; }
    }
    s.path.pop();
    let _ = (ttmv, best_i);
    best
}

fn choose(s: &mut S, fen: &str, budget: Duration) -> (u32, u32, u8) {
    let mut p = Pos::from_fen(&s.z, fen);
    let mut moves = legal_moves(&s.z, &mut p);
    if moves.is_empty() { return (0, 0, 0); }
    if moves.len() == 1 {
        let mv = moves[0];
        return ((mv & 63), ((mv >> 6) & 63), ((mv >> 12) & 7) as u8);
    }
    s.deadline = Instant::now() + budget;
    s.timeout = false;
    let mut scores = vec![-INF; moves.len()];
    let mut best_mv = moves[0];
    let mut best_score = -INF;
    for depth in 1..=60 {
        let sc = root_search(s, &mut p, depth, &mut moves, &mut scores);
        if s.timeout && depth > 1 { break; }
        // pick best by scores
        let mut bi = 0;
        for i in 0..scores.len() { if scores[i] > scores[bi] { bi = i; } }
        best_mv = moves[bi];
        best_score = scores[bi];
        if sc.abs() >= MATE - 100 { break; }
    }
    let _ = best_score;
    ((best_mv & 63), ((best_mv >> 6) & 63), ((best_mv >> 12) & 7) as u8)
}

// ---------------------------------------------------------------- perft
fn perft(z: &Zobrist, p: &mut Pos, d: u32) -> u64 {
    perft_rec(z, p, d, &mut Vec::new())
}
fn perft_rec(z: &Zobrist, p: &mut Pos, d: u32, path: &mut Vec<u32>) -> u64 {
    if d == 0 { return 1; }
    let mut n = 0;
    for &mv in &gen_moves(p, false) {
        let u = make(z, p, mv);
        path.push(mv);
        let ks = p.king_sq(p.side ^ 1);
        if !attacked(p, ks, p.side) { n += perft_rec(z, p, d - 1, path); }
        path.pop();
        unmake(z, p, mv, u);
    }
    n
}

// ---------------------------------------------------------------- main
fn extract_fen(line: &str) -> Option<String> {
    let i = line.find("\"fen\"")?;
    let j = line[i..].find(':')? + i;
    let k = line[j..].find('"')? + j + 1;
    let e = line[k..].find('"')? + k;
    Some(line[k..e].to_string())
}

fn promo_char(p: u8) -> Option<char> {
    match p { 1 => Some('n'), 2 => Some('b'), 3 => Some('r'), 4 => Some('q'), _ => None }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut budget_ms: u64 = 10000;
    let mut perft_d: u32 = 0;
    let mut show_moves = false;
    let mut fen_arg: Option<String> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--budget-ms" => { i += 1; if i < args.len() { budget_ms = args[i].parse().unwrap_or(10000); } }
            "--perft" => { i += 1; if i < args.len() { perft_d = args[i].parse().unwrap_or(1); } }
            "--moves" => { show_moves = true; }
            _ => { if !args[i].starts_with("--") { fen_arg = Some(args[i].clone()); } }
        }
        i += 1;
    }

    if args.iter().any(|a| a == "--kn") { dbg_kn(); return; }
    if args.iter().any(|a| a == "--att") {
        let z = Zobrist::new();
        let mut p = Pos::from_fen(&z, &fen_arg.unwrap_or_else(|| "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1".to_string()));
        for &mv in &gen_moves(&p, false) {
            let u = make(&z, &mut p, mv);
            let ks = p.king_sq(p.side ^ 1);
            eprintln!("{}{} king={} attacked={}", sq_name(mv & 63), sq_name((mv >> 6) & 63), ks, attacked(&p, ks, p.side));
            unmake(&z, &mut p, mv, u);
        }
        return;
    }

    if args.iter().any(|a| a == "--split") {
        let z = Zobrist::new();
        let mut p = Pos::from_fen(&z, &fen_arg.unwrap_or_else(|| "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1".to_string()));
        for &mv in &legal_moves(&z, &mut p) {
            let u = make(&z, &mut p, mv);
            let n = perft(&z, &mut p, perft_d - 1);
            unmake(&z, &mut p, mv, u);
            println!("{}{} {}", sq_name(mv & 63), sq_name((mv >> 6) & 63), n);
        }
        return;
    }

    if perft_d > 0 {
        let fen = fen_arg.unwrap_or_else(|| "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1".to_string());
        let z = Zobrist::new();
        let mut p = Pos::from_fen(&z, &fen);
        let t = Instant::now();
        let n = perft(&z, &mut p, perft_d);
        println!("{} {}ms", n, t.elapsed().as_millis());
        return;
    }

    if show_moves {
        let z = Zobrist::new();
        let mut p = Pos::from_fen(&z, &fen_arg.unwrap_or_else(|| "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1".to_string()));
        dbg_board(&p);
        for mv in gen_moves(&p, false) {
            let from = mv & 63; let to = (mv >> 6) & 63; let fl = (mv >> 15) & 7;
            println!("{}{} flag={} promo={}", sq_name(from), sq_name(to), fl, (mv >> 12) & 7);
        }
        return;
    }

    let mut s = S::new();
    let stdin = std::io::stdin();
    let mut buf = String::new();
    loop {
        buf.clear();
        let r = stdin.read_line(&mut buf);
        match r { Ok(0) => break, Ok(_) => {}, Err(_) => break }
        let line = buf.trim();
        if line.is_empty() { continue; }
        if let Some(fen) = extract_fen(line) {
            let (f, t, pr) = choose(&mut s, &fen, Duration::from_millis(budget_ms));
            let mut out = format!("{{\"type\":\"move\",\"from\":\"{}\",\"to\":\"{}\"", sq_name(f), sq_name(t));
            if let Some(c) = promo_char(pr) { out.push_str(&format!(",\"promotion\":\"{}\"", c)); }
            out.push('}');
            println!("{}", out);
            let _ = std::io::stdout().flush();
        }
    }
}
#[allow(dead_code)]
fn dbg_board(p: &Pos) {
    for r in 0..8 {
        let mut line = String::new();
        for f in 0..8 { line.push_str(&format!("{:>3}", match p.sq[r*8+f] { 0 => '.', 1 => 'P', 2 => 'N', 3 => 'B', 4 => 'R', 5 => 'Q', 6 => 'K', 9 => 'p', 10 => 'n', 11 => 'b', 12 => 'r', 13 => 'q', 14 => 'k', _ => '?' })); }
        eprintln!("{}", line);
    }
    eprintln!("wp={:016x} bp={:016x} wk={:016x} bk={:016x}", p.bb[0], p.bb[1], p.bb[10], p.bb[11]);
}

#[allow(dead_code)]
fn dbg_kn() {
    for i in [55u32, 6, 28, 42] {
        eprintln!("KN[{}] = {:016x}", i, KNIGHT_ATK[i as usize]);
    }
}
