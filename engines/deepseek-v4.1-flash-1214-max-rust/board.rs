use crate::tables::*;

pub const START_FEN: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

pub const KIND_QUIET: u16 = 0;
pub const KIND_DOUBLE: u16 = 1;
pub const KIND_EP: u16 = 2;
pub const KIND_CASTLE: u16 = 3;
pub const KIND_PROMO_N: u16 = 4;
pub const KIND_PROMO_B: u16 = 5;
pub const KIND_PROMO_R: u16 = 6;
pub const KIND_PROMO_Q: u16 = 7;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub struct Move(pub u16);

impl Move {
    pub const NONE: Move = Move(0);

    #[inline(always)]
    pub fn new(from: u8, to: u8, kind: u16) -> Move {
        Move((from as u16) | ((to as u16) << 6) | (kind << 12))
    }

    #[inline(always)]
    pub fn from(self) -> u8 {
        (self.0 & 63) as u8
    }

    #[inline(always)]
    pub fn to(self) -> u8 {
        ((self.0 >> 6) & 63) as u8
    }

    #[inline(always)]
    pub fn kind(self) -> u16 {
        self.0 >> 12
    }

    #[inline(always)]
    pub fn is_promotion(self) -> bool {
        self.kind() >= KIND_PROMO_N
    }
}

#[derive(Clone, Copy)]
pub struct Undo {
    pub captured: u8,
    pub castling: u8,
    pub ep: u8,
    pub halfmove: u16,
    pub fullmove: u16,
    pub hash: u64,
}

#[derive(Clone, Copy)]
pub struct NullUndo {
    pub side: u8,
    pub ep: u8,
    pub halfmove: u16,
    pub hash: u64,
}

#[derive(Clone, Copy)]
pub struct MoveList {
    moves: [std::mem::MaybeUninit<Move>; 256],
    pub len: usize,
}

impl MoveList {
    #[inline(always)]
    pub fn new() -> MoveList {
        MoveList {
            moves: unsafe {
                std::mem::MaybeUninit::<[std::mem::MaybeUninit<Move>; 256]>::uninit()
                    .assume_init()
            },
            len: 0,
        }
    }

    #[inline(always)]
    pub fn push(&mut self, mv: Move) {
        if self.len < 256 {
            self.moves[self.len].write(mv);
            self.len += 1;
        }
    }

    #[inline(always)]
    pub fn get(&self, i: usize) -> Move {
        unsafe { (*self.moves.get_unchecked(i)).assume_init() }
    }

    #[inline(always)]
    pub fn set(&mut self, i: usize, mv: Move) {
        self.moves[i].write(mv);
    }

    #[inline(always)]
    pub fn swap(&mut self, a: usize, b: usize) {
        unsafe {
            let pa = self.moves.as_mut_ptr().add(a) as *mut Move;
            let pb = self.moves.as_mut_ptr().add(b) as *mut Move;
            std::ptr::swap(pa, pb);
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = Move> + '_ {
        (0..self.len).map(move |i| unsafe { (*self.moves.get_unchecked(i)).assume_init() })
    }
}

#[derive(Clone, Copy)]
pub struct Board {
    pub bb: [u64; 12],
    pub occ: [u64; 2],
    pub all: u64,
    pub mailbox: [u8; 64],
    pub side: u8,
    pub castling: u8,
    pub ep: u8,
    pub halfmove: u16,
    pub fullmove: u16,
    pub king_sq: [u8; 2],
    pub hash: u64,
}

impl Board {
    pub fn empty() -> Board {
        Board {
            bb: [0; 12],
            occ: [0; 2],
            all: 0,
            mailbox: [EMPTY; 64],
            side: WHITE,
            castling: 0,
            ep: 64,
            halfmove: 0,
            fullmove: 1,
            king_sq: [0; 2],
            hash: 0,
        }
    }

    pub fn parse_fen(fen: &str) -> Option<Board> {
        let mut parts = fen.split_whitespace();
        let board_str = parts.next()?;
        let side_str = parts.next().unwrap_or("w");
        let castle_str = parts.next().unwrap_or("-");
        let ep_str = parts.next().unwrap_or("-");
        let halfmove = parts.next().and_then(|s| s.parse::<u16>().ok()).unwrap_or(0);
        let fullmove = parts.next().and_then(|s| s.parse::<u16>().ok()).unwrap_or(1);

        let rows: Vec<&str> = board_str.split('/').collect();
        if rows.len() != 8 {
            return None;
        }
        let mut b = Board::empty();
        for (ri, row) in rows.iter().enumerate() {
            let rank = 7 - ri;
            let mut file = 0usize;
            for ch in row.chars() {
                if let Some(d) = ch.to_digit(10) {
                    file += d as usize;
                } else {
                    if file >= 8 {
                        return None;
                    }
                    let pc = char_to_piece(ch)?;
                    let sq = rank * 8 + file;
                    b.add_piece(sq, pc);
                    if pc % 6 == KING as u8 {
                        b.king_sq[(pc / 6) as usize] = sq as u8;
                    }
                    file += 1;
                }
            }
            if file != 8 {
                return None;
            }
        }
        b.side = if side_str.starts_with('b') { BLACK } else { WHITE };
        if castle_str != "-" {
            for ch in castle_str.chars() {
                match ch {
                    'K' => b.castling |= 1,
                    'Q' => b.castling |= 2,
                    'k' => b.castling |= 4,
                    'q' => b.castling |= 8,
                    _ => {}
                }
            }
        }
        b.ep = if ep_str == "-" {
            64
        } else {
            parse_sq(ep_str).unwrap_or(64)
        };
        b.halfmove = halfmove;
        b.fullmove = fullmove;
        b.hash = b.compute_hash();
        Some(b)
    }

    #[inline(always)]
    pub fn add_piece(&mut self, sq: usize, pc: u8) {
        let bit = 1u64 << sq;
        self.bb[pc as usize] |= bit;
        let color = (pc / 6) as usize;
        self.occ[color] |= bit;
        self.all |= bit;
        self.mailbox[sq] = pc;
    }

    #[inline(always)]
    pub fn remove_piece(&mut self, sq: usize) -> u8 {
        let pc = self.mailbox[sq];
        if pc == EMPTY {
            return EMPTY;
        }
        let bit = 1u64 << sq;
        self.bb[pc as usize] &= !bit;
        let color = (pc / 6) as usize;
        self.occ[color] &= !bit;
        self.all &= !bit;
        self.mailbox[sq] = EMPTY;
        pc
    }

    pub fn compute_hash(&self) -> u64 {
        let t = tables();
        let mut h = 0u64;
        for pc in 0..12 {
            let mut bb = self.bb[pc];
            while bb != 0 {
                let sq = bb.trailing_zeros() as usize;
                h ^= t.zobrist_piece[pc][sq];
                bb &= bb - 1;
            }
        }
        h ^= t.zobrist_castle[self.castling as usize];
        if self.ep != 64 {
            h ^= t.zobrist_ep[self.ep as usize];
        }
        if self.side == BLACK {
            h ^= t.zobrist_side;
        }
        h
    }

    #[inline(always)]
    pub fn piece_at(&self, sq: usize) -> u8 {
        self.mailbox[sq]
    }

    #[inline(always)]
    pub fn piece_type_at(&self, sq: usize) -> usize {
        let pc = self.mailbox[sq];
        if pc == EMPTY {
            6
        } else {
            (pc % 6) as usize
        }
    }

    #[inline(always)]
    pub fn is_capture(&self, mv: Move) -> bool {
        mv.kind() == KIND_EP || self.mailbox[mv.to() as usize] != EMPTY
    }

    #[inline(always)]
    pub fn has_non_pawn_material(&self, color: u8) -> bool {
        let base = (color as usize) * 6;
        (self.bb[base + KNIGHT]
            | self.bb[base + BISHOP]
            | self.bb[base + ROOK]
            | self.bb[base + QUEEN])
            != 0
    }

    pub fn insufficient_material(&self) -> bool {
        if (self.bb[PAWN]
            | self.bb[PAWN + 6]
            | self.bb[ROOK]
            | self.bb[ROOK + 6]
            | self.bb[QUEEN]
            | self.bb[QUEEN + 6])
            != 0
        {
            return false;
        }
        let knights = (self.bb[KNIGHT] | self.bb[KNIGHT + 6]).count_ones();
        let bishops = (self.bb[BISHOP] | self.bb[BISHOP + 6]).count_ones();
        if knights + bishops <= 1 {
            return true;
        }
        if knights == 0 {
            let mut colors = 0u8;
            let mut bb = self.bb[BISHOP] | self.bb[BISHOP + 6];
            while bb != 0 {
                let sq = bb.trailing_zeros() as usize;
                colors |= 1 << ((sq / 8 + sq % 8) & 1);
                bb &= bb - 1;
            }
            if colors.count_ones() <= 1 {
                return true;
            }
        }
        false
    }

    #[inline(always)]
    pub fn attackers_to(&self, sq: usize, side: u8) -> u64 {
        let t = tables();
        let base = (side as usize) * 6;
        let occ = self.all;
        let mut att = t.pawn_attacks[(side ^ 1) as usize][sq] & self.bb[base + PAWN];
        att |= t.knight_attacks[sq] & self.bb[base + KNIGHT];
        att |= t.bishop_attacks(sq, occ)
            & (self.bb[base + BISHOP] | self.bb[base + QUEEN]);
        att |= t.rook_attacks(sq, occ) & (self.bb[base + ROOK] | self.bb[base + QUEEN]);
        att |= t.king_attacks[sq] & self.bb[base + KING];
        att
    }

    #[inline(always)]
    pub fn is_attacked(&self, sq: usize, by_side: u8) -> bool {
        let t = tables();
        let base = (by_side as usize) * 6;
        if t.pawn_attacks[(by_side ^ 1) as usize][sq] & self.bb[base + PAWN] != 0 {
            return true;
        }
        if t.knight_attacks[sq] & self.bb[base + KNIGHT] != 0 {
            return true;
        }
        if t.king_attacks[sq] & self.bb[base + KING] != 0 {
            return true;
        }
        let occ = self.all;
        if t.bishop_attacks(sq, occ)
            & (self.bb[base + BISHOP] | self.bb[base + QUEEN])
            != 0
        {
            return true;
        }
        t.rook_attacks(sq, occ) & (self.bb[base + ROOK] | self.bb[base + QUEEN]) != 0
    }

    #[inline]
    pub fn gives_check(&self, mv: Move) -> bool {
        let kind = mv.kind();
        if kind == KIND_CASTLE || kind == KIND_EP || kind >= KIND_PROMO_N {
            let mut b = *self;
            let _ = b.make_move(mv);
            return b.in_check(self.side ^ 1);
        }
        let t = tables();
        let us = self.side as usize;
        let them = us ^ 1;
        let ksq = self.king_sq[them] as usize;
        let kbit = 1u64 << ksq;
        let from = mv.from() as usize;
        let to = mv.to() as usize;
        let p = (self.mailbox[from] % 6) as usize;
        let from_bit = 1u64 << from;
        let to_bit = 1u64 << to;
        let occ = (self.all & !from_bit) | to_bit;
        match p {
            PAWN => {
                if t.pawn_attacks[us][to] & kbit != 0 {
                    return true;
                }
            }
            KNIGHT => {
                if t.knight_attacks[to] & kbit != 0 {
                    return true;
                }
            }
            KING => {
                if t.king_attacks[to] & kbit != 0 {
                    return true;
                }
            }
            _ => {}
        }
        let base = us * 6;
        let mut bishops = self.bb[base + BISHOP] & !from_bit;
        let mut rooks = self.bb[base + ROOK] & !from_bit;
        let mut queens = self.bb[base + QUEEN] & !from_bit;
        match p {
            BISHOP => bishops |= to_bit,
            ROOK => rooks |= to_bit,
            QUEEN => queens |= to_bit,
            _ => {}
        }
        if t.bishop_attacks(ksq, occ) & (bishops | queens) != 0 {
            return true;
        }
        t.rook_attacks(ksq, occ) & (rooks | queens) != 0
    }

    #[inline(always)]
    pub fn in_check(&self, color: u8) -> bool {
        self.is_attacked(self.king_sq[color as usize] as usize, color ^ 1)
    }

    pub fn make_move(&mut self, mv: Move) -> Undo {
        let t = tables();
        let us = self.side as usize;
        let them = us ^ 1;
        let from = mv.from() as usize;
        let to = mv.to() as usize;
        let kind = mv.kind();
        let moving = self.mailbox[from];
        let ptype = (moving % 6) as usize;

        let mut undo = Undo {
            captured: EMPTY,
            castling: self.castling,
            ep: self.ep,
            halfmove: self.halfmove,
            fullmove: self.fullmove,
            hash: self.hash,
        };

        self.hash ^= t.zobrist_castle[self.castling as usize];
        if self.ep != 64 {
            self.hash ^= t.zobrist_ep[self.ep as usize];
        }

        let mut captured = EMPTY;
        if kind == KIND_EP {
            let cap_sq = if us == 0 { to - 8 } else { to + 8 };
            captured = self.remove_piece(cap_sq);
            self.hash ^= t.zobrist_piece[captured as usize][cap_sq];
        } else if self.mailbox[to] != EMPTY {
            captured = self.remove_piece(to);
            self.hash ^= t.zobrist_piece[captured as usize][to];
        }
        undo.captured = captured;

        self.remove_piece(from);
        self.hash ^= t.zobrist_piece[moving as usize][from];

        let placed = if kind >= KIND_PROMO_N {
            (us * 6 + (kind - KIND_PROMO_N + 1) as usize) as u8
        } else {
            moving
        };
        self.add_piece(to, placed);
        self.hash ^= t.zobrist_piece[placed as usize][to];

        if kind == KIND_CASTLE {
            let (rf, rt) = castle_rook_squares(us, to);
            let rook = self.remove_piece(rf);
            self.add_piece(rt, rook);
            self.hash ^= t.zobrist_piece[rook as usize][rf]
                ^ t.zobrist_piece[rook as usize][rt];
        }

        if ptype == KING {
            self.king_sq[us] = to as u8;
        }

        self.castling &= !(castle_mask(from) | castle_mask(to));
        self.ep = if kind == KIND_DOUBLE {
            ((from + to) / 2) as u8
        } else {
            64
        };
        if ptype == PAWN || captured != EMPTY {
            self.halfmove = 0;
        } else {
            self.halfmove += 1;
        }
        if us == 1 {
            self.fullmove += 1;
        }
        self.side = them as u8;

        self.hash ^= t.zobrist_castle[self.castling as usize];
        if self.ep != 64 {
            self.hash ^= t.zobrist_ep[self.ep as usize];
        }
        self.hash ^= t.zobrist_side;

        undo
    }

    pub fn unmake_move(&mut self, mv: Move, undo: Undo) {
        let us = (self.side ^ 1) as usize;
        let from = mv.from() as usize;
        let to = mv.to() as usize;
        let kind = mv.kind();

        let placed = self.remove_piece(to);
        let moving = if kind >= KIND_PROMO_N {
            (us * 6 + PAWN) as u8
        } else {
            placed
        };
        self.add_piece(from, moving);

        if kind == KIND_EP {
            let cap_sq = if us == 0 { to - 8 } else { to + 8 };
            self.add_piece(cap_sq, undo.captured);
        } else if undo.captured != EMPTY {
            self.add_piece(to, undo.captured);
        }

        if kind == KIND_CASTLE {
            let (rf, rt) = castle_rook_squares(us, to);
            let rook = self.remove_piece(rt);
            self.add_piece(rf, rook);
        }

        if (moving % 6) as usize == KING {
            self.king_sq[us] = from as u8;
        }

        self.side = us as u8;
        self.castling = undo.castling;
        self.ep = undo.ep;
        self.halfmove = undo.halfmove;
        self.fullmove = undo.fullmove;
        self.hash = undo.hash;
    }

    pub fn make_null(&mut self) -> NullUndo {
        let t = tables();
        let undo = NullUndo {
            side: self.side,
            ep: self.ep,
            halfmove: self.halfmove,
            hash: self.hash,
        };
        if self.ep != 64 {
            self.hash ^= t.zobrist_ep[self.ep as usize];
        }
        self.ep = 64;
        self.side ^= 1;
        self.halfmove += 1;
        self.hash ^= t.zobrist_side;
        undo
    }

    pub fn unmake_null(&mut self, undo: NullUndo) {
        self.side = undo.side;
        self.ep = undo.ep;
        self.halfmove = undo.halfmove;
        self.hash = undo.hash;
    }

    pub fn generate_pseudo(&self, out: &mut MoveList, captures_only: bool) {
        let t = tables();
        let us = self.side as usize;
        let them = us ^ 1;
        let base = us * 6;
        let own = self.occ[us];
        let enemy = self.occ[them];

        let mut pawns = self.bb[base + PAWN];
        while pawns != 0 {
            let from = pawns.trailing_zeros() as usize;
            pawns &= pawns - 1;
            let r = (from / 8) as i32;
            let f = (from % 8) as i32;
            let dr = if us == 0 { 1 } else { -1 };
            let promo_rank = if us == 0 { 7 } else { 0 };
            let start_rank = if us == 0 { 1 } else { 6 };
            let rr = r + dr;
            if !(0..8).contains(&rr) {
                continue;
            }
            let to = (rr * 8 + f) as usize;
            if self.mailbox[to] == EMPTY {
                if rr == promo_rank {
                    for kind in [KIND_PROMO_Q, KIND_PROMO_R, KIND_PROMO_B, KIND_PROMO_N] {
                        out.push(Move::new(from as u8, to as u8, kind));
                    }
                } else if !captures_only {
                    out.push(Move::new(from as u8, to as u8, KIND_QUIET));
                    if r == start_rank {
                        let to2 = ((r + 2 * dr) * 8 + f) as usize;
                        if self.mailbox[to2] == EMPTY {
                            out.push(Move::new(from as u8, to2 as u8, KIND_DOUBLE));
                        }
                    }
                }
            }
            for df in [-1i32, 1] {
                let ff = f + df;
                if !(0..8).contains(&ff) {
                    continue;
                }
                let to = (rr * 8 + ff) as usize;
                let cap = self.mailbox[to];
                if cap != EMPTY && (cap / 6) as usize == them {
                    if rr == promo_rank {
                        for kind in [KIND_PROMO_Q, KIND_PROMO_R, KIND_PROMO_B, KIND_PROMO_N] {
                            out.push(Move::new(from as u8, to as u8, kind));
                        }
                    } else {
                        out.push(Move::new(from as u8, to as u8, KIND_QUIET));
                    }
                } else if cap == EMPTY && self.ep != 64 && to == self.ep as usize {
                    let cap_sq = (r * 8 + ff) as usize;
                    if self.mailbox[cap_sq] == (them * 6 + PAWN) as u8 {
                        out.push(Move::new(from as u8, to as u8, KIND_EP));
                    }
                }
            }
        }

        for p in [KNIGHT, BISHOP, ROOK, QUEEN] {
            let mut bb = self.bb[base + p];
            while bb != 0 {
                let from = bb.trailing_zeros() as usize;
                bb &= bb - 1;
                let att = match p {
                    KNIGHT => t.knight_attacks[from],
                    BISHOP => t.bishop_attacks(from, self.all),
                    ROOK => t.rook_attacks(from, self.all),
                    _ => t.bishop_attacks(from, self.all) | t.rook_attacks(from, self.all),
                };
                let targets = if captures_only { att & enemy } else { att & !own };
                let mut bb2 = targets;
                while bb2 != 0 {
                    let to = bb2.trailing_zeros() as usize;
                    bb2 &= bb2 - 1;
                    out.push(Move::new(from as u8, to as u8, KIND_QUIET));
                }
            }
        }

        let king = self.king_sq[us] as usize;
        let mut bb = t.king_attacks[king] & if captures_only { enemy } else { !own };
        while bb != 0 {
            let to = bb.trailing_zeros() as usize;
            bb &= bb - 1;
            out.push(Move::new(king as u8, to as u8, KIND_QUIET));
        }

        if !captures_only {
            if us == 0 && king == 4 {
                if self.castling & 1 != 0
                    && self.mailbox[7] == 3
                    && self.mailbox[5] == EMPTY
                    && self.mailbox[6] == EMPTY
                    && !self.is_attacked(4, BLACK)
                    && !self.is_attacked(5, BLACK)
                {
                    out.push(Move::new(4, 6, KIND_CASTLE));
                }
                if self.castling & 2 != 0
                    && self.mailbox[0] == 3
                    && self.mailbox[1] == EMPTY
                    && self.mailbox[2] == EMPTY
                    && self.mailbox[3] == EMPTY
                    && !self.is_attacked(4, BLACK)
                    && !self.is_attacked(3, BLACK)
                {
                    out.push(Move::new(4, 2, KIND_CASTLE));
                }
            } else if us == 1 && king == 60 {
                if self.castling & 4 != 0
                    && self.mailbox[63] == 9
                    && self.mailbox[61] == EMPTY
                    && self.mailbox[62] == EMPTY
                    && !self.is_attacked(60, WHITE)
                    && !self.is_attacked(61, WHITE)
                {
                    out.push(Move::new(60, 62, KIND_CASTLE));
                }
                if self.castling & 8 != 0
                    && self.mailbox[56] == 9
                    && self.mailbox[57] == EMPTY
                    && self.mailbox[58] == EMPTY
                    && self.mailbox[59] == EMPTY
                    && !self.is_attacked(60, WHITE)
                    && !self.is_attacked(59, WHITE)
                {
                    out.push(Move::new(60, 58, KIND_CASTLE));
                }
            }
        }
    }

    #[inline]
    fn filter_legal_fast(&mut self, pseudo: &MoveList, in_check: bool) -> MoveList {
        let t = tables();
        let us = self.side;
        let them = us ^ 1;
        let king_sq = self.king_sq[us as usize] as usize;

        // Checkers (ignoring pins, matching the verifier's attack semantics).
        let checkers = if in_check {
            self.attackers_to(king_sq, them)
        } else {
            0
        };
        let num_checkers = checkers.count_ones();

        // Compute pinned pieces and the line along which each may move.
        // At most 8 pinned pieces can exist.
        let mut pin_sq = [0u8; 8];
        let mut pin_line = [0u64; 8];
        let mut pin_len = 0usize;
        let own_all = self.occ[us as usize];
        let enemy_all = self.occ[them as usize];
        for di in 0..8 {
            let occ = self.all & t.rays[di][king_sq];
            if occ == 0 {
                continue;
            }
            let inc = t.ray_inc[di];
            let sq1 = nearest_sq(occ, inc);
            let bit1 = 1u64 << sq1;
            if own_all & bit1 == 0 {
                continue;
            }
            let occ2 = occ & !bit1;
            if occ2 == 0 {
                continue;
            }
            let sq2 = nearest_sq(occ2, inc);
            let bit2 = 1u64 << sq2;
            if enemy_all & bit2 == 0 {
                continue;
            }
            let pt = (self.mailbox[sq2] % 6) as usize;
            let diag = di >= 4;
            if (diag && (pt == BISHOP || pt == QUEEN))
                || (!diag && (pt == ROOK || pt == QUEEN))
            {
                if pin_len < 8 {
                    pin_sq[pin_len] = sq1 as u8;
                    pin_line[pin_len] = t.between[king_sq][sq2] | bit2;
                    pin_len += 1;
                }
            }
        }

        // Squares a non-king piece may move to in order to resolve check.
        let evasion: u64 = if num_checkers == 0 {
            !0u64
        } else if num_checkers > 1 {
            0
        } else {
            let csq = checkers.trailing_zeros() as usize;
            let mut mask = 1u64 << csq;
            let pt = (self.mailbox[csq] % 6) as usize;
            let kf = (king_sq % 8) as i32;
            let kr = (king_sq / 8) as i32;
            let cf = (csq % 8) as i32;
            let cr = (csq / 8) as i32;
            let df = (cf - kf).abs();
            let drn = (cr - kr).abs();
            if (pt == BISHOP || pt == QUEEN) && df == drn {
                mask |= t.between[king_sq][csq];
            }
            if (pt == ROOK || pt == QUEEN) && (df == 0 || drn == 0) {
                mask |= t.between[king_sq][csq];
            }
            mask
        };

        let mut out = MoveList::new();
        for idx in 0..pseudo.len {
            let mv = pseudo.get(idx);
            let from = mv.from() as usize;
            let to = mv.to() as usize;
            let kind = mv.kind();
            let ptype = (self.mailbox[from] % 6) as usize;
            if kind == KIND_CASTLE || kind == KIND_EP || ptype == KING {
                let undo = self.make_move(mv);
                if !self.in_check(us) {
                    out.push(mv);
                }
                self.unmake_move(mv, undo);
                continue;
            }
            if num_checkers > 0 {
                if num_checkers > 1 || (1u64 << to) & evasion == 0 {
                    continue;
                }
            }
            let mut legal = true;
            for p in 0..pin_len {
                if pin_sq[p] as usize == from && (1u64 << to) & pin_line[p] == 0 {
                    legal = false;
                    break;
                }
            }
            if legal {
                out.push(mv);
            }
        }
        out
    }

    pub fn generate_legal_moves(&mut self) -> MoveList {
        let in_check = self.in_check(self.side);
        self.generate_legal_moves_checked(in_check)
    }

    #[inline]
    pub fn generate_legal_moves_checked(&mut self, in_check: bool) -> MoveList {
        let mut pseudo = MoveList::new();
        self.generate_pseudo(&mut pseudo, false);
        self.filter_legal_fast(&pseudo, in_check)
    }

    pub fn generate_legal_captures(&mut self) -> MoveList {
        let in_check = self.in_check(self.side);
        self.generate_legal_captures_checked(in_check)
    }

    #[inline]
    pub fn generate_legal_captures_checked(&mut self, in_check: bool) -> MoveList {
        let mut pseudo = MoveList::new();
        self.generate_pseudo(&mut pseudo, true);
        self.filter_legal_fast(&pseudo, in_check)
    }

    pub fn least_valuable_attacker(&self, sq: usize, side: u8) -> Option<(usize, usize)> {
        let t = tables();
        let base = (side as usize) * 6;
        let occ = self.all;
        let pawns = self.bb[base + PAWN] & t.pawn_attacks[(side ^ 1) as usize][sq];
        if pawns != 0 {
            return Some((pawns.trailing_zeros() as usize, PAWN));
        }
        let knights = self.bb[base + KNIGHT] & t.knight_attacks[sq];
        if knights != 0 {
            return Some((knights.trailing_zeros() as usize, KNIGHT));
        }
        let bishops = self.bb[base + BISHOP] & t.bishop_attacks(sq, occ);
        if bishops != 0 {
            return Some((bishops.trailing_zeros() as usize, BISHOP));
        }
        let rooks = self.bb[base + ROOK] & t.rook_attacks(sq, occ);
        if rooks != 0 {
            return Some((rooks.trailing_zeros() as usize, ROOK));
        }
        let queens = self.bb[base + QUEEN]
            & (t.bishop_attacks(sq, occ) | t.rook_attacks(sq, occ));
        if queens != 0 {
            return Some((queens.trailing_zeros() as usize, QUEEN));
        }
        let king = self.bb[base + KING] & t.king_attacks[sq];
        if king != 0 {
            return Some((king.trailing_zeros() as usize, KING));
        }
        None
    }

    pub fn perft(&mut self, depth: i32) -> u64 {
        if depth == 0 {
            return 1;
        }
        let moves = self.generate_legal_moves();
        if depth == 1 {
            return moves.len as u64;
        }
        let mut n = 0u64;
        for mv in moves.iter() {
            let undo = self.make_move(mv);
            n += self.perft(depth - 1);
            self.unmake_move(mv, undo);
        }
        n
    }
}

#[inline(always)]
fn nearest_sq(occ: u64, inc: bool) -> usize {
    if inc {
        occ.trailing_zeros() as usize
    } else {
        63 - occ.leading_zeros() as usize
    }
}

#[inline(always)]
fn castle_mask(sq: usize) -> u8 {
    match sq {
        4 => 3,
        7 => 1,
        0 => 2,
        60 => 12,
        63 => 4,
        56 => 8,
        _ => 0,
    }
}

#[inline(always)]
fn castle_rook_squares(us: usize, king_to: usize) -> (usize, usize) {
    if us == 0 {
        if king_to == 6 {
            (7, 5)
        } else {
            (0, 3)
        }
    } else if king_to == 62 {
        (63, 61)
    } else {
        (56, 59)
    }
}

pub fn char_to_piece(ch: char) -> Option<u8> {
    let (color, upper) = if ch.is_ascii_uppercase() {
        (0u8, ch)
    } else {
        (1u8, ch.to_ascii_uppercase())
    };
    let p = match upper {
        'P' => PAWN,
        'N' => KNIGHT,
        'B' => BISHOP,
        'R' => ROOK,
        'Q' => QUEEN,
        'K' => KING,
        _ => return None,
    };
    Some(color * 6 + p as u8)
}

pub fn parse_sq(s: &str) -> Option<u8> {
    let bytes = s.as_bytes();
    if bytes.len() != 2 {
        return None;
    }
    let f = bytes[0].checked_sub(b'a')?;
    let r = bytes[1].checked_sub(b'1')?;
    if f >= 8 || r >= 8 {
        return None;
    }
    Some(r * 8 + f)
}

pub fn sq_name(sq: usize) -> String {
    let f = (sq % 8) as u8 + b'a';
    let r = (sq / 8) as u8 + b'1';
    String::from_utf8(vec![f, r]).unwrap()
}
