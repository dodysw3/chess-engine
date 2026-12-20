//! Tapered evaluation. Material and square terms are updated during play;
//! only pawn-dependent features (including the passed-pawn mask) are cached.
use crate::board::*;
use std::ops::{AddAssign, SubAssign};
#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Score(pub i32, pub i32);
impl AddAssign for Score {
    fn add_assign(&mut self, r: Score) {
        self.0 += r.0;
        self.1 += r.1;
    }
}
impl SubAssign for Score {
    fn sub_assign(&mut self, r: Score) {
        self.0 -= r.0;
        self.1 -= r.1;
    }
}

const fn pst(p: usize, s: usize) -> Score {
    let f = s as i32 % 8;
    let r = s as i32 / 8;
    let x = (2 * f - 7).abs();
    let y = (2 * r - 7).abs();
    let d = x + y;
    match p {
        P => {
            let center = if f == 3 || f == 4 {
                [0, -14, 0, 19, 24, 25, 15, 0][r as usize]
            } else {
                0
            };
            Score(
                96 + [0, 2, 0, 4, 10, 22, 55, 0][r as usize]
                    + center
                    + [3, 7, 1, -1, -1, 4, 8, 3][f as usize],
                122 + [0, 1, 0, 2, 10, 24, 54, 0][r as usize] + x,
            )
        }
        N => Score(
            383 - 5 * d - 2 * x + 3 * r
                - if r == 0 { 10 } else { 0 }
                - if d == 14 { 24 } else { 0 },
            360 - 5 * d,
        ),
        B => Score(
            376 - 2 * d - if r == 0 { 10 } else { 0 } + if x == y { 6 } else { 0 },
            372 - 3 * d,
        ),
        R => Score(500 - x + 2 * r + if r == 6 { 14 } else { 0 }, 560 - 2 * d),
        Q => Score(1005 - d - 3 * r, 1020 - 3 * d),
        K => Score(
            [17, 34, 12, -22, -9, -20, 34, 22][f as usize]
                - [0, 12, 29, 39, 42, 40, 32, 25][r as usize],
            55 - 7 * d - 2 * y,
        ),
        _ => Score(0, 0),
    }
}
pub static PST: [[Score; 64]; 7] = {
    let mut a = [[Score(0, 0); 64]; 7];
    let mut p = 0;
    while p < 7 {
        let mut s = 0;
        while s < 64 {
            a[p][s] = pst(p, s);
            s += 1;
        }
        p += 1;
    }
    a
};
fn span(c: usize, mut b: u64) -> u64 {
    b = forward(c, b);
    if c == 0 {
        b |= b << 8;
        b |= b << 16;
        b |= b << 32;
    } else {
        b |= b >> 8;
        b |= b >> 16;
        b |= b >> 32;
    }
    b
}
fn dist(a: usize, b: usize) -> i32 {
    (a / 8).abs_diff(b / 8).max((a % 8).abs_diff(b % 8)) as i32
}
fn count(b: u64) -> i32 {
    b.count_ones() as i32
}

#[derive(Default, Clone, Copy)]
struct Pawns {
    key: u64,
    score: Score,
    passed: u64,
    attacks: [u64; 2],
    future: [u64; 2],
}
impl Pawns {
    fn new(b: &Board) -> Self {
        let mut info = Self {
            key: b.pawns,
            ..Default::default()
        };
        for c in 0..2 {
            let ours = b.of(c, P);
            let theirs = b.of(c ^ 1, P);
            let mut ps = ours;
            let mut sc = Score::default();
            let enemy_span = span(c ^ 1, theirs);
            let doubled = span(c ^ 1, ours);
            let attacks = pawn_attacks(c, ours);
            info.attacks[c] = attacks;
            info.future[c] = span(c, attacks) | attacks;
            while ps != 0 {
                let s = pop(&mut ps);
                let r = (s / 8) ^ (7 * c);
                let sq = bit(s);
                let file = FILE << (s % 8);
                let isolated = adjacent(file) & ours == 0;
                let supported = attacks & sq != 0;
                let phalanx = adjacent(sq) & ours != 0;
                let open = enemy_span & sq == 0;
                if isolated {
                    sc -= Score(if open { 16 } else { 10 }, 14);
                }
                if doubled & sq != 0 {
                    sc -= Score(9, 19);
                }
                if supported || phalanx {
                    let v = [0, 5, 6, 10, 15, 26, 43, 0][r];
                    sc += Score(v + 4 * supported as i32, v * (r as i32) / 4 + 3);
                } else if !isolated
                    && adjacent(span(c ^ 1, sq)) & ours == 0
                    && pawn_attacks(c ^ 1, theirs) & forward(c, sq) != 0
                {
                    sc -= Score(12 + 5 * open as i32, 10);
                }
                if open && adjacent(enemy_span) & sq == 0 && doubled & sq == 0 {
                    info.passed |= sq;
                }
            }
            if c == 0 {
                info.score += sc;
            } else {
                info.score -= sc;
            }
        }
        info
    }
}
#[derive(Default)]
struct Activity {
    all: u64,
    twice: u64,
    knight: u64,
    bishop: u64,
    rook: u64,
    queen: u64,
    attackers: i32,
    pressure: i32,
}
fn activity(b: &Board, c: usize, pawns: &Pawns, a: &mut Activity) -> Score {
    let mut sc = Score::default();
    let us = b.by[c];
    let them = b.by[c ^ 1];
    let occ = us | them;
    let king = b.king(c);
    let enemy = b.king(c ^ 1);
    let ours = b.of(c, P);
    let theirs = b.of(c ^ 1, P);
    let ring = KING[enemy] | bit(enemy);
    let zone = ring | forward(c ^ 1, ring);
    let safe = !(pawns.attacks[c ^ 1] | ours | bit(king));
    a.all = pawns.attacks[c] | KING[king];
    a.twice = pawns.attacks[c] & KING[king];
    if count(b.of(c, B)) >= 2 {
        sc += Score(32, 55);
    }
    let own_q = b.of(c, Q);
    for p in N..=Q {
        let mut bb = b.of(c, p);
        let blockers = match p {
            B => occ ^ own_q,
            R => occ ^ own_q ^ bb,
            _ => occ,
        };
        while bb != 0 {
            let s = pop(&mut bb);
            let r = ((s / 8) ^ (7 * c)) as i32;
            let atk = attacks(p, s, blockers);
            a.twice |= a.all & atk;
            a.all |= atk;
            if atk & zone != 0 {
                a.attackers += 1;
                a.pressure += [0, 0, 12, 11, 16, 24][p] + 5 * count(atk & ring);
            }
            let mob = count(atk & safe);
            if p <= B {
                if p == N {
                    a.knight |= atk;
                } else {
                    a.bishop |= atk;
                }
                if (3..=5).contains(&r)
                    && bit(s) & pawns.future[c ^ 1] == 0
                    && (1..=6).contains(&(s % 8))
                {
                    let bonus = if bit(s) & pawns.attacks[c] != 0 {
                        20
                    } else {
                        7
                    };
                    sc += Score(bonus * if p == N { 2 } else { 1 }, bonus);
                }
                if forward(c, bit(s)) & ours != 0 {
                    sc += Score(9, 2);
                }
                sc.0 -= 3 * dist(king, s);
            }
            match p {
                N => {
                    sc += Score(6 * (mob - 4), 5 * (mob - 4));
                    if mob <= 1 {
                        sc -= Score(17, 12);
                    }
                }
                B => {
                    sc += Score(5 * (mob - 5), 5 * (mob - 5));
                    let same = if bit(s) & LIGHT != 0 { LIGHT } else { !LIGHT };
                    let bad = count(ours & same);
                    sc -= Score(2 * bad, 3 * bad);
                    if mob <= 2 {
                        sc -= Score(12, 14);
                    }
                }
                R => {
                    a.rook |= atk;
                    let file = FILE << (s % 8);
                    sc += Score(3 * (mob - 6), 5 * (mob - 6));
                    if file & ours == 0 {
                        sc += if file & theirs == 0 {
                            Score(28, 8)
                        } else {
                            Score(15, 4)
                        };
                    } else if mob < 4 && (s % 8 < king % 8) == (king % 8 < 4) {
                        sc -= Score(29 - 6 * mob, 3);
                    }
                    if r == 6 && ((enemy / 8) ^ (c * 7)) == 7 {
                        sc += Score(13, 26);
                    }
                    if atk & b.of(c, R) != 0 {
                        sc += Score(6, 7);
                    }
                }
                _ => {
                    a.queen |= atk;
                    sc += Score(mob - 10, 3 * (mob - 10));
                }
            }
        }
    }
    if b.of(c ^ 1, Q) != 0 || b.phase > 12 {
        let shield = forward(c, bit(king) | adjacent(bit(king)));
        let files = (FILE << (king % 8)) | adjacent(FILE << (king % 8));
        let cover = count(shield & ours) * 13 + count(forward(c, shield) & ours) * 7;
        let storm = count((shield | forward(c, shield) | forward(c, forward(c, shield))) & theirs);
        let exposed = if files & ours == 0 {
            24
        } else if FILE << (king % 8) & ours == 0 {
            12
        } else {
            0
        };
        sc.0 += cover - 25 - 10 * storm - exposed;
    }
    sc
}
fn dynamic(b: &Board, c: usize, ps: &Pawns, a: &Activity, d: &Activity) -> Score {
    let mut sc = Score::default();
    let them = b.by[c ^ 1];
    let enemy = b.king(c ^ 1);
    let us = b.by[c];
    // Pressure on pieces pinned to the king. Remove the first layer of
    // enemy blockers to distinguish pins from ordinary sliding attacks.
    let blockers = them & !bit(enemy);
    let occ = us | them;
    let diag = us & (b.pieces[B] | b.pieces[Q]);
    let line = us & (b.pieces[R] | b.pieces[Q]);
    if diag != 0 {
        let front = bishop(enemy, occ) & blockers;
        if front != 0 && bishop(enemy, occ ^ front) & diag != 0 {
            sc += Score(20, 12);
        }
    }
    if line != 0 {
        let front = rook(enemy, occ) & blockers;
        if front != 0 && rook(enemy, occ ^ front) & line != 0 {
            sc += Score(18, 14);
        }
    }
    let weak = a.all & !d.twice & (!d.all | d.queen | KING[enemy]);
    let targets = them & !b.pieces[K];
    let loose = targets & a.all & (!d.all | (!d.twice & a.twice & !b.pieces[P]));
    let hanging = count(loose);
    sc += Score(24 * hanging, 31 * hanging);
    let major = b.pieces[R] | b.pieces[Q];
    let t = count(targets & !b.pieces[P] & ps.attacks[c]) * 43
        + count(targets & major & (a.knight | a.bishop)) * 33
        + count(targets & b.pieces[Q] & a.rook) * 40;
    sc += Score(t, t / 2);
    if a.attackers >= 2 || (a.attackers == 1 && b.of(c, Q) != 0) {
        let safe = !us & (!d.all | (weak & a.twice));
        let line = rook(enemy, b.occ());
        let diag = bishop(enemy, b.occ());
        let checks = 22 * ((KNIGHT[enemy] & a.knight & safe) != 0) as i32
            + 28 * ((line & a.rook & safe) != 0) as i32
            + 14 * ((diag & a.bishop & safe) != 0) as i32
            + 24 * (((line | diag) & a.queen & safe) != 0) as i32;
        let danger = (a.pressure
            + checks
            + 11 * count(KING[enemy] & weak)
            + 6 * count(KING[enemy] & a.twice)
            - if b.of(c, Q) == 0 { 64 } else { 27 })
        .clamp(0, 240);
        sc += Score(danger * danger / 105, danger / 6);
    }
    let mut passers = ps.passed & us;
    while passers != 0 {
        let s = pop(&mut passers);
        let r = (s / 8) ^ (c * 7);
        let next = s + 8 - 16 * c;
        let path = span(c, bit(s));
        let w = [0, 0, 1, 2, 4, 8, 13, 0][r];
        let mut bonus = [0, 6, 12, 24, 43, 74, 121, 0][r];
        bonus += w * (2 * dist(enemy, next) - dist(b.king(c), next) - 2);
        if path & b.occ() == 0 && path & d.all == 0 {
            bonus += w * 7;
        } else if bit(next) & b.occ() != 0 {
            bonus -= w * 4;
        } else if bit(next) & a.all != 0 {
            bonus += w * 2;
        }
        if them & !(b.pieces[P] | b.pieces[K]) == 0
            && path & b.occ() == 0
            && dist(enemy, 56 ^ (56 * c) ^ (s % 8)) > (7 - r.min(7)) as i32 + (c != b.side) as i32
        {
            bonus += 420;
        }
        sc += Score(3 * w, bonus);
    }
    sc
}

pub struct Eval {
    cache: Vec<Pawns>,
}
impl Eval {
    pub fn new() -> Self {
        Self {
            cache: vec![Pawns::default(); 16384],
        }
    }
    pub fn score(&mut self, b: &Board) -> i32 {
        let ps = &mut self.cache[b.pawns as usize & 16383];
        if ps.key != b.pawns {
            *ps = Pawns::new(b);
        }
        let mut sc = b.psqt;
        sc += ps.score;
        let (mut w, mut bl) = (Activity::default(), Activity::default());
        sc += activity(b, 0, ps, &mut w);
        sc -= activity(b, 1, ps, &mut bl);
        sc += dynamic(b, 0, ps, &w, &bl);
        sc -= dynamic(b, 1, ps, &bl, &w);
        let phase = b.phase.min(24);
        let mut v = (sc.0 * phase + sc.1 * (24 - phase)) / 24;
        let strong = (v < 0) as usize;
        if phase <= 6 {
            let ours = b.by[strong];
            let theirs = b.by[strong ^ 1];
            let minors = b.pieces[N] | b.pieces[B];
            if ours & (b.pieces[P] | b.pieces[R] | b.pieces[Q]) == 0
                && (count(ours & minors) <= 1
                    || (ours & b.pieces[B] == 0 && count(ours & minors) == 2 && count(theirs) == 1))
            {
                v /= 16;
            } else if count(theirs) == 1 {
                let k = b.king(strong ^ 1);
                let edge = (k % 8).min(7 - k % 8).min((k / 8).min(7 - k / 8));
                v += v.signum() * (150 - 25 * edge as i32 - 12 * dist(k, b.king(strong)));
                if b.phase == 2 && count(b.pieces[B]) == 1 && count(b.pieces[N]) == 1 {
                    let corner = if b.pieces[B] & LIGHT == 0 { 0 } else { 7 };
                    v += v.signum() * (240 - 45 * dist(k, corner).min(dist(k, corner ^ 63)));
                }
                // A bishop which cannot cover the rook pawn's promotion
                // square cannot evict a defending king from that corner.
                if b.phase == 1 && b.pieces[B] != 0 {
                    for f in [0, 7] {
                        let corner = f + 56 * (strong ^ 1);
                        if b.pieces[P] & !(FILE << f) == 0
                            && dist(k, corner) <= 1
                            && (bit(corner) & LIGHT == 0) != (b.pieces[B] & LIGHT == 0)
                        {
                            v /= 24;
                        }
                    }
                }
            } else if b.pieces[P] == 0 && v.abs() < 450 {
                v /= 3;
            } else if phase == 2 && count(b.pieces[B] & LIGHT) == 1 && count(b.pieces[B]) == 2 {
                v = v * 2 / 3;
            }
        }
        (if b.side == 0 { v } else { -v }) + 12
    }
}
