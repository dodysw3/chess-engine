//! Alpha-beta search: iterative deepening, aspiration windows, PVS, transposition
//! table, null-move pruning, late-move reductions, futility / late-move / SEE
//! pruning, check extensions, killer and history heuristics, and quiescence.
//! Repetition and the 50-move rule are scored as draws.

use crate::board::{Board, Move, MoveList, EMPTY, F_EP};
use crate::eval::{evaluate, insufficient_material};
use crate::tables::{PAWN, QUEEN};
use std::time::{Duration, Instant};

pub const INF: i32 = 32_000;
pub const MATE: i32 = 31_000;
const MATE_BOUND: i32 = MATE - 512;
const MAX_PLY: usize = 128;
/// Approximate material values used for SEE and capture ordering.
pub const SEE_VAL: [i32; 6] = [100, 320, 330, 500, 900, 20_000];

const EXACT: u8 = 1;
const LOWER: u8 = 2;
const UPPER: u8 = 3;

#[derive(Clone, Copy, Default)]
struct TtEntry {
    key: u64,
    mv: Move,
    score: i32,
    depth: i16,
    bound: u8,
    age: u8,
}

#[derive(Clone, Copy, Debug)]
pub struct SearchResult {
    pub best: Move,
    pub score: i32,
    pub depth: i32,
    pub nodes: u64,
}

pub struct Searcher {
    tt: Vec<TtEntry>,
    age: u8,
    killers: Vec<[Move; 2]>,
    history: Vec<i32>,
    lmr: Vec<i32>,
    /// Zobrist keys of every position from the game start to the current node.
    path: Vec<u64>,
    nodes: u64,
    start: Instant,
    hard: Duration,
    stop: bool,
    root_best: Move,
    excluded: Option<Move>,
    pub verbose: bool,
}

#[inline]
fn to_tt(s: i32, ply: usize) -> i32 {
    if s >= MATE_BOUND {
        s + ply as i32
    } else if s <= -MATE_BOUND {
        s - ply as i32
    } else {
        s
    }
}

#[inline]
fn from_tt(s: i32, ply: usize) -> i32 {
    if s >= MATE_BOUND {
        s - ply as i32
    } else if s <= -MATE_BOUND {
        s + ply as i32
    } else {
        s
    }
}

/// Selection step: moves the best-scored move at or after `i` into slot `i`.
#[inline]
fn take_best(list: &mut MoveList, scores: &mut [i32; 256], i: usize) -> Move {
    let mut bi = i;
    for j in (i + 1)..list.n {
        if scores[j] > scores[bi] {
            bi = j;
        }
    }
    list.m.swap(i, bi);
    scores.swap(i, bi);
    list.m[i]
}

#[inline]
fn victim_kind(b: &Board, m: Move) -> usize {
    if m.flags & F_EP != 0 {
        PAWN
    } else {
        let p = b.mailbox[m.to as usize];
        if p == EMPTY {
            PAWN
        } else {
            p as usize % 6
        }
    }
}

fn first_legal(root: &Board, excluded: Option<Move>) -> Move {
    let mut fallback = Move::NONE;
    for m in root.legal_moves() {
        if fallback == Move::NONE {
            fallback = m;
        }
        if excluded.map_or(true, |e| !m.same(&e)) {
            return m;
        }
    }
    fallback
}

impl Searcher {
    pub fn new(tt_mb: usize) -> Searcher {
        let entries = (tt_mb * 1024 * 1024 / std::mem::size_of::<TtEntry>()).max(1024);
        let mut lmr = vec![0i32; 64 * 64];
        for d in 1..64 {
            for m in 1..64 {
                lmr[d * 64 + m] = (0.75 + (d as f64).ln() * (m as f64).ln() / 2.25) as i32;
            }
        }
        Searcher {
            tt: vec![TtEntry::default(); entries],
            age: 0,
            killers: vec![[Move::NONE; 2]; MAX_PLY],
            history: vec![0; 2 * 64 * 64],
            lmr,
            path: Vec::with_capacity(512),
            nodes: 0,
            start: Instant::now(),
            hard: Duration::from_millis(100),
            stop: false,
            root_best: Move::NONE,
            excluded: None,
            verbose: false,
        }
    }

    #[inline]
    fn tt_index(&self, key: u64) -> usize {
        ((key as u128 * self.tt.len() as u128) >> 64) as usize
    }

    #[inline]
    fn tt_probe(&self, key: u64) -> Option<TtEntry> {
        let e = self.tt[self.tt_index(key)];
        if e.key == key && e.bound != 0 {
            Some(e)
        } else {
            None
        }
    }

    fn tt_store(&mut self, key: u64, mv: Move, score: i32, depth: i32, bound: u8) {
        let idx = self.tt_index(key);
        let age = self.age;
        let e = &mut self.tt[idx];
        // Within one search, do not overwrite a much deeper entry for another position.
        if e.age == age && e.key != key && e.bound != 0 && e.depth as i32 > depth + 2 {
            return;
        }
        let keep = if e.key == key && mv == Move::NONE { e.mv } else { mv };
        *e = TtEntry { key, mv: keep, score, depth: depth as i16, bound, age };
    }

    #[inline]
    fn hist_index(side: usize, m: Move) -> usize {
        (side * 64 + m.from as usize) * 64 + m.to as usize
    }

    #[inline]
    fn bump(&mut self, idx: usize, bonus: i32) {
        let h = self.history[idx];
        self.history[idx] = h + bonus - h * bonus.abs() / 16_384;
    }

    #[inline]
    fn tick(&mut self) {
        self.nodes += 1;
        if self.nodes & 1023 == 0 && self.start.elapsed() >= self.hard {
            self.stop = true;
        }
    }

    /// True if the current position occurred earlier on the path / in game history.
    fn is_repetition(&self, b: &Board) -> bool {
        let n = self.path.len();
        let cur = self.path[n - 1];
        let lim = (b.halfmove as usize).min(n - 1);
        let mut d = 2;
        while d <= lim {
            if self.path[n - 1 - d] == cur {
                return true;
            }
            d += 2;
        }
        false
    }

    fn score_moves(&self, b: &Board, list: &MoveList, tt_move: Move, ply: usize, out: &mut [i32; 256]) {
        let killers = if ply < MAX_PLY { self.killers[ply] } else { [Move::NONE; 2] };
        for i in 0..list.n {
            let m = list.m[i];
            out[i] = if tt_move != Move::NONE && m.same(&tt_move) {
                10_000_000
            } else if m.is_capture() {
                let victim = victim_kind(b, m);
                let attacker = b.mailbox[m.from as usize] as usize % 6;
                let see = b.see(m);
                if see >= 0 {
                    4_000_000 + SEE_VAL[victim] * 8 - SEE_VAL[attacker] / 8
                } else {
                    -1_000_000 + see
                }
            } else if m.promo != 0 {
                if m.promo as usize == QUEEN {
                    3_900_000
                } else {
                    -200_000
                }
            } else if m.same(&killers[0]) {
                3_800_000
            } else if m.same(&killers[1]) {
                3_700_000
            } else {
                self.history[Self::hist_index(b.side, m)]
            };
        }
    }

    fn update_quiet(&mut self, side: usize, ply: usize, depth: i32, m: Move, tried: &[Move]) {
        if ply < MAX_PLY {
            let k = &mut self.killers[ply];
            if !m.same(&k[0]) {
                k[1] = k[0];
                k[0] = m;
            }
        }
        let bonus = (depth * depth).min(1200);
        let idx = Self::hist_index(side, m);
        self.bump(idx, bonus);
        for &t in tried {
            let i = Self::hist_index(side, t);
            self.bump(i, -bonus);
        }
    }

    fn aspiration(&mut self, root: &Board, depth: i32, prev: i32) -> i32 {
        let mut delta = 25;
        let mut alpha = (prev - delta).max(-INF);
        let mut beta = (prev + delta).min(INF);
        loop {
            let s = self.negamax(root, alpha, beta, depth, 0, false);
            if self.stop {
                return s;
            }
            if s <= alpha {
                beta = (alpha + beta) / 2;
                alpha = (alpha - delta).max(-INF);
            } else if s >= beta {
                beta = (beta + delta).min(INF);
            } else {
                return s;
            }
            delta += delta / 2;
        }
    }

    fn negamax(&mut self, b: &Board, mut alpha: i32, mut beta: i32, depth: i32, ply: usize, allow_null: bool) -> i32 {
        self.tick();
        if self.stop {
            return 0;
        }
        if ply > 0 {
            if self.is_repetition(b) || b.halfmove >= 100 || insufficient_material(b) {
                return 0;
            }
            alpha = alpha.max(-MATE + ply as i32);
            beta = beta.min(MATE - ply as i32 - 1);
            if alpha >= beta {
                return alpha;
            }
        }
        if depth <= 0 {
            return self.qsearch(b, alpha, beta, ply);
        }
        if ply >= MAX_PLY - 1 {
            return evaluate(b);
        }

        let pv = beta - alpha > 1;
        let in_check = b.in_check();
        let key = b.key;

        let mut tt_move = Move::NONE;
        if let Some(e) = self.tt_probe(key) {
            tt_move = e.mv;
            if ply > 0 && !pv && e.depth as i32 >= depth {
                let s = from_tt(e.score, ply);
                let cut = match e.bound {
                    EXACT => true,
                    LOWER => s >= beta,
                    UPPER => s <= alpha,
                    _ => false,
                };
                if cut {
                    return s;
                }
            }
        }

        let static_eval = if in_check { 0 } else { evaluate(b) };
        if !pv && !in_check && ply > 0 {
            if depth <= 6 && static_eval - 85 * depth >= beta {
                return static_eval;
            }
            if allow_null && depth >= 3 && static_eval >= beta && b.has_non_pawn(b.side) {
                let r = 3 + depth / 4 + ((static_eval - beta) / 200).min(3);
                let nb = b.make_null();
                self.path.push(nb.key);
                let score = -self.negamax(&nb, -beta, -beta + 1, depth - 1 - r, ply + 1, false);
                self.path.pop();
                if self.stop {
                    return 0;
                }
                if score >= beta {
                    return if score >= MATE_BOUND { beta } else { score };
                }
            }
        }

        let mut list = MoveList::new();
        b.gen_moves(&mut list, false);
        let mut scores = [0i32; 256];
        self.score_moves(b, &list, tt_move, ply, &mut scores);

        let orig_alpha = alpha;
        let mut best = -INF;
        let mut best_move = Move::NONE;
        let mut legal = 0i32;
        let mut quiets = [Move::NONE; 64];
        let mut nq = 0usize;

        let n_moves = list.n;
        for idx in 0..n_moves {
            let m = take_best(&mut list, &mut scores, idx);
            if ply == 0 {
                if let Some(ex) = self.excluded {
                    if m.same(&ex) {
                        continue;
                    }
                }
            }
            let Some(nb) = b.legal_child(m) else { continue };
            legal += 1;

            let capture = m.is_capture();
            let promo = m.promo != 0;
            let quiet = !capture && !promo;
            let gives_check = nb.in_check();

            if !pv && !in_check && ply > 0 && best_move != Move::NONE && !gives_check {
                if quiet && depth <= 3 && static_eval + 100 + 90 * depth <= alpha {
                    continue;
                }
                if quiet && depth <= 4 && legal > 3 + depth * depth {
                    continue;
                }
                if capture && !promo && depth <= 4 && b.see(m) < -60 * depth {
                    continue;
                }
            }

            let new_depth = depth - 1 + gives_check as i32;
            self.path.push(nb.key);
            let mut score;
            if legal == 1 {
                score = -self.negamax(&nb, -beta, -alpha, new_depth, ply + 1, true);
            } else {
                let mut red = 0;
                if depth >= 3 && quiet && !in_check && !gives_check {
                    red = self.lmr[(depth.min(63) as usize) * 64 + legal.min(63) as usize];
                    if !pv {
                        red += 1;
                    }
                    red -= self.history[Self::hist_index(b.side, m)] / 4000;
                    red = red.max(0).min((new_depth - 1).max(0));
                }
                score = -self.negamax(&nb, -alpha - 1, -alpha, new_depth - red, ply + 1, true);
                if score > alpha && red > 0 {
                    score = -self.negamax(&nb, -alpha - 1, -alpha, new_depth, ply + 1, true);
                }
                if score > alpha && score < beta {
                    score = -self.negamax(&nb, -beta, -alpha, new_depth, ply + 1, true);
                }
            }
            self.path.pop();
            if self.stop {
                return 0;
            }

            if score > best {
                best = score;
                best_move = m;
                if ply == 0 {
                    self.root_best = m;
                }
                if score > alpha {
                    alpha = score;
                    if alpha >= beta {
                        if quiet {
                            self.update_quiet(b.side, ply, depth, m, &quiets[..nq]);
                        }
                        break;
                    }
                }
            }
            if quiet && nq < quiets.len() {
                quiets[nq] = m;
                nq += 1;
            }
        }

        if legal == 0 {
            return if in_check { -MATE + ply as i32 } else { 0 };
        }
        let bound = if best >= beta {
            LOWER
        } else if best > orig_alpha {
            EXACT
        } else {
            UPPER
        };
        self.tt_store(key, best_move, to_tt(best, ply), depth, bound);
        best
    }

    fn qsearch(&mut self, b: &Board, mut alpha: i32, beta: i32, ply: usize) -> i32 {
        self.tick();
        if self.stop {
            return 0;
        }
        if ply >= MAX_PLY - 1 {
            return evaluate(b);
        }
        let in_check = b.in_check();
        let stand = if in_check { -INF } else { evaluate(b) };
        let mut best;
        if !in_check {
            if stand >= beta {
                return stand;
            }
            if stand > alpha {
                alpha = stand;
            }
            best = stand;
        } else {
            best = -MATE + ply as i32;
        }

        let mut list = MoveList::new();
        b.gen_moves(&mut list, !in_check);
        let mut scores = [0i32; 256];
        for i in 0..list.n {
            let m = list.m[i];
            scores[i] = if m.is_capture() {
                let attacker = b.mailbox[m.from as usize] as usize % 6;
                4_000_000 + SEE_VAL[victim_kind(b, m)] * 8 - SEE_VAL[attacker] / 8
            } else if m.promo != 0 {
                3_900_000
            } else {
                self.history[Self::hist_index(b.side, m)]
            };
        }

        let mut legal = 0;
        for idx in 0..list.n {
            let m = take_best(&mut list, &mut scores, idx);
            if !in_check && m.is_capture() {
                if stand + SEE_VAL[victim_kind(b, m)] + 150 < alpha {
                    continue;
                }
                if b.see(m) < 0 {
                    continue;
                }
            }
            let Some(nb) = b.legal_child(m) else { continue };
            legal += 1;
            self.path.push(nb.key);
            let score = -self.qsearch(&nb, -beta, -alpha, ply + 1);
            self.path.pop();
            if self.stop {
                return 0;
            }
            if score > best {
                best = score;
                if score > alpha {
                    alpha = score;
                    if alpha >= beta {
                        break;
                    }
                }
            }
        }
        if in_check && legal == 0 {
            return -MATE + ply as i32;
        }
        best
    }

    /// Searches `root` (whose key must be the last element of `history`) until
    /// `hard` elapses. `excluded` is a move the runner rejected and must not be replayed.
    pub fn search(&mut self, root: &Board, history: &[u64], hard: Duration, excluded: Option<Move>) -> SearchResult {
        self.start = Instant::now();
        self.hard = hard;
        self.stop = false;
        self.nodes = 0;
        self.excluded = excluded;
        self.age = self.age.wrapping_add(1);
        self.path.clear();
        self.path.extend_from_slice(history);
        if self.path.last() != Some(&root.key) {
            self.path.push(root.key);
        }

        let mut best = first_legal(root, excluded);
        self.root_best = best;
        let mut result = SearchResult { best, score: 0, depth: 0, nodes: 0 };
        let mut prev_score = 0;
        let mut stable = 0;
        for depth in 1..(MAX_PLY as i32 - 4) {
            let iter_start = Instant::now();
            let score = if depth >= 5 {
                self.aspiration(root, depth, prev_score)
            } else {
                self.negamax(root, -INF, INF, depth, 0, false)
            };
            if self.stop {
                break;
            }
            best = self.root_best;
            prev_score = score;
            stable = if best == result.best { stable + 1 } else { 0 };
            result = SearchResult { best, score, depth, nodes: self.nodes };
            let elapsed = self.start.elapsed();
            let iter = iter_start.elapsed();
            if self.verbose {
                eprintln!(
                    "depth {:>2} score {:>6} nodes {:>10} time {:>6} ms best {}",
                    depth,
                    score,
                    self.nodes,
                    elapsed.as_millis(),
                    crate::uci_move(best)
                );
            }
            if elapsed + iter * 2 >= self.hard {
                break;
            }
            // Easy move: the same best move for several iterations and half the budget spent.
            if depth >= 6 && stable >= 6 && elapsed >= self.hard / 2 {
                break;
            }
        }
        result.nodes = self.nodes;
        result
    }
}
