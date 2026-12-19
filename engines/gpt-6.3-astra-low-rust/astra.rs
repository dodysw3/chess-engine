use std::{
    ffi::{c_char, CStr},
    time::Instant,
};
// a1 is bit zero. Piece indices are pawn, knight, bishop, rook, queen, king.
const FILE: u64 = 0x0101010101010101;
const V: [i32; 7] = [100, 325, 344, 510, 985, 20000, 0];
fn bit(s: usize) -> u64 {
    1 << s
}
fn pop(b: &mut u64) -> usize {
    let i = b.trailing_zeros();
    *b &= *b - 1;
    i as usize
}
fn pawns(b: u64, c: usize) -> u64 {
    if c == 0 {
        (b & !FILE) << 7 | (b & !(FILE << 7)) << 9
    } else {
        (b & !FILE) >> 9 | (b & !(FILE << 7)) >> 7
    }
}
struct Tables {
    ray: [[u64; 65]; 8],
    kn: [u64; 64],
    king: [u64; 64],
}
impl Tables {
    fn new() -> Self {
        let mut a = Self {
            ray: [[0; 65]; 8],
            kn: [0; 64],
            king: [0; 64],
        };
        for s in 0..64 {
            for (d, (x, y)) in [
                (1, 0),
                (0, 1),
                (-1, 0),
                (0, -1),
                (1, 1),
                (-1, 1),
                (-1, -1),
                (1, -1),
                (1, 2),
                (2, 1),
                (-1, 2),
                (-2, 1),
                (1, -2),
                (2, -1),
                (-1, -2),
                (-2, -1),
            ]
            .into_iter()
            .enumerate()
            {
                for n in 1..8 {
                    let f = s as i32 % 8 + x * n;
                    let r = s as i32 / 8 + y * n;
                    if !(0..8).contains(&f) || !(0..8).contains(&r) {
                        break;
                    }
                    let b = bit((r * 8 + f) as usize);
                    if d >= 8 {
                        a.kn[s] |= b;
                        break;
                    }
                    if n == 1 {
                        a.king[s] |= b
                    }
                    a.ray[d][s] |= b;
                }
            }
        }
        a
    }
    #[inline(always)]
    fn ray(&self, d: usize, s: usize, o: u64) -> u64 {
        let r = self.ray[d][s];
        let b = r & o;
        let end = if d % 4 < 2 {
            b.trailing_zeros()
        } else if b == 0 {
            64
        } else {
            63 - b.leading_zeros()
        };
        r ^ self.ray[d][end as usize]
    }
    fn attacks(&self, p: usize, s: usize, o: u64) -> u64 {
        let straight =
            || self.ray(0, s, o) | self.ray(1, s, o) | self.ray(2, s, o) | self.ray(3, s, o);
        let diag = || self.ray(4, s, o) | self.ray(5, s, o) | self.ray(6, s, o) | self.ray(7, s, o);
        match p {
            1 => self.kn[s],
            2 => diag(),
            3 => straight(),
            4 => straight() | diag(),
            _ => self.king[s],
        }
    }
}
#[derive(Clone, Copy, Default)]
struct Board {
    side: [u64; 2],
    pieces: [u64; 6],
    c: usize,
    rights: u64,
    ep: u64,
}
#[derive(Clone, Copy, Default)]
struct Move {
    f: usize,
    t: usize,
    p: usize,
    promo: usize,
    victim: usize,
}
impl Move {
    fn code(self) -> usize {
        self.f + self.t * 64 + self.promo * 4096
    }
    fn quiet(self) -> bool {
        self.victim == 6 && self.promo == 0
    }
}
impl Board {
    fn parse(fen: &str, c: usize) -> Self {
        let mut b = Self {
            c,
            ..Self::default()
        };
        let mut parts = fen.split_whitespace();
        let mut i = 0;
        for x in parts.next().unwrap().bytes() {
            if x == b'/' {
                continue;
            }
            if x.is_ascii_digit() {
                i += (x - b'0') as usize;
                continue;
            }
            let s = bit(i ^ 56);
            i += 1;
            b.side[x.is_ascii_lowercase() as usize] |= s;
            b.pieces[b"pnbrqk"
                .iter()
                .position(|&v| v == x.to_ascii_lowercase())
                .unwrap()] |= s;
        }
        for x in parts.next().unwrap().bytes() {
            b.rights |= match x {
                b'K' => 128,
                b'Q' => 1,
                b'k' => bit(63),
                b'q' => bit(56),
                _ => 0,
            }
        }
        let ep = parts.next().unwrap().as_bytes();
        if ep.len() == 2 {
            b.ep = bit((ep[0] - 97 + 8 * (ep[1] - 49)) as usize)
        }
        b
    }
    fn hash(&self) -> u64 {
        let mut h = self.side[0]
            ^ self.ep.rotate_left(4)
            ^ self.rights.rotate_left(15)
            ^ (self.c as u64 * 0x76b1d53a31a97285);
        for x in self.pieces {
            h = (h ^ x).wrapping_mul(0x9e3779b97f4a7c15).rotate_left(27)
        }
        h ^ (h >> 32)
    }
    fn king(&self, c: usize) -> usize {
        (self.side[c] & self.pieces[5]).trailing_zeros() as usize
    }
    fn attacked(&self, a: &Tables, s: usize, c: usize) -> bool {
        let u = self.side[c];
        let p = self.pieces;
        let o = self.side[0] | self.side[1];
        u & (pawns(bit(s), 1 - c) & p[0] | a.kn[s] & p[1] | a.king[s] & p[5]) != 0
            || u & (p[2] | p[4]) & a.attacks(2, s, o) != 0
            || u & (p[3] | p[4]) & a.attacks(3, s, o) != 0
    }
    fn make(mut self, m: Move) -> Self {
        let c = self.c;
        self.c ^= 1;
        let f = bit(m.f);
        let t = bit(m.t);
        self.rights &= !(f | t);
        self.ep = 0;
        if m.victim != 6 {
            let v = if self.side[1 - c] & t == 0 {
                bit(m.t ^ 8)
            } else {
                t
            };
            self.side[1 - c] ^= v;
            self.pieces[m.victim] ^= v
        }
        self.side[c] ^= f | t;
        self.pieces[m.p] ^= f;
        self.pieces[m.p.max(m.promo)] |= t;
        if m.p == 0 && m.f.abs_diff(m.t) == 16 {
            self.ep = bit((m.f + m.t) / 2)
        }
        if m.p == 5 {
            self.rights &= !(129 << (56 * c));
            if m.f.abs_diff(m.t) == 2 {
                let r = (if m.t > m.f { 160 } else { 9 }) << (56 * c);
                self.side[c] ^= r;
                self.pieces[3] ^= r
            }
        }
        self
    }
    fn generate(&self, a: &Tables, caps: bool, mut emit: impl FnMut(Move)) {
        let c = self.c;
        let us = self.side[c];
        let them = self.side[1 - c];
        let o = us | them;
        for p in 0..6 {
            let mut men = us & self.pieces[p];
            while men != 0 {
                let f = pop(&mut men);
                let mut targets = if p == 0 {
                    let mut x = pawns(bit(f), c) & (them | self.ep);
                    let one = (f as isize + 8 - 16 * c as isize) as usize;
                    if bit(one) & o == 0 && (!caps || one / 8 == 7 - 7 * c) {
                        x |= bit(one);
                        if f / 8 == 1 + 5 * c {
                            x |= bit(2 * one - f) & !o
                        }
                    }
                    x
                } else {
                    a.attacks(p, f, o) & if caps { them } else { !us }
                };
                if p == 5
                    && !caps
                    && f == 4 + c * 56
                    && self.rights & (129 << (56 * c)) != 0
                    && !self.attacked(a, f, 1 - c)
                {
                    for (r, mask, mid, end) in [(7, 96, 5, 6), (0, 14, 3, 2)] {
                        let k = c * 56;
                        if self.rights & self.pieces[3] & us & bit(k + r) != 0
                            && o & (mask << k) == 0
                            && !self.attacked(a, k + mid, 1 - c)
                        {
                            targets |= bit(k + end)
                        }
                    }
                }
                while targets != 0 {
                    let t = pop(&mut targets);
                    let victim = if bit(t) & them != 0 {
                        self.pieces.iter().position(|x| x & bit(t) != 0).unwrap()
                    } else if p == 0 && bit(t) == self.ep {
                        0
                    } else {
                        6
                    };
                    let m = Move {
                        f,
                        t,
                        p,
                        promo: 0,
                        victim,
                    };
                    if p == 0 && (t < 8 || t >= 56) {
                        for promo in 1..=4 {
                            emit(Move { promo, ..m })
                        }
                    } else {
                        emit(m)
                    }
                }
            }
        }
    }
    fn insufficient_material(&self) -> bool {
        let [pawns, knights, bishops, rooks, queens, _] = self.pieces;
        const DARK: u64 = 0xaa55_aa55_aa55_aa55;
        pawns | rooks | queens == 0
            && ((knights | bishops).count_ones() < 2
                || knights == 0 && (bishops & DARK == 0 || bishops & !DARK == 0))
    }
    fn eval(&self, a: &Tables) -> i32 {
        let mut score = 0;
        let o = self.side[0] | self.side[1];
        let p = self.pieces;
        let phase = ((p[1] | p[2]).count_ones() + 2 * p[3].count_ones() + 4 * p[4].count_ones())
            .min(24) as i32;
        for c in [self.c, 1 - self.c] {
            let us = self.side[c];
            let them = self.side[1 - c];
            let own = us & p[0];
            let enemy = them & p[0];
            let danger = pawns(enemy, 1 - c);
            let support = pawns(own, c);
            let zone = a.king[self.king(1 - c)];
            let mut pressure = 0;
            let mut mg = 0;
            let mut eg = 0;
            let mut base = if (us & p[2]).count_ones() > 1 { 36 } else { 0 };
            for j in 0..6 {
                let mut pieces = us & p[j];
                while pieces != 0 {
                    let s = pop(&mut pieces);
                    let f = s % 8;
                    let r = ((s ^ 56 * c) / 8) as i32;
                    let dx = (2 * f as i32 - 7).abs();
                    let center = 14 - dx - (2 * r - 7).abs();
                    let file = FILE << f;
                    base += V[j];
                    if j == 0 {
                        let adj = (file >> 1 & !(FILE << 7)) | (file << 1 & !FILE);
                        let ahead = if c == 0 {
                            u64::MAX << (s / 8 * 8 + 8)
                        } else {
                            bit(s / 8 * 8) - 1
                        };
                        if adj & own == 0 {
                            base -= 13
                        }
                        if file & ahead & own != 0 {
                            base -= 16
                        }
                        if (adj | file) & ahead & (enemy | own & file) == 0 {
                            let bonus = [0, 5, 10, 20, 38, 70, 130, 0][r as usize];
                            mg += bonus / 2;
                            eg += bonus * 2
                        }
                        if support & bit(s) != 0 {
                            base += 8 + r * 2
                        }
                        mg += center * 2 + if dx <= 3 && r >= 3 { 16 } else { 0 };
                        eg += r * 5;
                    } else if j == 5 {
                        mg -= center * 6 + r * 5;
                        mg += ((a.king[s] & own).count_ones() as i32) * 13;
                        eg += center * 6;
                    } else {
                        let attacks = a.attacks(j, s, o);
                        let mob = (attacks & !us & !danger).count_ones() as i32;
                        pressure += (attacks & zone).count_ones() as i32 * [0, 3, 3, 4, 6][j];
                        if danger & bit(s) != 0 {
                            base -= 35
                        }
                        if attacks & them & !p[0] & !danger != 0 {
                            base += 12
                        }
                        match j {
                            1 => {
                                base += center * 5 + mob * 4 - 47;
                                if r >= 4 && support & bit(s) != 0 {
                                    base += 20
                                }
                            }
                            2 => base += mob * 5 + center * 2 - 32,
                            3 => {
                                base += mob * 2;
                                if own & file == 0 {
                                    base += if enemy & file == 0 { 25 } else { 13 }
                                }
                                if r == 6 {
                                    base += 22
                                }
                            }
                            _ => {
                                eg += center * 2 + mob;
                                mg -= r * 3
                            }
                        }
                        if j <= 2 && r == 0 {
                            mg -= 18
                        }
                    }
                }
            }
            mg += (pressure * pressure / 4).min(230);
            score = base + (mg * phase + eg * (24 - phase)) / 24 - score;
        }
        12 - score
    }
}

const MATE: i32 = 30000;
#[derive(Default, Clone, Copy)]
struct Entry {
    key: u64,
    depth: i32,
    value: i32,
    bound: i8,
    best: usize,
}
struct Search {
    a: Tables,
    tt: Vec<Entry>,
    history: [i32; 4096],
    killers: [usize; 96],
    path: Vec<u64>,
    nodes: usize,
    start: Instant,
    stop: bool,
}
impl Search {
    fn neg(
        &mut self,
        b: Board,
        mut d: i32,
        ply: usize,
        mut alpha: i32,
        beta: i32,
        null: bool,
    ) -> i32 {
        self.nodes += 1;
        if self.nodes >= 85000 || self.nodes % 512 == 0 && self.start.elapsed().as_millis() >= 90 {
            self.stop = true;
            return 0;
        }
        let key = b.hash();
        if ply != 0 && self.path.contains(&key) {
            return 0;
        }
        if ply >= 90 {
            return b.eval(&self.a);
        }
        if b.insufficient_material() {
            return 0;
        }
        let check = b.attacked(&self.a, b.king(b.c), 1 - b.c);
        if check && d > 0 {
            d += 1
        }
        let index = key as usize & (self.tt.len() - 1);
        let entry = self.tt[index];
        let pv = beta - alpha > 1;
        let mut hashmove = 0;
        if entry.key == key {
            hashmove = entry.best;
            if !pv
                && entry.depth >= d
                && entry.value.abs() < 29000
                && (entry.bound == 0
                    || entry.bound == 1 && entry.value >= beta
                    || entry.bound == -1 && entry.value <= alpha)
            {
                return entry.value;
            }
        }
        let q = d <= 0;
        let orig = alpha;
        let eval = if check { -MATE } else { b.eval(&self.a) };
        let mut best = -MATE + ply as i32;
        if !check {
            if q {
                best = eval;
                if eval >= beta {
                    return eval;
                }
                alpha = alpha.max(eval)
            } else if !pv && beta.abs() < 28000 {
                if d <= 6 && eval - 90 * d >= beta {
                    return eval;
                }
                if null && d >= 3 && eval >= beta && b.side[b.c] & !(b.pieces[0] | b.pieces[5]) != 0
                {
                    let mut pass = b;
                    pass.c ^= 1;
                    pass.ep = 0;
                    let value = -self.neg(pass, d - 3 - d / 4, ply + 1, -beta, 1 - beta, false);
                    if value >= beta {
                        return beta;
                    }
                }
            }
        }
        let mut list = Vec::with_capacity(if q && !check { 8 } else { 40 });
        b.generate(&self.a, q && !check, |m| {
            let code = m.code();
            let score = if code == hashmove {
                1000000
            } else if !m.quiet() {
                100000 + V[m.victim] * 10 - V[m.p] + V[m.promo]
            } else if code == self.killers[ply] {
                90000
            } else {
                self.history[code]
            };
            list.push((score, m))
        });
        let mut count = 0;
        let mut bm = 0;
        self.path.push(key);
        for i in 0..list.len() {
            let mut k = i;
            for j in i + 1..list.len() {
                if list[j].0 > list[k].0 {
                    k = j
                }
            }
            list.swap(i, k);
            let (order, m) = list[i];
            let child = b.make(m);
            if child.attacked(&self.a, child.king(b.c), child.c) {
                continue;
            }
            let gives = child.attacked(&self.a, child.king(child.c), b.c);
            if !check && !gives && m.promo == 0 {
                if q && eval + V[m.victim] + 170 < alpha {
                    continue;
                }
                if !pv
                    && !q
                    && m.quiet()
                    && count > 0
                    && best > -28000
                    && d <= 3
                    && (eval + 125 * d + 60 < alpha || count > 4 + d * d * 2)
                {
                    continue;
                }
            }
            count += 1;
            let mut val;
            if count == 1 || q {
                val = -self.neg(child, d - 1, ply + 1, -beta, -alpha, true)
            } else {
                // Scout late quiet moves at reduced depth, then verify improvements.
                let reduction =
                    if count >= 4 && d >= 3 && !check && !gives && m.quiet() && order < 90000 {
                        1 + (count > 9 && d >= 5) as i32 + (!pv && count > 6) as i32
                    } else {
                        0
                    };
                val = -self.neg(child, d - 1 - reduction, ply + 1, -alpha - 1, -alpha, true);
                if reduction > 0 && val > alpha {
                    val = -self.neg(child, d - 1, ply + 1, -alpha - 1, -alpha, true)
                }
                if val > alpha && val < beta {
                    val = -self.neg(child, d - 1, ply + 1, -beta, -alpha, true)
                }
            }
            if self.stop {
                self.path.pop();
                return 0;
            }
            if val > best || count == 1 && (!q || check) {
                best = val;
                bm = m.code()
            }
            if val > alpha {
                alpha = val;
                if alpha >= beta {
                    if m.quiet() && !q {
                        self.killers[ply] = bm;
                        let h = &mut self.history[bm];
                        *h += d * d - (d * d * *h / 16000)
                    }
                    break;
                }
            }
        }
        self.path.pop();
        if count == 0 && !check && !q {
            return 0;
        }
        if !q || entry.key != key || entry.depth <= 0 {
            self.tt[index] = Entry {
                key,
                depth: d.max(0),
                value: best,
                best: bm,
                bound: if best >= beta {
                    1
                } else if best <= orig {
                    -1
                } else {
                    0
                },
            }
        }
        best
    }
}
#[no_mangle]
pub unsafe extern "C" fn choose(
    position: *const c_char,
    color: i32,
    history: *const c_char,
) -> u32 {
    let start = Instant::now();
    let c = color as usize;
    let b = Board::parse(CStr::from_ptr(position).to_str().unwrap(), c);
    let path = CStr::from_ptr(history)
        .to_str()
        .unwrap()
        .lines()
        .map(|line| Board::parse(line, c).hash())
        .collect();
    let mut s = Search {
        a: Tables::new(),
        tt: vec![Entry::default(); 1 << 17],
        history: [0; 4096],
        killers: [0; 96],
        nodes: 0,
        start,
        stop: false,
        path,
    };
    let mut result = 0;
    let mut score = 0;
    for depth in 1..=30 {
        let mut window = if depth >= 5 { 35 } else { 32000 };
        loop {
            let value = s.neg(b, depth, 0, score - window, score + window, false);
            if s.stop {
                return result;
            }
            if (value - score).abs() >= window {
                window *= 3;
                continue;
            }
            score = value;
            result = s.tt[b.hash() as usize & (s.tt.len() - 1)].best as u32;
            break;
        }
        if score.abs() > 29000 {
            break;
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bishop_material() {
        assert!(Board::parse("4kb2/8/8/8/8/8/8/2B1K3 - -", 0).insufficient_material());
        assert!(!Board::parse("2b1k3/8/8/8/8/8/8/2B1K3 - -", 0).insufficient_material());
    }
    fn perft(a: &Tables, b: Board, d: usize) -> usize {
        if d == 0 {
            return 1;
        }
        let mut n = 0;
        b.generate(a, false, |m| {
            let x = b.make(m);
            if !x.attacked(a, x.king(b.c), x.c) {
                n += perft(a, x, d - 1)
            }
        });
        n
    }
    #[test]
    fn move_generation() {
        let a = Tables::new();
        for (fen, d, n) in [
            (
                "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR KQkq -",
                4,
                197281,
            ),
            (
                "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R KQkq -",
                3,
                97862,
            ),
            ("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 - -", 4, 43238),
        ] {
            assert_eq!(perft(&a, Board::parse(fen, 0), d), n)
        }
    }
}
