// ember-1.1-max-rust: standalone chess engine (JSON-lines protocol, see ENGINES.md).
//
// Zero dependencies, single file. Board (0=a1..63=h8), pseudo-legal move
// generation filtered by king safety, negamax alpha-beta with TT, null-move
// pruning, PVS, LMR, check extensions, quiescence, iterative deepening with
// a time budget, tapered PST evaluation with pawn-structure/mobility extras.

use std::io::{BufRead, Write};
use std::time::{Duration, Instant};

// ---------- pieces / moves ----------
const PAWN: i8 = 1;
const KNIGHT: i8 = 2;
const BISHOP: i8 = 3;
const ROOK: i8 = 4;
const QUEEN: i8 = 5;
const KING: i8 = 6;

const FLAG_EP: u32 = 1;
const FLAG_CASTLE: u32 = 2;
const FLAG_DOUBLE: u32 = 4;

fn encode(from: usize, to: usize, promo: u8, flags: u32) -> u32 {
    (from as u32) | ((to as u32) << 6) | ((promo as u32) << 12) | (flags << 15)
}
fn mv_from(m: u32) -> usize { (m & 63) as usize }
fn mv_to(m: u32) -> usize { ((m >> 6) & 63) as usize }
fn mv_promo(m: u32) -> u8 { ((m >> 12) & 7) as u8 }
fn mv_flags(m: u32) -> u32 { m >> 15 }

fn push_move(out: &mut [u32; 256], n: &mut usize, m: u32) {
    if *n < 256 {
        out[*n] = m;
        *n += 1;
    }
}

// ---------- zobrist ----------
struct Zobrist {
    piece: [[[u64; 64]; 7]; 2],
    castling: [u64; 16],
    ep: [u64; 8],
    side: u64,
}
const fn zmix(s: &mut u64) -> u64 {
    *s = s.wrapping_add(0x9E3779B97F4A7C15);
    let mut z = *s;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);
    z ^ (z >> 31)
}
const fn build_zobrist() -> Zobrist {
    let mut s: u64 = 0xC0FFEE123456789;
    let mut piece = [[[0u64; 64]; 7]; 2];
    let mut c = 0usize;
    while c < 2 {
        let mut t = 0usize;
        while t < 7 {
            let mut sq = 0usize;
            while sq < 64 {
                piece[c][t][sq] = zmix(&mut s);
                sq += 1;
            }
            t += 1;
        }
        c += 1;
    }
    let mut castling = [0u64; 16];
    let mut i = 0usize;
    while i < 16 {
        castling[i] = zmix(&mut s);
        i += 1;
    }
    let mut ep = [0u64; 8];
    let mut i = 0usize;
    while i < 8 {
        ep[i] = zmix(&mut s);
        i += 1;
    }
    let side = zmix(&mut s);
    Zobrist { piece, castling, ep, side }
}
static ZOB: Zobrist = build_zobrist();

// ---------- PST (a8..h1 order, white perspective) ----------
const PST_MG: [[i32; 64]; 7] = [
    [0; 64],
    // pawn
    [0,0,0,0,0,0,0,0, 50,50,50,50,50,50,50,50, 10,10,20,30,30,20,10,10,
     5,5,10,25,25,10,5,5, 0,0,0,20,20,0,0,0, 5,-5,-10,0,0,-10,-5,5,
     5,10,10,-20,-20,10,10,5, 0,0,0,0,0,0,0,0],
    // knight
    [-50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40,
     -30,0,10,15,15,10,0,-30, -30,5,15,20,20,15,5,-30,
     -30,0,15,20,20,15,0,-30, -30,5,10,15,15,10,5,-30,
     -40,-20,0,5,5,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50],
    // bishop
    [-20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10,
     -10,0,5,10,10,5,0,-10, -10,5,5,10,10,5,5,-10,
     -10,0,10,10,10,10,0,-10, -10,10,10,10,10,10,10,-10,
     -10,5,0,0,0,0,5,-10, -20,-10,-10,-10,-10,-10,-10,-20],
    // rook
    [0,0,0,0,0,0,0,0, 5,10,10,10,10,10,10,5, -5,0,0,0,0,0,0,-5,
     -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5,
     -5,0,0,0,0,0,0,-5, 0,0,0,5,5,0,0,0],
    // queen
    [-20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10,
     -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5,
     0,0,5,5,5,5,0,-5, -10,5,5,5,5,5,0,-10,
     -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20],
    // king mg
    [-30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30,
     -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30,
     -20,-30,-30,-40,-40,-30,-30,-20, -10,-20,-20,-20,-20,-20,-20,-10,
     20,20,0,0,0,0,20,20, 20,30,10,0,0,10,30,20],
];
const PST_KING_EG: [i32; 64] = [
    -50,-40,-30,-20,-20,-30,-40,-50, -30,-20,-10,0,0,-10,-20,-30,
    -30,-10,20,30,30,20,-10,-30, -30,-10,30,40,40,30,-10,-30,
    -30,-10,30,40,40,30,-10,-30, -30,-10,20,30,30,20,-10,-30,
    -30,-30,0,0,0,0,-30,-30, -50,-30,-30,-30,-30,-30,-30,-50,
];
const PST_PAWN_EG: [i32; 64] = [
    0,0,0,0,0,0,0,0, 60,65,70,80,80,70,65,60, 30,35,40,50,50,40,35,30,
    15,20,25,35,35,25,20,15, 5,10,15,20,20,15,10,5, 0,0,5,10,10,5,0,0,
    0,0,0,0,0,0,0,0, 0,0,0,0,0,0,0,0,
];
const VAL_MG: [i32; 7] = [0, 100, 320, 330, 500, 980, 0];
const VAL_EG: [i32; 7] = [0, 115, 300, 315, 515, 950, 0];

fn pst_idx(sq: usize, white: bool) -> usize {
    let f = sq % 8;
    let r = sq / 8;
    if white { (7 - r) * 8 + f } else { r * 8 + f }
}
fn piece_scores(p: i8, sq: usize) -> (i32, i32) {
    let t = p.abs() as usize;
    let white = p > 0;
    let idx = pst_idx(sq, white);
    let mg = PST_MG[t][idx];
    let eg = match t as i8 {
        KING => PST_KING_EG[idx],
        PAWN => PST_PAWN_EG[idx],
        _ => PST_MG[t][idx],
    };
    let sign = if white { 1 } else { -1 };
    (sign * (VAL_MG[t] + mg), sign * (VAL_EG[t] + eg))
}

// ---------- board ----------
#[derive(Clone)]
struct Board {
    sq: [i8; 64],
    white_to_move: bool,
    castling: u8, // 1 K, 2 Q, 4 k, 8 q
    ep: i8,       // -1 or target square
    halfmove: u32,
    hash: u64,
    mg: i32,
    eg: i32,
    king: [i8; 2],
    count: [[u8; 7]; 2],
}
struct Undo {
    captured: i8,
    captured_sq: i8,
    prev_castling: u8,
    prev_ep: i8,
    prev_half: u32,
    prev_hash: u64,
    prev_mg: i32,
    prev_eg: i32,
}

fn color_idx(white: bool) -> usize { if white { 0 } else { 1 } }

impl Board {
    fn parse_fen(fen: &str) -> Option<Board> {
        let mut parts = fen.split_whitespace();
        let placement = parts.next()?;
        let turn = parts.next().unwrap_or("w");
        let cast_s = parts.next().unwrap_or("-");
        let ep_s = parts.next().unwrap_or("-");
        let half_s = parts.next().unwrap_or("0");
        let mut b = Board {
            sq: [0; 64],
            // Runner FEN uses "white"/"black"; standard FEN uses "w"/"b".
            white_to_move: !(turn == "b" || turn == "black"),
            castling: 0,
            ep: -1,
            halfmove: half_s.parse().unwrap_or(0),
            hash: 0,
            mg: 0,
            eg: 0,
            king: [-1, -1],
            count: [[0; 7]; 2],
        };
        let mut rank: i32 = 7;
        let mut file: i32 = 0;
        for ch in placement.chars() {
            if ch == '/' {
                rank -= 1;
                file = 0;
                continue;
            }
            if ch.is_ascii_digit() {
                file += ch as i32 - '0' as i32;
                continue;
            }
            if !(0..8).contains(&rank) || !(0..8).contains(&file) {
                return None;
            }
            let white = ch.is_uppercase();
            let t = match ch.to_ascii_lowercase() {
                'p' => PAWN, 'n' => KNIGHT, 'b' => BISHOP,
                'r' => ROOK, 'q' => QUEEN, 'k' => KING,
                _ => return None,
            };
            let p = if white { t } else { -t };
            let s = (rank * 8 + file) as usize;
            b.sq[s] = p;
            file += 1;
        }
        if cast_s != "-" {
            for ch in cast_s.chars() {
                match ch {
                    'K' => b.castling |= 1,
                    'Q' => b.castling |= 2,
                    'k' => b.castling |= 4,
                    'q' => b.castling |= 8,
                    _ => {}
                }
            }
        }
        if ep_s != "-" && ep_s.len() >= 2 {
            let f = ep_s.as_bytes()[0];
            let r = ep_s.as_bytes()[1];
            if (b'a'..=b'h').contains(&f) && (b'1'..=b'8').contains(&r) {
                b.ep = (((r - b'1') as i32) * 8 + (f - b'a') as i32) as i8;
            }
        }
        // derive scores / counts / kings / hash
        for s in 0..64 {
            let p = b.sq[s];
            if p == 0 { continue; }
            let ci = color_idx(p > 0);
            let t = p.abs() as usize;
            b.count[ci][t] += 1;
            if t == KING as usize {
                b.king[ci] = s as i8;
            }
            let (mg, eg) = piece_scores(p, s);
            b.mg += mg;
            b.eg += eg;
            b.hash ^= ZOB.piece[ci][t][s];
        }
        b.hash ^= ZOB.castling[b.castling as usize];
        if b.ep >= 0 {
            b.hash ^= ZOB.ep[(b.ep as usize) % 8];
        }
        if !b.white_to_move {
            b.hash ^= ZOB.side;
        }
        Some(b)
    }

    fn is_attacked(&self, sq: usize, by_white: bool) -> bool {
        let f = (sq % 8) as i32;
        let r = (sq / 8) as i32;
        // pawns
        let pawn_rank = if by_white { r - 1 } else { r + 1 };
        if (0..8).contains(&pawn_rank) {
            let want = if by_white { PAWN } else { -PAWN };
            for df in [-1i32, 1] {
                let nf = f + df;
                if (0..8).contains(&nf) && self.sq[(pawn_rank * 8 + nf) as usize] == want {
                    return true;
                }
            }
        }
        // knights
        let want_n = if by_white { KNIGHT } else { -KNIGHT };
        for (df, dr) in [(1,2),(2,1),(2,-1),(1,-2),(-1,-2),(-2,-1),(-2,1),(-1,2)] {
            let (nf, nr) = (f + df, r + dr);
            if (0..8).contains(&nf) && (0..8).contains(&nr)
                && self.sq[(nr * 8 + nf) as usize] == want_n {
                return true;
            }
        }
        // king
        let want_k = if by_white { KING } else { -KING };
        for df in -1i32..=1 {
            for dr in -1i32..=1 {
                if df == 0 && dr == 0 { continue; }
                let (nf, nr) = (f + df, r + dr);
                if (0..8).contains(&nf) && (0..8).contains(&nr)
                    && self.sq[(nr * 8 + nf) as usize] == want_k {
                    return true;
                }
            }
        }
        // sliders rook/queen orthogonal
        for (df, dr) in [(1,0),(-1,0),(0,1),(0,-1)] {
            let (mut nf, mut nr) = (f + df, r + dr);
            while (0..8).contains(&nf) && (0..8).contains(&nr) {
                let p = self.sq[(nr * 8 + nf) as usize];
                if p != 0 {
                    if (p > 0) == by_white {
                        let t = p.abs();
                        if t == ROOK || t == QUEEN { return true; }
                    }
                    break;
                }
                nf += df;
                nr += dr;
            }
        }
        for (df, dr) in [(1,1),(1,-1),(-1,1),(-1,-1)] {
            let (mut nf, mut nr) = (f + df, r + dr);
            while (0..8).contains(&nf) && (0..8).contains(&nr) {
                let p = self.sq[(nr * 8 + nf) as usize];
                if p != 0 {
                    if (p > 0) == by_white {
                        let t = p.abs();
                        if t == BISHOP || t == QUEEN { return true; }
                    }
                    break;
                }
                nf += df;
                nr += dr;
            }
        }
        false
    }

    fn in_check(&self, white: bool) -> bool {
        let k = self.king[color_idx(white)];
        if k < 0 { return false; }
        self.is_attacked(k as usize, !white)
    }

    fn make(&mut self, m: u32, u: &mut Undo) {
        let from = mv_from(m);
        let to = mv_to(m);
        let promo = mv_promo(m);
        let flags = mv_flags(m);
        let piece = self.sq[from];
        let mover_white = piece > 0;
        let ci = color_idx(mover_white);
        let ptype = piece.abs();
        let is_ep_capture = flags & FLAG_EP != 0;

        let (captured, captured_sq): (i8, i8) = if is_ep_capture {
            let cs = (if mover_white { to as i32 - 8 } else { to as i32 + 8 }) as i8;
            (self.sq[cs as usize], cs)
        } else {
            (self.sq[to], to as i8)
        };

        u.captured = captured;
        u.captured_sq = captured_sq;
        u.prev_castling = self.castling;
        u.prev_ep = self.ep;
        u.prev_half = self.halfmove;
        u.prev_hash = self.hash;
        u.prev_mg = self.mg;
        u.prev_eg = self.eg;

        if self.ep >= 0 {
            self.hash ^= ZOB.ep[(self.ep as usize) % 8];
        }
        // moving piece leaves from
        self.sq[from] = 0;
        self.hash ^= ZOB.piece[ci][ptype as usize][from];
        let (mmg, meg) = piece_scores(piece, from);
        self.mg -= mmg;
        self.eg -= meg;
        // captured piece removed
        if captured != 0 {
            let cci = color_idx(captured > 0);
            let ct = captured.abs() as usize;
            let csq = captured_sq as usize;
            self.sq[csq] = 0;
            self.hash ^= ZOB.piece[cci][ct][csq];
            let (cmg, ceg) = piece_scores(captured, csq);
            self.mg -= cmg;
            self.eg -= ceg;
            self.count[cci][ct] -= 1;
        }
        // place (possibly promoted) piece
        let placed: i8 = if promo != 0 {
            if mover_white { promo as i8 } else { -(promo as i8) }
        } else {
            piece
        };
        self.sq[to] = placed;
        self.hash ^= ZOB.piece[ci][placed.abs() as usize][to];
        let (pmg, peg) = piece_scores(placed, to);
        self.mg += pmg;
        self.eg += peg;
        if promo != 0 {
            self.count[ci][PAWN as usize] -= 1;
            self.count[ci][promo as usize] += 1;
        }
        if ptype == KING {
            self.king[ci] = to as i8;
        }
        // castling rook move
        if flags & FLAG_CASTLE != 0 {
            let (rf, rt) = match to {
                6 => (7usize, 5usize),
                2 => (0, 3),
                62 => (63, 61),
                58 => (56, 59),
                _ => (0, 0),
            };
            let rook = self.sq[rf];
            if rook != 0 {
                self.sq[rf] = 0;
                self.sq[rt] = rook;
                let rci = color_idx(rook > 0);
                let rtq = rook.abs() as usize;
                self.hash ^= ZOB.piece[rci][rtq][rf];
                self.hash ^= ZOB.piece[rci][rtq][rt];
                let (a, b2) = piece_scores(rook, rf);
                self.mg -= a;
                self.eg -= b2;
                let (a, b2) = piece_scores(rook, rt);
                self.mg += a;
                self.eg += b2;
            }
        }
        // castling rights
        let mut rights = self.castling;
        if ptype == KING {
            if mover_white { rights &= !1 & !2; } else { rights &= !4 & !8; }
        }
        match from {
            0 => rights &= !2,
            7 => rights &= !1,
            56 => rights &= !8,
            63 => rights &= !4,
            _ => {}
        }
        match to {
            0 => rights &= !2,
            7 => rights &= !1,
            56 => rights &= !8,
            63 => rights &= !4,
            _ => {}
        }
        self.hash ^= ZOB.castling[self.castling as usize];
        self.castling = rights;
        self.hash ^= ZOB.castling[rights as usize];
        // en-passant target
        self.ep = -1;
        if ptype == PAWN && (to as i32 - from as i32).abs() == 16 {
            let epsq = ((from + to) / 2) as i8;
            self.ep = epsq;
            self.hash ^= ZOB.ep[from % 8];
        }
        // halfmove clock
        if ptype == PAWN || captured != 0 {
            self.halfmove = 0;
        } else {
            self.halfmove += 1;
        }
        self.hash ^= ZOB.side;
        self.white_to_move = !self.white_to_move;
    }

    fn unmake(&mut self, m: u32, u: &Undo) {
        let from = mv_from(m);
        let to = mv_to(m);
        let promo = mv_promo(m);
        let flags = mv_flags(m);
        self.white_to_move = !self.white_to_move;
        let mover_white = self.white_to_move;
        let ci = color_idx(mover_white);
        // castling rook back
        if flags & FLAG_CASTLE != 0 {
            let (rf, rt) = match to {
                6 => (7usize, 5usize),
                2 => (0, 3),
                62 => (63, 61),
                58 => (56, 59),
                _ => (0, 0),
            };
            self.sq[rf] = self.sq[rt];
            self.sq[rt] = 0;
        }
        let placed = self.sq[to];
        if placed.abs() == KING {
            self.king[ci] = from as i8;
        }
        let restored: i8 = if promo != 0 {
            if mover_white { PAWN } else { -PAWN }
        } else {
            placed
        };
        self.sq[from] = restored;
        self.sq[to] = 0;
        if u.captured != 0 {
            if flags & FLAG_EP != 0 {
                self.sq[u.captured_sq as usize] = u.captured;
            } else {
                self.sq[to] = u.captured;
            }
            self.count[color_idx(u.captured > 0)][u.captured.abs() as usize] += 1;
        }
        if promo != 0 {
            self.count[ci][PAWN as usize] += 1;
            self.count[ci][promo as usize] -= 1;
        }
        self.castling = u.prev_castling;
        self.ep = u.prev_ep;
        self.halfmove = u.prev_half;
        self.hash = u.prev_hash;
        self.mg = u.prev_mg;
        self.eg = u.prev_eg;
    }

    fn make_null(&mut self, u: &mut Undo) {
        u.captured = 0;
        u.captured_sq = -1;
        u.prev_castling = self.castling;
        u.prev_ep = self.ep;
        u.prev_half = self.halfmove;
        u.prev_hash = self.hash;
        u.prev_mg = self.mg;
        u.prev_eg = self.eg;
        if self.ep >= 0 {
            self.hash ^= ZOB.ep[(self.ep as usize) % 8];
            self.ep = -1;
        }
        self.halfmove += 1;
        self.hash ^= ZOB.side;
        self.white_to_move = !self.white_to_move;
    }

    fn unmake_null(&mut self, u: &Undo) {
        self.white_to_move = !self.white_to_move;
        self.castling = u.prev_castling;
        self.ep = u.prev_ep;
        self.halfmove = u.prev_half;
        self.hash = u.prev_hash;
        self.mg = u.prev_mg;
        self.eg = u.prev_eg;
    }

    fn has_nonpawn_material(&self, white: bool) -> bool {
        let c = &self.count[color_idx(white)];
        c[KNIGHT as usize] + c[BISHOP as usize] + c[ROOK as usize] + c[QUEEN as usize] > 0
    }
    fn phase(&self) -> i32 {
        let mut p = 0i32;
        for ci in 0..2 {
            p += self.count[ci][KNIGHT as usize] as i32;
            p += self.count[ci][BISHOP as usize] as i32;
            p += 2 * self.count[ci][ROOK as usize] as i32;
            p += 4 * self.count[ci][QUEEN as usize] as i32;
        }
        p.min(24)
    }
}

// ---------- move generation ----------
fn gen_pseudo(b: &Board, captures_only: bool, out: &mut [u32; 256]) -> usize {
    let mut n = 0usize;
    let white = b.white_to_move;
    let ci = color_idx(white);
    let _ = ci;
    for sq in 0..64usize {
        let p = b.sq[sq];
        if p == 0 || (p > 0) != white {
            continue;
        }
        let f = (sq % 8) as i32;
        let r = (sq / 8) as i32;
        let t = p.abs();
        match t {
            x if x == PAWN => {
                let dir: i32 = if white { 1 } else { -1 };
                let start_rank: i32 = if white { 1 } else { 6 };
                let promo_from: i32 = if white { 6 } else { 1 };
                let r1 = r + dir;
                // pushes (only promotions in captures_only mode)
                if (0..8).contains(&r1) {
                    let one = (r1 * 8 + f) as usize;
                    if b.sq[one] == 0 {
                        if r == promo_from {
                            for pr in [QUEEN, ROOK, BISHOP, KNIGHT] {
                                push_move(out, &mut n, encode(sq, one, pr as u8, 0));
                            }
                        } else if !captures_only {
                            push_move(out, &mut n, encode(sq, one, 0, 0));
                            if r == start_rank {
                                let two = ((r + 2 * dir) * 8 + f) as usize;
                                if b.sq[two] == 0 {
                                    push_move(out, &mut n, encode(sq, two, 0, FLAG_DOUBLE));
                                }
                            }
                        }
                    }
                }
                // captures
                for df in [-1i32, 1] {
                    let nf = f + df;
                    if !(0..8).contains(&nf) || !(0..8).contains(&r1) {
                        continue;
                    }
                    let to = (r1 * 8 + nf) as usize;
                    let target = b.sq[to];
                    let is_ep = b.ep >= 0 && to == b.ep as usize;
                    if (target != 0 && (target > 0) != white) || is_ep {
                        let fl = if is_ep { FLAG_EP } else { 0 };
                        if r == promo_from {
                            for pr in [QUEEN, ROOK, BISHOP, KNIGHT] {
                                push_move(out, &mut n, encode(sq, to, pr as u8, fl));
                            }
                        } else {
                            push_move(out, &mut n, encode(sq, to, 0, fl));
                        }
                    }
                }
            }
            x if x == KNIGHT => {
                for (df, dr) in [(1,2),(2,1),(2,-1),(1,-2),(-1,-2),(-2,-1),(-2,1),(-1,2)] {
                    let (nf, nr) = (f + df, r + dr);
                    if !(0..8).contains(&nf) || !(0..8).contains(&nr) { continue; }
                    let to = (nr * 8 + nf) as usize;
                    let target = b.sq[to];
                    if target == 0 {
                        if !captures_only {
                            push_move(out, &mut n, encode(sq, to, 0, 0));
                        }
                    } else if (target > 0) != white {
                        push_move(out, &mut n, encode(sq, to, 0, 0));
                    }
                }
            }
            x if x == KING => {
                for df in -1i32..=1 {
                    for dr in -1i32..=1 {
                        if df == 0 && dr == 0 { continue; }
                        let (nf, nr) = (f + df, r + dr);
                        if !(0..8).contains(&nf) || !(0..8).contains(&nr) { continue; }
                        let to = (nr * 8 + nf) as usize;
                        let target = b.sq[to];
                        if target == 0 {
                            if !captures_only {
                                push_move(out, &mut n, encode(sq, to, 0, 0));
                            }
                        } else if (target > 0) != white {
                            push_move(out, &mut n, encode(sq, to, 0, 0));
                        }
                    }
                }
                if !captures_only {
                    // castling
                    if white && sq == 4 {
                        if b.castling & 1 != 0 && b.sq[5] == 0 && b.sq[6] == 0 && b.sq[7] == ROOK
                            && !b.is_attacked(4, false) && !b.is_attacked(5, false)
                            && !b.is_attacked(6, false) {
                            push_move(out, &mut n, encode(4, 6, 0, FLAG_CASTLE));
                        }
                        if b.castling & 2 != 0 && b.sq[3] == 0 && b.sq[2] == 0 && b.sq[1] == 0
                            && b.sq[0] == ROOK
                            && !b.is_attacked(4, false) && !b.is_attacked(3, false)
                            && !b.is_attacked(2, false) {
                            push_move(out, &mut n, encode(4, 2, 0, FLAG_CASTLE));
                        }
                    } else if !white && sq == 60 {
                        if b.castling & 4 != 0 && b.sq[61] == 0 && b.sq[62] == 0 && b.sq[63] == -ROOK
                            && !b.is_attacked(60, true) && !b.is_attacked(61, true)
                            && !b.is_attacked(62, true) {
                            push_move(out, &mut n, encode(60, 62, 0, FLAG_CASTLE));
                        }
                        if b.castling & 8 != 0 && b.sq[59] == 0 && b.sq[58] == 0 && b.sq[57] == 0
                            && b.sq[56] == -ROOK
                            && !b.is_attacked(60, true) && !b.is_attacked(59, true)
                            && !b.is_attacked(58, true) {
                            push_move(out, &mut n, encode(60, 58, 0, FLAG_CASTLE));
                        }
                    }
                }
            }
            x if x == BISHOP || x == ROOK || x == QUEEN => {
                let mut dirs: [(i32, i32); 8] = [(0,0); 8];
                let mut nd = 0usize;
                if x == BISHOP || x == QUEEN {
                    dirs[nd] = (1, 1); dirs[nd+1] = (1, -1);
                    dirs[nd+2] = (-1, 1); dirs[nd+3] = (-1, -1);
                    nd += 4;
                }
                if x == ROOK || x == QUEEN {
                    dirs[nd] = (1, 0); dirs[nd+1] = (-1, 0);
                    dirs[nd+2] = (0, 1); dirs[nd+3] = (0, -1);
                    nd += 4;
                }
                for &(df, dr) in dirs.iter().take(nd) {
                    let (mut nf, mut nr) = (f + df, r + dr);
                    while (0..8).contains(&nf) && (0..8).contains(&nr) {
                        let to = (nr * 8 + nf) as usize;
                        let target = b.sq[to];
                        if target == 0 {
                            if !captures_only {
                                push_move(out, &mut n, encode(sq, to, 0, 0));
                            }
                        } else {
                            if (target > 0) != white {
                                push_move(out, &mut n, encode(sq, to, 0, 0));
                            }
                            break;
                        }
                        nf += df;
                        nr += dr;
                    }
                }
            }
            _ => {}
        }
    }
    n
}

fn gen_legal(b: &mut Board, captures_only: bool) -> Vec<u32> {
    let mut buf = [0u32; 256];
    let n = gen_pseudo(b, captures_only, &mut buf);
    let mover_white = b.white_to_move;
    let mut out = Vec::with_capacity(n);
    let mut u = Undo { captured: 0, captured_sq: -1, prev_castling: 0, prev_ep: -1,
                       prev_half: 0, prev_hash: 0, prev_mg: 0, prev_eg: 0 };
    for &m in buf.iter().take(n) {
        b.make(m, &mut u);
        if !b.in_check(mover_white) {
            out.push(m);
        }
        b.unmake(m, &u);
    }
    out
}

// ---------- evaluation ----------
const PASSED_BONUS: [i32; 8] = [0, 0, 5, 12, 22, 38, 65, 0];

fn evaluate_white(b: &Board) -> i32 {
    // insufficient material: no pawns/rooks/queens and <=1 minor each side
    let (c0, c1) = (&b.count[0], &b.count[1]);
    if c0[PAWN as usize] + c1[PAWN as usize] == 0
        && c0[ROOK as usize] + c1[ROOK as usize] == 0
        && c0[QUEEN as usize] + c1[QUEEN as usize] == 0
    {
        let m0 = c0[KNIGHT as usize] + c0[BISHOP as usize];
        let m1 = c1[KNIGHT as usize] + c1[BISHOP as usize];
        if m0 <= 1 && m1 <= 1 {
            return 0;
        }
    }
    let phase = b.phase();
    let mut score = (b.mg * phase + b.eg * (24 - phase)) / 24;

    if c0[BISHOP as usize] >= 2 { score += 28; }
    if c1[BISHOP as usize] >= 2 { score -= 28; }

    // pawn file counts
    let mut pawn_file = [[0i32; 8]; 2];
    for sq in 0..64usize {
        let p = b.sq[sq];
        if p.abs() == PAWN && p != 0 {
            pawn_file[color_idx(p > 0)][sq % 8] += 1;
        }
    }
    for ci in 0..2 {
        let sign = if ci == 0 { 1 } else { -1 };
        for f in 0..8 {
            if pawn_file[ci][f] > 1 {
                score += sign * (-12 * (pawn_file[ci][f] - 1));
            }
        }
    }

    // per-piece extras
    for sq in 0..64usize {
        let p = b.sq[sq];
        if p == 0 { continue; }
        let white = p > 0;
        let sign = if white { 1 } else { -1 };
        let f = (sq % 8) as i32;
        let r = (sq / 8) as i32;
        let t = p.abs();
        match t {
            x if x == PAWN => {
                let ci = color_idx(white);
                // isolated
                let mut isolated = true;
                for df in [-1i32, 1] {
                    let nf = f + df;
                    if (0..8).contains(&nf) && pawn_file[ci][nf as usize] > 0 {
                        isolated = false;
                    }
                }
                if isolated { score += sign * (-14); }
                // support: friendly pawn diagonally behind
                let back = if white { r - 1 } else { r + 1 };
                if (0..8).contains(&back) {
                    for df in [-1i32, 1] {
                        let nf = f + df;
                        if (0..8).contains(&nf) {
                            let q = b.sq[(back * 8 + nf) as usize];
                            if q == p { score += sign * 6; }
                        }
                    }
                }
                // passed
                let dir: i32 = if white { 1 } else { -1 };
                let adv = if white { r } else { 7 - r };
                let mut passed = true;
                let mut rr = r + dir;
                while (0..8).contains(&rr) {
                    for df in -1i32..=1 {
                        let nf = f + df;
                        if (0..8).contains(&nf) {
                            let q = b.sq[(rr * 8 + nf) as usize];
                            if q.abs() == PAWN && q != 0 && (q > 0) != white {
                                passed = false;
                            }
                        }
                    }
                    rr += dir;
                }
                if passed {
                    score += sign * PASSED_BONUS[adv as usize];
                }
                let _ = ci;
            }
            x if x == KNIGHT => {
                let mut mob = 0i32;
                for (df, dr) in [(1,2),(2,1),(2,-1),(1,-2),(-1,-2),(-2,-1),(-2,1),(-1,2)] {
                    let (nf, nr) = (f + df, r + dr);
                    if !(0..8).contains(&nf) || !(0..8).contains(&nr) { continue; }
                    let q = b.sq[(nr * 8 + nf) as usize];
                    if q == 0 || (q > 0) == white { mob += 1; }
                }
                score += sign * (mob - 4) * 4;
            }
            x if x == BISHOP || x == ROOK || x == QUEEN => {
                let mut dirs: [(i32,i32); 8] = [(0,0); 8];
                let mut nd = 0usize;
                if x == BISHOP || x == QUEEN {
                    dirs[nd] = (1,1); dirs[nd+1] = (1,-1); dirs[nd+2] = (-1,1); dirs[nd+3] = (-1,-1);
                    nd += 4;
                }
                if x == ROOK || x == QUEEN {
                    dirs[nd] = (1,0); dirs[nd+1] = (-1,0); dirs[nd+2] = (0,1); dirs[nd+3] = (0,-1);
                    nd += 4;
                }
                let mut mob = 0i32;
                for &(df, dr) in dirs.iter().take(nd) {
                    let (mut nf, mut nr) = (f + df, r + dr);
                    while (0..8).contains(&nf) && (0..8).contains(&nr) {
                        let q = b.sq[(nr * 8 + nf) as usize];
                        if q == 0 {
                            mob += 1;
                        } else {
                            if (q > 0) != white { mob += 1; }
                            break;
                        }
                        nf += df;
                        nr += dr;
                    }
                }
                let w = if x == BISHOP { 3 } else if x == ROOK { 2 } else { 1 };
                let base = if x == BISHOP { 6 } else if x == ROOK { 7 } else { 11 };
                score += sign * (mob - base) * w;
                if x == ROOK {
                    let ci = color_idx(white);
                    let own = pawn_file[ci][f as usize];
                    let enemy = pawn_file[1 - ci][f as usize];
                    if own == 0 && enemy == 0 {
                        score += sign * 12;
                    } else if own == 0 {
                        score += sign * 5;
                    }
                    // rook on 7th (relative)
                    let seventh = if white { r == 6 } else { r == 1 };
                    if seventh { score += sign * 10; }
                }
            }
            x if x == KING => {
                // pawn shield + open king files, phase-scaled
                let dir: i32 = if white { 1 } else { -1 };
                let fr = r + dir;
                if (0..8).contains(&fr) {
                    for df in -1i32..=1 {
                        let nf = f + df;
                        if (0..8).contains(&nf) {
                            let q = b.sq[(fr * 8 + nf) as usize];
                            if q == if white { PAWN } else { -PAWN } {
                                score += sign * (9 * phase / 24);
                            }
                        }
                    }
                }
                let ci = color_idx(white);
                for df in -1i32..=1 {
                    let nf = f + df;
                    if (0..8).contains(&nf) && pawn_file[ci][nf as usize] == 0 {
                        score += sign * (-8 * phase / 24);
                    }
                }
            }
            _ => {}
        }
    }
    score
}

fn evaluate_stm(b: &Board) -> i32 {
    let w = evaluate_white(b);
    if b.white_to_move { w + 10 } else { -w + 10 }
}

// ---------- search ----------
const INF: i32 = 100_000;
const MATE: i32 = 90_000;
const MAX_PLY: usize = 128;

const FLAG_EXACT: u8 = 0;
const FLAG_LOWER: u8 = 1;
const FLAG_UPPER: u8 = 2;

#[derive(Clone, Copy)]
struct TTEntry {
    key: u64,
    mv: u32,
    score: i32,
    depth: i8,
    flag: u8,
}

struct Search {
    tt: Vec<TTEntry>,
    tt_mask: usize,
    killers: [[u32; 2]; MAX_PLY],
    history: [[[i32; 64]; 64]; 2],
    nodes: u64,
    deadline: Instant,
    stopped: bool,
    stack_hashes: [u64; MAX_PLY],
}

fn score_to_tt(score: i32, ply: i32) -> i32 {
    if score > MATE - 1000 { score + ply } else if score < -MATE + 1000 { score - ply } else { score }
}
fn score_from_tt(score: i32, ply: i32) -> i32 {
    if score > MATE - 1000 { score - ply } else if score < -MATE + 1000 { score + ply } else { score }
}

impl Search {
    fn new() -> Search {
        let size = 1usize << 20;
        Search {
            tt: vec![TTEntry { key: 0, mv: 0, score: 0, depth: -1, flag: 0 }; size],
            tt_mask: size - 1,
            killers: [[0; 2]; MAX_PLY],
            history: [[[0; 64]; 64]; 2],
            nodes: 0,
            deadline: Instant::now() + Duration::from_millis(50),
            stopped: false,
            stack_hashes: [0; MAX_PLY],
        }
    }

    fn check_time(&mut self) {
        if self.nodes & 2047 == 0 && Instant::now() >= self.deadline {
            self.stopped = true;
        }
    }

    fn tt_probe(&self, hash: u64) -> Option<TTEntry> {
        let e = self.tt[(hash as usize) & self.tt_mask];
        if e.key == hash && e.depth >= 0 { Some(e) } else { None }
    }
    fn tt_store(&mut self, hash: u64, mv: u32, score: i32, depth: i32, flag: u8, ply: i32) {
        let idx = (hash as usize) & self.tt_mask;
        let old = self.tt[idx];
        if old.key == hash || depth >= old.depth as i32 {
            self.tt[idx] = TTEntry {
                key: hash,
                mv,
                score: score_to_tt(score, ply),
                depth: depth as i8,
                flag,
            };
        }
    }

    fn order_scores(&self, b: &Board, moves: &[u32; 256], n: usize, tt_move: u32, ply: usize,
                    scores: &mut [i32; 256]) {
        let white = b.white_to_move;
        let ci = color_idx(white);
        for i in 0..n {
            let m = moves[i];
            let mut s: i32 = 0;
            let to = mv_to(m);
            let from = mv_from(m);
            let promo = mv_promo(m);
            let victim = if mv_flags(m) & FLAG_EP != 0 {
                PAWN
            } else {
                b.sq[to].abs()
            };
            let attacker = b.sq[from].abs();
            if m == tt_move && tt_move != 0 {
                s = 10_000_000;
            } else if promo != 0 {
                s = 9_000_000 + VAL_MG[promo as usize] * 10 - attacker as i32;
                if victim != 0 {
                    s += VAL_MG[victim as usize] * 10;
                }
            } else if victim != 0 {
                s = 1_000_000 + VAL_MG[victim as usize] * 10 - VAL_MG[attacker as usize] / 10;
            } else if ply < MAX_PLY && m == self.killers[ply][0] {
                s = 800_000;
            } else if ply < MAX_PLY && m == self.killers[ply][1] {
                s = 700_000;
            } else {
                s = self.history[ci][from][to].min(600_000);
            }
            scores[i] = s;
        }
    }

    fn negamax(&mut self, b: &mut Board, mut depth: i32, mut alpha: i32, beta: i32, ply: usize) -> i32 {
        if ply >= MAX_PLY - 1 {
            return evaluate_stm(b);
        }
        if ply > 0 {
            if b.halfmove >= 100 {
                return 0;
            }
            // repetition along search path (same side to move every 2 plies)
            if ply >= 2 {
                let mut j = ply as i32 - 2;
                while j >= 0 {
                    if self.stack_hashes[j as usize] == b.hash {
                        return 0;
                    }
                    j -= 2;
                }
            }
        }
        self.stack_hashes[ply] = b.hash;
        self.nodes += 1;
        self.check_time();
        if self.stopped {
            return 0;
        }
        let white = b.white_to_move;
        let in_check = b.in_check(white);
        if in_check {
            depth += 1; // check extension
        }
        if depth <= 0 {
            return self.qsearch(b, alpha, beta, ply);
        }
        // mate-distance pruning
        if ply > 0 {
            let mate_alpha = -MATE + ply as i32;
            if mate_alpha > alpha {
                alpha = mate_alpha;
                if alpha >= beta {
                    return alpha;
                }
            }
        }

        let alpha_orig = alpha;
        let mut tt_move: u32 = 0;
        if let Some(e) = self.tt_probe(b.hash) {
            tt_move = e.mv;
            if ply > 0 && (e.depth as i32) >= depth {
                let sc = score_from_tt(e.score, ply as i32);
                match e.flag {
                    FLAG_EXACT => return sc,
                    FLAG_LOWER => if sc >= beta { return sc; },
                    _ => if sc <= alpha { return sc; },
                }
            }
        }

        // null-move pruning
        if ply > 0 && depth >= 3 && !in_check && beta < MATE - 1000
            && b.has_nonpawn_material(white)
        {
            let stand = evaluate_stm(b);
            if stand >= beta {
                let r = 2 + depth / 4;
                let mut u = Undo { captured: 0, captured_sq: -1, prev_castling: 0, prev_ep: -1,
                                   prev_half: 0, prev_hash: 0, prev_mg: 0, prev_eg: 0 };
                b.make_null(&mut u);
                let sc = -self.negamax(b, depth - 1 - r, -beta, -beta + 1, ply + 1);
                b.unmake_null(&u);
                if self.stopped { return 0; }
                if sc >= beta {
                    return sc;
                }
            }
        }

        let mut moves = [0u32; 256];
        let n = gen_pseudo(b, false, &mut moves);
        let mut scores = [0i32; 256];
        self.order_scores(b, &moves, n, tt_move, ply, &mut scores);

        let mut legal_count = 0i32;
        let mut best_score = -INF;
        let mut best_move: u32 = 0;
        let mut u = Undo { captured: 0, captured_sq: -1, prev_castling: 0, prev_ep: -1,
                           prev_half: 0, prev_hash: 0, prev_mg: 0, prev_eg: 0 };
        let ci = color_idx(white);

        for i in 0..n {
            // selection sort step: pick highest-scored remaining move
            let mut best_i = i;
            for j in (i + 1)..n {
                if scores[j] > scores[best_i] {
                    best_i = j;
                }
            }
            moves.swap(i, best_i);
            scores.swap(i, best_i);
            let m = moves[i];
            let from = mv_from(m);
            let to = mv_to(m);
            let is_capture = mv_flags(m) & FLAG_EP != 0 || b.sq[to] != 0;
            let is_promo = mv_promo(m) != 0;
            let is_quiet = !is_capture && !is_promo;

            b.make(m, &mut u);
            if b.in_check(white) {
                b.unmake(m, &u);
                continue;
            }
            legal_count += 1;
            let gives_check = b.in_check(!white);

            let mut score: i32;
            if legal_count == 1 {
                score = -self.negamax(b, depth - 1, -beta, -alpha, ply + 1);
            } else {
                // LMR
                let mut use_lmr = depth >= 3 && legal_count > 3 && is_quiet
                    && !in_check && !gives_check;
                let mut child_depth = depth - 1;
                if use_lmr {
                    let mut red = 1;
                    if legal_count > 10 { red += 1; }
                    if depth > 5 { red += 1; }
                    if red > depth - 2 { red = (depth - 2).max(0); }
                    child_depth -= red;
                    score = -self.negamax(b, child_depth, -alpha - 1, -alpha, ply + 1);
                    if !self.stopped && score > alpha {
                        // re-search at full depth (PVS window)
                        score = -self.negamax(b, depth - 1, -beta, -alpha, ply + 1);
                    }
                    let _ = &mut use_lmr;
                } else {
                    // PVS zero-window first
                    score = -self.negamax(b, depth - 1, -alpha - 1, -alpha, ply + 1);
                    if !self.stopped && score > alpha && score < beta {
                        score = -self.negamax(b, depth - 1, -beta, -alpha, ply + 1);
                    }
                }
            }
            if self.stopped {
                b.unmake(m, &u);
                return 0;
            }
            if score > best_score {
                best_score = score;
                best_move = m;
            }
            if score > alpha {
                alpha = score;
                if alpha >= beta {
                    if is_quiet && ply < MAX_PLY {
                        if self.killers[ply][0] != m {
                            self.killers[ply][1] = self.killers[ply][0];
                            self.killers[ply][0] = m;
                        }
                        let bonus = (depth * depth).min(1000);
                        let h = &mut self.history[ci][from][to];
                        *h += bonus - *h * bonus / 1024;
                    }
                    b.unmake(m, &u);
                    self.tt_store(b.hash, m, score, depth, FLAG_LOWER, ply as i32);
                    return score;
                }
            }
            b.unmake(m, &u);
        }

        if legal_count == 0 {
            if in_check {
                return -MATE + ply as i32;
            }
            return 0;
        }
        if !self.stopped && best_move != 0 {
            let flag = if best_score <= alpha_orig {
                FLAG_UPPER
            } else if best_score >= beta {
                FLAG_LOWER
            } else {
                FLAG_EXACT
            };
            self.tt_store(b.hash, best_move, best_score, depth, flag, ply as i32);
        }
        best_score
    }

    fn qsearch(&mut self, b: &mut Board, mut alpha: i32, beta: i32, ply: usize) -> i32 {
        if ply >= MAX_PLY - 1 {
            return evaluate_stm(b);
        }
        self.nodes += 1;
        self.check_time();
        if self.stopped {
            return 0;
        }
        if b.halfmove >= 100 && ply > 0 {
            return 0;
        }
        let white = b.white_to_move;
        let in_check = b.in_check(white);
        let stand_pat = if in_check { -INF } else { evaluate_stm(b) };
        let mut best = stand_pat;
        if !in_check {
            if stand_pat >= beta {
                return stand_pat;
            }
            if stand_pat > alpha {
                alpha = stand_pat;
            }
        }
        let mut moves = [0u32; 256];
        let n = gen_pseudo(b, !in_check, &mut moves);
        let mut scores = [0i32; 256];
        self.order_scores(b, &moves, n, 0, ply, &mut scores);

        let mut legal = 0i32;
        let mut u = Undo { captured: 0, captured_sq: -1, prev_castling: 0, prev_ep: -1,
                           prev_half: 0, prev_hash: 0, prev_mg: 0, prev_eg: 0 };
        for i in 0..n {
            let mut best_i = i;
            for j in (i + 1)..n {
                if scores[j] > scores[best_i] {
                    best_i = j;
                }
            }
            moves.swap(i, best_i);
            scores.swap(i, best_i);
            let m = moves[i];
            let to = mv_to(m);
            if !in_check {
                // delta pruning
                let victim_t = if mv_flags(m) & FLAG_EP != 0 {
                    PAWN as usize
                } else {
                    b.sq[to].abs() as usize
                };
                if mv_promo(m) == 0 && victim_t != 0
                    && stand_pat + VAL_MG[victim_t] + 160 < alpha
                {
                    continue;
                }
            }
            b.make(m, &mut u);
            if b.in_check(white) {
                b.unmake(m, &u);
                continue;
            }
            legal += 1;
            let score = -self.qsearch(b, -beta, -alpha, ply + 1);
            b.unmake(m, &u);
            if self.stopped {
                return 0;
            }
            if score > best {
                best = score;
            }
            if score > alpha {
                alpha = score;
            }
            if alpha >= beta {
                return alpha;
            }
        }
        if in_check && legal == 0 {
            return -MATE + ply as i32;
        }
        if best == -INF { alpha } else { best }
    }

    fn root_search(&mut self, b: &mut Board, legal: &[u32], soft_ms: u64, hard_ms: u64) -> u32 {
        // TEMP perft/bench hook handled in choose(); here normal search.
        let start = Instant::now();
        let hard_deadline = start + Duration::from_millis(hard_ms);
        self.deadline = hard_deadline;
        self.stopped = false;
        self.nodes = 0;
        self.killers = [[0; 2]; MAX_PLY];
        self.stack_hashes = [0; MAX_PLY];
        self.stack_hashes[0] = b.hash;

        if legal.len() == 1 {
            return legal[0];
        }
        // initial ordering by simple heuristic
        let mut ordered: Vec<u32> = legal.to_vec();
        {
            let mut buf = [0u32; 256];
            let mut sc = [0i32; 256];
            let n = ordered.len().min(256);
            for (i, &m) in ordered.iter().enumerate() { buf[i] = m; }
            let white = b.white_to_move;
            let mut u = Undo { captured: 0, captured_sq: -1, prev_castling: 0, prev_ep: -1,
                               prev_half: 0, prev_hash: 0, prev_mg: 0, prev_eg: 0 };
            let _ = white;
            let _ = &mut u;
            self.order_scores(b, bytemuck_moves(&buf), n, 0, 0, &mut sc);
            // simple bubble sort by score desc (legal counts are small)
            for i in 0..n {
                let mut bi = i;
                for j in (i + 1)..n {
                    if sc[j] > sc[bi] { bi = j; }
                }
                ordered.swap(i, bi);
                buf.swap(i, bi);
                sc.swap(i, bi);
            }
            let _ = buf;
        }

        let mut best_move = ordered[0];
        let mut last_dur = Duration::from_millis(1);
        let mut depth = 1i32;
        loop {
            if depth > 1 {
                let elapsed = start.elapsed();
                if elapsed >= Duration::from_millis(soft_ms) {
                    break;
                }
                // don't start an iteration we predict will blow the hard cap by a lot
                let predicted = elapsed + last_dur * 3;
                if depth >= 5 && predicted > Duration::from_millis(hard_ms) {
                    break;
                }
                if Instant::now() >= hard_deadline {
                    break;
                }
            }
            let iter_start = Instant::now();
            self.stopped = false;
            let mut alpha = -INF;
            let mut iter_best = ordered[0];
            let mut iter_scores: Vec<(u32, i32)> = Vec::with_capacity(ordered.len());
            let mut aborted = false;
            let mut u = Undo { captured: 0, captured_sq: -1, prev_castling: 0, prev_ep: -1,
                               prev_half: 0, prev_hash: 0, prev_mg: 0, prev_eg: 0 };
            let mover_white = b.white_to_move;
            let mut first = true;
            for &m in ordered.iter() {
                b.make(m, &mut u);
                if b.in_check(mover_white) {
                    b.unmake(m, &u);
                    continue;
                }
                let score = if first {
                    -self.negamax(b, depth - 1, -INF, INF, 1)
                } else {
                    let s = -self.negamax(b, depth - 1, -alpha - 1, -alpha, 1);
                    if self.stopped {
                        s
                    } else if s > alpha {
                        -self.negamax(b, depth - 1, -INF, -alpha, 1)
                    } else {
                        s
                    }
                };
                b.unmake(m, &u);
                if self.stopped {
                    aborted = true;
                    break;
                }
                first = false;
                iter_scores.push((m, score));
                if score > alpha {
                    alpha = score;
                    iter_best = m;
                }
            }
            last_dur = iter_start.elapsed();
            if aborted || iter_scores.is_empty() {
                break;
            }
            best_move = iter_best;
            // order next iteration by score desc, best first
            iter_scores.sort_by(|a, b2| b2.1.cmp(&a.1));
            ordered = iter_scores.iter().map(|(m, _)| *m).collect();
            if alpha.abs() > MATE - 1000 {
                // found forced mate; one more confirmation depth is plenty
                if depth >= 4 {
                    break;
                }
            }
            depth += 1;
            if depth > 64 {
                break;
            }
        }
        best_move
    }
}

fn bytemuck_moves(buf: &[u32; 256]) -> &[u32; 256] { buf }

// ---------- choose ----------
fn sq_name(sq: usize) -> String {
    let f = (b'a' + (sq % 8) as u8) as char;
    let r = (b'1' + (sq / 8) as u8) as char;
    format!("{}{}", f, r)
}
fn promo_char(p: u8) -> char {
    match p {
        x if x == QUEEN as u8 => 'q',
        x if x == ROOK as u8 => 'r',
        x if x == BISHOP as u8 => 'b',
        x if x == KNIGHT as u8 => 'n',
        _ => 'q',
    }
}
fn move_json(m: u32) -> String {
    let from = sq_name(mv_from(m));
    let to = sq_name(mv_to(m));
    let promo = mv_promo(m);
    if promo != 0 {
        format!("{{\"type\":\"move\",\"from\":\"{}\",\"to\":\"{}\",\"promotion\":\"{}\"}}",
                from, to, promo_char(promo))
    } else {
        format!("{{\"type\":\"move\",\"from\":\"{}\",\"to\":\"{}\"}}", from, to)
    }
}
fn san_json(san: &str) -> String {
    let mut esc = String::new();
    for ch in san.chars() {
        match ch {
            '"' => esc.push_str("\\\""),
            '\\' => esc.push_str("\\\\"),
            _ => esc.push(ch),
        }
    }
    format!("{{\"type\":\"move\",\"san\":\"{}\"}}", esc)
}

fn root_budget(b: &Board, legal_count: usize, ply: i32) -> (u64, u64) {
    if legal_count <= 1 {
        return (0, 1);
    }
    let pieces: u32 = b.count.iter().flat_map(|c| c.iter()).sum::<u8>() as u32 - 2; // minus kings
    let mut soft: u64 = 55;
    if pieces <= 12 { soft += 25; }
    if pieces <= 6 { soft += 35; }
    if b.in_check(b.white_to_move) { soft += 15; }
    if ply < 2 && pieces > 24 { soft = 35; }
    if legal_count <= 3 { soft = soft.min(25); }
    let hard = (soft * 3).min(450).max(soft + 20);
    (soft, hard)
}

// ---------- minimal JSON extraction ----------
fn extract_string(json: &str, key: &str) -> Option<String> {
    let pat = format!("\"{}\"", key);
    let start = json.find(&pat)?;
    let rest = &json[start + pat.len()..];
    let colon = rest.find(':')?;
    let rest = rest[colon + 1..].trim_start();
    if !rest.starts_with('"') {
        return None;
    }
    parse_json_string(&rest[1..])
}
fn parse_json_string(s: &str) -> Option<String> {
    let mut out = String::new();
    let mut chars = s.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => return Some(out),
            '\\' => {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('t') => out.push('\t'),
                    Some('r') => out.push('\r'),
                    Some(other) => out.push(other),
                    None => return None,
                }
            }
            _ => out.push(ch),
        }
    }
    None
}
fn extract_string_array(json: &str, key: &str) -> Vec<String> {
    let pat = format!("\"{}\"", key);
    let mut out = Vec::new();
    if let Some(start) = json.find(&pat) {
        let rest = &json[start + pat.len()..];
        if let Some(colon) = rest.find(':') {
            let rest = rest[colon + 1..].trim_start();
            if let Some(stripped) = rest.strip_prefix('[') {
                let mut s = stripped;
                loop {
                    let t = s.trim_start_matches(|c: char| c == ',' || c.is_whitespace());
                    if let Some(r) = t.strip_prefix('"') {
                        match parse_json_string(r) {
                            Some(v) => {
                                out.push(v);
                                // advance past closing quote of this string
                                // find position after the parsed string in `t`
                                let mut idx = 1usize; // opening quote consumed via strip? recompute below
                                let bytes = t.as_bytes();
                                idx = 1;
                                while idx < bytes.len() {
                                    if bytes[idx] == b'\\' {
                                        idx += 2;
                                        continue;
                                    }
                                    if bytes[idx] == b'"' {
                                        break;
                                    }
                                    idx += 1;
                                }
                                s = &t[(idx + 1).min(t.len())..];
                                continue;
                            }
                            None => break,
                        }
                    } else {
                        break;
                    }
                }
            }
        }
    }
    out
}
fn extract_int(json: &str, key: &str) -> Option<i32> {
    let pat = format!("\"{}\"", key);
    let start = json.find(&pat)?;
    let rest = &json[start + pat.len()..];
    let colon = rest.find(':')?;
    let rest = rest[colon + 1..].trim_start();
    let mut end = 0usize;
    for (i, ch) in rest.char_indices() {
        if ch == '-' && i == 0 { continue; }
        if ch.is_ascii_digit() { end = i + ch.len_utf8(); } else { break; }
    }
    if end == 0 { return None; }
    rest[..end].parse().ok()
}
fn extract_error_nonnull(json: &str) -> bool {
    if let Some(start) = json.find("\"error\"") {
        let rest = &json[start + 7..];
        if let Some(colon) = rest.find(':') {
            let v = rest[colon + 1..].trim_start();
            return !v.starts_with("null");
        }
    }
    false
}

// ---------- perft (temporary debug aid; removed/extras stripped in final build config) ----------
// Kept behind env var EMBER_PERFT_FEN so the protocol path is unaffected.
fn perft(b: &mut Board, depth: i32) -> u64 {
    if depth == 0 {
        return 1;
    }
    let mut buf = [0u32; 256];
    let n = gen_pseudo(b, false, &mut buf);
    let mover_white = b.white_to_move;
    let mut u = Undo { captured: 0, captured_sq: -1, prev_castling: 0, prev_ep: -1,
                       prev_half: 0, prev_hash: 0, prev_mg: 0, prev_eg: 0 };
    let mut nodes: u64 = 0;
    for &m in buf.iter().take(n) {
        b.make(m, &mut u);
        if !b.in_check(mover_white) {
            nodes += perft(b, depth - 1);
        }
        b.unmake(m, &u);
    }
    nodes
}

fn main() {
    // TEMP debug: EMBER_PERFT_FEN="fen" EMBER_PERFT_DEPTH=3 ./engine
    if let Ok(fen) = std::env::var("EMBER_PERFT_FEN") {
        let depth: i32 = std::env::var("EMBER_PERFT_DEPTH").ok().and_then(|s| s.parse().ok()).unwrap_or(3);
        if let Some(mut b) = Board::parse_fen(&fen) {
            let t = Instant::now();
            let n = perft(&mut b, depth);
            eprintln!("perft({}) = {} in {:?}", depth, n, t.elapsed());
            println!("{}", n);
        }
        return;
    }

    let stdin = std::io::stdin();
    let mut reader = stdin.lock();
    let stdout = std::io::stdout();
    let mut writer = std::io::BufWriter::new(stdout.lock());
    let mut search = Search::new();
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let req = line.trim();
        if req.is_empty() {
            continue;
        }
        let typ = extract_string(req, "type").unwrap_or_default();
        if typ != "choose" {
            continue;
        }
        let legal_sans = extract_string_array(req, "legal_moves");
        let fen = extract_string(req, "fen").unwrap_or_default();
        let ply: i32 = extract_int(req, "ply").unwrap_or(0);

        let reply: String = if extract_error_nonnull(req) {
            // retry after a rejected move: guaranteed-legal fallback
            match legal_sans.first() {
                Some(s) => san_json(s),
                None => continue,
            }
        } else if legal_sans.is_empty() {
            continue;
        } else if legal_sans.len() == 1 {
            san_json(&legal_sans[0])
        } else {
            match Board::parse_fen(&fen) {
                Some(mut b) => {
                    // Authoritative colour from the request's turn field.
                    let req_turn = extract_string(req, "turn").unwrap_or_default();
                    if (req_turn == "black" && b.white_to_move)
                        || (req_turn == "white" && !b.white_to_move)
                    {
                        b.white_to_move = !b.white_to_move;
                        b.hash ^= ZOB.side;
                    }
                    let legal = gen_legal(&mut b, false);
                    if legal.is_empty() {
                        san_json(&legal_sans[0])
                    } else if legal.len() == 1 {
                        move_json(legal[0])
                    } else {
                        // TEMP bench env overrides
                        let (mut soft, mut hard) = root_budget(&b, legal.len(), ply);
                        if let Ok(v) = std::env::var("EMBER_MS") {
                            if let Ok(ms) = v.parse::<u64>() {
                                soft = ms;
                                hard = (ms * 3).min(2000).max(ms + 20);
                            }
                        }
                        let bm = search.root_search(&mut b, &legal, soft, hard);
                        if legal.contains(&bm) {
                            move_json(bm)
                        } else {
                            move_json(legal[0])
                        }
                    }
                }
                None => san_json(&legal_sans[0]),
            }
        };
        let _ = writeln!(writer, "{}", reply);
        let _ = writer.flush();
    }
}
