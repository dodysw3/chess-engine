//! A1 is bit zero. Piece kinds, unlike colors, are also stored in a mailbox.
use crate::eval::{Score, PST};
use std::sync::OnceLock;

pub const P: usize = 1;
pub const N: usize = 2;
pub const B: usize = 3;
pub const R: usize = 4;
pub const Q: usize = 5;
pub const K: usize = 6;
pub const LETTERS: &[u8] = b" PNBRQK";
pub const FILE: u64 = 0x0101010101010101;
pub const LIGHT: u64 = 0x55aa55aa55aa55aa;
pub const VALUE: [i32; 7] = [0, 100, 325, 340, 510, 960, 20000];
const PHASE: [i32; 7] = [0, 0, 1, 1, 2, 4, 0];

#[inline(always)]
pub const fn bit(s: usize) -> u64 {
    1u64 << s
}
#[inline(always)]
pub fn first(b: u64) -> usize {
    b.trailing_zeros() as usize
}
#[inline(always)]
pub fn pop(b: &mut u64) -> usize {
    let s = first(*b);
    *b &= *b - 1;
    s
}
#[inline]
pub fn forward(c: usize, b: u64) -> u64 {
    if c == 0 {
        b << 8
    } else {
        b >> 8
    }
}
#[inline]
pub const fn adjacent(b: u64) -> u64 {
    ((b & !FILE) >> 1) | ((b & !(FILE << 7)) << 1)
}
#[inline]
pub fn pawn_attacks(c: usize, b: u64) -> u64 {
    forward(c, adjacent(b))
}

const fn jumps(kind: usize) -> [u64; 64] {
    let mut out = [0; 64];
    let mut s = 0;
    while s < 64 {
        let mut t = 0;
        while t < 64 {
            let dx = (s as i32 % 8 - t as i32 % 8).abs();
            let dy = t as i32 / 8 - s as i32 / 8;
            if match kind {
                N => dx * dx + dy * dy == 5,
                K => dx <= 1 && dy.abs() <= 1 && s != t,
                _ => dx == 1 && dy == 1 - kind as i32 * 2,
            } {
                out[s] |= bit(t);
            }
            t += 1;
        }
        s += 1;
    }
    out
}
pub static KNIGHT: [u64; 64] = jumps(N);
pub static KING: [u64; 64] = jumps(K);
pub static PAWN: [[u64; 64]; 2] = [jumps(0), jumps(1)];

// Tables contain attacks for every subset of interior ray squares. Edge
// occupancy never changes the result, so it costs no bits in the index.
struct Sliders {
    entries: [(u64, usize); 128],
    attacks: Vec<u64>,
}
static SLIDERS: OnceLock<Sliders> = OnceLock::new();
fn sliders() -> Sliders {
    let mut table = Sliders {
        entries: [(0, 0); 128],
        attacks: Vec::with_capacity(107648),
    };
    for i in 0..128 {
        let dirs = if i < 64 {
            [(1, 1), (1, -1), (-1, 1), (-1, -1)]
        } else {
            [(0, 1), (0, -1), (1, 0), (-1, 0)]
        };
        let trace = |occ: u64, interior: bool| {
            let mut a = 0;
            for (dx, dy) in dirs {
                let (mut f, mut r) = ((i % 8) as i32 + dx, ((i / 8) % 8) as i32 + dy);
                while (0..8).contains(&f) && (0..8).contains(&r) {
                    let b = bit((r * 8 + f) as usize);
                    f += dx;
                    r += dy;
                    if !interior || ((0..8).contains(&f) && (0..8).contains(&r)) {
                        a |= b;
                    }
                    if b & occ != 0 {
                        break;
                    }
                }
            }
            a
        };
        let mask = trace(0, true);
        table.entries[i] = (mask, table.attacks.len());
        let mut subset = 0;
        loop {
            table.attacks.push(trace(subset, false));
            subset = subset.wrapping_sub(mask) & mask;
            if subset == 0 {
                break;
            }
        }
    }
    table
}
pub fn init() {
    SLIDERS.get_or_init(sliders);
}
#[inline(always)]
fn slider(i: usize, occ: u64) -> u64 {
    let t = SLIDERS.get_or_init(sliders);
    let (mask, start) = t.entries[i];
    #[cfg(all(target_arch = "x86_64", target_feature = "bmi2"))]
    let idx = unsafe { core::arch::x86_64::_pext_u64(occ, mask) } as usize;
    #[cfg(not(all(target_arch = "x86_64", target_feature = "bmi2")))]
    let idx = {
        let (mut m, mut k, mut v) = (mask, 1, 0);
        while m != 0 {
            if occ & (m & m.wrapping_neg()) != 0 {
                v |= k;
            }
            m &= m - 1;
            k <<= 1;
        }
        v
    };
    t.attacks[start + idx]
}
#[inline(always)]
pub fn bishop(s: usize, occ: u64) -> u64 {
    slider(s, occ)
}
#[inline(always)]
pub fn rook(s: usize, occ: u64) -> u64 {
    slider(s + 64, occ)
}
#[inline(always)]
pub fn attacks(p: usize, s: usize, occ: u64) -> u64 {
    match p {
        N => KNIGHT[s],
        B => bishop(s, occ),
        R => rook(s, occ),
        Q => rook(s, occ) | bishop(s, occ),
        _ => KING[s],
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Move(pub u16);
pub const NONE: Move = Move(0);
impl Move {
    pub fn new(f: usize, t: usize, pr: usize) -> Self {
        Self((f | t << 6 | pr << 12) as u16)
    }
    pub fn from(self) -> usize {
        self.0 as usize & 63
    }
    pub fn to(self) -> usize {
        (self.0 as usize >> 6) & 63
    }
    pub fn promo(self) -> usize {
        self.0 as usize >> 12
    }
    pub fn index(self) -> usize {
        self.0 as usize & 4095
    }
}
pub struct Moves {
    pub list: [Move; 256],
    pub len: usize,
}
impl Moves {
    pub fn new() -> Self {
        Self {
            list: [NONE; 256],
            len: 0,
        }
    }
    fn add(&mut self, m: Move) {
        self.list[self.len] = m;
        self.len += 1;
    }
    fn pawn(&mut self, s: usize, t: usize) {
        if (8..56).contains(&t) {
            self.add(Move::new(s, t, 0));
        } else {
            for p in [Q, N, R, B] {
                self.add(Move::new(s, t, p));
            }
        }
    }
    pub fn slice(&self) -> &[Move] {
        &self.list[..self.len]
    }
}

const fn random(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e3779b97f4a7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d049bb133111eb);
    x ^ (x >> 31)
}
const SIDE: u64 = random(9999);
static KEYS: [u64; 1024] = {
    let mut a = [0; 1024];
    let mut i = 0;
    while i < 1024 {
        a[i] = random(i as u64);
        i += 1;
    }
    a
};
const fn rights(s: usize) -> usize {
    match s {
        0 => 2,
        4 => 3,
        7 => 1,
        56 => 8,
        60 => 12,
        63 => 4,
        _ => 0,
    }
}

#[derive(Clone, Copy, Default)]
pub struct Board {
    pub by: [u64; 2],
    pub pieces: [u64; 7],
    pub side: usize,
    pub castle: usize,
    pub ep: usize,
    pub key: u64,
    pub pawns: u64,
    pub psqt: Score,
    pub phase: i32,
    pub fifty: usize,
    squares: [[u8; 8]; 8],
}
impl Board {
    pub fn parse(fen: &str) -> Self {
        let mut fields = fen.split(' ');
        let mut b = Self::default();
        let mut i = 0;
        for ch in fields.next().unwrap().bytes() {
            if ch == b'/' {
                continue;
            }
            if ch.is_ascii_digit() {
                i += (ch - b'0') as usize;
                continue;
            }
            let p = LETTERS
                .iter()
                .position(|&x| x == ch.to_ascii_uppercase())
                .unwrap();
            b.toggle(ch.is_ascii_lowercase() as usize, p, i ^ 56, true);
            i += 1;
        }
        assert_eq!(i, 64);
        b.side = fields.next().unwrap().starts_with('b') as usize;
        if b.side == 1 {
            b.key ^= SIDE;
        }
        let cs = fields.next().unwrap_or("-");
        for (i, ch) in "KQkq".chars().enumerate() {
            if cs.contains(ch) {
                b.castle |= 1 << i;
            }
        }
        b.key ^= KEYS[b.castle];
        let ep = fields.next().unwrap_or("-").as_bytes();
        if ep.len() == 2 {
            b.set_ep((ep[0] - b'a') as usize + 8 * (ep[1] - b'1') as usize);
        }
        b.fifty = fields.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        b
    }
    #[inline(always)]
    pub fn occ(&self) -> u64 {
        self.by[0] | self.by[1]
    }
    #[inline(always)]
    pub fn at(&self, s: usize) -> usize {
        self.squares[s / 8][s % 8] as usize
    }
    #[inline(always)]
    pub fn of(&self, c: usize, p: usize) -> u64 {
        self.by[c] & self.pieces[p]
    }
    #[inline(always)]
    pub fn king(&self, c: usize) -> usize {
        first(self.of(c, K))
    }
    #[inline(always)]
    pub fn victim(&self, m: Move) -> usize {
        if m.to() == self.ep && self.ep != 0 && self.at(m.from()) == P {
            P
        } else {
            self.at(m.to())
        }
    }
    #[inline(always)]
    fn toggle(&mut self, c: usize, p: usize, s: usize, put: bool) {
        self.by[c] ^= bit(s);
        self.pieces[p] ^= bit(s);
        self.squares[s / 8][s % 8] = if put { p as u8 } else { 0 };
        let z = KEYS[c * 512 + p * 64 + s];
        self.key ^= z;
        if p == P {
            self.pawns ^= z;
        }
        self.phase += if put { PHASE[p] } else { -PHASE[p] };
        let sc = PST[p][s ^ (c * 56)];
        if put == (c == 0) {
            self.psqt += sc;
        } else {
            self.psqt -= sc;
        }
    }
    fn set_ep(&mut self, t: usize) {
        if PAWN[self.side ^ 1][t] & self.of(self.side, P) != 0
            && self.of(self.side ^ 1, P) & bit(t ^ 8) != 0
        {
            self.ep = t;
            self.key ^= KEYS[16 + t % 8];
        }
    }
    #[inline(always)]
    pub fn attacked(&self, s: usize, c: usize) -> bool {
        let them = self.by[c];
        let occ = self.occ();
        them & ((PAWN[c ^ 1][s] & self.pieces[P])
            | (KNIGHT[s] & self.pieces[N])
            | (KING[s] & self.pieces[K]))
            != 0
            || bishop(s, occ) & them & (self.pieces[B] | self.pieces[Q]) != 0
            || rook(s, occ) & them & (self.pieces[R] | self.pieces[Q]) != 0
    }
    #[inline(always)]
    pub fn check(&self) -> bool {
        self.attacked(self.king(self.side), self.side ^ 1)
    }
    #[inline]
    pub fn null(&self) -> Self {
        let mut b = *self;
        b.side ^= 1;
        b.key ^= SIDE;
        if b.ep != 0 {
            b.key ^= KEYS[16 + b.ep % 8];
            b.ep = 0;
        }
        b.fifty = 0;
        b
    }
    #[inline]
    pub fn play(&self, m: Move) -> Option<Self> {
        let (f, t, c) = (m.from(), m.to(), self.side);
        let p = self.at(f);
        let victim = self.at(t);
        let mut b = self.null();
        b.fifty = if p == P || victim != 0 {
            0
        } else {
            self.fifty + 1
        };
        if victim != 0 {
            b.toggle(c ^ 1, victim, t, false);
        } else if p == P && t == self.ep && t != 0 {
            b.toggle(c ^ 1, P, t ^ 8, false);
        }
        b.toggle(c, p, f, false);
        b.toggle(c, if m.promo() != 0 { m.promo() } else { p }, t, true);
        if p == K && f.abs_diff(t) == 2 {
            b.toggle(c, R, if f < t { f + 3 } else { f - 4 }, false);
            b.toggle(c, R, (f + t) / 2, true);
        }
        if b.attacked(b.king(c), c ^ 1) {
            return None;
        }
        if p == P && f.abs_diff(t) == 16 {
            b.set_ep((f + t) / 2);
        }
        if self.castle != 0 {
            b.castle &= !(rights(f) | rights(t));
            b.key ^= KEYS[self.castle] ^ KEYS[b.castle];
        }
        Some(b)
    }
    // Generate pseudo-legal moves. `play` checks the king, including discovered
    // checks through the pawn removed during an en passant capture.
    pub fn generate(&self, tactical: bool, out: &mut Moves) {
        let c = self.side;
        let them = self.by[c ^ 1];
        let occ = self.occ();
        let mut pawns = self.of(c, P);
        let targets = them | if self.ep != 0 { bit(self.ep) } else { 0 };
        while pawns != 0 {
            let s = pop(&mut pawns);
            let t = s + 8 - c * 16;
            if occ & bit(t) == 0 && (!tactical || !(8..56).contains(&t)) {
                out.pawn(s, t);
                if s / 8 == 1 + 5 * c && occ & bit(t + 8 - c * 16) == 0 {
                    out.add(Move::new(s, t + 8 - c * 16, 0));
                }
            }
            let mut a = PAWN[c][s] & targets;
            while a != 0 {
                out.pawn(s, pop(&mut a));
            }
        }
        let targets = if tactical { them } else { !self.by[c] };
        for p in N..=K {
            let mut bb = self.of(c, p);
            while bb != 0 {
                let s = pop(&mut bb);
                let mut a = attacks(p, s, occ) & targets;
                while a != 0 {
                    out.add(Move::new(s, pop(&mut a), 0));
                }
            }
        }
        let f = 4 + c * 56;
        let cs = self.castle >> (2 * c);
        if !tactical && cs & 3 != 0 && self.of(c, K) & bit(f) != 0 && !self.attacked(f, c ^ 1) {
            if cs & 1 != 0
                && self.of(c, R) & bit(f + 3) != 0
                && occ & (3 << (f + 1)) == 0
                && !self.attacked(f + 1, c ^ 1)
            {
                out.add(Move::new(f, f + 2, 0));
            }
            if cs & 2 != 0
                && self.of(c, R) & bit(f - 4) != 0
                && occ & (7 << (f - 3)) == 0
                && !self.attacked(f - 1, c ^ 1)
            {
                out.add(Move::new(f, f - 2, 0));
            }
        }
    }
    pub fn legal(&self) -> Vec<Move> {
        let mut ms = Moves::new();
        self.generate(false, &mut ms);
        ms.slice()
            .iter()
            .copied()
            .filter(|&m| self.play(m).is_some())
            .collect()
    }
    pub fn dead(&self) -> bool {
        if self.pieces[P] | self.pieces[Q] | self.pieces[R] != 0 {
            return false;
        }
        let b = self.pieces[B];
        let n = self.pieces[N];
        (b | n).count_ones() <= 1 || (n == 0 && (b & LIGHT == 0 || b & !LIGHT == 0))
    }
    // Threshold static exchange test. Alternate least valuable attackers,
    // revealing new sliding attacks as each piece leaves its original square.
    pub fn see(&self, m: Move, threshold: i32) -> bool {
        let t = m.to();
        let p = self.at(m.from());
        if m.promo() != 0 || (p == P && t == self.ep) || (p == K && m.from().abs_diff(t) == 2) {
            return true;
        }
        let gain = VALUE[self.at(t)] - threshold;
        if gain < 0 {
            return false;
        }
        let mut balance = VALUE[p] - gain;
        if balance <= 0 {
            return true;
        }
        let mut occ = self.occ() & !bit(m.from()) & !bit(t);
        let diag = self.pieces[B] | self.pieces[Q];
        let straight = self.pieces[R] | self.pieces[Q];
        let mut a = (PAWN[0][t] & self.of(1, P))
            | (PAWN[1][t] & self.of(0, P))
            | (KNIGHT[t] & self.pieces[N])
            | (KING[t] & self.pieces[K])
            | (bishop(t, occ) & diag)
            | (rook(t, occ) & straight);
        let mut c = self.side ^ 1;
        loop {
            let ours = a & occ & self.by[c];
            if ours == 0 {
                break;
            }
            let mut piece = P;
            while self.pieces[piece] & ours == 0 {
                piece += 1;
            }
            if piece == K && a & occ & self.by[c ^ 1] != 0 {
                break;
            }
            c ^= 1;
            balance = VALUE[piece] - balance;
            // Equality meets the threshold, so only our side can stop on it.
            if balance < (c != self.side) as i32 {
                break;
            }
            occ ^= bit(first(ours & self.pieces[piece]));
            if piece == P || piece == B || piece == Q {
                a |= bishop(t, occ) & diag;
            }
            if piece == R || piece == Q {
                a |= rook(t, occ) & straight;
            }
        }
        c != self.side
    }
}
