// muse-glimmer-1.5-ud_q4_k_xl-xhigh-rust
// Bitboard alpha-beta chess engine, JSON-lines protocol (see ENGINES.md).
// Squares: 0=a1, 63=h8. Pieces: 0..5 white P,N,B,R,Q,K ; 6..11 black.
use std::io::{BufRead, Write};
use std::time::{Duration, Instant};

const WP: usize = 0; const WN: usize = 1; const WB: usize = 2; const WR: usize = 3;
const WQ: usize = 4; const WK: usize = 5;
const BP: usize = 6; const BN: usize = 7; const BB: usize = 8; const BR: usize = 9;
const BQ: usize = 10; const BK: usize = 11;
const MATE: i32 = 100_000;
const INF: i32 = 1_000_000;

fn file_of(s: u32) -> u32 { s % 8 }
fn rank_of(s: u32) -> u32 { s / 8 }
fn sq_name(s: u32) -> String {
    let mut b = [0u8; 2];
    b[0] = b'a' + file_of(s) as u8;
    b[1] = b'1' + rank_of(s) as u8;
    String::from_utf8(b.to_vec()).unwrap()
}
fn parse_sq(s: &str) -> Option<u32> {
    let b = s.as_bytes();
    if b.len() != 2 || !b[0].is_ascii_lowercase() || !(b'1'..=b'8').contains(&b[1]) { return None; }
    Some((b[1] - b'1') as u32 * 8 + (b[0] - b'a') as u32)
}
fn lsb(bb: u64) -> u32 { bb.trailing_zeros() }
fn pop_lsb(bb: &mut u64) -> u32 { let s = lsb(*bb); *bb &= *bb - 1; s }
fn has(bb: u64, s: u32) -> bool { bb & (1u64 << s) != 0 }
fn put(bb: &mut u64, s: u32) { *bb |= 1u64 << s; }
fn clr(bb: &mut u64, s: u32) { *bb &= !(1u64 << s); }

// ---------- Zobrist ----------
struct Zobrist { piece: [[u64; 64]; 12], side: u64, castle: [u64; 16], ep: [u64; 64] }
fn splitmix(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E3779B97F4A7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);
    z ^ (z >> 31)
}
fn zobrist_init() -> Zobrist {
    let mut st = 0x12345678u64;
    let mut piece = [[0u64; 64]; 12];
    for p in piece.iter_mut().flatten() { *p = splitmix(&mut st); }
    let side = splitmix(&mut st);
    let mut castle = [0u64; 16];
    for c in castle.iter_mut() { *c = splitmix(&mut st); }
    let mut ep = [0u64; 64];
    for e in ep.iter_mut() { *e = splitmix(&mut st); }
    Zobrist { piece, side, castle, ep }
}
static mut ZOB: Option<Zobrist> = None;
fn zob() -> &'static Zobrist {
    unsafe { if ZOB.is_none() { ZOB = Some(zobrist_init()); } ZOB.as_ref().unwrap() }
}

// ---------- Attack helpers ----------
fn knight_attacks(s: u32) -> u64 {
    let (f, r) = (file_of(s) as i32, rank_of(s) as i32);
    let mut bb = 0u64;
    for (df, dr) in [(1, 2), (2, 1), (2, -1), (1, -2), (-1, -2), (-2, -1), (-2, 1), (-1, 2)] {
        let (nf, nr) = (f + df, r + dr);
        if (0..8).contains(&nf) && (0..8).contains(&nr) { bb |= 1u64 << (nr * 8 + nf); }
    }
    bb
}
fn king_attacks(s: u32) -> u64 {
    let (f, r) = (file_of(s) as i32, rank_of(s) as i32);
    let mut bb = 0u64;
    for df in -1..=1 { for dr in -1..=1 {
        if df == 0 && dr == 0 { continue; }
        let (nf, nr) = (f + df, r + dr);
        if (0..8).contains(&nf) && (0..8).contains(&nr) { bb |= 1u64 << (nr * 8 + nf); }
    } }
    bb
}
fn pawn_attacks(s: u32, white: bool) -> u64 {
    let (f, r) = (file_of(s) as i32, rank_of(s) as i32);
    let nr = if white { r + 1 } else { r - 1 };
    let mut bb = 0u64;
    for df in [-1, 1] {
        let nf = f + df;
        if (0..8).contains(&nf) && (0..8).contains(&nr) { bb |= 1u64 << (nr * 8 + nf); }
    }
    bb
}
const ORTHO: [(i32, i32); 4] = [(1, 0), (-1, 0), (0, 1), (0, -1)];
const DIAG: [(i32, i32); 4] = [(1, 1), (1, -1), (-1, 1), (-1, -1)];
fn ray_attacks(s: u32, dirs: &[(i32, i32)], occ: u64) -> u64 {
    let (f, r) = (file_of(s) as i32, rank_of(s) as i32);
    let mut bb = 0u64;
    for &(df, dr) in dirs {
        let mut nf = f + df; let mut nr = r + dr;
        while (0..8).contains(&nf) && (0..8).contains(&nr) {
            let sq = (nr * 8 + nf) as u32;
            bb |= 1u64 << sq;
            if has(occ, sq) { break; }
            nf += df; nr += dr;
        }
    }
    bb
}

// ---------- Board ----------
#[derive(Clone, Copy)]
struct Undo {
    piece: usize,      // moving piece index
    captured: i8,      // piece index captured, -1 none
    captured_sq: u32,  // square of captured piece (differs for ep)
    castling: u8, ep: i32, halfmove: u32,
}
#[derive(Clone)]
struct Board {
    pieces: [u64; 12],
    white: u64, black: u64,
    side_white: bool,
    castling: u8, // 1 WK, 2 WQ, 4 BK, 8 BQ
    ep: i32,      // -1 or square
    halfmove: u32,
    hash: u64,
}
impl Board {
    fn occupied(&self) -> u64 { self.white | self.black }
    fn own(&self) -> u64 { if self.side_white { self.white } else { self.black } }
    fn enemy(&self) -> u64 { if self.side_white { self.black } else { self.white } }
    fn base(&self) -> usize { if self.side_white { 0 } else { 6 } }
    fn compute_hash(&self) -> u64 {
        let z = zob(); let mut h = 0u64;
        for p in 0..12 { let mut bb = self.pieces[p]; while bb != 0 { h ^= z.piece[p][pop_lsb(&mut bb) as usize]; } }
        if self.side_white { h ^= z.side; }
        h ^= z.castle[self.castling as usize];
        if self.ep >= 0 { h ^= z.ep[self.ep as usize]; }
        h
    }
    fn parse_fen(fen: &str) -> Option<Board> {
        let parts: Vec<&str> = fen.split_whitespace().collect();
        if parts.is_empty() { return None; }
        let mut pieces = [0u64; 12];
        let (mut white, mut black) = (0u64, 0u64);
        let mut rank: i32 = 7; let mut file: i32 = 0;
        for ch in parts[0].chars() {
            match ch {
                '/' => { rank -= 1; file = 0; }
                '1'..='8' => file += ch as i32 - '0' as i32,
                _ => {
                    if rank < 0 || file < 0 || file > 7 { return None; }
                    let sq = (rank * 8 + file) as u32;
                    let idx = match ch {
                        'P' => WP, 'N' => WN, 'B' => WB, 'R' => WR, 'Q' => WQ, 'K' => WK,
                        'p' => BP, 'n' => BN, 'b' => BB, 'r' => BR, 'q' => BQ, 'k' => BK,
                        _ => return None,
                    };
                    put(&mut pieces[idx], sq);
                    if idx < 6 { put(&mut white, sq); } else { put(&mut black, sq); }
                    file += 1;
                }
            }
        }
        let mut b = Board { pieces, white, black, side_white: true, castling: 0, ep: -1, halfmove: 0, hash: 0 };
        if parts.len() > 1 { b.side_white = parts[1] == "w" || parts[1] == "white"; }
        if parts.len() > 2 {
            for ch in parts[2].chars() {
                match ch { 'K' => b.castling |= 1, 'Q' => b.castling |= 2, 'k' => b.castling |= 4, 'q' => b.castling |= 8, _ => {} }
            }
        }
        if parts.len() > 3 && parts[3] != "-" { b.ep = parse_sq(parts[3])? as i32; }
        if parts.len() > 4 { b.halfmove = parts[4].parse().unwrap_or(0); }
        b.hash = b.compute_hash();
        Some(b)
    }
    fn to_fen(&self) -> String {
        let mut rows = Vec::new();
        for r in (0..8).rev() {
            let mut row = String::new(); let mut empty = 0;
            for f in 0..8 {
                let s = r * 8 + f;
                let mut ch = ' ';
                for p in 0..12 { if has(self.pieces[p], s) { ch = "PNBRQKpnbrqk".chars().nth(p).unwrap(); break; } }
                if ch == ' ' { empty += 1; } else { if empty > 0 { row.push_str(&empty.to_string()); empty = 0; } row.push(ch); }
            }
            if empty > 0 { row.push_str(&empty.to_string()); }
            rows.push(row);
        }
        let mut cast = String::new();
        if self.castling & 1 != 0 { cast.push('K'); }
        if self.castling & 2 != 0 { cast.push('Q'); }
        if self.castling & 4 != 0 { cast.push('k'); }
        if self.castling & 8 != 0 { cast.push('q'); }
        if cast.is_empty() { cast.push('-'); }
        format!("{} {} {} {} 0 1", rows.join("/"), if self.side_white { "w" } else { "b" }, cast, if self.ep >= 0 { sq_name(self.ep as u32) } else { "-".to_string() })
    }
    fn is_attacked(&self, sq: u32, by_white: bool) -> bool {
        let base = if by_white { 0 } else { 6 };
        let (f, r) = (file_of(sq) as i32, rank_of(sq) as i32);
        // pawns: attacker sits one rank behind the target (relative to its advance)
        let pr = if by_white { r - 1 } else { r + 1 };
        if (0..8).contains(&pr) {
            for df in [-1i32, 1] {
                let nf = f + df;
                if (0..8).contains(&nf) && has(self.pieces[base], (pr * 8 + nf) as u32) { return true; }
            }
        }
        for (df, dr) in [(1, 2), (2, 1), (2, -1), (1, -2), (-1, -2), (-2, -1), (-2, 1), (-1, 2)] {
            let (nf, nr) = (f + df, r + dr);
            if (0..8).contains(&nf) && (0..8).contains(&nr) && has(self.pieces[base + 1], (nr * 8 + nf) as u32) { return true; }
        }
        if king_attacks(sq) & self.pieces[base + 5] != 0 { return true; }
        let occ = self.occupied();
        if ray_attacks(sq, &ORTHO, occ) & (self.pieces[base + 3] | self.pieces[base + 4]) != 0 { return true; }
        if ray_attacks(sq, &DIAG, occ) & (self.pieces[base + 2] | self.pieces[base + 4]) != 0 { return true; }
        false
    }
    fn in_check(&self) -> bool {
        let king_bb = self.pieces[self.base() + 5];
        if king_bb == 0 { return false; }
        self.is_attacked(lsb(king_bb), !self.side_white)
    }
    fn king_sq(&self) -> u32 { lsb(self.pieces[self.base() + 5]) }
}
// move: from | to<<6 | promo<<12 (1 N,2 B,3 R,4 Q) | flag<<15 (1 double,2 ep,4 Kcastle,8 Qcastle)
fn m_from(m: u32) -> u32 { m & 63 }
fn m_to(m: u32) -> u32 { (m >> 6) & 63 }
fn m_promo(m: u32) -> u32 { (m >> 12) & 7 }
fn m_flag(m: u32) -> u32 { m >> 15 }
fn mk_move(from: u32, to: u32, promo: u32, flag: u32) -> u32 {
    from | (to << 6) | (promo << 12) | (flag << 15)
}
const PROMO_PIECES: [usize; 5] = [0, WN, WB, WR, WQ]; // index by promo code, white base

impl Board {
    fn make(&mut self, m: u32) -> Undo {
        let z = zob();
        let (from, to, promo, flag) = (m_from(m), m_to(m), m_promo(m), m_flag(m));
        let white = self.side_white;
        let base = self.base();
        let mut piece = WP;
        for p in base..base + 6 {
            if has(self.pieces[p], from) { piece = p; break; }
        }
        let undo = Undo {
            piece, captured: -1, captured_sq: to, castling: self.castling, ep: self.ep, halfmove: self.halfmove,
        };
        let mut undo = undo;
        // captured piece (incl. ep)
        let cap_sq = if flag & 2 != 0 { if white { to - 8 } else { to + 8 } } else { to };
        let mut captured: i8 = -1;
        for p in (if white { 6 } else { 0 })..(if white { 12 } else { 6 }) {
            if has(self.pieces[p], cap_sq) { captured = p as i8; break; }
        }
        undo.captured = captured; undo.captured_sq = cap_sq;
        // hash: side, castling, ep
        self.hash ^= z.side;
        self.hash ^= z.castle[self.castling as usize];
        if self.ep >= 0 { self.hash ^= z.ep[self.ep as usize]; }
        self.hash ^= z.piece[piece][from as usize];
        clr(&mut self.pieces[piece], from);
        if white { clr(&mut self.white, from); } else { clr(&mut self.black, from); }
        if captured >= 0 {
            let cp = captured as usize;
            clr(&mut self.pieces[cp], cap_sq);
            if white { clr(&mut self.black, cap_sq); } else { clr(&mut self.white, cap_sq); }
            self.hash ^= z.piece[cp][cap_sq as usize];
        }
        if promo != 0 {
            let np = base + PROMO_PIECES[promo as usize];
            put(&mut self.pieces[np], to);
            self.hash ^= z.piece[np][to as usize];
        } else {
            put(&mut self.pieces[piece], to);
            self.hash ^= z.piece[piece][to as usize];
        }
        if white { put(&mut self.white, to); } else { put(&mut self.black, to); }
        // castling rook
        if flag & 4 != 0 {
            let (rf, rt, rp) = if white { (7, 5, WR) } else { (63, 61, BR) };
            clr(&mut self.pieces[rp], rf); put(&mut self.pieces[rp], rt);
            if white { clr(&mut self.white, rf); put(&mut self.white, rt); } else { clr(&mut self.black, rf); put(&mut self.black, rt); }
            self.hash ^= z.piece[rp][rf as usize] ^ z.piece[rp][rt as usize];
        } else if flag & 8 != 0 {
            let (rf, rt, rp) = if white { (0, 3, WR) } else { (56, 59, BR) };
            clr(&mut self.pieces[rp], rf); put(&mut self.pieces[rp], rt);
            if white { clr(&mut self.white, rf); put(&mut self.white, rt); } else { clr(&mut self.black, rf); put(&mut self.black, rt); }
            self.hash ^= z.piece[rp][rf as usize] ^ z.piece[rp][rt as usize];
        }
        // castling rights
        if piece == WK { self.castling &= !3; }
        if piece == BK { self.castling &= !12; }
        if from == 0 || cap_sq == 0 { self.castling &= !2; }
        if from == 7 || cap_sq == 7 { self.castling &= !1; }
        if from == 56 || cap_sq == 56 { self.castling &= !8; }
        if from == 63 || cap_sq == 63 { self.castling &= !4; }
        self.hash ^= z.castle[self.castling as usize];
        // ep
        self.ep = if flag & 1 != 0 { ((from + to) / 2) as i32 } else { -1 };
        if self.ep >= 0 { self.hash ^= z.ep[self.ep as usize]; }
        self.halfmove = if piece == WP || piece == BP || captured >= 0 { 0 } else { self.halfmove + 1 };
        self.side_white = !white;
        undo
    }
    fn unmake(&mut self, m: u32, u: Undo) {
        let z = zob();
        let (from, to, promo, flag) = (m_from(m), m_to(m), m_promo(m), m_flag(m));
        self.side_white = !self.side_white;
        let white = self.side_white;
        let base = self.base();
        self.hash ^= z.side;
        self.hash ^= z.castle[self.castling as usize];
        if self.ep >= 0 { self.hash ^= z.ep[self.ep as usize]; }
        if flag & 4 != 0 {
            let (rf, rt, rp) = if white { (7, 5, WR) } else { (63, 61, BR) };
            clr(&mut self.pieces[rp], rt); put(&mut self.pieces[rp], rf);
            if white { clr(&mut self.white, rt); put(&mut self.white, rf); } else { clr(&mut self.black, rt); put(&mut self.black, rf); }
            self.hash ^= z.piece[rp][rt as usize] ^ z.piece[rp][rf as usize];
        } else if flag & 8 != 0 {
            let (rf, rt, rp) = if white { (0, 3, WR) } else { (56, 59, BR) };
            clr(&mut self.pieces[rp], rt); put(&mut self.pieces[rp], rf);
            if white { clr(&mut self.white, rt); put(&mut self.white, rf); } else { clr(&mut self.black, rt); put(&mut self.black, rf); }
            self.hash ^= z.piece[rp][rf as usize] ^ z.piece[rp][rt as usize];
        }
        // piece back to 'from'
        if promo != 0 {
            let np = base + PROMO_PIECES[promo as usize];
            clr(&mut self.pieces[np], to);
            self.hash ^= z.piece[np][to as usize];
            put(&mut self.pieces[base], from);
            self.hash ^= z.piece[base][from as usize];
        } else {
            clr(&mut self.pieces[u.piece], to);
            self.hash ^= z.piece[u.piece][to as usize];
            put(&mut self.pieces[u.piece], from);
            self.hash ^= z.piece[u.piece][from as usize];
        }
        clr(&mut self.white, to); clr(&mut self.black, to);
        if white { put(&mut self.white, from); } else { put(&mut self.black, from); }
        if u.captured >= 0 {
            let cp = u.captured as usize;
            put(&mut self.pieces[cp], u.captured_sq);
            self.hash ^= z.piece[cp][u.captured_sq as usize];
            if white { put(&mut self.black, u.captured_sq); } else { put(&mut self.white, u.captured_sq); }
        }
        self.castling = u.castling;
        self.hash ^= z.castle[self.castling as usize];
        self.ep = u.ep;
        if self.ep >= 0 { self.hash ^= z.ep[self.ep as usize]; }
        self.halfmove = u.halfmove;
    }
}
#[derive(Clone, Copy)]
struct MoveList { moves: [u32; 256], len: usize }
impl MoveList {
    fn new() -> Self { MoveList { moves: [0; 256], len: 0 } }
    fn push(&mut self, m: u32) { if self.len < 256 { self.moves[self.len] = m; self.len += 1; } }
    fn iter(&self) -> std::iter::Copied<std::slice::Iter<'_, u32>> { self.moves[..self.len].iter().copied() }
    fn is_empty(&self) -> bool { self.len == 0 }
}
impl Board {
    fn gen_pseudo(&self, captures_only: bool, out: &mut MoveList) {
        let white = self.side_white;
        let base = self.base();
        let own = self.own(); let enemy = self.enemy(); let occ = self.occupied();
        // pawns
        let mut pawns = self.pieces[base];
        while pawns != 0 {
            let s = pop_lsb(&mut pawns);
            let (f, r) = (file_of(s), rank_of(s));
            let dir: i32 = if white { 8 } else { -8 };
            let start_rank: u32 = if white { 1 } else { 6 };
            let promo_rank: u32 = if white { 7 } else { 0 };
            let one = s as i32 + dir;
            if (0..64).contains(&one) && !has(occ, one as u32) {
                if !captures_only {
                    if rank_of(one as u32) == promo_rank {
                        for pr in [4, 3, 2, 1] { out.push(mk_move(s, one as u32, pr, 0)); }
                    } else {
                        out.push(mk_move(s, one as u32, 0, 0));
                        let two = s as i32 + 2 * dir;
                        if r == start_rank && !has(occ, two as u32) { out.push(mk_move(s, two as u32, 0, 1)); }
                    }
                }
            }
            for df in [-1i32, 1] {
                let nf = f as i32 + df; let nr = r as i32 + if white { 1 } else { -1 };
                if !(0..8).contains(&nf) || !(0..8).contains(&nr) { continue; }
                let t = (nr * 8 + nf) as u32;
                if has(enemy, t) {
                    if rank_of(t) == promo_rank { for pr in [4, 3, 2, 1] { out.push(mk_move(s, t, pr, 0)); } }
                    else { out.push(mk_move(s, t, 0, 0)); }
                } else if self.ep >= 0 && self.ep as u32 == t {
                    out.push(mk_move(s, t, 0, 2));
                }
            }
        }
        // knights / king
        for (kind, attacks_fn) in [(1usize, knight_attacks as fn(u32) -> u64), (5usize, king_attacks as fn(u32) -> u64)] {
            let mut bb = self.pieces[base + kind];
            while bb != 0 {
                let s = pop_lsb(&mut bb);
                let mut att = attacks_fn(s) & !own;
                while att != 0 {
                    let t = pop_lsb(&mut att);
                    if captures_only && !has(enemy, t) { continue; }
                    out.push(mk_move(s, t, 0, 0));
                }
            }
        }
        // sliders
        for (kind, dirs) in [(2usize, &DIAG[..]), (3usize, &ORTHO[..]), (4usize, &ORTHO[..]), (4usize, &DIAG[..])] {
            let mut bb = self.pieces[base + kind];
            while bb != 0 {
                let s = pop_lsb(&mut bb);
                let mut att = ray_attacks(s, dirs, occ) & !own;
                while att != 0 {
                    let t = pop_lsb(&mut att);
                    if captures_only && !has(enemy, t) { continue; }
                    out.push(mk_move(s, t, 0, 0));
                }
            }
        }
        // castling (never a capture)
        if !captures_only {
            if white {
                if self.castling & 1 != 0 && !has(occ, 5) && !has(occ, 6) && has(self.pieces[WR], 7)
                    && !self.is_attacked(4, false) && !self.is_attacked(5, false) && !self.is_attacked(6, false) {
                    out.push(mk_move(4, 6, 0, 4));
                }
                if self.castling & 2 != 0 && !has(occ, 1) && !has(occ, 2) && !has(occ, 3) && has(self.pieces[WR], 0)
                    && !self.is_attacked(4, false) && !self.is_attacked(3, false) && !self.is_attacked(2, false) {
                    out.push(mk_move(4, 2, 0, 8));
                }
            } else {
                if self.castling & 4 != 0 && !has(occ, 61) && !has(occ, 62) && has(self.pieces[BR], 63)
                    && !self.is_attacked(60, true) && !self.is_attacked(61, true) && !self.is_attacked(62, true) {
                    out.push(mk_move(60, 62, 0, 4));
                }
                if self.castling & 8 != 0 && !has(occ, 57) && !has(occ, 58) && !has(occ, 59) && has(self.pieces[BR], 56)
                    && !self.is_attacked(60, true) && !self.is_attacked(59, true) && !self.is_attacked(58, true) {
                    out.push(mk_move(60, 58, 0, 8));
                }
            }
        }
    }
    fn gen_legal(&mut self, out: &mut MoveList) {
        let mut pseudo = MoveList::new();
        self.gen_pseudo(false, &mut pseudo);
        for m in pseudo.iter() {
            let mover_white = self.side_white;
            let u = self.make(m);
            let ksq = lsb(self.pieces[if mover_white { WK } else { BK }]);
            if !self.is_attacked(ksq, !mover_white) { out.push(m); }
            self.unmake(m, u);
        }
    }
    fn is_capture(&self, m: u32) -> bool {
        m_flag(m) & 2 != 0 || has(self.enemy(), m_to(m)) || m_promo(m) != 0
    }
    fn captured_value(&self, m: u32) -> i32 {
        let cap_sq = if m_flag(m) & 2 != 0 { if self.side_white { m_to(m) - 8 } else { m_to(m) + 8 } } else { m_to(m) };
        for p in 0..12 { if has(self.pieces[p], cap_sq) { return VALUE_MG[p]; } }
        0
    }
}
// ---------- Evaluation (tables a8-first, as published) ----------
const VALUES_MG: [i32; 12] = [100, 320, 330, 500, 900, 20000, 100, 320, 330, 500, 900, 20000];
const VALUE_MG: [i32; 12] = VALUES_MG;
const PST_PAWN: [i32; 64] = [
 0,0,0,0,0,0,0,0, 50,50,50,50,50,50,50,50, 10,10,20,30,30,20,10,10,
 5,5,10,25,25,10,5,5, 0,0,0,20,20,0,0,0, 5,-5,-10,0,0,-10,-5,5,
 5,10,10,-20,-20,10,10,5, 0,0,0,0,0,0,0,0];
const PST_KNIGHT: [i32; 64] = [
 -50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40, -30,0,10,15,15,10,0,-30,
 -30,5,15,20,20,15,5,-30, -30,0,15,20,20,15,0,-30, -30,5,10,15,15,10,5,-30,
 -40,-20,0,5,5,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50];
const PST_BISHOP: [i32; 64] = [
 -20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,10,10,5,0,-10,
 -10,5,5,10,10,5,5,-10, -10,0,10,10,10,10,0,-10, -10,10,10,10,10,10,10,-10,
 -10,5,0,0,0,0,5,-10, -20,-10,-10,-10,-10,-10,-10,-20];
const PST_ROOK: [i32; 64] = [
 0,0,0,0,0,0,0,0, 5,10,10,10,10,10,10,5, -5,0,0,0,0,0,0,-5,
 -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5,
 -5,0,0,0,0,0,0,-5, 0,0,0,5,5,0,0,0];
const PST_QUEEN: [i32; 64] = [
 -20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,5,5,5,0,-10,
 -5,0,5,5,5,5,0,-5, 0,0,5,5,5,5,0,-5, -10,5,5,5,5,5,0,-10,
 -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20];
const PST_KING_MG: [i32; 64] = [
 -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30,
 -30,-40,-40,-50,-50,-40,-40,-30, -20,-30,-30,-40,-40,-30,-30,-20, -10,-20,-20,-20,-20,-20,-20,-10,
 20,20,0,0,0,0,20,20, 20,30,10,0,0,10,30,20];
const PST_KING_EG: [i32; 64] = [
 -50,-40,-30,-20,-20,-30,-40,-50, -30,-20,-10,0,0,-10,-20,-30, -30,-10,20,30,30,20,-10,-30,
 -30,-10,30,40,40,30,-10,-30, -30,-10,30,40,40,30,-10,-30, -30,-10,20,30,30,20,-10,-30,
 -30,-30,0,0,0,0,-30,-30, -50,-30,-30,-30,-30,-30,-30,-50];
fn pst_index(s: u32, white: bool) -> usize { if white { (s ^ 56) as usize } else { s as usize } }
fn eval_white(b: &Board) -> i32 {
    let mut phase = 0i32;
    for p in [WN, WB, WR, WQ, BN, BB, BR, BQ] {
        phase += match p % 6 { 1 => 3, 2 => 3, 3 => 1, _ => 1 } * b.pieces[p].count_ones() as i32;
    }
    let phase = phase.min(24);
    let eg_w = 24 - phase;
    let mut score = 0i32;
    let tables_mg: [[i32; 64]; 6] = [PST_PAWN, PST_KNIGHT, PST_BISHOP, PST_ROOK, PST_QUEEN, PST_KING_MG];
    let tables_eg: [[i32; 64]; 6] = [PST_PAWN, PST_KNIGHT, PST_BISHOP, PST_ROOK, PST_QUEEN, PST_KING_EG];
    for kind in 0..6 {
        let mut bb = b.pieces[kind];
        while bb != 0 {
            let s = pop_lsb(&mut bb);
            let (mg, eg) = (tables_mg[kind][pst_index(s, true)], tables_eg[kind][pst_index(s, true)]);
            score += (mg * phase + eg * eg_w) / 24 + VALUES_MG[kind];
        }
        let mut bb = b.pieces[6 + kind];
        while bb != 0 {
            let s = pop_lsb(&mut bb);
            let (mg, eg) = (tables_mg[kind][pst_index(s, false)], tables_eg[kind][pst_index(s, false)]);
            score -= (mg * phase + eg * eg_w) / 24 + VALUES_MG[kind];
        }
    }
    // mobility (middlegame-weighted)
    let occ = b.occupied();
    for (kind, dirs, base_mob, w) in [
        (1usize, None, 4i32, 4i32), (2, Some(&DIAG[..]), 6, 5), (3, Some(&ORTHO[..]), 4, 3), (4, None, 12, 2),
    ] {
        let mut bb = b.pieces[kind];
        while bb != 0 {
            let s = pop_lsb(&mut bb);
            let att = if kind == 1 { knight_attacks(s) } else if kind == 4 { ray_attacks(s, &ORTHO, occ) | ray_attacks(s, &DIAG, occ) } else { ray_attacks(s, dirs.unwrap(), occ) };
            let mob = (att & !b.white).count_ones() as i32;
            score += (mob - base_mob) * w * phase / 24;
        }
        let mut bb = b.pieces[6 + kind];
        while bb != 0 {
            let s = pop_lsb(&mut bb);
            let att = if kind == 1 { knight_attacks(s) } else if kind == 4 { ray_attacks(s, &ORTHO, occ) | ray_attacks(s, &DIAG, occ) } else { ray_attacks(s, dirs.unwrap(), occ) };
            let mob = (att & !b.black).count_ones() as i32;
            score -= (mob - base_mob) * w * phase / 24;
        }
    }
    // bishop pair
    if b.pieces[WB].count_ones() >= 2 { score += 30 * phase / 24; }
    if b.pieces[BB].count_ones() >= 2 { score -= 30 * phase / 24; }
    // pawn structure + passed pawns
    for white in [true, false] {
        let pawns = if white { b.pieces[WP] } else { b.pieces[BP] };
        let mut files = [0u32; 8];
        let mut squares = Vec::new();
        let mut bb = pawns;
        while bb != 0 { let s = pop_lsb(&mut bb); files[file_of(s) as usize] += 1; squares.push(s); }
        for (f, &cnt) in files.iter().enumerate() {
            if cnt > 1 { let v = -((cnt - 1) as i32) * 12; score += if white { v } else { -v }; }
            if cnt > 0 && files[f].saturating_sub(1) == 0 && f > 0 && files[f - 1] == 0 && f < 7 && files[f + 1] == 0 {
                let v = -10; score += if white { v } else { -v };
            }
        }
        for &s in &squares {
            let mut passed = true;
            for &o in &squares { if o != s && file_of(o) == file_of(s) { passed = false; break; } }
            let enemy_pawns = if white { b.pieces[BP] } else { b.pieces[WP] };
            let mut e = enemy_pawns;
            while e != 0 {
                let o = pop_lsb(&mut e);
                if (file_of(o) as i32 - file_of(s) as i32).abs() <= 1 {
                    if white && rank_of(o) > rank_of(s) { passed = false; break; }
                    if !white && rank_of(o) < rank_of(s) { passed = false; break; }
                }
            }
            if passed {
                let adv = if white { rank_of(s) } else { 7 - rank_of(s) };
                let v = match adv { 0 => 0, 1 => 5, 2 => 10, 3 => 18, 4 => 28, 5 => 42, 6 => 65, _ => 90 };
                let bonus = v * eg_w / 24 + v / 4;
                score += if white { bonus } else { -bonus };
            }
        }
    }
    // rook open / semi-open files + king pawn shield (middlegame)
    for white in [true, false] {
        let pawns = if white { b.pieces[WP] } else { b.pieces[BP] };
        let rooks = if white { b.pieces[WR] } else { b.pieces[BR] };
        let mut rb = rooks;
        while rb != 0 {
            let s = pop_lsb(&mut rb);
            let f = file_of(s);
            let own_file = pawns & (0x0101_0101u64 << f);
            let any_file = (b.pieces[WP] | b.pieces[BP]) & (0x0101_0101u64 << f);
            let v = if own_file == 0 { if any_file == 0 { 18 } else { 10 } } else { 0 };
            score += if white { v } else { -v };
        }
        let king_bb = if white { b.pieces[WK] } else { b.pieces[BK] };
        if king_bb != 0 && phase > 4 {
            let ks = lsb(king_bb);
            let shield_rank = if white { rank_of(ks) + 1 } else { rank_of(ks).saturating_sub(1) };
            let mut shield = 0;
            for df in [-1i32, 0, 1] {
                let nf = file_of(ks) as i32 + df;
                if (0..8).contains(&nf) && shield_rank < 8 && has(pawns, shield_rank * 8 + nf as u32) { shield += 1; }
            }
            score += if white { shield * 10 * phase / 24 } else { -shield * 10 * phase / 24 };
        }
    }
    // king safety: enemy attacks on the king zone (middlegame only)
    if phase > 4 {
        for white in [true, false] {
            let ks = lsb(if white { b.pieces[WK] } else { b.pieces[BK] });
            let zone = king_attacks(ks) | (1u64 << ks);
            let ebase = if white { 6 } else { 0 };
            let mut pressure = 0i32;
            for kind in 0..5 {
                let mut bb = b.pieces[ebase + kind];
                while bb != 0 {
                    let s = pop_lsb(&mut bb);
                    let att = match kind {
                        0 => pawn_attacks(s, !white),
                        1 => knight_attacks(s),
                        2 => ray_attacks(s, &DIAG, occ),
                        3 => ray_attacks(s, &ORTHO, occ),
                        _ => ray_attacks(s, &ORTHO, occ) | ray_attacks(s, &DIAG, occ),
                    };
                    pressure += (att & zone).count_ones() as i32 * [1, 2, 3, 4, 5][kind];
                }
            }
            let pen = pressure * 6 * phase / 24;
            score += if white { -pen } else { pen };
        }
    }
    // rook on 7th rank, knight outpost
    for white in [true, false] {
        let mut rb = if white { b.pieces[WR] } else { b.pieces[BR] };
        while rb != 0 {
            let s = pop_lsb(&mut rb);
            if (if white { rank_of(s) == 6 } else { rank_of(s) == 1 }) {
                let v = 18 * eg_w / 24 + 6;
                score += if white { v } else { -v };
            }
        }
        let mut nb = if white { b.pieces[WN] } else { b.pieces[BN] };
        while nb != 0 {
            let s = pop_lsb(&mut nb);
            let adv = if white { rank_of(s) } else { 7 - rank_of(s) };
            if adv >= 4 { let v = 12 * phase / 24; score += if white { v } else { -v }; }
        }
    }
    score
}
// ---------- Search ----------
#[derive(Clone, Copy)]
struct TTEntry { key: u64, depth: i32, flag: u8, score: i32, best: u32 } // 0 exact,1 lower,2 upper
const TT_SIZE: usize = 1 << 20;
struct Searcher {
    tt: Vec<TTEntry>,
    deadline: Instant,
    aborted: bool,
    nodes: u64,
    killers: [[u32; 2]; 128],
    history: [[i32; 64]; 64],
    eval_cache: Vec<(u64, i32)>,
}
impl Searcher {
    fn new() -> Self {
        Searcher {
            tt: vec![TTEntry { key: 0, depth: -1, flag: 0, score: 0, best: 0 }; TT_SIZE],
            deadline: Instant::now(), aborted: false, nodes: 0,
            killers: [[0; 2]; 128], history: [[0; 64]; 64],
            eval_cache: vec![(0, i32::MIN); 1 << 20],
        }
    }
    fn time_up(&mut self) -> bool {
        self.nodes += 1;
        if self.nodes & 2047 == 0 && Instant::now() >= self.deadline { self.aborted = true; }
        self.aborted
    }
    fn tt_probe(&self, hash: u64) -> Option<TTEntry> {
        let e = self.tt[(hash as usize) & (TT_SIZE - 1)];
        if e.depth >= 0 && e.key == hash { Some(e) } else { None }
    }
    fn tt_store(&mut self, hash: u64, depth: i32, flag: u8, score: i32, best: u32) {
        let idx = (hash as usize) & (TT_SIZE - 1);
        if self.tt[idx].depth > depth && self.tt[idx].key != 0 { return; }
        self.tt[idx] = TTEntry { key: hash, depth, flag, score, best };
    }
    fn eval_side(&mut self, b: &Board) -> i32 {
        let idx = (b.hash as usize) & ((1 << 20) - 1);
        if self.eval_cache[idx].0 == b.hash { return self.eval_cache[idx].1; }
        let sc = if b.side_white { eval_white(b) } else { -eval_white(b) };
        self.eval_cache[idx] = (b.hash, sc);
        sc
    }
    fn order_score(&self, b: &Board, m: u32, tt_move: u32, ply: usize) -> i32 {
        if m == tt_move { return 1_000_000; }
        if b.is_capture(m) {
            let victim = b.captured_value(m);
            let attacker = VALUE_MG[if b.side_white { 0 } else { 6 }];
            let _ = attacker;
            let mut a_piece = WP;
            for p in b.base()..b.base() + 6 { if has(b.pieces[p], m_from(m)) { a_piece = p; break; } }
            return 100_000 + 10 * victim - VALUE_MG[a_piece] / 10 + if m_promo(m) != 0 { 90_000 } else { 0 };
        }
        if m_promo(m) != 0 { return 95_000; }
        if ply < 128 {
            if self.killers[ply][0] == m { return 80_000; }
            if self.killers[ply][1] == m { return 79_000; }
        }
        self.history[m_from(m) as usize][m_to(m) as usize]
    }
    fn quiesce(&mut self, b: &mut Board, mut alpha: i32, beta: i32, ply: usize) -> i32 {
        if self.time_up() { return 0; }
        let in_check = b.in_check();
        if in_check {
            let mut moves = MoveList::new();
            b.gen_legal(&mut moves);
            if moves.is_empty() { return -MATE + ply as i32; }
            let mut best = -INF;
            for m in moves.iter() {
                let u = b.make(m);
                let sc = -self.quiesce(b, -beta, -alpha, ply + 1);
                b.unmake(m, u);
                if self.aborted { return 0; }
                if sc > best { best = sc; }
                if sc > alpha { alpha = sc; }
                if alpha >= beta { break; }
            }
            return best;
        }
        let stand_pat = self.eval_side(b);
        if stand_pat >= beta { return beta; }
        if stand_pat > alpha { alpha = stand_pat; }
        let mut pseudo = MoveList::new();
        b.gen_pseudo(true, &mut pseudo);
        let mut legal = MoveList::new();
        for m in pseudo.iter() {
            let mover_white = b.side_white;
            let u = b.make(m);
            let ksq = lsb(b.pieces[if mover_white { WK } else { BK }]);
            if !b.is_attacked(ksq, !mover_white) { legal.push(m); }
            b.unmake(m, u);
        }
        legal.moves[..legal.len].sort_by_key(|&m| std::cmp::Reverse(self.order_score(b, m, 0, ply)));
        for m in legal.iter() {
            let victim = b.captured_value(m);
            if m_promo(m) == 0 && victim + 120 + stand_pat < alpha { continue; } // delta pruning
            let u = b.make(m);
            let sc = -self.quiesce(b, -beta, -alpha, ply + 1);
            b.unmake(m, u);
            if self.aborted { return 0; }
            if sc > alpha { alpha = sc; }
            if alpha >= beta { break; }
        }
        alpha
    }
    fn least_attacker(&self, b: &Board, target: u32, by_white: bool, occ: u64) -> Option<(usize, u32)> {
        let base = if by_white { 0 } else { 6 };
        let (f, r) = (file_of(target) as i32, rank_of(target) as i32);
        // least valuable first: pawn, knight, bishop, rook, queen, king
        let pr = if by_white { r - 1 } else { r + 1 };
        if (0..8).contains(&pr) {
            for df in [-1i32, 1] {
                let nf = f + df;
                if (0..8).contains(&nf) && has(b.pieces[base], (pr * 8 + nf) as u32) { return Some((base, (pr * 8 + nf) as u32)); }
            }
        }
        for (df, dr) in [(1, 2), (2, 1), (2, -1), (1, -2), (-1, -2), (-2, -1), (-2, 1), (-1, 2)] {
            let (nf, nr) = (f + df, r + dr);
            if (0..8).contains(&nf) && (0..8).contains(&nr) && has(b.pieces[base + 1], (nr * 8 + nf) as u32) { return Some((base + 1, (nr * 8 + nf) as u32)); }
        }
        let att = ray_attacks(target, &DIAG, occ) & b.pieces[base + 2];
        if att != 0 { return Some((base + 2, lsb(att))); }
        let att = ray_attacks(target, &ORTHO, occ) & b.pieces[base + 3];
        if att != 0 { return Some((base + 3, lsb(att))); }
        let qa = ray_attacks(target, &DIAG, occ) | ray_attacks(target, &ORTHO, occ);
        let att = qa & b.pieces[base + 4];
        if att != 0 { return Some((base + 4, lsb(att))); }
        let att = king_attacks(target) & b.pieces[base + 5];
        if att != 0 { return Some((base + 5, lsb(att))); }
        None
    }
    fn see(&self, b: &Board, m: u32) -> i32 {
        let from = m_from(m); let target = m_to(m);
        let base = b.base();
        let mut mover_piece = WP;
        for p in base..base + 6 { if has(b.pieces[p], from) { mover_piece = p; break; } }
        let mut occupant_val = if m_flag(m) & 2 != 0 { 100 } else { b.captured_value(m) };
        let mut occ = b.occupied() & !(1u64 << from) & !(1u64 << target);
        let mut side = b.side_white;
        let mut results = [0i32; 32]; let mut n = 0usize;
        loop {
            let Some((att_piece, att_sq)) = self.least_attacker(b, target, side, occ) else { break };
            if n >= 32 { break; }
            results[n] = occupant_val; n += 1;
            if att_piece % 6 == 5 { break; } // king captures last
            occ &= !(1u64 << att_sq);
            occupant_val = if m_promo(m) != 0 && n == 1 { VALUE_MG[base + PROMO_PIECES[m_promo(m) as usize]] } else { VALUE_MG[att_piece] };
            side = !side;
        }
        if n == 0 { return 0; }
        let mut value = results[n - 1];
        for i in (0..n - 1).rev() { value = -value + results[i]; }
        value
    }
    fn negamax(&mut self, b: &mut Board, mut depth: i32, mut alpha: i32, beta: i32, ply: usize) -> i32 {
        if self.time_up() { return 0; }
        if depth <= 0 { return self.quiesce(b, alpha, beta, ply); }
        let hash = b.hash;
        let mut tt_best = 0u32;
        let mut tt_flag = 0u8;
        if let Some(e) = self.tt_probe(hash) {
            tt_best = e.best;
            if e.depth >= depth && ply > 0 {
                if e.flag == 0 || (e.flag == 1 && e.score >= beta) || (e.flag == 2 && e.score <= alpha) {
                    tt_flag = e.flag;
                    if tt_flag == 0 || (tt_flag == 1 && e.score >= beta) || (tt_flag == 2 && e.score <= alpha) {
                        return e.score;
                    }
                }
            }
        }
        let in_check = b.in_check();
        if in_check { depth += 1; }
        // null-move pruning
        if depth >= 3 && !in_check && ply > 0 && beta < MATE - 1000 {
            let eval = self.eval_side(b);
            if eval > 0 {
                let saved_ep = b.ep; let saved_side = b.side_white; let saved_hash = b.hash;
                b.ep = -1; b.side_white = !b.side_white; b.hash = saved_hash ^ zob().side;
                if saved_ep >= 0 { b.hash ^= zob().ep[saved_ep as usize]; }
                let sc = -self.negamax(b, depth - 4, -beta, -beta + 1, ply + 1);
                b.ep = saved_ep; b.side_white = saved_side; b.hash = saved_hash;
                if self.aborted { return 0; }
                if sc >= beta { return beta; }
            }
        }
        let mut moves = MoveList::new();
        b.gen_legal(&mut moves);
        if moves.is_empty() {
            return if in_check { -MATE + ply as i32 } else { 0 };
        }
        let mut scored = [(0i32, 0u32); 256];
        for (i, m) in moves.iter().enumerate() { scored[i] = (self.order_score(b, m, tt_best, ply), m); }
        scored[..moves.len].sort_by_key(|&(s, _)| std::cmp::Reverse(s));
        let mut best_score = -INF;
        let mut best_move = scored[0].1;
        let alpha_orig = alpha;
        let mut move_count = 0usize;
        let mut static_eval: Option<i32> = None;
        for &(_, m) in &scored[..moves.len] {
            move_count += 1;
            let is_cap = b.is_capture(m);
            if depth <= 2 && !in_check && !is_cap && m_promo(m) == 0 && alpha < MATE - 1000 {
                if static_eval.is_none() { static_eval = Some(self.eval_side(b)); }
                if static_eval.unwrap() + 120 + depth * 80 <= alpha { continue; }
            }
            if is_cap && depth <= 4 && alpha > alpha_orig && alpha < MATE - 1000 {
                // SEE pruning: losing captures at shallow depth (only outside PV)
                if self.see(b, m) < -30 - depth * 10 { continue; }
            }
            if depth >= 3 && !in_check && !is_cap && m_promo(m) == 0 && alpha == alpha_orig && move_count > 10 + depth as usize * 4 {
                break; // late-move pruning
            }
            let u = b.make(m);
            let mut sc;
            if move_count == 1 {
                sc = -self.negamax(b, depth - 1, -beta, -alpha, ply + 1);
            } else {
                // PVS zero window, then re-search if needed
                let mut red = 0;
                if depth >= 3 && move_count >= 4 && !is_cap && !in_check {
                    red = if depth >= 4 && move_count >= 8 { 2 } else { 1 };
                }
                if red > 0 {
                    sc = -self.negamax(b, depth - 1 - red, -alpha - 1, -alpha, ply + 1);
                    if sc > alpha && sc < beta && !self.aborted {
                        sc = -self.negamax(b, depth - 1, -alpha - 1, -alpha, ply + 1);
                    }
                } else {
                    sc = -self.negamax(b, depth - 1, -alpha - 1, -alpha, ply + 1);
                }
                if sc > alpha && sc < beta && !self.aborted {
                    sc = -self.negamax(b, depth - 1, -beta, -alpha, ply + 1);
                }
            }
            b.unmake(m, u);
            if self.aborted { return 0; }
            if sc > best_score { best_score = sc; best_move = m; }
            if sc > alpha { alpha = sc; }
            if alpha >= beta {
                if !b.is_capture(m) && ply < 128 {
                    if self.killers[ply][0] != m { self.killers[ply][1] = self.killers[ply][0]; self.killers[ply][0] = m; }
                    self.history[m_from(m) as usize][m_to(m) as usize] += depth * depth;
                }
                break;
            }
        }
        let flag = if best_score <= alpha_orig { 2 } else if best_score >= beta { 1 } else { 0 };
        self.tt_store(hash, depth, flag, best_score, best_move);
        let _ = tt_flag;
        best_score
    }
}

fn search_root(b: &mut Board, deadline: Instant) -> u32 {
    let mut ml = MoveList::new();
    b.gen_legal(&mut ml);
    let moves: Vec<u32> = ml.iter().collect();
    if moves.is_empty() { return 0; }
    if moves.len() == 1 { return moves[0]; }
    let mut s = Searcher::new();
    s.deadline = deadline;
    let mut best = moves[0];
    let mut ordered = moves.clone();
    for depth in 1..=64 {
        let mut alpha = -INF; let beta = INF;
        let mut cur_best = best; let mut cur_score = -INF;
        let mut first = true;
        let mut local_ordered = ordered.clone();
        // try previous best first
        local_ordered.retain(|&m| m != best);
        local_ordered.insert(0, best);
        for &m in &local_ordered {
            let u = b.make(m);
            let sc = if first {
                -s.negamax(b, depth - 1, -beta, -alpha, 1)
            } else {
                let mut sc = -s.negamax(b, depth - 1, -alpha - 1, -alpha, 1);
                if sc > alpha && sc < beta && !s.aborted {
                    sc = -s.negamax(b, depth - 1, -beta, -alpha, 1);
                }
                sc
            };
            b.unmake(m, u);
            if s.aborted { break; }
            first = false;
            if sc > cur_score { cur_score = sc; cur_best = m; }
            if sc > alpha { alpha = sc; }
        }
        if s.aborted { break; }
        if std::env::var("MUSE_DEBUG").is_ok() {
            eprintln!("depth {} score {} nodes {} elapsed_ms {} best {}-{}", depth, cur_score, s.nodes, deadline.saturating_duration_since(Instant::now()).as_millis(), sq_name(m_from(cur_best)), sq_name(m_to(cur_best)));
        }
        best = cur_best;
        ordered = vec![best];
        ordered.extend(local_ordered.iter().cloned().filter(|&m| m != best));
        if cur_score > MATE - 1000 { break; } // forced mate found
        if Instant::now() >= deadline { break; }
    }
    best
}
fn perft(b: &mut Board, depth: u32) -> u64 {
    if depth == 0 { return 1; }
    let mut moves = MoveList::new();
    b.gen_legal(&mut moves);
    if depth == 1 { return moves.len as u64; }
    let mut n = 0;
    for m in moves.iter() { let u = b.make(m); n += perft(b, depth - 1); b.unmake(m, u); }
    n
}
// ---------- JSON helpers (request is machine-generated, simple extraction) ----------
fn extract_string(json: &str, key: &str) -> Option<String> {
    let pat = format!("\"{}\"", key);
    let i = json.find(&pat)?;
    let rest = &json[i + pat.len()..];
    let colon = rest.find(':')?;
    let rest = rest[colon + 1..].trim_start();
    let rest = rest.strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        if c == '\\' { out.push(chars.next().unwrap_or('\\')); }
        else if c == '"' { return Some(out); }
        else { out.push(c); }
    }
    None
}
fn extract_string_array(json: &str, key: &str) -> Vec<String> {
    let pat = format!("\"{}\"", key);
    let Some(i) = json.find(&pat) else { return vec![] };
    let Some(bracket) = json[i..].find('[') else { return vec![] };
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_str = false;
    for c in json[i + bracket..].chars() {
        match c {
            '[' if !in_str => {}
            ']' if !in_str => break,
            '"' => { if in_str { out.push(std::mem::take(&mut cur)); } in_str = !in_str; }
            _ if in_str => cur.push(c),
            _ => {}
        }
    }
    out
}
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut budget_ms: u64 = 900;
    let mut perft_fen: Option<String> = None;
    let mut perft_depth: u32 = 0;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--budget-ms" if i + 1 < args.len() => { budget_ms = args[i + 1].parse().unwrap_or(900); i += 2; }
            "--perft" if i + 2 < args.len() => { perft_fen = Some(args[i + 1].clone()); perft_depth = args[i + 2].parse().unwrap_or(0); i += 3; }
            _ => i += 1,
        }
    }
    if let Some(spec) = args.iter().find(|a| a.starts_with("apply:")).map(|s| s[6..].to_string()) {
        // apply:<fen>:<from>-<to>[:promo]
        let mut it = spec.rsplitn(2, ':');
        let mvpart = it.next().unwrap_or("").to_string();
        let fen = it.next().unwrap_or_default();
        let (from_s, to_s) = mvpart.split_once('-').unwrap_or(("", ""));
        let (to_s, promo) = match to_s.split_once(':') { Some((a,b)) => (a, b.chars().next().unwrap_or('0') as u8 - b'0'), None => (to_s, 0u8) };
        let promo_code = match promo { 4 => 4, 3 => 3, 2 => 2, 1 => 1, _ => 0 };
        if let Some(mut b) = Board::parse_fen(&fen) {
            let mut mv = MoveList::new(); b.gen_legal(&mut mv);
            let found = mv.iter().find(|&m| m_from(m)==parse_sq(from_s).unwrap() && m_to(m)==parse_sq(to_s).unwrap() && m_promo(m)==promo_code);
            match found {
                Some(m) => { let _ = b.make(m); println!("{}", b.to_fen()); }
                None => println!("move not legal: {}", mvpart),
            }
        }
        return;
    }
    if let Some(fen) = args.iter().find(|a| a.starts_with("hashcheck:")).map(|s| s[10..].to_string()) {
        if let Some(mut b) = Board::parse_fen(&fen) {
            let orig = (b.pieces, b.white, b.black, b.side_white, b.castling, b.ep, b.halfmove, b.hash);
            let mut mv = MoveList::new(); b.gen_legal(&mut mv);
            for m in mv.iter() {
                let u = b.make(m);
                b.unmake(m, u);
                let now = (b.pieces, b.white, b.black, b.side_white, b.castling, b.ep, b.halfmove, b.hash);
                if now != orig { println!("CORRUPT {}-{} promo={} flag={} hash {} vs {}", sq_name(m_from(m)), sq_name(m_to(m)), m_promo(m), m_flag(m), now.7, orig.7); }
            }
            println!("checked {}", mv.len);
        }
        return;
    }
    if let Some(fen) = args.iter().find(|a| a.starts_with("dump:")).map(|s| s[5..].to_string()) {
        if let Some(mut b) = Board::parse_fen(&fen) {
            let mut mv = MoveList::new(); b.gen_legal(&mut mv);
            for m in mv.iter() { println!("{}-{} promo={} flag={}", sq_name(m_from(m)), sq_name(m_to(m)), m_promo(m), m_flag(m)); }
            println!("count {}", mv.len);
        }
        return;
    }
    if let Some(fen) = perft_fen {
        if let Some(mut b) = Board::parse_fen(&fen) {
            println!("{}", perft(&mut b, perft_depth));
        } else { println!("bad fen"); }
        return;
    }
    let stdin = std::io::stdin();
    let mut reader = stdin.lock();
    let stdout = std::io::stdout();
    let mut writer = stdout.lock();
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let legal = extract_string_array(&line, "legal_moves");
        let fallback = legal.first().cloned();
        let Some(fen) = extract_string(&line, "fen") else {
            if let Some(f) = &fallback { let _ = writeln!(writer, "{{\"type\":\"move\",\"san\":\"{}\"}}", f); let _ = writer.flush(); }
            continue;
        };
        let reply = match Board::parse_fen(&fen) {
            Some(mut b) => {
                let deadline = Instant::now() + Duration::from_millis(budget_ms);
                let m = search_root(&mut b, deadline);
                if m == 0 {
                    if let Some(f) = &fallback { format!("{{\"type\":\"move\",\"san\":\"{}\"}}", f)
                    } else { continue; }
                } else {
                    let mut r = format!("{{\"type\":\"move\",\"from\":\"{}\",\"to\":\"{}\"", sq_name(m_from(m)), sq_name(m_to(m)));
                    if m_promo(m) != 0 {
                        let c = match m_promo(m) { 4 => 'q', 3 => 'r', 2 => 'b', _ => 'n' };
                        r.push_str(&format!(",\"promotion\":\"{}\"", c));
                    }
                    r.push('}'); r
                }
            }
            None => {
                if let Some(f) = &fallback { format!("{{\"type\":\"move\",\"san\":\"{}\"}}", f) } else { continue; }
            }
        };
        let _ = writeln!(writer, "{}", reply);
        let _ = writer.flush();
    }
}
