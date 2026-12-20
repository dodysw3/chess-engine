use crate::{board::*, eval::Eval};
use std::time::{Duration, Instant};

const MAX: usize = 100;
const INF: i32 = 32000;
const MATE: i32 = 30000;
const WIN: i32 = MATE - MAX as i32;
const LOWER: u8 = 1;
const UPPER: u8 = 2;
const EXACT: u8 = 3;
const BUCKETS: usize = 1 << 19;
const STRIDE: usize = 7 * 64;

#[derive(Clone, Copy, Default)]
struct Entry {
    tag: u32,
    mv: Move,
    score: i16,
    eval: i16,
    depth: u8,
    bound: u8,
    age: u8,
}
impl Entry {
    fn value(self, h: usize) -> i32 {
        let v = self.score as i32;
        if v.abs() >= WIN {
            v - v.signum() * h as i32
        } else {
            v
        }
    }
    fn cuts(self, v: i32, beta: i32) -> bool {
        self.bound & (if v >= beta { LOWER } else { UPPER }) != 0
    }
}
struct Table {
    buckets: Vec<[Entry; 2]>,
    age: u8,
}
impl Table {
    fn get(&self, key: u64) -> Entry {
        let bucket = &self.buckets[key as usize & (BUCKETS - 1)];
        for e in bucket {
            if e.tag == (key >> 32) as u32 {
                return *e;
            }
        }
        Entry::default()
    }
    #[allow(clippy::too_many_arguments)]
    fn put(
        &mut self,
        key: u64,
        h: usize,
        depth: i32,
        bound: u8,
        mut mv: Move,
        mut score: i32,
        eval: i32,
    ) {
        let tag = (key >> 32) as u32;
        let bucket = &mut self.buckets[key as usize & (BUCKETS - 1)];
        let quality = |e: Entry| {
            e.depth as i32 + 3 * (e.bound == EXACT) as i32 - 5 * self.age.wrapping_sub(e.age) as i32
        };
        let idx = if bucket[0].tag == tag {
            0
        } else if bucket[1].tag == tag {
            1
        } else {
            (quality(bucket[0]) > quality(bucket[1])) as usize
        };
        let e = &mut bucket[idx];
        if e.tag == tag {
            if e.age == self.age && bound != EXACT && depth + 3 < e.depth as i32 {
                return;
            }
            if mv == NONE {
                mv = e.mv;
            }
        }
        if score.abs() >= WIN {
            score += score.signum() * h as i32;
        }
        *e = Entry {
            tag,
            mv,
            score: score as i16,
            eval: eval as i16,
            depth: depth as u8,
            bound,
            age: self.age,
        };
    }
}

fn update(cell: &mut i16, bonus: i32) {
    let old = *cell as i32;
    *cell = (old + bonus - old * bonus.abs() / 16384) as i16;
}
struct History {
    quiet: Vec<i16>,
    cont: Vec<i16>,
    capture: Vec<i16>,
    reply: Vec<Move>,
    correction: Vec<i16>,
}
impl History {
    fn new() -> Self {
        Self {
            quiet: vec![0; 8192],
            cont: vec![0; 2 * STRIDE * STRIDE],
            capture: vec![0; 7 * STRIDE],
            reply: vec![NONE; 2 * STRIDE],
            correction: vec![0; 32768],
        }
    }
    fn quiet_score(&self, c: usize, prev: usize, m: Move, id: usize) -> i32 {
        let mut v = self.quiet[c * 4096 + m.index()] as i32;
        if prev != 0 {
            v += self.cont[(c * STRIDE + prev) * STRIDE + id] as i32;
        }
        v
    }
    fn reward(&mut self, b: &Board, prev: usize, m: Move, bonus: i32) {
        let id = b.at(m.from()) * 64 + m.to();
        let c = b.side;
        let v = b.victim(m);
        if v != 0 || m.promo() != 0 {
            update(&mut self.capture[v * STRIDE + id], bonus);
        } else {
            update(&mut self.quiet[c * 4096 + m.index()], bonus);
            if prev != 0 {
                update(&mut self.cont[(c * STRIDE + prev) * STRIDE + id], bonus);
            }
        }
    }
}

struct Picker {
    ms: Moves,
    scores: [i32; 256],
}
impl Picker {
    fn new(
        b: &Board,
        tactical: bool,
        tt: Move,
        killers: [Move; 2],
        hist: &History,
        prev: usize,
    ) -> Self {
        let mut picker = Self {
            ms: Moves::new(),
            scores: [0; 256],
        };
        b.generate(tactical, &mut picker.ms);
        let c = b.side;
        let pawns = pawn_attacks(c ^ 1, b.of(c ^ 1, P));
        for (i, &m) in picker.ms.slice().iter().enumerate() {
            let p = b.at(m.from());
            let victim = b.victim(m);
            let id = p * 64 + m.to();
            picker.scores[i] = if m == tt {
                2_000_000
            } else if victim != 0 || m.promo() != 0 {
                let value = VALUE[victim] + VALUE[m.promo()];
                let good = tactical || b.see(m, -65);
                (if good { 1_000_000 } else { -100_000 }) + value * 32 - p as i32 * 75
                    + hist.capture[victim * STRIDE + id] as i32
            } else if m == killers[0] {
                90000
            } else if m == killers[1] {
                80000
            } else {
                let escape = if p == P {
                    0
                } else {
                    ((bit(m.from()) & pawns != 0) as i32 - (bit(m.to()) & pawns != 0) as i32) * 2000
                };
                hist.quiet_score(c, prev, m, id)
                    + escape
                    + 3000 * (hist.reply[c * STRIDE + prev] == m) as i32
            };
        }
        picker
    }
    #[inline]
    fn next(&mut self) -> Option<Move> {
        if self.ms.len == 0 {
            return None;
        }
        let mut k = 0;
        for i in 1..self.ms.len {
            if self.scores[i] > self.scores[k] {
                k = i;
            }
        }
        let m = self.ms.list[k];
        self.ms.len -= 1;
        self.ms.list[k] = self.ms.list[self.ms.len];
        self.scores[k] = self.scores[self.ms.len];
        Some(m)
    }
}

pub struct Search {
    tt: Table,
    eval: Eval,
    hist: History,
    killers: [[Move; 2]; MAX],
    // Stack slots describe the position before the move at that ply.
    previous: [usize; MAX],
    statics: [i32; MAX],
    line: [u64; MAX],
    played: Vec<u64>,
    root: Vec<Move>,
    root_best: Move,
    reductions: [[i32; 64]; 64],
    deadline: Instant,
    stopped: bool,
    limit: u64,
    pub nodes: u64,
    pub depth: i32,
    pub score: i32,
}
impl Search {
    pub fn new() -> Self {
        init();
        crate::kpk::init();
        let mut reductions = [[0; 64]; 64];
        for (d, row) in reductions.iter_mut().enumerate().skip(1) {
            for (i, r) in row.iter_mut().enumerate().skip(1) {
                *r = (0.65 + (i as f64).ln() * (d as f64).ln() / 2.15) as i32;
            }
        }
        Self {
            tt: Table {
                buckets: vec![[Entry::default(); 2]; BUCKETS],
                age: 0,
            },
            eval: Eval::new(),
            hist: History::new(),
            killers: [[NONE; 2]; MAX],
            previous: [0; MAX],
            statics: [0; MAX],
            line: [0; MAX],
            played: vec![],
            root: vec![],
            root_best: NONE,
            reductions,
            deadline: Instant::now(),
            stopped: false,
            limit: 0,
            nodes: 0,
            depth: 0,
            score: 0,
        }
    }
    #[inline]
    fn tick(&mut self) -> bool {
        self.nodes += 1;
        if self.nodes >= self.limit || (self.nodes & 1023 == 0 && Instant::now() >= self.deadline) {
            self.stopped = true;
        }
        self.stopped
    }
    fn draw(&self, b: &Board, h: usize, check: bool) -> bool {
        if b.dead() {
            return true;
        }
        if b.fifty >= 100 {
            return !check || !b.legal().is_empty();
        }
        let mut back = 4;
        while back <= b.fifty.min(h) {
            if self.line[h - back] == b.key {
                return true;
            }
            back += 2;
        }
        if b.fifty >= h && !self.played.is_empty() {
            // The API has no reversible-move log. Retain positions seen in this
            // game (including the one immediately after our previous move).
            let end = self.played.len();
            let mut i = end as isize + h as isize - back as isize;
            while i >= 0 {
                if self.played[i as usize] == b.key {
                    return true;
                }
                i -= 2;
            }
        }
        false
    }
    fn corrected(&self, b: &Board, raw: i32) -> i32 {
        raw + self.hist.correction[b.side * 16384 + (b.pawns as usize & 16383)] as i32 / 128
    }
    fn quiesce(&mut self, b: &Board, h: usize, mut alpha: i32, beta: i32, check: bool) -> i32 {
        if self.tick() || self.draw(b, h, check) {
            return 0;
        }
        if let Some(v) = crate::kpk::probe(b) {
            return v;
        }
        if h >= MAX - 2 {
            return self.eval.score(b);
        }
        self.line[h] = b.key;
        let tt = self.tt.get(b.key);
        let tv = tt.value(h);
        if tt.cuts(tv, beta) && (tv <= alpha || tv >= beta || tt.bound == EXACT) {
            return tv;
        }
        let raw = if check {
            0
        } else if tt.bound != 0 {
            tt.eval as i32
        } else {
            self.eval.score(b)
        };
        let orig = alpha;
        let mut best = if check {
            -MATE + h as i32
        } else {
            self.corrected(b, raw)
        };
        if !check {
            if tt.cuts(tv, best) && tv.abs() < WIN {
                best = tv;
            }
            if best >= beta {
                return best;
            }
            alpha = alpha.max(best);
        }
        let stand = best;
        let mut picker = Picker::new(b, !check, tt.mv, [NONE; 2], &self.hist, 0);
        let mut best_move = NONE;
        let mut legal = false;
        while let Some(m) = picker.next() {
            if !check && m.promo() == 0 && !b.see(m, 0) {
                continue;
            }
            let Some(child) = b.play(m) else {
                continue;
            };
            legal = true;
            let gives = child.check();
            if !check && !gives && m.promo() == 0 && stand + VALUE[b.victim(m)] + 170 < alpha {
                continue;
            }
            let v = -self.quiesce(&child, h + 1, -beta, -alpha, gives);
            if self.stopped {
                return 0;
            }
            if v > best {
                best = v;
                best_move = m;
                if v > alpha {
                    alpha = v;
                    if alpha >= beta {
                        break;
                    }
                }
            }
        }
        if !check && !legal && b.by[b.side].count_ones() <= 2 && b.legal().is_empty() {
            return 0;
        }
        let bound = if best >= beta {
            LOWER
        } else if best > orig {
            EXACT
        } else {
            UPPER
        };
        self.tt.put(b.key, h, 0, bound, best_move, best, raw);
        best
    }

    #[allow(clippy::too_many_arguments)]
    fn search(
        &mut self,
        b: &Board,
        h: usize,
        mut depth: i32,
        mut alpha: i32,
        mut beta: i32,
        check: bool,
        cut: bool,
        excluded: Move,
    ) -> i32 {
        if depth <= 0 {
            return self.quiesce(b, h, alpha, beta, check);
        }
        if self.tick() {
            return 0;
        }
        let root = h == 0;
        let pv = beta - alpha > 1;
        if !root {
            if self.draw(b, h, check) {
                return 0;
            }
            if let Some(v) = crate::kpk::probe(b) {
                return v;
            }
            if h >= MAX - 2 {
                return self.eval.score(b);
            }
            alpha = alpha.max(-MATE + h as i32);
            beta = beta.min(MATE - h as i32 - 1);
            if alpha >= beta {
                return alpha;
            }
        }
        self.line[h] = b.key;
        let orig = alpha;
        let prev = self.previous[h];
        let tt = self.tt.get(b.key);
        let tv = tt.value(h);
        if !pv && excluded == NONE && tt.depth as i32 >= depth && tt.cuts(tv, beta) && b.fifty < 90
        {
            return tv;
        }
        let raw = if check {
            0
        } else if tt.bound != 0 {
            tt.eval as i32
        } else {
            self.eval.score(b)
        };
        let static_eval = if check { -INF } else { self.corrected(b, raw) };
        self.statics[h] = static_eval;
        let improving = h >= 2 && !check && static_eval > self.statics[h - 2];
        let eval = if tt.cuts(tv, static_eval) && tv.abs() < WIN {
            tv
        } else {
            static_eval
        };
        let nonpawn = b.by[b.side] & !(b.pieces[K] | b.pieces[P]) != 0;
        if !pv && !check && excluded == NONE && beta.abs() < WIN {
            if depth <= 7 && eval - 83 * depth + 45 * improving as i32 >= beta && nonpawn {
                return (eval + beta) / 2;
            }
            if depth <= 3 && eval + 210 * depth < alpha {
                let v = self.quiesce(b, h, alpha, beta, false);
                if v <= alpha || self.stopped {
                    return v;
                }
            }
            if depth >= 3
                && prev != 0
                && nonpawn
                && eval >= beta
                && static_eval + 20 * depth >= beta
            {
                self.previous[h + 1] = 0;
                let r = 3 + depth / 3 + ((eval - beta) / 190).min(3);
                let v = -self.search(
                    &b.null(),
                    h + 1,
                    depth - r,
                    -beta,
                    -beta + 1,
                    false,
                    !cut,
                    NONE,
                );
                if self.stopped {
                    return 0;
                }
                if v >= beta {
                    return if v >= WIN { beta } else { v };
                }
            }
        }
        if tt.mv == NONE && depth >= 5 && (pv || cut) && !check {
            depth -= 1;
        }
        let hash = if root && self.root_best != NONE {
            self.root_best
        } else {
            tt.mv
        };
        let mut picker = Picker::new(b, false, hash, self.killers[h], &self.hist, prev);
        self.killers[h + 1] = [NONE; 2];
        let mut best = -INF;
        let mut best_move = NONE;
        let mut n = 0;
        let mut quiets = 0;
        let mut tried = [NONE; 64];
        let mut skip_quiet = false;
        while let Some(m) = picker.next() {
            if m == excluded || (root && !self.root.contains(&m)) {
                continue;
            }
            let quiet = b.victim(m) == 0 && m.promo() == 0;
            if skip_quiet && quiet {
                continue;
            }
            let id = b.at(m.from()) * 64 + m.to();
            let hist = if quiet {
                self.hist.quiet_score(b.side, prev, m, id)
            } else {
                0
            };
            let Some(child) = b.play(m) else {
                continue;
            };
            let gives = child.check();
            if !root && best > -WIN && !check && !gives && nonpawn {
                if quiet && !pv && depth <= 7 {
                    if quiets >= (3 + depth * depth) / (2 - improving as i32) {
                        skip_quiet = true;
                        continue;
                    }
                    if depth <= 4 && static_eval + 95 + 90 * depth + hist / 90 <= alpha {
                        continue;
                    }
                    if depth <= 3 && hist < -3400 * depth {
                        continue;
                    }
                }
                if depth <= 6
                    && !b.see(
                        m,
                        if quiet {
                            -57 * depth
                        } else {
                            -23 * depth * depth
                        },
                    )
                {
                    continue;
                }
            }
            // A hash move with no close alternative merits an extra ply. The
            // exclusion search cannot take a TT cutoff or store a normal result.
            let mut extension = 0;
            if !root && h < 2 * self.depth.max(4) as usize {
                if depth >= 6
                    && m == tt.mv
                    && excluded == NONE
                    && tt.bound & LOWER != 0
                    && tt.depth as i32 >= depth - 3
                    && tv.abs() < WIN
                {
                    let bound = tv - 2 * depth;
                    let alt = self.search(b, h, (depth - 1) / 2, bound - 1, bound, check, cut, m);
                    if self.stopped {
                        return 0;
                    }
                    if alt < bound {
                        extension = 1;
                    } else if bound >= beta {
                        return bound;
                    }
                }
                if gives && (depth <= 5 || b.see(m, 0)) {
                    extension = 1;
                }
            }
            let d = depth - 1 + extension;
            self.previous[h + 1] = id;
            if quiet {
                quiets += 1;
            }
            let mut v;
            if n == 0 {
                v = -self.search(&child, h + 1, d, -beta, -alpha, gives, !pv && !cut, NONE);
            } else {
                let mut r = 0;
                if depth >= 3 && n >= 2 + pv as usize && !gives && (!pv || quiet) {
                    r = self.reductions[depth.min(63) as usize][n.min(63)];
                    if quiet {
                        r += cut as i32
                            - improving as i32
                            - pv as i32
                            - check as i32
                            - (hist / 4000).clamp(-2, 2);
                        if self.killers[h].contains(&m) {
                            r -= 1;
                        }
                    } else {
                        r -= 2;
                    }
                    r = r.clamp(0, d - 1);
                }
                v = -self.search(&child, h + 1, d - r, -alpha - 1, -alpha, gives, true, NONE);
                if r > 0 && v > alpha && !self.stopped {
                    v = -self.search(&child, h + 1, d, -alpha - 1, -alpha, gives, !cut, NONE);
                }
                if pv && v > alpha && v < beta && !self.stopped {
                    v = -self.search(&child, h + 1, d, -beta, -alpha, gives, false, NONE);
                }
            }
            if self.stopped {
                return 0;
            }
            if v > best {
                best = v;
                best_move = m;
                if v > alpha {
                    alpha = v;
                    if root {
                        self.root_best = m;
                    }
                    if alpha >= beta {
                        let bonus = (42 * depth * depth + 60 * depth).min(2100);
                        if quiet {
                            if self.killers[h][0] != m {
                                self.killers[h] = [m, self.killers[h][0]];
                            }
                            if prev != 0 {
                                self.hist.reply[b.side * STRIDE + prev] = m;
                            }
                        }
                        if depth > 1 || n > 0 {
                            self.hist.reward(b, prev, m, bonus);
                            for &old in &tried[..n.min(64)] {
                                if quiet || b.victim(old) != 0 {
                                    self.hist.reward(b, prev, old, -bonus);
                                }
                            }
                        }
                        break;
                    }
                }
            }
            if n < 64 {
                tried[n] = m;
            }
            n += 1;
        }
        if excluded != NONE {
            return if best == -INF { orig } else { best };
        }
        if best == -INF {
            return if check { -MATE + h as i32 } else { 0 };
        }
        let bound = if best >= beta {
            LOWER
        } else if best > orig {
            EXACT
        } else {
            UPPER
        };
        self.tt.put(b.key, h, depth, bound, best_move, best, raw);
        if !check
            && best.abs() < WIN
            && b.victim(best_move) == 0
            && best_move.promo() == 0
            && (bound == EXACT || (bound == LOWER) == (best > static_eval))
        {
            let k = b.side * 16384 + (b.pawns as usize & 16383);
            let delta = ((best - static_eval) * depth).clamp(-1000, 1000);
            self.hist.correction[k] =
                (self.hist.correction[k] as i32 + delta).clamp(-12000, 12000) as i16;
        }
        best
    }

    pub fn choose(
        &mut self,
        b: &Board,
        ply: usize,
        allowed: Vec<Move>,
        book: Option<Move>,
        budget: u64,
    ) -> Move {
        self.deadline = Instant::now() + Duration::from_millis(250);
        self.tt.age = self.tt.age.wrapping_add(1);
        self.nodes = 0;
        self.limit = budget;
        self.stopped = false;
        self.depth = 0;
        self.score = 0;
        self.played.resize(ply, 0);
        self.root = allowed;
        self.root_best = NONE;
        let mut answer = self.root[0];
        if let Some(m) = book.filter(|m| self.root.contains(m)) {
            answer = m;
        } else if self.root.len() > 1 {
            let mut stable = 0;
            for depth in 1..=64 {
                let mut delta = if depth >= 5 { 24 } else { INF };
                let mut lo = (self.score - delta).max(-INF);
                let mut hi = (self.score + delta).min(INF);
                loop {
                    let v = self.search(b, 0, depth, lo, hi, b.check(), false, NONE);
                    if self.stopped {
                        break;
                    }
                    if v <= lo {
                        lo = (v - delta).max(-INF);
                    } else if v >= hi {
                        hi = (v + delta).min(INF);
                    } else {
                        self.score = v;
                        self.depth = depth;
                        break;
                    }
                    delta += delta / 2 + 10;
                }
                if self.stopped {
                    break;
                }
                if answer == self.root_best {
                    stable += 1;
                } else {
                    stable = 0;
                }
                answer = self.root_best;
                if self.score.abs() >= WIN
                    || (depth >= 2 && crate::kpk::probe(b).is_some())
                    || self.nodes > budget * (if stable >= 3 { 35 } else { 63 }) / 100
                {
                    break;
                }
            }
            if self.root_best != NONE {
                answer = self.root_best;
            }
        }
        self.played.push(b.key);
        self.played.push(b.play(answer).unwrap().key);
        answer
    }
}
