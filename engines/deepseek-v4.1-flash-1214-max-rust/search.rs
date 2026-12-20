use std::time::{Duration, Instant};

use crate::board::*;
use crate::eval::evaluate;
use crate::tables::*;

pub const MATE: i32 = 30000;
pub const MATE_IN_MAX: i32 = MATE - 256;
pub const INF: i32 = 32000;
pub const MAX_PLY: usize = 128;
const MAX_DEPTH: i32 = 64;

const FLAG_EXACT: u8 = 1;
const FLAG_LOWER: u8 = 2;
const FLAG_UPPER: u8 = 3;

#[derive(Clone, Copy, Default)]
struct Entry {
    key: u64,
    mv: u16,
    score: i16,
    depth: i8,
    flag: u8,
    age: u8,
}

struct RootMove {
    mv: Move,
    score: i32,
}

struct RootResult {
    score: i32,
    best: Move,
    completed: usize,
    fail_low: bool,
    fail_high: bool,
}

pub struct Engine {
    tt: Vec<[Entry; 2]>,
    pub game_hashes: Vec<u64>,
    killers: [[Move; 2]; MAX_PLY],
    history: [[[i32; 64]; 64]; 2],
    counter: [[Move; 64]; 12],
    search_hashes: Vec<u64>,
    nodes: u64,
    qnodes: u64,
    tt_hits: u64,
    stopped: bool,
    deadline: Instant,
    age: u8,
    budget_ms: u64,
    total_think_ms: u64,
    pub last_depth: i32,
    pub last_score: i32,
    depth_limit: i32,
    prev_root_pawns: Option<[u64; 2]>,
    prev_root_pieces: u32,
    root_halfmove: u16,
}

impl Engine {
    pub fn new(budget_ms: u64) -> Engine {
        let tt = vec![[Entry::default(); 2]; 1 << 21];
        Engine {
            tt,
            game_hashes: Vec::with_capacity(512),
            killers: [[Move::NONE; 2]; MAX_PLY],
            history: [[[0i32; 64]; 64]; 2],
            counter: [[Move::NONE; 64]; 12],
            search_hashes: Vec::with_capacity(512),
            nodes: 0,
            qnodes: 0,
            tt_hits: 0,
            stopped: false,
            deadline: Instant::now(),
            age: 1,
            budget_ms,
            total_think_ms: 0,
            last_depth: 0,
            last_score: 0,
            depth_limit: MAX_DEPTH,
            prev_root_pawns: None,
            prev_root_pieces: 0,
            root_halfmove: 0,
        }
    }

    pub fn reset_game(&mut self) {
        self.game_hashes.clear();
        self.search_hashes.clear();
        self.prev_root_pawns = None;
        self.prev_root_pieces = 0;
        self.root_halfmove = 0;
    }

    pub fn set_depth_limit(&mut self, depth: i32) {
        self.depth_limit = depth.max(1).min(MAX_DEPTH);
    }

    pub fn nodes(&self) -> u64 {
        self.nodes
    }

    pub fn qnodes(&self) -> u64 {
        self.qnodes
    }

    pub fn tt_hits(&self) -> u64 {
        self.tt_hits
    }

    fn move_budget(&self) -> u64 {
        let t = self.total_think_ms;
        let b = if t > 110_000 {
            15
        } else if t > 102_000 {
            40
        } else if t > 90_000 {
            120
        } else if t > 75_000 {
            300
        } else {
            self.budget_ms
        };
        b.max(5)
    }

    pub fn choose(&mut self, board: &mut Board) -> Move {
        let budget = self.move_budget();
        let start = Instant::now();
        self.deadline = start + Duration::from_millis(budget);
        self.stopped = false;
        self.nodes = 0;
        self.qnodes = 0;
        self.tt_hits = 0;
        self.age = self.age.wrapping_add(1);
        if self.age == 0 {
            self.age = 1;
        }
        for k in self.killers.iter_mut() {
            *k = [Move::NONE; 2];
        }

        // The runner's FEN only has four fields, so the halfmove clock must be
        // tracked here. Between two roots both sides have moved twice; any
        // pawn move changes a pawn bitboard and any capture reduces the piece
        // count, so those are detectable exactly from the board snapshots.
        let pawns = [board.bb[PAWN], board.bb[PAWN + 6]];
        let pieces = board.all.count_ones();
        match self.prev_root_pawns {
            Some(prev) => {
                if prev != pawns || pieces < self.prev_root_pieces {
                    self.root_halfmove = 0;
                } else {
                    self.root_halfmove = self.root_halfmove.saturating_add(2).min(200);
                }
            }
            None => {
                self.root_halfmove = board.halfmove.min(100);
            }
        }
        board.halfmove = self.root_halfmove;
        self.prev_root_pawns = Some(pawns);
        self.prev_root_pieces = pieces;

        if self.game_hashes.last().copied() != Some(board.hash) {
            self.game_hashes.push(board.hash);
            if self.game_hashes.len() > 1024 {
                let drain = self.game_hashes.len() - 1024;
                self.game_hashes.drain(0..drain);
            }
        }
        self.search_hashes.clear();
        self.search_hashes.extend_from_slice(&self.game_hashes);

        let root_in_check = board.in_check(board.side);
        let legal = board.generate_legal_moves_checked(root_in_check);
        if legal.len == 0 {
            return Move::NONE;
        }
        let best = self.think_root(board, &legal, root_in_check);
        self.total_think_ms += start.elapsed().as_millis() as u64;

        if best != Move::NONE {
            let undo = board.make_move(best);
            let next_hash = board.hash;
            board.unmake_move(best, undo);
            if self.game_hashes.last().copied() != Some(next_hash) {
                self.game_hashes.push(next_hash);
            }
            if self.game_hashes.len() > 1024 {
                let drain = self.game_hashes.len() - 1024;
                self.game_hashes.drain(0..drain);
            }
        }
        best
    }

    fn think_root(&mut self, board: &mut Board, legal: &MoveList, _root_in_check: bool) -> Move {
        let mut roots: Vec<RootMove> = legal
            .iter()
            .map(|mv| RootMove { mv, score: 0 })
            .collect();
        let tt_move = self.tt_move(board.hash);
        for r in roots.iter_mut() {
            r.score = self.score_move(board, r.mv, tt_move, 0, Move::NONE);
        }
        roots.sort_by(|a, b| b.score.cmp(&a.score));

        let mut best = roots[0].mv;
        let mut prev_score = 0i32;
        for depth in 1..=MAX_DEPTH.min(self.depth_limit) {
            if self.stopped {
                break;
            }
            if depth > 1 {
                roots.sort_by(|a, b| b.score.cmp(&a.score));
            }
            let use_asp = depth >= 5 && prev_score.abs() < MATE_IN_MAX;
            let alpha = if use_asp {
                (prev_score - 40).max(-INF + 1)
            } else {
                -INF
            };
            let beta = if use_asp {
                (prev_score + 40).min(INF - 1)
            } else {
                INF
            };
            let mut res = self.search_root_window(board, &mut roots, depth, alpha, beta);
            if !self.stopped && res.completed > 0 && (res.fail_low || res.fail_high) {
                roots.sort_by(|a, b| b.score.cmp(&a.score));
                res = self.search_root_window(board, &mut roots, depth, -INF, INF);
            }
            if self.stopped || res.completed == 0 || res.fail_low || res.fail_high {
                break;
            }
            best = res.best;
            self.last_depth = depth;
            self.last_score = res.score;
            prev_score = res.score;
            if res.score.abs() > MATE_IN_MAX {
                break;
            }
        }
        best
    }

    fn search_root_window(
        &mut self,
        board: &mut Board,
        roots: &mut Vec<RootMove>,
        depth: i32,
        alpha_in: i32,
        beta: i32,
    ) -> RootResult {
        let mut alpha = alpha_in;
        let mut iter_best = roots[0].mv;
        let mut iter_score = -INF;
        let mut completed = 0usize;
        let mut fail_high = false;

        for i in 0..roots.len() {
            if self.stopped || Instant::now() >= self.deadline {
                self.stopped = true;
                break;
            }
            let mv = roots[i].mv;
            let undo = board.make_move(mv);
            self.search_hashes.push(board.hash);
            let gives_check = board.in_check(board.side);
            let ext = if gives_check && depth <= 6 { 1 } else { 0 };
            let nd = depth - 1 + ext;
            let score;
            if depth == 1 || i == 0 {
                score = -self.negamax(
                    board, nd, -beta, -alpha, 1, true, true, gives_check, mv,
                );
            } else {
                let mut s = -self.negamax(
                    board, nd, -alpha - 1, -alpha, 1, false, true, gives_check, mv,
                );
                if s > alpha && !self.stopped {
                    s = -self.negamax(
                        board, nd, -beta, -alpha, 1, true, true, gives_check, mv,
                    );
                }
                score = s;
            }
            self.search_hashes.pop();
            board.unmake_move(mv, undo);
            if self.stopped {
                break;
            }
            completed += 1;
            roots[i].score = score;
            if score > iter_score {
                iter_score = score;
                iter_best = mv;
            }
            if score > alpha {
                alpha = score;
            }
            if score >= beta {
                fail_high = true;
                break;
            }
        }

        RootResult {
            score: iter_score,
            best: iter_best,
            completed,
            fail_low: completed > 0 && iter_score <= alpha_in,
            fail_high,
        }
    }

    fn negamax(
        &mut self,
        board: &mut Board,
        mut depth: i32,
        mut alpha: i32,
        mut beta: i32,
        ply: usize,
        is_pv: bool,
        allow_null: bool,
        in_check: bool,
        prev_move: Move,
    ) -> i32 {
        if self.stopped {
            return 0;
        }
        self.nodes += 1;
        self.check_time();
        if self.stopped {
            return 0;
        }
        if ply >= MAX_PLY - 1 {
            return evaluate(board);
        }
        if ply > 0 {
            if self.is_repetition(100) {
                return 0;
            }
            if board.halfmove >= 100 {
                return 0;
            }
            if board.insufficient_material() {
                return 0;
            }
        }

        if depth <= 0 {
            return self.qsearch(board, alpha, beta, ply, 0, in_check);
        }

        let m = MATE - ply as i32;
        if alpha < -m {
            alpha = -m;
        }
        if beta > m {
            beta = m;
        }
        if alpha >= beta {
            return alpha;
        }

        let mut tt_move = Move::NONE;
        if let Some(e) = self.probe(board.hash) {
            tt_move = Move(e.mv);
            if ply > 0 && e.depth as i32 >= depth {
                let mut score = e.score as i32;
                if score > MATE_IN_MAX {
                    score -= ply as i32;
                } else if score < -MATE_IN_MAX {
                    score += ply as i32;
                }
                let cut = match e.flag {
                    FLAG_EXACT => true,
                    FLAG_LOWER => score >= beta,
                    FLAG_UPPER => score <= alpha,
                    _ => false,
                };
                if cut {
                    self.tt_hits += 1;
                    return score;
                }
            }
        }


        let static_eval = if in_check { -INF } else { evaluate(board) };

        if !in_check && !is_pv {
            if depth <= 6
                && static_eval - 80 * depth >= beta
                && beta.abs() < MATE_IN_MAX
            {
                return static_eval;
            }
            if depth <= 3
                && static_eval + 300 * depth <= alpha
                && alpha.abs() < MATE_IN_MAX
            {
                let score = self.qsearch(board, alpha, beta, ply, 0, false);
                if score <= alpha {
                    return score;
                }
            }
        }

        if !is_pv
            && !in_check
            && depth >= 3
            && allow_null
            && static_eval >= beta
            && beta.abs() < MATE_IN_MAX
            && board.has_non_pawn_material(board.side)
        {
            let r = 2 + depth / 6;
            let undo = board.make_null();
            self.search_hashes.push(board.hash);
            let child_in_check = board.in_check(board.side);
            let score = -self.negamax(
                board,
                depth - 1 - r,
                -beta,
                -beta + 1,
                ply + 1,
                false,
                false,
                child_in_check,
                Move::NONE,
            );
            self.search_hashes.pop();
            board.unmake_null(undo);
            if self.stopped {
                return 0;
            }
            if score >= beta {
                return if score > MATE_IN_MAX { beta } else { score };
            }
        }

        let mut moves = board.generate_legal_moves_checked(in_check);
        if moves.len == 0 {
            return if in_check { -MATE + ply as i32 } else { 0 };
        }

        let t = tables();
        let mut scores = [std::mem::MaybeUninit::<i32>::uninit(); 256];
        for i in 0..moves.len {
            scores[i].write(self.score_move(board, moves.get(i), tt_move, ply, prev_move));
        }

        let us = board.side as usize;
        let alpha_orig = alpha;
        let mut best = -INF;
        let mut best_move = Move::NONE;
        let mut searched = 0usize;

        for i in 0..moves.len {
            let mut bi = i;
            for j in (i + 1)..moves.len {
                if unsafe { scores[j].assume_init() } > unsafe { scores[bi].assume_init() } {
                    bi = j;
                }
            }
            if bi != i {
                moves.swap(i, bi);
                unsafe {
                    let a = scores[i].assume_init();
                    let b = scores[bi].assume_init();
                    scores[i].write(b);
                    scores[bi].write(a);
                }
            }
            let mv = moves.get(i);
            if self.stopped {
                return 0;
            }
            let is_quiet = !board.is_capture(mv) && !mv.is_promotion();
            if !in_check
                && searched > 0
                && is_quiet
                && alpha.abs() < MATE_IN_MAX
            {
                let futility = !is_pv && depth <= 4 && static_eval + 90 * depth + 90 <= alpha;
                let lmp = !is_pv
                    && depth <= 6
                    && searched >= (4 + 2 * depth * depth) as usize;
                if (futility || lmp) && !board.gives_check(mv) {
                    continue;
                }
            }
            if !in_check
                && !is_pv
                && depth <= 5
                && searched > 0
                && !is_quiet
                && !mv.is_promotion()
                && alpha.abs() < MATE_IN_MAX
                && see(board, mv) < 0
            {
                continue;
            }

            let from = mv.from() as usize;
            let to = mv.to() as usize;
            let undo = board.make_move(mv);
            self.search_hashes.push(board.hash);
            let gives_check = board.in_check(board.side);
            let ext = if gives_check && depth <= 6 { 1 } else { 0 };
            let nd = depth - 1 + ext;

            let score;
            if searched == 0 {
                score = -self.negamax(
                    board, nd, -beta, -alpha, ply + 1, is_pv, true, gives_check, mv,
                );
            } else {
                let mut reduction = 0i32;
                if depth >= 3 && !in_check && is_quiet && searched >= 3 && !gives_check {
                    let di = depth.min(63) as usize;
                    let mi = searched.min(63) as usize;
                    reduction = t.lmr[di][mi] as i32;
                    if !is_pv {
                        reduction += 1;
                    }
                    if mv == self.killers[ply][0] || mv == self.killers[ply][1] {
                        reduction -= 1;
                    }
                    if self.history[us][from][to] > 8_000 {
                        reduction -= 1;
                    }
                    reduction = reduction.max(0);
                    if reduction >= nd {
                        reduction = nd - 1;
                    }
                    reduction = reduction.max(0);
                }
                let mut s = -self.negamax(
                    board,
                    nd - reduction,
                    -alpha - 1,
                    -alpha,
                    ply + 1,
                    false,
                    true,
                    gives_check,
                    mv,
                );
                if s > alpha && reduction > 0 && !self.stopped {
                    s = -self.negamax(
                        board,
                        nd,
                        -alpha - 1,
                        -alpha,
                        ply + 1,
                        false,
                        true,
                        gives_check,
                        mv,
                    );
                }
                if s > alpha && is_pv && !self.stopped {
                    s = -self.negamax(
                        board, nd, -beta, -alpha, ply + 1, true, true, gives_check, mv,
                    );
                }
                score = s;
            }
            self.search_hashes.pop();
            board.unmake_move(mv, undo);
            if self.stopped {
                return 0;
            }
            searched += 1;

            if score > best {
                best = score;
                best_move = mv;
            }
            if score > alpha {
                alpha = score;
                if alpha >= beta {
                    if is_quiet {
                        if self.killers[ply][0] != mv {
                            self.killers[ply][1] = self.killers[ply][0];
                            self.killers[ply][0] = mv;
                        }
                        let bonus = (depth * depth).max(1);
                        self.bump_history(us, from, to, bonus);
                        if prev_move.0 != 0 {
                            let pc = board.piece_at(prev_move.to() as usize);
                            if pc != EMPTY {
                                self.counter[pc as usize][prev_move.to() as usize] = mv;
                            }
                        }
                    }
                    break;
                }
            }
        }

        let flag = if best >= beta {
            FLAG_LOWER
        } else if best > alpha_orig {
            FLAG_EXACT
        } else {
            FLAG_UPPER
        };
        self.store_tt(board.hash, depth, best, flag, best_move, ply);
        best
    }

    fn qsearch(
        &mut self,
        board: &mut Board,
        mut alpha: i32,
        mut beta: i32,
        ply: usize,
        qply: i32,
        in_check: bool,
    ) -> i32 {
        if self.stopped {
            return 0;
        }
        self.nodes += 1;
        self.qnodes += 1;
        self.check_time();
        if self.stopped {
            return 0;
        }
        if ply >= MAX_PLY - 1 || qply >= 64 {
            return evaluate(board);
        }
        if board.halfmove >= 100 || board.insufficient_material() {
            return 0;
        }

        let m = MATE - ply as i32;
        if alpha < -m {
            alpha = -m;
        }
        if beta > m {
            beta = m;
        }
        if alpha >= beta {
            return alpha;
        }
        let alpha_orig = alpha;

        let mut tt_move = Move::NONE;
        if let Some(e) = self.probe(board.hash) {
            tt_move = Move(e.mv);
            if e.depth == 0 {
                let mut score = e.score as i32;
                if score > MATE_IN_MAX {
                    score -= ply as i32;
                } else if score < -MATE_IN_MAX {
                    score += ply as i32;
                }
                let cut = match e.flag {
                    FLAG_EXACT => true,
                    FLAG_LOWER => score >= beta,
                    FLAG_UPPER => score <= alpha,
                    _ => false,
                };
                if cut {
                    self.tt_hits += 1;
                    return score;
                }
            }
        }

        if in_check {
            let mut moves = board.generate_legal_moves_checked(true);
            if moves.len == 0 {
                return -MATE + ply as i32;
            }
            let mut scores = [std::mem::MaybeUninit::<i32>::uninit(); 256];
            for i in 0..moves.len {
                let mut sc = self.qscore(board, moves.get(i));
                if moves.get(i) == tt_move {
                    sc += 2_000_000;
                }
                scores[i].write(sc);
            }
            let mut best = -INF;
            let mut best_move = Move::NONE;
            for i in 0..moves.len {
                let mut bi = i;
                for j in (i + 1)..moves.len {
                    if unsafe { scores[j].assume_init() } > unsafe { scores[bi].assume_init() } {
                        bi = j;
                    }
                }
                if bi != i {
                    moves.swap(i, bi);
                    unsafe {
                        let a = scores[i].assume_init();
                        let b = scores[bi].assume_init();
                        scores[i].write(b);
                        scores[bi].write(a);
                    }
                }
                if self.stopped {
                    return 0;
                }
                let mv = moves.get(i);
                let undo = board.make_move(mv);
                self.search_hashes.push(board.hash);
                let child_in_check = board.in_check(board.side);
                let score = -self.qsearch(
                    board, -beta, -alpha, ply + 1, qply + 1, child_in_check,
                );
                self.search_hashes.pop();
                board.unmake_move(mv, undo);
                if self.stopped {
                    return 0;
                }
                if score > best {
                    best = score;
                    best_move = mv;
                }
                if score > alpha {
                    alpha = score;
                }
                if alpha >= beta {
                    break;
                }
            }
            let flag = if best >= beta {
                FLAG_LOWER
            } else if best > alpha_orig {
                FLAG_EXACT
            } else {
                FLAG_UPPER
            };
            self.store_tt(board.hash, 0, best, flag, best_move, ply);
            return best;
        }

        let stand = evaluate(board);
        if stand >= beta {
            self.store_tt(board.hash, 0, stand, FLAG_LOWER, Move::NONE, ply);
            return stand;
        }
        if stand > alpha {
            alpha = stand;
        }
        let mut best = stand;
        let mut best_move = Move::NONE;

        let mut moves = board.generate_legal_captures_checked(false);
        let mut scores = [std::mem::MaybeUninit::<i32>::uninit(); 256];
        for i in 0..moves.len {
            let mut sc = self.qscore(board, moves.get(i));
            if moves.get(i) == tt_move {
                sc += 2_000_000;
            }
            scores[i].write(sc);
        }
        for i in 0..moves.len {
            let mut bi = i;
            for j in (i + 1)..moves.len {
                if unsafe { scores[j].assume_init() } > unsafe { scores[bi].assume_init() } {
                    bi = j;
                }
            }
            if bi != i {
                moves.swap(i, bi);
                unsafe {
                    let a = scores[i].assume_init();
                    let b = scores[bi].assume_init();
                    scores[i].write(b);
                    scores[bi].write(a);
                }
            }
            if self.stopped {
                return 0;
            }
            let mv = moves.get(i);
            let promo = mv.is_promotion();
            if !promo {
                let victim_val = if mv.kind() == KIND_EP {
                    PIECE_VALUE[PAWN]
                } else {
                    let pc = board.piece_at(mv.to() as usize);
                    if pc == EMPTY {
                        0
                    } else {
                        PIECE_VALUE[(pc % 6) as usize]
                    }
                };
                if stand + victim_val + 200 < alpha {
                    continue;
                }
                if see(board, mv) < 0 {
                    continue;
                }
            }
            let undo = board.make_move(mv);
            self.search_hashes.push(board.hash);
            let child_in_check = board.in_check(board.side);
            let score = -self.qsearch(
                board, -beta, -alpha, ply + 1, qply + 1, child_in_check,
            );
            self.search_hashes.pop();
            board.unmake_move(mv, undo);
            if self.stopped {
                return 0;
            }
            if score > best {
                best = score;
                best_move = mv;
            }
            if score > alpha {
                alpha = score;
            }
            if alpha >= beta {
                break;
            }
        }
        let flag = if best >= beta {
            FLAG_LOWER
        } else if best > alpha_orig {
            FLAG_EXACT
        } else {
            FLAG_UPPER
        };
        self.store_tt(board.hash, 0, best, flag, best_move, ply);
        best
    }

    fn qscore(&self, board: &Board, mv: Move) -> i32 {
        let kind = mv.kind();
        let mut s = 0i32;
        if kind == KIND_EP {
            s = PIECE_VALUE[PAWN] * 16 - PIECE_VALUE[PAWN];
        } else {
            let pc = board.piece_at(mv.to() as usize);
            if pc != EMPTY {
                let victim = (pc % 6) as usize;
                let attacker = board.piece_type_at(mv.from() as usize);
                if attacker < 6 {
                    s = PIECE_VALUE[victim] * 16 - PIECE_VALUE[attacker];
                }
            }
        }
        if kind >= KIND_PROMO_N {
            s += 1_000_000 + PIECE_VALUE[(kind - KIND_PROMO_N + 1) as usize];
        }
        if kind == KIND_CASTLE {
            s -= 100_000;
        }
        s
    }

    fn score_move(
        &self,
        board: &Board,
        mv: Move,
        tt_move: Move,
        ply: usize,
        prev_move: Move,
    ) -> i32 {
        if tt_move.0 != 0 && mv == tt_move {
            return 1_000_000_000;
        }
        let kind = mv.kind();
        let from = mv.from() as usize;
        let to = mv.to() as usize;
        let victim = if kind == KIND_EP {
            Some(PAWN)
        } else {
            let pc = board.piece_at(to);
            if pc == EMPTY {
                None
            } else {
                Some((pc % 6) as usize)
            }
        };
        if kind >= KIND_PROMO_N {
            let promo = (kind - KIND_PROMO_N + 1) as usize;
            let mut s = 20_000_000 + PIECE_VALUE[promo];
            if let Some(v) = victim {
                s += PIECE_VALUE[v];
            }
            return s;
        }
        if let Some(v) = victim {
            let attacker = board.piece_type_at(from);
            let a = if attacker < 6 {
                PIECE_VALUE[attacker]
            } else {
                0
            };
            return 10_000_000 + PIECE_VALUE[v] * 16 - a;
        }
        if kind == KIND_CASTLE {
            return 5_500_000;
        }
        if mv == self.killers[ply][0] {
            return 5_000_000;
        }
        if mv == self.killers[ply][1] {
            return 4_900_000;
        }
        if prev_move.0 != 0 {
            let pc = board.piece_at(prev_move.to() as usize);
            if pc != EMPTY && self.counter[pc as usize][prev_move.to() as usize] == mv {
                return 4_800_000;
            }
        }
        let us = board.side as usize;
        4_000_000 + self.history[us][from][to].clamp(0, 1_000_000)
    }

    #[inline]
    fn check_time(&mut self) {
        if self.nodes & 1023 == 0 && Instant::now() >= self.deadline {
            self.stopped = true;
        }
    }

    fn is_repetition(&self, max_back: usize) -> bool {
        let n = self.search_hashes.len();
        if n < 3 {
            return false;
        }
        let cur = self.search_hashes[n - 1];
        let limit = max_back.min(100).min(n - 1);
        let mut diff = 2usize;
        while diff <= limit {
            if self.search_hashes[n - 1 - diff] == cur {
                return true;
            }
            diff += 2;
        }
        false
    }

    fn bump_history(&mut self, us: usize, from: usize, to: usize, bonus: i32) {
        self.history[us][from][to] += bonus;
        if self.history[us][from][to] > 1_000_000 {
            for c in 0..2 {
                for f in 0..64 {
                    for t in 0..64 {
                        self.history[c][f][t] /= 2;
                    }
                }
            }
        }
    }

    fn probe(&self, key: u64) -> Option<Entry> {
        let idx = (key as usize) & (self.tt.len() - 1);
        let bucket = &self.tt[idx];
        if bucket[0].key == key && bucket[0].flag != 0 {
            return Some(bucket[0]);
        }
        if bucket[1].key == key && bucket[1].flag != 0 {
            return Some(bucket[1]);
        }
        None
    }

    fn tt_move(&self, key: u64) -> Move {
        self.probe(key).map(|e| Move(e.mv)).unwrap_or(Move::NONE)
    }

    fn store_tt(
        &mut self,
        key: u64,
        depth: i32,
        score: i32,
        flag: u8,
        mv: Move,
        ply: usize,
    ) {
        let mut sc = score;
        if sc > MATE_IN_MAX {
            sc += ply as i32;
        } else if sc < -MATE_IN_MAX {
            sc -= ply as i32;
        }
        let sc = sc.clamp(-30000, 30000) as i16;
        let e = Entry {
            key,
            mv: mv.0,
            score: sc,
            depth: depth.clamp(0, 127) as i8,
            flag,
            age: self.age,
        };
        let idx = (key as usize) & (self.tt.len() - 1);
        let bucket = &mut self.tt[idx];
        if bucket[0].key == key {
            if bucket[0].depth > e.depth && bucket[0].age == self.age {
                return;
            }
            bucket[0] = e;
            return;
        }
        if bucket[1].key == key {
            if bucket[1].depth > e.depth && bucket[1].age == self.age {
                return;
            }
            bucket[1] = e;
            return;
        }
        let slot = if bucket[0].depth <= bucket[1].depth { 0 } else { 1 };
        if e.depth >= bucket[slot].depth || bucket[slot].age != self.age {
            bucket[slot] = e;
        }
    }
}

#[inline]
fn attackers_to_local(bb: &[u64; 12], occ: u64, sq: usize, side: usize) -> u64 {
    let t = tables();
    let base = side * 6;
    let mut att = t.pawn_attacks[side ^ 1][sq] & bb[base + PAWN];
    att |= t.knight_attacks[sq] & bb[base + KNIGHT];
    att |= t.bishop_attacks(sq, occ) & (bb[base + BISHOP] | bb[base + QUEEN]);
    att |= t.rook_attacks(sq, occ) & (bb[base + ROOK] | bb[base + QUEEN]);
    att |= t.king_attacks[sq] & bb[base + KING];
    att
}

fn see(board: &Board, mv: Move) -> i32 {
    let t = tables();
    let us = board.side as usize;
    let them = us ^ 1;
    let to = mv.to() as usize;
    let from = mv.from() as usize;
    let kind = mv.kind();
    let to_bit = 1u64 << to;
    let from_bit = 1u64 << from;
    let mut bb = board.bb;
    let mut occ = board.all;
    let moving = board.mailbox[from];
    let mpt = (moving % 6) as usize;
    let placed = if kind >= KIND_PROMO_N {
        let promo = (kind - KIND_PROMO_N + 1) as usize;
        bb[moving as usize] &= !from_bit;
        bb[us * 6 + promo] |= to_bit;
        us * 6 + promo
    } else {
        bb[moving as usize] &= !from_bit;
        bb[moving as usize] |= to_bit;
        moving as usize
    };
    occ &= !from_bit;
    occ |= to_bit;
    let mut captured_val;
    if kind == KIND_EP {
        let cap_sq = if us == 0 { to - 8 } else { to + 8 };
        let cap_bit = 1u64 << cap_sq;
        bb[them * 6 + PAWN] &= !cap_bit;
        occ &= !cap_bit;
        captured_val = PIECE_VALUE[PAWN];
    } else {
        let pc = board.mailbox[to];
        if pc == EMPTY {
            captured_val = 0;
        } else {
            captured_val = PIECE_VALUE[(pc % 6) as usize];
            bb[pc as usize] &= !to_bit;
        }
    }
    if kind >= KIND_PROMO_N {
        captured_val += PIECE_VALUE[placed % 6] - PIECE_VALUE[PAWN];
    }
    let mut gain = [0i32; 32];
    gain[0] = captured_val;
    let mut on_to_val = if kind >= KIND_PROMO_N {
        PIECE_VALUE[placed % 6]
    } else {
        PIECE_VALUE[mpt]
    };
    let mut side = them;
    let mut d = 0usize;
    loop {
        if d + 1 >= gain.len() {
            break;
        }
        let attackers = attackers_to_local(&bb, occ, to, side);
        if attackers == 0 {
            break;
        }
        let base = side * 6;
        let mut a_sq = usize::MAX;
        let mut a_type = 0usize;
        for p in [PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING] {
            let b = bb[base + p] & attackers;
            if b != 0 {
                a_sq = b.trailing_zeros() as usize;
                a_type = p;
                break;
            }
        }
        if a_sq == usize::MAX {
            break;
        }
        if a_type == KING {
            let a_bit = 1u64 << a_sq;
            bb[base + KING] &= !a_bit;
            occ &= !a_bit;
            if attackers_to_local(&bb, occ, to, side ^ 1) != 0 {
                break;
            }
        }
        let mut placed_val = PIECE_VALUE[a_type];
        if a_type == PAWN {
            let promo_rank = if side == 0 { 7 } else { 0 };
            if to / 8 == promo_rank {
                placed_val = PIECE_VALUE[QUEEN];
            }
        }
        d += 1;
        gain[d] = on_to_val - gain[d - 1];
        on_to_val = placed_val;
        if a_type != KING {
            let a_bit = 1u64 << a_sq;
            bb[base + a_type] &= !a_bit;
            occ &= !a_bit;
        }
        side ^= 1;
    }
    while d > 0 {
        gain[d - 1] = -((-gain[d - 1]).max(gain[d]));
        d -= 1;
    }
    gain[0]
}
