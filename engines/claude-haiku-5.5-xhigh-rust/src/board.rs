//! Bitboard position, pseudo-legal move generation, copy-make, SEE and Zobrist keys.

use crate::tables::*;

pub const NO_EP: u8 = 64;
pub const EMPTY: u8 = 12;
pub const F_CAPTURE: u8 = 1;
pub const F_DOUBLE: u8 = 2;
pub const F_EP: u8 = 4;
pub const F_CASTLE: u8 = 8;

/// A move. `promo` is the promoted piece kind (KNIGHT..=QUEEN) or 0.
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Move {
    pub from: u8,
    pub to: u8,
    pub promo: u8,
    pub flags: u8,
}

impl Move {
    pub const NONE: Move = Move { from: 0, to: 0, promo: 0, flags: 0 };

    /// Same squares and promotion (ignores flags).
    #[inline]
    pub fn same(&self, o: &Move) -> bool {
        self.from == o.from && self.to == o.to && self.promo == o.promo
    }

    #[inline]
    pub fn is_capture(&self) -> bool {
        self.flags & (F_CAPTURE | F_EP) != 0
    }
}

pub struct MoveList {
    pub m: [Move; 256],
    pub n: usize,
}

impl MoveList {
    #[inline]
    pub fn new() -> Self {
        MoveList { m: [Move::NONE; 256], n: 0 }
    }

    #[inline]
    pub fn push(&mut self, mv: Move) {
        self.m[self.n] = mv;
        self.n += 1;
    }
}

impl Default for MoveList {
    fn default() -> Self {
        Self::new()
    }
}

#[inline(always)]
fn ray(dir: usize, sq: usize, occ: u64) -> u64 {
    let r = RAYS[dir][sq];
    let blockers = r & occ;
    if blockers == 0 {
        return r;
    }
    let nearest = if POSITIVE[dir] {
        blockers.trailing_zeros() as usize
    } else {
        63 - blockers.leading_zeros() as usize
    };
    r ^ RAYS[dir][nearest]
}

#[inline]
pub fn rook_attacks(sq: usize, occ: u64) -> u64 {
    ray(0, sq, occ) | ray(2, sq, occ) | ray(4, sq, occ) | ray(6, sq, occ)
}

#[inline]
pub fn bishop_attacks(sq: usize, occ: u64) -> u64 {
    ray(1, sq, occ) | ray(3, sq, occ) | ray(5, sq, occ) | ray(7, sq, occ)
}

#[derive(Clone, Copy)]
pub struct Board {
    /// `bb[colour][kind]`
    pub bb: [[u64; 6]; 2],
    pub occ: [u64; 2],
    /// Piece code `colour * 6 + kind`, or `EMPTY`.
    pub mailbox: [u8; 64],
    pub side: usize,
    pub castle: u8,
    pub ep: u8,
    pub halfmove: u32,
    pub fullmove: u32,
    pub key: u64,
    /// Incremental white-minus-black material + piece-square sums.
    pub mg: i32,
    pub eg: i32,
    /// Game phase: sum of PHASE_W over all pieces (24 = full material).
    pub phase: i32,
}

impl Board {
    pub fn from_fen(fen: &str) -> Option<Board> {
        let mut it = fen.split_whitespace();
        let placement = it.next()?;
        let side = it.next().unwrap_or("w");
        let castle = it.next().unwrap_or("-");
        let ep = it.next().unwrap_or("-");
        let halfmove: u32 = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        let fullmove: u32 = it.next().and_then(|s| s.parse().ok()).unwrap_or(1);

        let mut b = Board {
            bb: [[0; 6]; 2],
            occ: [0; 2],
            mailbox: [EMPTY; 64],
            side: WHITE,
            castle: 0,
            ep: NO_EP,
            halfmove,
            fullmove,
            key: 0,
            mg: 0,
            eg: 0,
            phase: 0,
        };

        let mut rank: i32 = 7;
        let mut file: i32 = 0;
        for ch in placement.chars() {
            match ch {
                '/' => {
                    rank -= 1;
                    file = 0;
                }
                '1'..='8' => file += ch as i32 - '0' as i32,
                _ => {
                    let (c, k) = match ch {
                        'P' => (WHITE, PAWN),
                        'N' => (WHITE, KNIGHT),
                        'B' => (WHITE, BISHOP),
                        'R' => (WHITE, ROOK),
                        'Q' => (WHITE, QUEEN),
                        'K' => (WHITE, KING),
                        'p' => (BLACK, PAWN),
                        'n' => (BLACK, KNIGHT),
                        'b' => (BLACK, BISHOP),
                        'r' => (BLACK, ROOK),
                        'q' => (BLACK, QUEEN),
                        'k' => (BLACK, KING),
                        _ => return None,
                    };
                    if !(0..8).contains(&rank) || !(0..8).contains(&file) {
                        return None;
                    }
                    b.put(c, k, (rank * 8 + file) as usize);
                    file += 1;
                }
            }
        }
        if b.bb[WHITE][KING] == 0 || b.bb[BLACK][KING] == 0 {
            return None;
        }
        if (b.bb[WHITE][PAWN] | b.bb[BLACK][PAWN]) & (RANK_1 | RANK_8) != 0 {
            return None;
        }

        b.side = match side {
            "w" => WHITE,
            "b" => BLACK,
            _ => return None,
        };
        // The side not to move cannot be in check in a legal position.
        if b.attacked(b.king_sq(b.side ^ 1), b.side) {
            return None;
        }
        for ch in castle.chars() {
            match ch {
                'K' => b.castle |= 1,
                'Q' => b.castle |= 2,
                'k' => b.castle |= 4,
                'q' => b.castle |= 8,
                _ => {}
            }
        }
        if ep != "-" {
            let by = ep.as_bytes();
            if by.len() < 2 || !(b'a'..=b'h').contains(&by[0]) || !(b'1'..=b'8').contains(&by[1]) {
                return None;
            }
            b.ep = (by[1] - b'1') * 8 + (by[0] - b'a');
        }
        b.key = b.compute_key();
        Some(b)
    }

    #[inline]
    pub fn all(&self) -> u64 {
        self.occ[0] | self.occ[1]
    }

    #[inline]
    pub fn king_sq(&self, c: usize) -> usize {
        self.bb[c][KING].trailing_zeros() as usize
    }

    #[inline]
    fn put(&mut self, c: usize, k: usize, sq: usize) {
        let bit = 1u64 << sq;
        self.bb[c][k] |= bit;
        self.occ[c] |= bit;
        self.mailbox[sq] = (c * 6 + k) as u8;
        self.key ^= PIECE_KEYS[c][k][sq];
        let idx = if c == WHITE { sq ^ 56 } else { sq };
        let sign = if c == WHITE { 1 } else { -1 };
        self.mg += sign * (MG_VAL[k] + MG_PST[k][idx]);
        self.eg += sign * (EG_VAL[k] + EG_PST[k][idx]);
        self.phase += PHASE_W[k];
    }

    #[inline]
    fn take(&mut self, c: usize, k: usize, sq: usize) {
        let bit = 1u64 << sq;
        self.bb[c][k] &= !bit;
        self.occ[c] &= !bit;
        self.mailbox[sq] = EMPTY;
        self.key ^= PIECE_KEYS[c][k][sq];
        let idx = if c == WHITE { sq ^ 56 } else { sq };
        let sign = if c == WHITE { 1 } else { -1 };
        self.mg -= sign * (MG_VAL[k] + MG_PST[k][idx]);
        self.eg -= sign * (EG_VAL[k] + EG_PST[k][idx]);
        self.phase -= PHASE_W[k];
    }

    /// Zobrist key computed from scratch (must equal the incremental `key`).
    pub fn compute_key(&self) -> u64 {
        let mut k = 0u64;
        for c in 0..2 {
            for kind in 0..6 {
                let mut bb = self.bb[c][kind];
                while bb != 0 {
                    let sq = bb.trailing_zeros() as usize;
                    bb &= bb - 1;
                    k ^= PIECE_KEYS[c][kind][sq];
                }
            }
        }
        if self.side == BLACK {
            k ^= SIDE_KEY;
        }
        k ^= CASTLE_KEYS[self.castle as usize];
        if self.ep != NO_EP {
            k ^= EP_KEYS[(self.ep % 8) as usize];
        }
        k
    }

    /// Is `sq` attacked by any piece of colour `by`?
    #[inline]
    pub fn attacked(&self, sq: usize, by: usize) -> bool {
        let occ = self.all();
        (PAWN_ATT[by ^ 1][sq] & self.bb[by][PAWN]) != 0
            || (KNIGHT_ATT[sq] & self.bb[by][KNIGHT]) != 0
            || (KING_ATT[sq] & self.bb[by][KING]) != 0
            || (bishop_attacks(sq, occ) & (self.bb[by][BISHOP] | self.bb[by][QUEEN])) != 0
            || (rook_attacks(sq, occ) & (self.bb[by][ROOK] | self.bb[by][QUEEN])) != 0
    }

    #[inline]
    pub fn in_check(&self) -> bool {
        let k = self.bb[self.side][KING];
        k != 0 && self.attacked(k.trailing_zeros() as usize, self.side ^ 1)
    }

    /// All pieces (both colours) that attack `sq` when the occupancy is `occ`.
    pub fn attackers_to(&self, sq: usize, occ: u64) -> u64 {
        let knights = KNIGHT_ATT[sq] & (self.bb[WHITE][KNIGHT] | self.bb[BLACK][KNIGHT]);
        let kings = KING_ATT[sq] & (self.bb[WHITE][KING] | self.bb[BLACK][KING]);
        let pawns = (PAWN_ATT[WHITE][sq] & self.bb[BLACK][PAWN])
            | (PAWN_ATT[BLACK][sq] & self.bb[WHITE][PAWN]);
        let diag_q = self.bb[WHITE][BISHOP] | self.bb[BLACK][BISHOP] | self.bb[WHITE][QUEEN] | self.bb[BLACK][QUEEN];
        let orth_q = self.bb[WHITE][ROOK] | self.bb[BLACK][ROOK] | self.bb[WHITE][QUEEN] | self.bb[BLACK][QUEEN];
        let diag = bishop_attacks(sq, occ) & diag_q;
        let orth = rook_attacks(sq, occ) & orth_q;
        (knights | kings | pawns | diag | orth) & occ
    }

    #[inline]
    pub fn has_non_pawn(&self, c: usize) -> bool {
        (self.bb[c][KNIGHT] | self.bb[c][BISHOP] | self.bb[c][ROOK] | self.bb[c][QUEEN]) != 0
    }

    /// Pseudo-legal moves (legality is checked by `legal_child`).
    /// With `captures_only`, generates captures and promotions only.
    pub fn gen_moves(&self, list: &mut MoveList, captures_only: bool) {
        let us = self.side;
        let them = us ^ 1;
        let own = self.occ[us];
        let enemy = self.occ[them];
        let all = own | enemy;

        // Pawns
        let mut pawns = self.bb[us][PAWN];
        while pawns != 0 {
            let from = pawns.trailing_zeros() as usize;
            pawns &= pawns - 1;
            let rank = from / 8;
            let promoting = if us == WHITE { rank == 6 } else { rank == 1 };
            let to1 = if us == WHITE { from + 8 } else { from - 8 };
            if all & (1u64 << to1) == 0 {
                if promoting {
                    push_promos(list, from, to1, 0);
                } else if !captures_only {
                    list.push(Move { from: from as u8, to: to1 as u8, promo: 0, flags: 0 });
                    let start = if us == WHITE { rank == 1 } else { rank == 6 };
                    if start {
                        let to2 = if us == WHITE { to1 + 8 } else { to1 - 8 };
                        if all & (1u64 << to2) == 0 {
                            list.push(Move { from: from as u8, to: to2 as u8, promo: 0, flags: F_DOUBLE });
                        }
                    }
                }
            }
            let mut caps = PAWN_ATT[us][from] & enemy;
            while caps != 0 {
                let to = caps.trailing_zeros() as usize;
                caps &= caps - 1;
                if promoting {
                    push_promos(list, from, to, F_CAPTURE);
                } else {
                    list.push(Move { from: from as u8, to: to as u8, promo: 0, flags: F_CAPTURE });
                }
            }
            if self.ep != NO_EP
                && PAWN_ATT[us][from] & (1u64 << self.ep) != 0
                && all & (1u64 << self.ep) == 0
            {
                list.push(Move { from: from as u8, to: self.ep, promo: 0, flags: F_EP | F_CAPTURE });
            }
        }

        // Knights, bishops, rooks, queens, king
        for kind in [KNIGHT, BISHOP, ROOK, QUEEN, KING] {
            let mut pcs = self.bb[us][kind];
            while pcs != 0 {
                let from = pcs.trailing_zeros() as usize;
                pcs &= pcs - 1;
                let att = match kind {
                    KNIGHT => KNIGHT_ATT[from],
                    BISHOP => bishop_attacks(from, all),
                    ROOK => rook_attacks(from, all),
                    QUEEN => bishop_attacks(from, all) | rook_attacks(from, all),
                    _ => KING_ATT[from],
                };
                push_targets(list, from, att, own, enemy, captures_only);
            }
        }

        // Castling (quiet moves only; legality of the king path is checked here)
        if !captures_only {
            if us == WHITE {
                if self.mailbox[4] == 5 && !self.attacked(4, them) {
                    if self.castle & 1 != 0
                        && all & 0x60 == 0
                        && self.mailbox[7] == 3
                        && !self.attacked(5, them)
                        && !self.attacked(6, them)
                    {
                        list.push(Move { from: 4, to: 6, promo: 0, flags: F_CASTLE });
                    }
                    if self.castle & 2 != 0
                        && all & 0x0E == 0
                        && self.mailbox[0] == 3
                        && !self.attacked(3, them)
                        && !self.attacked(2, them)
                    {
                        list.push(Move { from: 4, to: 2, promo: 0, flags: F_CASTLE });
                    }
                }
            } else if self.mailbox[60] == 11 && !self.attacked(60, them) {
                if self.castle & 4 != 0
                    && all & (0x60u64 << 56) == 0
                    && self.mailbox[63] == 9
                    && !self.attacked(61, them)
                    && !self.attacked(62, them)
                {
                    list.push(Move { from: 60, to: 62, promo: 0, flags: F_CASTLE });
                }
                if self.castle & 8 != 0
                    && all & (0x0Eu64 << 56) == 0
                    && self.mailbox[56] == 9
                    && !self.attacked(59, them)
                    && !self.attacked(58, them)
                {
                    list.push(Move { from: 60, to: 58, promo: 0, flags: F_CASTLE });
                }
            }
        }
    }

    /// Copy-make. Does not check legality.
    pub fn make(&self, m: Move) -> Board {
        let mut b = *self;
        let us = self.side;
        let them = us ^ 1;
        let from = m.from as usize;
        let to = m.to as usize;
        let kind = self.mailbox[from] as usize % 6;

        b.take(us, kind, from);
        if m.flags & F_EP != 0 {
            let cap = if us == WHITE { to - 8 } else { to + 8 };
            b.take(them, PAWN, cap);
        } else if self.mailbox[to] != EMPTY {
            b.take(them, self.mailbox[to] as usize % 6, to);
        }
        if kind == KING {
            match (from, to) {
                (4, 6) => {
                    b.take(WHITE, ROOK, 7);
                    b.put(WHITE, ROOK, 5);
                }
                (4, 2) => {
                    b.take(WHITE, ROOK, 0);
                    b.put(WHITE, ROOK, 3);
                }
                (60, 62) => {
                    b.take(BLACK, ROOK, 63);
                    b.put(BLACK, ROOK, 61);
                }
                (60, 58) => {
                    b.take(BLACK, ROOK, 56);
                    b.put(BLACK, ROOK, 59);
                }
                _ => {}
            }
        }
        let placed = if m.promo != 0 { m.promo as usize } else { kind };
        b.put(us, placed, to);

        b.key ^= CASTLE_KEYS[self.castle as usize];
        b.castle = self.castle & CASTLE_MASK[from] & CASTLE_MASK[to];
        b.key ^= CASTLE_KEYS[b.castle as usize];

        if self.ep != NO_EP {
            b.key ^= EP_KEYS[(self.ep % 8) as usize];
        }
        if m.flags & F_DOUBLE != 0 {
            b.ep = ((from + to) / 2) as u8;
            b.key ^= EP_KEYS[(b.ep % 8) as usize];
        } else {
            b.ep = NO_EP;
        }

        let capture = self.mailbox[to] != EMPTY || m.flags & F_EP != 0;
        b.halfmove = if kind == PAWN || capture { 0 } else { self.halfmove + 1 };
        if us == BLACK {
            b.fullmove += 1;
        }
        b.side = them;
        b.key ^= SIDE_KEY;
        b
    }

    /// Passing move (used for null-move pruning).
    pub fn make_null(&self) -> Board {
        let mut b = *self;
        if self.ep != NO_EP {
            b.key ^= EP_KEYS[(self.ep % 8) as usize];
        }
        b.ep = NO_EP;
        b.side = self.side ^ 1;
        b.key ^= SIDE_KEY;
        b.halfmove += 1;
        b
    }

    /// The position after `m` if it does not leave the mover's king attacked.
    #[inline]
    pub fn legal_child(&self, m: Move) -> Option<Board> {
        let nb = self.make(m);
        let us = self.side;
        let ks = nb.bb[us][KING];
        if ks != 0 && nb.attacked(ks.trailing_zeros() as usize, us ^ 1) {
            None
        } else {
            Some(nb)
        }
    }

    pub fn legal_moves(&self) -> Vec<Move> {
        let mut list = MoveList::new();
        self.gen_moves(&mut list, false);
        (0..list.n)
            .map(|i| list.m[i])
            .filter(|&m| self.legal_child(m).is_some())
            .collect()
    }

    /// Static exchange evaluation of move `m` (centipawns, approximate values).
    pub fn see(&self, m: Move) -> i32 {
        const SEE_VAL: [i32; 6] = [100, 320, 330, 500, 900, 20_000];
        let from = m.from as usize;
        let to = m.to as usize;
        let mut gain = [0i32; 40];
        let mut d = 0usize;

        let kind = self.mailbox[from] as usize % 6;
        gain[0] = if m.flags & F_EP != 0 {
            SEE_VAL[PAWN]
        } else if self.mailbox[to] != EMPTY {
            SEE_VAL[self.mailbox[to] as usize % 6]
        } else {
            0
        };
        let mut on_sq = kind;
        if m.promo != 0 {
            gain[0] += SEE_VAL[m.promo as usize] - SEE_VAL[PAWN];
            on_sq = m.promo as usize;
        }

        let mut occ = self.all() & !(1u64 << from);
        if m.flags & F_EP != 0 {
            let cap = if self.side == WHITE { to - 8 } else { to + 8 };
            occ &= !(1u64 << cap);
        }

        let mut side = self.side ^ 1;
        loop {
            let cand = self.attackers_to(to, occ) & self.occ[side];
            let mut found: Option<(usize, usize)> = None;
            for k in 0..6 {
                let bits = cand & self.bb[side][k];
                if bits != 0 {
                    found = Some((k, bits.trailing_zeros() as usize));
                    break;
                }
            }
            let Some((k, sq2)) = found else { break };
            d += 1;
            gain[d] = SEE_VAL[on_sq] - gain[d - 1];
            if (-gain[d - 1]).max(gain[d]) < 0 {
                break;
            }
            occ &= !(1u64 << sq2);
            on_sq = k;
            side ^= 1;
        }
        while d > 0 {
            gain[d - 1] = -((-gain[d - 1]).max(gain[d]));
            d -= 1;
        }
        gain[0]
    }
}

#[inline]
fn push_promos(list: &mut MoveList, from: usize, to: usize, cap: u8) {
    for p in [QUEEN, ROOK, BISHOP, KNIGHT] {
        list.push(Move { from: from as u8, to: to as u8, promo: p as u8, flags: cap });
    }
}

#[inline]
fn push_targets(list: &mut MoveList, from: usize, targets: u64, own: u64, enemy: u64, captures_only: bool) {
    let mut t = targets & !own;
    if captures_only {
        t &= enemy;
    }
    while t != 0 {
        let to = t.trailing_zeros() as usize;
        t &= t - 1;
        let flags = if (enemy >> to) & 1 != 0 { F_CAPTURE } else { 0 };
        list.push(Move { from: from as u8, to: to as u8, promo: 0, flags });
    }
}

/// Number of leaf nodes at `depth` (used for move-generation tests).
pub fn perft(b: &Board, depth: u32) -> u64 {
    if depth == 0 {
        return 1;
    }
    let mut list = MoveList::new();
    b.gen_moves(&mut list, false);
    let mut n = 0u64;
    for i in 0..list.n {
        if let Some(nb) = b.legal_child(list.m[i]) {
            n += if depth == 1 { 1 } else { perft(&nb, depth - 1) };
        }
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    const START: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
    const KIWI: &str = "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1";
    const POS3: &str = "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1";
    // This FEN is not the textbook position 4 (its perft(1) differs), so the counts
    // below were checked against the repo verifier (chess/verifier.py), not taken from memory.
    const POS4: &str = "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/1Q6/p1P1NPPP/R3K2R w KQkq - 0 1";
    const POS5: &str = "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8";
    const POS6: &str = "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10";

    fn p(fen: &str, d: u32) -> u64 {
        perft(&Board::from_fen(fen).unwrap(), d)
    }

    #[test]
    fn perft_start() {
        assert_eq!(p(START, 1), 20);
        assert_eq!(p(START, 2), 400);
        assert_eq!(p(START, 3), 8902);
        assert_eq!(p(START, 4), 197_281);
    }

    #[test]
    fn perft_kiwipete() {
        assert_eq!(p(KIWI, 1), 48);
        assert_eq!(p(KIWI, 2), 2039);
        assert_eq!(p(KIWI, 3), 97_862);
    }

    #[test]
    fn perft_position3() {
        assert_eq!(p(POS3, 1), 14);
        assert_eq!(p(POS3, 2), 191);
        assert_eq!(p(POS3, 3), 2812);
        assert_eq!(p(POS3, 4), 43_238);
    }

    #[test]
    fn perft_position4() {
        assert_eq!(p(POS4, 1), 48);
        assert_eq!(p(POS4, 2), 1416);
    }

    #[test]
    fn perft_position5() {
        assert_eq!(p(POS5, 1), 44);
        assert_eq!(p(POS5, 2), 1486);
        assert_eq!(p(POS5, 3), 62_379);
    }

    #[test]
    fn perft_position6() {
        assert_eq!(p(POS6, 1), 46);
        assert_eq!(p(POS6, 2), 2079);
        assert_eq!(p(POS6, 3), 89_890);
    }

    fn recompute(b: &Board) -> (i32, i32, i32) {
        let (mut mg, mut eg, mut ph) = (0, 0, 0);
        for c in 0..2 {
            let sign = if c == WHITE { 1 } else { -1 };
            for k in 0..6 {
                let mut bb = b.bb[c][k];
                while bb != 0 {
                    let sq = bb.trailing_zeros() as usize;
                    bb &= bb - 1;
                    let idx = if c == WHITE { sq ^ 56 } else { sq };
                    mg += sign * (MG_VAL[k] + MG_PST[k][idx]);
                    eg += sign * (EG_VAL[k] + EG_PST[k][idx]);
                    ph += PHASE_W[k];
                }
            }
        }
        (mg, eg, ph)
    }

    fn walk(b: &Board, depth: u32) {
        assert_eq!(b.key, b.compute_key(), "incremental key drifted");
        assert_eq!((b.mg, b.eg, b.phase), recompute(b), "incremental eval drifted");
        if depth == 0 {
            return;
        }
        let mut l = MoveList::new();
        b.gen_moves(&mut l, false);
        for i in 0..l.n {
            if let Some(nb) = b.legal_child(l.m[i]) {
                walk(&nb, depth - 1);
            }
        }
    }

    #[test]
    fn incremental_state_matches_scratch() {
        walk(&Board::from_fen(KIWI).unwrap(), 3);
        walk(&Board::from_fen(POS4).unwrap(), 3);
    }

    #[test]
    fn sliders_match_naive_rays() {
        fn naive(sq: usize, occ: u64, dirs: &[(i32, i32)]) -> u64 {
            let mut bb = 0u64;
            for &(df, dr) in dirs {
                let (mut f, mut r) = ((sq % 8) as i32 + df, (sq / 8) as i32 + dr);
                while (0..8).contains(&f) && (0..8).contains(&r) {
                    let s = (r * 8 + f) as usize;
                    bb |= 1u64 << s;
                    if occ & (1u64 << s) != 0 {
                        break;
                    }
                    f += df;
                    r += dr;
                }
            }
            bb
        }
        let rook = [(0, 1), (1, 0), (0, -1), (-1, 0)];
        let bishop = [(1, 1), (1, -1), (-1, -1), (-1, 1)];
        let mut seed: u64 = 0x1234_5678_9abc_def1;
        for _ in 0..2000 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            let occ = seed & (seed >> 3);
            for sq in 0..64 {
                assert_eq!(rook_attacks(sq, occ), naive(sq, occ, &rook));
                assert_eq!(bishop_attacks(sq, occ), naive(sq, occ, &bishop));
            }
        }
    }

    #[test]
    fn rejects_side_not_to_move_in_check() {
        // Black to move while the white king is attacked by the queen on d2.
        assert!(Board::from_fen("4k3/8/8/8/8/8/3q4/3RK3 b - - 0 1").is_none());
        assert!(Board::from_fen(START).is_some());
    }

    #[test]
    fn see_signs() {
        // White queen takes an undefended pawn: winning.
        let b = Board::from_fen("4k3/8/8/3p4/8/8/3Q4/4K3 w - - 0 1").unwrap();
        let m = Move { from: 11, to: 35, promo: 0, flags: F_CAPTURE };
        assert!(b.see(m) > 0);
        // Queen takes a pawn defended by a pawn: losing.
        let b = Board::from_fen("4k3/8/4p3/3p4/8/8/3Q4/4K3 w - - 0 1").unwrap();
        let m = Move { from: 11, to: 35, promo: 0, flags: F_CAPTURE };
        assert!(b.see(m) < 0);
    }
}
