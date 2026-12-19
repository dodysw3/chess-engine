// qwen4-ub-iq4_xs-xhigh-rust — std-only Rust chess engine.
// Speaks the JSON-lines protocol from ENGINES.md on stdin/stdout.
// Search: iterative deepening alpha-beta, quiescence, TT, MVV-LVA, killers, PST eval.

use std::io::{BufRead, Write};
use std::time::{Duration, Instant};

// ---------- pieces ----------
// 1..6 white P N B R Q K, -1..-6 black. 0 empty.
const MATE: i32 = 100_000;
const INF: i32 = 1_000_000;

#[inline]
fn file_of(sq: u8) -> u8 { sq & 7 }
#[inline]
fn rank_of(sq: u8) -> u8 { sq >> 3 } // 0 = rank 8

#[derive(Clone, Copy)]
struct Mv { from: u8, to: u8, promo: i8 }

struct Undo {
    captured: i8,
    cap_sq: u8, // 255 = none
    castle: u8,
    ep: i8,
    hash: u64,
}

struct Pos {
    board: [i8; 64],
    white: bool,
    castle: u8, // 1 K, 2 Q, 4 k, 8 q
    ep: i8,     // en passant target square, -1 none
    hash: u64,
}

// ---------- Zobrist ----------
struct Zobrist {
    pieces: [[u64; 64]; 13], // index 0 unused; 1..6 white, 7..12 black
    side: u64,
    castle: [u64; 16],
    ep: [u64; 8],
}

impl Zobrist {
    fn new() -> Self {
        let mut s: u64 = 0x9E3779B97F4A7C15;
        let mut nx = || { s ^= s << 13; s ^= s >> 7; s ^= s << 17; s };
        let mut pieces = [[0u64; 64]; 13];
        for p in pieces.iter_mut() { for e in p.iter_mut() { *e = nx(); } }
        let mut castle = [0u64; 16]; for e in castle.iter_mut() { *e = nx(); }
        let mut ep = [0u64; 8]; for e in ep.iter_mut() { *e = nx(); }
        Zobrist { pieces, side: nx(), castle, ep }
    }
}
static mut Z: Option<Zobrist> = None;
#[inline]
fn z() -> &'static Zobrist { unsafe { Z.as_ref().unwrap() } }

// ---------- FEN ----------
fn parse_fen(fen: &str) -> Pos {
    let mut it = fen.split_whitespace();
    let mut board = [0i8; 64];
    let mut sq = 0u8;
    for c in it.next().unwrap().chars() {
        match c {
            '/' => {}
            '1'..='8' => sq += c as u8 - b'0',
            _ => {
                let mut v: i8 = match c {
                    'P' => 1, 'N' => 2, 'B' => 3, 'R' => 4, 'Q' => 5, 'K' => 6,
                    'p' => -1, 'n' => -2, 'b' => -3, 'r' => -4, 'q' => -5, 'k' => -6,
                    _ => 0,
                };
                if v == 0 { v = 0; }
                board[sq as usize] = v;
                sq += 1;
            }
        }
    }
    let white = it.next().map_or(true, |t| t == "w" || t == "white");
    let cs = it.next().unwrap_or("-");
    let mut castle = 0;
    if cs.contains('K') { castle |= 1; }
    if cs.contains('Q') { castle |= 2; }
    if cs.contains('k') { castle |= 4; }
    if cs.contains('q') { castle |= 8; }
    let ep = match it.next().unwrap_or("-") {
        "-" => -1,
        s => {
            let b = s.as_bytes();
            // row 0 = rank 8, so rank r maps to row 8 - r
            ((7 - (b[1] - b'1')) as i8) * 8 + (b[0] - b'a') as i8
        }
    };
    let mut pos = Pos { board, white, castle, ep, hash: 0 };
    pos.hash = compute_hash(&pos);
    pos
}

fn compute_hash(pos: &Pos) -> u64 {
    let mut h = 0u64;
    for sq in 0..64 {
        let p = pos.board[sq];
        if p != 0 { h ^= z().pieces[(p + 6) as usize][sq as usize]; }
    }
    if !pos.white { h ^= z().side; }
    h ^= z().castle[pos.castle as usize];
    if pos.ep >= 0 { h ^= z().ep[(pos.ep as usize) & 7]; }
    h
}

// ---------- attack detection ----------
const KNIGHT_D: [(i8, i8); 8] = [(-2,-1),(-2,1),(-1,-2),(-1,2),(1,-2),(1,2),(2,-1),(2,1)];
const KING_D: [(i8, i8); 8] = [(-1,-1),(-1,0),(-1,1),(0,-1),(0,1),(1,-1),(1,0),(1,1)];
const BISHOP_D: [(i8, i8); 4] = [(-1,-1),(-1,1),(1,-1),(1,1)];
const ROOK_D: [(i8, i8); 4] = [(-1,0),(1,0),(0,-1),(0,1)];

fn attacked(board: &[i8; 64], sq: u8, by_white: bool) -> bool {
    let f = file_of(sq) as i8;
    let r = rank_of(sq) as i8;
    // pawns
    let pr = if by_white { r + 1 } else { r - 1 };
    for df in [-1, 1] {
        let pf = f + df;
        if pf >= 0 && pf < 8 && pr >= 0 && pr < 8 {
            let p = board[(pr as u8 * 8 + pf as u8) as usize];
            if p == if by_white { 1 } else { -1 } { return true; }
        }
    }
    // knights
    for &(dr, df) in KNIGHT_D.iter() {
        let nf = f + df; let nr = r + dr;
        if nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
            let p = board[(nr as u8 * 8 + nf as u8) as usize];
            if p == if by_white { 2 } else { -2 } { return true; }
        }
    }
    // king
    for &(dr, df) in KING_D.iter() {
        let nf = f + df; let nr = r + dr;
        if nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
            let p = board[(nr as u8 * 8 + nf as u8) as usize];
            if p == if by_white { 6 } else { -6 } { return true; }
        }
    }
    // sliders
    for &(dr, df) in BISHOP_D.iter() {
        let mut nf = f + df; let mut nr = r + dr;
        while nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
            let p = board[(nr as u8 * 8 + nf as u8) as usize];
            if p != 0 {
                if p == if by_white { 3 } else { -3 } || p == if by_white { 5 } else { -5 } { return true; }
                break;
            }
            nf += df; nr += dr;
        }
    }
    for &(dr, df) in ROOK_D.iter() {
        let mut nf = f + df; let mut nr = r + dr;
        while nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
            let p = board[(nr as u8 * 8 + nf as u8) as usize];
            if p != 0 {
                if p == if by_white { 4 } else { -4 } || p == if by_white { 5 } else { -5 } { return true; }
                break;
            }
            nf += df; nr += dr;
        }
    }
    false
}

fn king_sq(board: &[i8; 64], white: bool) -> u8 {
    for sq in 0..64 { if board[sq] == if white { 6 } else { -6 } { return sq as u8; } }
    60
}

// ---------- move generation (pseudo-legal; legality filtered in search) ----------
fn gen_moves(pos: &Pos, out: &mut Vec<Mv>, captures_only: bool) {
    out.clear();
    let white = pos.white;
    for sq in 0..64u8 {
        let p = pos.board[sq as usize];
        if p == 0 || (p > 0) != white { continue; }
        let f = file_of(sq) as i8;
        let r = rank_of(sq) as i8;
        let ap = p.abs();
        if ap == 1 {
            // pawn
            let dir: i8 = if white { -1 } else { 1 };
            let start_row: u8 = if white { 6 } else { 1 };
            let promo_row: u8 = if white { 0 } else { 7 };
            let nf1 = f; let nr1 = r + dir;
            if nr1 >= 0 && nr1 < 8 {
                let t = (nr1 as u8 * 8 + nf1 as u8);
                if !captures_only && pos.board[t as usize] == 0 {
                    if rank_of(t) == promo_row {
                        for &pr in &[5, 4, 3, 2] { out.push(Mv { from: sq, to: t, promo: pr }); }
                    } else {
                        out.push(Mv { from: sq, to: t, promo: 0 });
                        if r as u8 == start_row {
                            let t2 = ((r as i8 + 2 * dir) as u8 * 8 + f as u8);
                            if pos.board[t2 as usize] == 0 {
                                out.push(Mv { from: sq, to: t2, promo: 0 });
                            }
                        }
                    }
                }
                for df in [-1, 1] {
                    let cf = f + df;
                    if cf < 0 || cf > 7 { continue; }
                    let t = (nr1 as u8 * 8 + cf as u8);
                    let tp = pos.board[t as usize];
                    if tp != 0 && (tp > 0) != white {
                        if rank_of(t) == promo_row {
                            for &pr in &[5, 4, 3, 2] { out.push(Mv { from: sq, to: t, promo: pr }); }
                        } else {
                            out.push(Mv { from: sq, to: t, promo: 0 });
                        }
                    } else if tp == 0 && t as i8 == pos.ep {
                        out.push(Mv { from: sq, to: t, promo: 0 });
                    }
                }
            }
        } else if ap == 2 || ap == 6 {
            let ds: &[(i8, i8)] = if ap == 2 { &KNIGHT_D } else { &KING_D };
            for &(dr, df) in ds.iter() {
                let nf = f + df; let nr = r + dr;
                if nf < 0 || nf > 7 || nr < 0 || nr > 7 { continue; }
                let t = (nr as u8 * 8 + nf as u8);
                let tp = pos.board[t as usize];
                if tp == 0 {
                    if !captures_only { out.push(Mv { from: sq, to: t, promo: 0 }); }
                } else if (tp > 0) != white {
                    out.push(Mv { from: sq, to: t, promo: 0 });
                }
            }
            if ap == 6 && !captures_only {
                // castling
                let (kr, ok_mask, opp) = if white { (7, 3u8, false) } else { (0, 12u8, true) };
                let ks = kr * 8 + 4;
                if pos.board[ks as usize] == if white { 6 } else { -6 }
                    && !attacked(&pos.board, ks, !white)
                    && pos.castle & ok_mask != 0
                {
                    let _ = opp;
                    // kingside (rook must be present on h-file)
                    if pos.board[(kr * 8 + 7) as usize] == if white { 4 } else { -4 }
                        && pos.board[(kr * 8 + 5) as usize] == 0
                        && pos.board[(kr * 8 + 6) as usize] == 0
                        && !attacked(&pos.board, kr * 8 + 5, !white)
                        && !attacked(&pos.board, kr * 8 + 6, !white)
                    { out.push(Mv { from: ks, to: kr * 8 + 6, promo: 0 }); }
                    // queenside (rook must be present on a-file)
                    if pos.board[(kr * 8) as usize] == if white { 4 } else { -4 }
                        && pos.board[(kr * 8 + 1) as usize] == 0
                        && pos.board[(kr * 8 + 2) as usize] == 0
                        && pos.board[(kr * 8 + 3) as usize] == 0
                        && !attacked(&pos.board, kr * 8 + 3, !white)
                        && !attacked(&pos.board, kr * 8 + 2, !white)
                    { out.push(Mv { from: ks, to: kr * 8 + 2, promo: 0 }); }
                }
            }
        } else {
            let ds: &[(i8, i8)] = if ap == 3 { &BISHOP_D } else if ap == 4 { &ROOK_D } else { &KING_D };
            for &(dr, df) in ds.iter() {
                let mut nf = f + df; let mut nr = r + dr;
                while nf >= 0 && nf < 8 && nr >= 0 && nr < 8 {
                    let t = (nr as u8 * 8 + nf as u8);
                    let tp = pos.board[t as usize];
                    if tp == 0 {
                        if !captures_only { out.push(Mv { from: sq, to: t, promo: 0 }); }
                    } else {
                        if (tp > 0) != white { out.push(Mv { from: sq, to: t, promo: 0 }); }
                        break;
                    }
                    nf += df; nr += dr;
                }
            }
        }
    }
}

// ---------- make / unmake ----------
fn make(pos: &mut Pos, m: Mv) -> Undo {
    let p = pos.board[m.from as usize];
    let mut cap_sq = 255u8;
    let mut captured = pos.board[m.to as usize];
    if captured == 0 && m.to as i8 == pos.ep {
        // en passant capture
        let cap_row = if pos.white { m.to as i8 + 8 } else { m.to as i8 - 8 };
        cap_sq = cap_row as u8;
        captured = pos.board[cap_sq as usize];
    }
    let old_castle = pos.castle;
    let old_ep = pos.ep;
    let old_hash = pos.hash;

    // hash updates
    let mut h = pos.hash;
    h ^= z().pieces[(p + 6) as usize][m.from as usize];
    h ^= z().pieces[(if captured != 0 { captured } else { 0 } + 6) as usize][if cap_sq != 255 { cap_sq } else { m.to } as usize];
    h ^= z().castle[old_castle as usize];
    if old_ep >= 0 { h ^= z().ep[(old_ep as usize) & 7]; }

    pos.board[m.from as usize] = 0;
    if cap_sq != 255 { pos.board[cap_sq as usize] = 0; }
    let mut np = p;
    if m.promo != 0 {
        np = if p > 0 { m.promo } else { -m.promo };
    }
    pos.board[m.to as usize] = np;
    h ^= z().pieces[(np + 6) as usize][m.to as usize];

    // castling: shift the rook to the square the king crossed
    if p.abs() == 6 && (m.to as i8 - m.from as i8).abs() == 2 {
        let (rfrom, rto) = if m.to as i8 > m.from as i8 {
            (m.from + 3, m.from + 1)
        } else {
            (m.from - 4, m.from - 1)
        };
        let rp = pos.board[rfrom as usize];
        pos.board[rfrom as usize] = 0;
        pos.board[rto as usize] = rp;
        h ^= z().pieces[(rp + 6) as usize][rfrom as usize];
        h ^= z().pieces[(rp + 6) as usize][rto as usize];
    }

    // castling rights
    let mut c = pos.castle;
    match p {
        6 => c &= !3,
        -6 => c &= !12,
        4 => { if m.from == 63 { c &= !1; } if m.from == 56 { c &= !2; } },
        -4 => { if m.from == 7 { c &= !4; } if m.from == 0 { c &= !8; } },
        _ => {}
    }
    match captured.abs() {
        4 => {
            if m.to == 63 { c &= !1; }
            if m.to == 56 { c &= !2; }
            if m.to == 7 { c &= !4; }
            if m.to == 0 { c &= !8; }
        }
        _ => {}
    }
    pos.castle = c;
    h ^= z().castle[c as usize];

    // ep square
    let mut ep = -1i8;
    if p.abs() == 1 && (m.to as i8 - m.from as i8).abs() == 16 {
        ep = ((m.from as i8 + m.to as i8) / 2) as i8;
    }
    pos.ep = ep;
    if ep >= 0 { h ^= z().ep[(ep as usize) & 7]; }

    pos.white = !pos.white;
    h ^= z().side;
    pos.hash = h;
    Undo { captured, cap_sq, castle: old_castle, ep: old_ep, hash: old_hash }
}

fn unmake(pos: &mut Pos, m: Mv, u: Undo) {
    let p = pos.board[m.to as usize];
    pos.board[m.from as usize] = if m.promo != 0 { if p > 0 { 1 } else { -1 } } else { p };
    pos.board[m.to as usize] = 0;
    if u.cap_sq != 255 { pos.board[u.cap_sq as usize] = u.captured; }
    else if u.captured != 0 { pos.board[m.to as usize] = u.captured; }
    if p.abs() == 6 && (m.to as i8 - m.from as i8).abs() == 2 {
        // undo the castling rook shift
        let (rfrom, rto) = if m.to as i8 > m.from as i8 {
            (m.from + 3, m.from + 1)
        } else {
            (m.from - 4, m.from - 1)
        };
        pos.board[rfrom as usize] = pos.board[rto as usize];
        pos.board[rto as usize] = 0;
    }
    pos.white = !pos.white;
    pos.castle = u.castle;
    pos.ep = u.ep;
    pos.hash = u.hash;
}

// ---------- evaluation ----------
#[rustfmt::skip]
const PST_PAWN: [i32; 64] = [
     0,  0,  0,  0,  0,  0,  0,  0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
     5,  5, 10, 25, 25, 10,  5,  5,
     0,  0,  0, 20, 20,  0,  0,  0,
     5, -5,-10,  0,  0,-10, -5,  5,
     5, 10, 10,-20,-20, 10, 10,  5,
     0,  0,  0,  0,  0,  0,  0,  0];
#[rustfmt::skip]
const PST_KNIGHT: [i32; 64] = [
    -50,-40,-30,-30,-30,-30,-40,-50,
    -40,-20,  0,  0,  0,  0,-20,-40,
    -30,  0, 10, 15, 15, 10,  0,-30,
    -30,  5, 15, 20, 20, 15,  5,-30,
    -30,  0, 15, 20, 20, 15,  0,-30,
    -30,  5, 10, 15, 15, 10,  5,-30,
    -40,-20,  0,  5,  5,  0,-20,-40,
    -50,-40,-30,-30,-30,-30,-40,-50];
#[rustfmt::skip]
const PST_BISHOP: [i32; 64] = [
    -20,-10,-10,-10,-10,-10,-10,-20,
    -10,  0,  0,  0,  0,  0,  0,-10,
    -10,  0,  5, 10, 10,  5,  0,-10,
    -10,  5,  5, 10, 10,  5,  5,-10,
    -10,  0, 10, 10, 10, 10,  0,-10,
    -10, 10, 10, 10, 10, 10, 10,-10,
    -10,  5,  0,  0,  0,  0,  5,-10,
    -20,-10,-10,-10,-10,-10,-10,-20];
#[rustfmt::skip]
const PST_ROOK: [i32; 64] = [
     0,  0,  0,  0,  0,  0,  0,  0,
     5, 10, 10, 10, 10, 10, 10,  5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
     0,  0,  0,  5,  5,  0,  0,  0];
#[rustfmt::skip]
const PST_QUEEN: [i32; 64] = [
    -20,-10,-10, -5, -5,-10,-10,-20,
    -10,  0,  0,  0,  0,  0,  0,-10,
    -10,  0,  5,  5,  5,  5,  0,-10,
     -5,  0,  5,  5,  5,  5,  0, -5,
      0,  0,  5,  5,  5,  5,  0, -5,
    -10,  5,  5,  5,  5,  5,  0,-10,
    -10,  0,  5,  0,  0,  0,  0,-10,
    -20,-10,-10, -5, -5,-10,-10,-20];
#[rustfmt::skip]
const PST_KING: [i32; 64] = [
    -30,-40,-40,-50,-50,-40,-40,-30,
    -30,-40,-40,-50,-50,-40,-40,-30,
    -30,-40,-40,-50,-50,-40,-40,-30,
    -30,-40,-40,-50,-50,-40,-40,-30,
    -20,-30,-30,-40,-40,-30,-30,-20,
    -10,-20,-20,-20,-20,-20,-20,-10,
     20, 20,  0,  0,  0,  0, 20, 20,
     20, 30, 10,  0,  0, 10, 30, 20];

const VAL: [i32; 7] = [0, 100, 320, 330, 500, 900, 20000];

fn evaluate(pos: &Pos) -> i32 {
    let mut score = 0i32;
    let mut wb = 0; let mut bb = 0;
    let mut wfiles = [0i32; 8];
    let mut bfiles = [0i32; 8];
    let mut wmin = [8i32; 8];
    let mut bmin = [8i32; 8];
    for sq in 0..64 {
        let p = pos.board[sq];
        if p == 0 { continue; }
        let f = (sq % 8) as usize;
        let r = (sq / 8) as i32;
        let ap = p.unsigned_abs() as usize;
        if ap == 1 {
            if p > 0 { wfiles[f] += 1; if wmin[f] > r { wmin[f] = r; } }
            else { bfiles[f] += 1; if bmin[f] > r { bmin[f] = r; } }
        }
    }
    for sq in 0..64 {
        let p = pos.board[sq];
        if p == 0 { continue; }
        let f = (sq % 8) as usize;
        let r = (sq / 8) as i32;
        let idx = if p > 0 { sq } else { sq ^ 56 };
        let ap = p.unsigned_abs() as usize;
        let ps = match ap {
            1 => PST_PAWN[idx], 2 => PST_KNIGHT[idx], 3 => PST_BISHOP[idx],
            4 => PST_ROOK[idx], 5 => PST_QUEEN[idx], _ => PST_KING[idx],
        };
        let mut s = VAL[ap] + ps;
        if ap == 1 {
            if p > 0 {
                let mut passed = true;
                for ff in f.saturating_sub(1)..(f + 2).min(8) {
                    if bmin[ff] < r { passed = false; break; }
                }
                if passed { s += [0, 5, 10, 20, 40, 70, 120][(6 - r).max(0) as usize]; }
            } else {
                let mut passed = true;
                for ff in f.saturating_sub(1)..(f + 2).min(8) {
                    if wmin[ff] > r { passed = false; break; }
                }
                if passed { s += [0, 5, 10, 20, 40, 70, 120][r as usize]; }
            }
            if p > 0 && wfiles[f] >= 2 { s -= 10; }
            if p < 0 && bfiles[f] >= 2 { s -= 10; }
            let left = if f == 0 { 0 } else { wfiles[f - 1] };
            let right = if f == 7 { 0 } else { wfiles[f + 1] };
            if p > 0 && left == 0 && right == 0 { s -= 12; }
            let bleft = if f == 0 { 0 } else { bfiles[f - 1] };
            let bright = if f == 7 { 0 } else { bfiles[f + 1] };
            if p < 0 && bleft == 0 && bright == 0 { s += 12; }
        }
        if ap == 4 {
            let wp = wfiles[f];
            let bp = bfiles[f];
            if p > 0 {
                if wp == 0 { s += if bp == 0 { 20 } else { 10 }; }
            } else if bp == 0 { s += if wp == 0 { 20 } else { 10 }; }
        }
        if p > 0 { score += s; if ap == 3 { wb += 1; } }
        else { score -= s; if ap == 3 { bb += 1; } }
    }
    let wk = king_sq(&pos.board, true) as usize;
    let bk = king_sq(&pos.board, false) as usize;
    for &(kf, side) in &[(wk, 1), (bk, -1)] {
        let f = kf % 8; let r = kf / 8;
        let mut shield = 0;
        for ff in f.saturating_sub(1)..(f + 2).min(8) {
            for rr in if side > 0 { r.saturating_sub(2)..r } else { r + 1..(r + 3).min(8) } {
                let p = pos.board[rr * 8 + ff];
                if p != 0 && p.unsigned_abs() == 1 && ((p > 0) == (side > 0)) { shield += 1; }
            }
        }
        if side > 0 { score += 8 * shield.min(3); } else { score -= 8 * shield.min(3); }
    }
    if wb >= 2 { score += 30; }
    if bb >= 2 { score -= 30; }
    if pos.white { score += 10; } else { score -= 10; }
    score
}

// ---------- search ----------
struct Ctx {
    start: Instant,
    budget: Duration,
    nodes: u64,
    abort: bool,
    killers: [[Mv; 2]; 128],
    hist: [[i32; 64]; 64],
    tt: Vec<TtEntry>,
    tt_mask: usize,
}

#[derive(Clone, Copy)]
struct TtEntry { key: u64, depth: i32, score: i32, flag: u8, mv: Mv } // flag: 0 none,1 upper,2 lower,3 exact

const TT_BITS: usize = 22;

impl Ctx {
    fn new(budget_ms: u64) -> Self {
        Ctx {
            start: Instant::now(),
            budget: Duration::from_millis(budget_ms),
            nodes: 0,
            abort: false,
            killers: [[Mv { from: 0, to: 0, promo: 0 }; 2]; 128],
            hist: [[0i32; 64]; 64],
            tt: vec![TtEntry { key: 0, depth: 0, score: 0, flag: 0, mv: Mv { from: 0, to: 0, promo: 0 } }; 1 << TT_BITS],
            tt_mask: (1 << TT_BITS) - 1,
        }
    }
    #[inline]
    fn tick(&mut self) -> bool {
        self.nodes += 1;
        if self.nodes & 1023 == 0 && self.start.elapsed() > self.budget {
            self.abort = true;
        }
        self.abort
    }
}

#[inline]
fn score_move(m: Mv, pos: &Pos, ctx: &Ctx, ply: usize) -> i32 {
    let mut s = 0;
    let victim = pos.board[m.to as usize].abs() as i32;
    let attacker = pos.board[m.from as usize].abs() as i32;
    if victim != 0 { s += 10_000 + victim * 16 - attacker; }
    if m.promo != 0 { s += 9_000 + m.promo as i32; }
    if m.to as i8 == pos.ep { s += 10_500; }
    if ctx.killers[ply.min(127)][0].from == m.from && ctx.killers[ply.min(127)][0].to == m.to { s += 8_000; }
    else if ctx.killers[ply.min(127)][1].from == m.from && ctx.killers[ply.min(127)][1].to == m.to { s += 7_000; }
    if pos.board[m.to as usize] == 0 && m.promo == 0 {
        s += ctx.hist[m.from as usize][m.to as usize] / 16;
    }
    s
}

fn null_move(pos: &mut Pos) -> Undo {
    let old_ep = pos.ep;
    let old_hash = pos.hash;
    let mut h = pos.hash;
    if old_ep >= 0 { h ^= z().ep[(old_ep as usize) & 7]; }
    pos.ep = -1;
    pos.white = !pos.white;
    h ^= z().side;
    pos.hash = h;
    Undo { captured: 0, cap_sq: 255, castle: pos.castle, ep: old_ep, hash: old_hash }
}

fn unmake_null(pos: &mut Pos, u: Undo) {
    pos.white = !pos.white;
    pos.ep = u.ep;
    pos.hash = u.hash;
}

fn quiesce(pos: &mut Pos, alpha: i32, beta: i32, ctx: &mut Ctx) -> i32 {
    if ctx.tick() { return alpha; }
    let stand = evaluate(pos);
    if stand >= beta { return beta; }
    let mut a = alpha.max(stand);
    let mut moves = Vec::new();
    gen_moves(pos, &mut moves, true);
    moves.sort_by(|a, b| score_move(*b, pos, ctx, 0).cmp(&score_move(*a, pos, ctx, 0)));
    for m in moves {
        if m.promo == 0 {
            let v = pos.board[m.to as usize].abs() as i32;
            if stand + v * 100 + 200 < a { continue; }
        }
        let u = make(pos, m);
        let s = -quiesce(pos, -beta, -a, ctx);
        unmake(pos, m, u);
        if ctx.abort { return a; }
        if s >= beta { return beta; }
        if s > a { a = s; }
    }
    a
}

fn alphabeta(pos: &mut Pos, depth: i32, mut alpha: i32, beta: i32, ply: usize, ctx: &mut Ctx) -> i32 {
    if ctx.tick() { return alpha; }
    let ks0 = king_sq(&pos.board, pos.white);
    let in_check = attacked(&pos.board, ks0, !pos.white);
    let mut depth = depth;
    if in_check && depth < 24 { depth += 1; }
    if depth <= 0 { return quiesce(pos, alpha, beta, ctx); }

    let idx = (pos.hash as usize) & ctx.tt_mask;
    let e = ctx.tt[idx];
    let mut tt_mv = Mv { from: 0, to: 0, promo: 0 };
    if e.key == pos.hash {
        tt_mv = e.mv;
        if e.depth >= depth {
            if e.flag == 3 { return e.score; }
            if e.flag == 2 && e.score >= beta { return e.score; }
            if e.flag == 1 && e.score <= alpha { return e.score; }
        }
    }

    if !in_check && depth >= 3 {
        let r = 2 + depth / 6;
        let u = null_move(pos);
        let s = -alphabeta(pos, depth - 1 - r, -beta, -beta + 1, ply + 1, ctx);
        unmake_null(pos, u);
        if ctx.abort { return alpha; }
        if s >= beta { return beta; }
    }

    let mut moves = Vec::new();
    gen_moves(pos, &mut moves, false);
    moves.sort_by(|a, b| {
        let sa = if a.from == tt_mv.from && a.to == tt_mv.to { 100_000 } else { score_move(*a, pos, ctx, ply) };
        let sb = if b.from == tt_mv.from && b.to == tt_mv.to { 100_000 } else { score_move(*b, pos, ctx, ply) };
        sb.cmp(&sa)
    });

    let mut best = -INF;
    let mut flag = 1u8;
    let mut best_mv = Mv { from: 0, to: 0, promo: 0 };
    let mut legal = 0;
    let mut mi = 0;
    for m in moves {
        mi += 1;
        let quiet = pos.board[m.to as usize] == 0 && m.promo == 0;
        let mut d = depth - 1;
        let mut reduced = false;
        if depth >= 3 && mi > 3 && quiet && !in_check { d -= 1; reduced = true; }
        let u = make(pos, m);
        let ks = king_sq(&pos.board, !pos.white);
        if attacked(&pos.board, ks, pos.white) {
            unmake(pos, m, u);
            continue;
        }
        legal += 1;
        let mut s = -alphabeta(pos, d, -beta, -alpha, ply + 1, ctx);
        if ctx.abort { return alpha; }
        if reduced && s > alpha && s < beta {
            s = -alphabeta(pos, depth - 1, -beta, -alpha, ply + 1, ctx);
            if ctx.abort { return alpha; }
        }
        unmake(pos, m, u);
        if s > best { best = s; best_mv = m; }
        if s > alpha { alpha = s; flag = 3; }
        if alpha >= beta {
            if quiet {
                ctx.hist[m.from as usize][m.to as usize] += depth * depth;
            }
            if pos.board[m.to as usize] == 0 && m.promo == 0 {
                ctx.killers[ply.min(127)][1] = ctx.killers[ply.min(127)][0];
                ctx.killers[ply.min(127)][0] = m;
            }
            break;
        }
    }
    if legal == 0 {
        let ks = king_sq(&pos.board, pos.white);
        return if attacked(&pos.board, ks, !pos.white) { -MATE + ply as i32 * 2 } else { 0 };
    }
    ctx.tt[idx] = TtEntry { key: pos.hash, depth, score: best, flag, mv: best_mv };
    best
}

fn search_root(pos: &mut Pos, ctx: &mut Ctx) -> Mv {
    let mut moves = Vec::new();
    gen_moves(pos, &mut moves, false);
    // filter legal
    moves.retain(|m| {
        let u = make(pos, *m);
        let ks = king_sq(&pos.board, !pos.white);
        let ok = !attacked(&pos.board, ks, pos.white);
        unmake(pos, *m, u);
        ok
    });
    if moves.is_empty() { return Mv { from: 0, to: 0, promo: 0 }; }
    moves.sort_by(|a, b| score_move(*b, pos, ctx, 0).cmp(&score_move(*a, pos, ctx, 0)));

    let mut best = moves[0];
    let mut best_score = -INF;
    for depth in 1..64 {
        let mut local_best = best;
        let mut local_score = -INF;
        let mut full = depth < 2;
        let mut lo = if full { -INF } else { best_score - 50 };
        let mut hi = if full { INF } else { best_score + 50 };
        for attempt in 0..2 {
            local_best = best;
            local_score = -INF;
            let mut a = lo;
            for m in moves.iter().copied() {
                let u = make(pos, m);
                let s = -alphabeta(pos, depth - 1, -hi, -a, 1, ctx);
                unmake(pos, m, u);
                if ctx.abort { break; }
                if s > local_score { local_score = s; local_best = m; }
                if s > a { a = s; }
            }
            if ctx.abort { break; }
            if attempt == 0 && !full && (local_score <= lo || local_score >= hi) {
                lo = -INF; hi = INF;
                continue;
            }
            break;
        }
        if !ctx.abort {
            best = local_best;
            best_score = local_score;
            if std::env::var("CHESS_DEBUG").is_ok() {
                eprintln!("depth {} best {}{} score {}", depth, sq_name(local_best.from), sq_name(local_best.to), local_score);
            }
            if best_score.abs() > MATE - 100 { break; }
        }
        moves.sort_by(|a, b| {
            let sa = if a.from == local_best.from && a.to == local_best.to { 100_000 } else { score_move(*a, pos, ctx, 0) };
            let sb = if b.from == local_best.from && b.to == local_best.to { 100_000 } else { score_move(*b, pos, ctx, 0) };
            sb.cmp(&sa)
        });
        if ctx.abort { break; }
    }
    let _ = best_score;
    best
}

// ---------- protocol ----------
fn sq_name(sq: u8) -> String {
    format!("{}{}", (b'a' + file_of(sq)) as char, (b'8' - rank_of(sq)) as char)
}

fn extract_str(s: &str, key: &str) -> Option<String> {
    let k = format!("\"{}\"", key);
    let i = s.find(&k)? + k.len();
    let rest = s[i..].find(':')?;
    let rest = s[i + rest + 1..].trim_start();
    if !rest.starts_with('"') { return None; }
    let mut out = String::new();
    let mut chars = rest[1..].chars();
    while let Some(c) = chars.next() {
        if c == '"' { break; }
        if c == '\\' {
            if let Some(n) = chars.next() { out.push(n); }
        } else { out.push(c); }
    }
    Some(out)
}

fn first_san(s: &str) -> Option<String> {
    let i = s.find("\"legal_moves\"")?;
    let rest = &s[i..];
    let j = rest.find('[')? + 1;
    let rest = &rest[j..];
    let a = rest.find('"')? + 1;
    let b = rest[a..].find('"')? + a;
    Some(rest[a..b].to_string())
}

fn all_sans(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let i = match s.find("\"legal_moves\"") { Some(i) => i, None => return out };
    let rest = &s[i..];
    let j = match rest.find('[') { Some(j) => j, None => return out };
    let mut rest = &rest[j + 1..];
    loop {
        let a = match rest.find('"') { Some(a) => a, None => break };
        rest = &rest[a + 1..];
        let b = match rest.find('"') { Some(b) => b, None => break };
        out.push(rest[..b].to_string());
        rest = &rest[b + 1..];
        if !rest.starts_with(',') && !rest.trim_start().starts_with(',') { break; }
        rest = rest.trim_start().trim_start_matches(',');
    }
    out
}

// destination square of a SAN (last two chars before +/#/= suffix)
fn san_dest(san: &str) -> String {
    let mut s = san;
    while let Some(i) = s.rfind(['+', '#', '=']) { s = &s[..i]; }
    if s.len() >= 2 { s[s.len() - 2..].to_string() } else { String::new() }
}

fn main() {
    unsafe { Z = Some(Zobrist::new()); }
    let budget_ms: u64 = std::env::var("CHESS_BUDGET_MS")
        .ok().and_then(|v| v.parse().ok()).unwrap_or(800);
    let stdin = std::io::stdin();
    let mut lock = stdin.lock();
    let mut line = String::new();
    loop {
        line.clear();
        let n = lock.read_line(&mut line).unwrap_or(0);
        if n == 0 { break; }
        if !line.contains("\"choose\"") { continue; }
        if std::env::var("CHESS_DEBUG").is_ok() { eprintln!("RAW: {}", line); }
        let fen = match extract_str(&line, "fen") { Some(f) => f, None => continue };
        let mut pos = parse_fen(&fen);
        let mut ctx = Ctx::new(budget_ms);
        let mv = search_root(&mut pos, &mut ctx);
        let mut resp = String::new();
        if mv.from == 0 && mv.to == 0 {
            // fallback: first legal SAN from request
            match first_san(&line) {
                Some(s) => resp = format!("{{\"type\":\"move\",\"san\":\"{}\"}}", s),
                None => resp = "{\"type\":\"move\",\"san\":\"e4\"}".to_string(),
            }
        } else {
            let dest = sq_name(mv.to);
            match all_sans(&line).into_iter().find(|s| san_dest(s) == dest) {
                Some(san) => resp = format!("{{\"type\":\"move\",\"san\":\"{}\"}}", san),
                None => {
                    resp = format!("{{\"type\":\"move\",\"from\":\"{}\",\"to\":\"{}\"", sq_name(mv.from), sq_name(mv.to));
                    if mv.promo != 0 {
                        let pc = match mv.promo { 5 => 'q', 4 => 'r', 3 => 'b', _ => 'n' };
                        resp.push_str(&format!(",\"promotion\":\"{}\"", pc));
                    }
                    resp.push('}');
                }
            }
        }
        let mut out = std::io::stdout();
        let _ = out.write_all(resp.as_bytes());
        let _ = out.write_all(b"\n");
        let _ = out.flush();
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open("/tmp/qwen4x.log") {
            let ply = line.find("\"ply\":").map(|i| {
                let r = &line[i + 6..];
                let n = r.trim_start().trim_start_matches(':');
                n.chars().take_while(|c| c.is_ascii_digit()).collect::<String>()
            }).unwrap_or_default();
            let _ = writeln!(f, "ply {} | {} => {}", ply, fen, resp);
        }
    }
}