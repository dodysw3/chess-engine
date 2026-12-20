//! claude-opus-5.5-med-rust — a bitboard alpha-beta chess engine.
//!
//! Speaks the JSON-lines protocol from ENGINES.md on stdin/stdout:
//!   in : {"type":"choose","fen":...,"turn":...,"legal_moves":[...],"ply":N,"error":null}
//!   out: {"type":"move","from":"e2","to":"e4"}
//!
//! Search: iterative deepening + aspiration windows, PVS, transposition table,
//! null-move pruning, reverse futility, razoring, futility / late-move / SEE
//! pruning, LMR, killers, counter-moves, history, check extensions and a
//! quiescence search with SEE filtering. Evaluation: tapered PST + mobility,
//! pawn structure, passed pawns, king safety, rook files, bishop pair,
//! endgame scaling and mop-up.

use std::io::{self, BufRead, Write};
use std::sync::OnceLock;
use std::time::Instant;

// ---------------------------------------------------------------- basics

const WHITE: usize = 0;
const BLACK: usize = 1;
const PAWN: usize = 0;
const KNIGHT: usize = 1;
const BISHOP: usize = 2;
const ROOK: usize = 3;
const QUEEN: usize = 4;
const KING: usize = 5;
const NO_PIECE: u8 = 12;
const NO_SQ: u8 = 64;

const FILE_A: u64 = 0x0101_0101_0101_0101;
const FILE_H: u64 = FILE_A << 7;
const RANK_2: u64 = 0xFF << 8;
const RANK_3: u64 = 0xFF << 16;
const RANK_6: u64 = 0xFF << 40;
const RANK_7: u64 = 0xFF << 48;

#[inline(always)]
fn bit(s: usize) -> u64 {
    1u64 << s
}
#[inline(always)]
fn lsb(b: u64) -> usize {
    b.trailing_zeros() as usize
}
#[inline(always)]
fn pop_lsb(b: &mut u64) -> usize {
    let s = b.trailing_zeros() as usize;
    *b &= b.wrapping_sub(1);
    s
}
#[inline(always)]
fn cnt(b: u64) -> i32 {
    b.count_ones() as i32
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
}

// ---------------------------------------------------------------- tables

const ROOK_DIRS: [(i32, i32); 4] = [(1, 0), (-1, 0), (0, 1), (0, -1)];
const BISHOP_DIRS: [(i32, i32); 4] = [(1, 1), (1, -1), (-1, 1), (-1, -1)];

struct Tables {
    knight: [u64; 64],
    king: [u64; 64],
    pawn: [[u64; 64]; 2],
    rmask: [u64; 64],
    rmagic: [u64; 64],
    rshift: [u32; 64],
    roff: [usize; 64],
    bmask: [u64; 64],
    bmagic: [u64; 64],
    bshift: [u32; 64],
    boff: [usize; 64],
    att: Vec<u64>,
    zpiece: [[u64; 64]; 12],
    zcastle: [u64; 16],
    zep: [u64; 8],
    zside: u64,
    passed: [[u64; 64]; 2],
    front: [[u64; 64]; 2],
    adj: [u64; 8],
    files: [u64; 8],
    lmr: [[i32; 64]; 64],
    dist: [[i32; 64]; 64],
    cmd: [i32; 64],
    castle_mask: [u8; 64],
    psq_mg: [[i32; 64]; 12],
    psq_eg: [[i32; 64]; 12],
}

static TABLES: OnceLock<Box<Tables>> = OnceLock::new();

#[inline(always)]
fn t() -> &'static Tables {
    unsafe { TABLES.get().unwrap_unchecked() }
}

fn on_board(r: i32, f: i32) -> bool {
    (0..8).contains(&r) && (0..8).contains(&f)
}

fn slide(sq: usize, occ: u64, dirs: &[(i32, i32)]) -> u64 {
    let mut a = 0;
    let (r0, f0) = ((sq / 8) as i32, (sq % 8) as i32);
    for &(dr, df) in dirs {
        let (mut r, mut f) = (r0 + dr, f0 + df);
        while on_board(r, f) {
            let s = (r * 8 + f) as usize;
            a |= bit(s);
            if occ & bit(s) != 0 {
                break;
            }
            r += dr;
            f += df;
        }
    }
    a
}

fn slide_mask(sq: usize, dirs: &[(i32, i32)]) -> u64 {
    let mut a = 0;
    let (r0, f0) = ((sq / 8) as i32, (sq % 8) as i32);
    for &(dr, df) in dirs {
        let (mut r, mut f) = (r0 + dr, f0 + df);
        while on_board(r, f) && on_board(r + dr, f + df) {
            a |= bit((r * 8 + f) as usize);
            r += dr;
            f += df;
        }
    }
    a
}

// Pre-computed with `engine magics` (verified at startup; searched again if wrong).
const ROOK_MAGICS: [u64; 64] = [1188950576646328352, 594485183902658560, 1801475035592919296, 612507141642650752, 4755818816406553088, 9295431834211451904, 144119590694707712, 144115738907640849, 289497015765697056, 70437467856896, 37717717765194816, 290622947814539904, 2814827093559328, 9820239733568307328, 4611967497699328512, 306807728944205956, 10412323438537490688, 18085042133667849, 141287512612873, 2449968093461479680, 2252349703979136, 1126174818369600, 4789472784896066, 10995140821252, 140739637952521, 2310346889087688705, 10952789488875602048, 1152939098940899456, 22605980542435584, 2201171001472, 869195844778330128, 1170936461462098180, 108229602589017248, 613193511717576704, 612560055522300160, 2305879310428278784, 2305922179167950080, 140754676613632, 2439742754819, 5044040690166662193, 36028934463176704, 216260743580893186, 18085325601636369, 4507997808115776, 8796160163968, 4507997707468928, 2310909870196523012, 9439690110271619089, 38351208276099584, 585538322451988736, 76720623935554304, 576759830204122240, 162693155150366208, 1153484474043859456, 18155144587837568, 40954610201919616, 35815737032705, 342555201619771393, 144150372632498241, 8070468124503181569, 9223935124315310082, 3459045997526384647, 614778835619098628, 4611686191308472594];
const BISHOP_MAGICS: [u64; 64] = [2359896139018670209, 10137499691319556, 9372132670150607360, 4789492051476480, 36328139095412736, 2534512026194768, 36311405904790400, 72576625869832, 2269735633289296, 284243150504004, 3026568517806753796, 8079460078735851776, 37159112690109008, 1127003851907072, 2314852416354388104, 2260879408177168, 2310417012213516288, 307672078327351360, 577604278890274824, 2251941615829248, 27303451235452928, 2306124492788859136, 5191560756549715968, 3459965339436581920, 1157442843523186944, 6790622606401699, 9800687152911106565, 146375785058410528, 3382374859604032, 45318570795614470, 6919817111881908738, 1585425540553508865, 1161121878901248, 75439829281931584, 5774186476925618208, 288793602100035840, 603500509189406752, 3386496384110592, 172271508994007296, 4613096769708950529, 1214015724356608, 1408131076850688, 294151522487896064, 576460890145071364, 4621440898541027600, 4616774592634191904, 4620694334390468768, 1333355786550316097, 9082034899648512, 2306425752591291424, 505531258840285186, 70934331393, 225778152488829440, 17311872160842795008, 90215239135559746, 580550897190402, 36877791879499808, 12404692768329728, 18471796488799232, 70385958257154, 21990501122576, 2910475483089019392, 2332873438521731607, 11533723116891025664];

fn find_magic(sq: usize, dirs: &[(i32, i32)], known: u64, rng: &mut Rng, att: &mut Vec<u64>) -> (u64, u64, u32, usize) {
    let mask = slide_mask(sq, dirs);
    let n = cnt(mask) as u32;
    let size = 1usize << n;
    let mut occs = Vec::with_capacity(size);
    let mut refs = Vec::with_capacity(size);
    let mut sub = 0u64;
    loop {
        occs.push(sub);
        refs.push(slide(sq, sub, dirs));
        sub = sub.wrapping_sub(mask) & mask;
        if sub == 0 {
            break;
        }
    }
    let shift = 64 - n;
    let mut table = vec![0u64; size];
    let mut used = vec![0u32; size];
    let mut epoch = 0u32;
    let mut first = true;
    loop {
        let magic = if first { known } else { rng.next() & rng.next() & rng.next() };
        first = false;
        if magic == 0 || cnt(mask.wrapping_mul(magic) >> 56) < 6 {
            continue;
        }
        epoch += 1;
        let mut ok = true;
        for i in 0..size {
            let idx = (occs[i].wrapping_mul(magic) >> shift) as usize;
            if used[idx] != epoch {
                used[idx] = epoch;
                table[idx] = refs[i];
            } else if table[idx] != refs[i] {
                ok = false;
                break;
            }
        }
        if ok {
            let off = att.len();
            att.extend_from_slice(&table);
            return (mask, magic, shift, off);
        }
    }
}

// Piece-square tables, written from White's point of view with a8 first.
#[rustfmt::skip]
const PST_MG: [[i32; 64]; 6] = [
    // pawn
    [  0,  0,  0,  0,  0,  0,  0,  0,
      40, 45, 45, 50, 50, 45, 45, 40,
      10, 15, 20, 30, 30, 20, 15, 10,
       0,  5, 10, 25, 25, 10,  5,  0,
      -5,  0,  5, 20, 20,  5,  0, -5,
      -5,  0,  0,  5,  5, -5,  0, -5,
      -5,  5,  5,-15,-15, 10, 10, -5,
       0,  0,  0,  0,  0,  0,  0,  0],
    // knight
    [-60,-40,-30,-30,-30,-30,-40,-60,
     -40,-20,  0,  5,  5,  0,-20,-40,
     -30,  5, 15, 20, 20, 15,  5,-30,
     -30,  5, 20, 25, 25, 20,  5,-30,
     -30,  0, 15, 25, 25, 15,  0,-30,
     -30,  5, 15, 15, 15, 15,  5,-30,
     -40,-20,  0,  5,  5,  0,-20,-40,
     -50,-30,-30,-30,-30,-30,-30,-50],
    // bishop
    [-20,-10,-10,-10,-10,-10,-10,-20,
     -10,  0,  0,  0,  0,  0,  0,-10,
     -10,  0,  5, 10, 10,  5,  0,-10,
     -10,  5,  5, 10, 10,  5,  5,-10,
     -10,  0, 10, 10, 10, 10,  0,-10,
     -10, 10, 10, 10, 10, 10, 10,-10,
     -10, 12,  0,  0,  0,  0, 12,-10,
     -20,-10,-15,-10,-10,-15,-10,-20],
    // rook
    [  5,  5,  5, 10, 10,  5,  5,  5,
      15, 20, 20, 20, 20, 20, 20, 15,
      -5,  0,  0,  0,  0,  0,  0, -5,
      -5,  0,  0,  0,  0,  0,  0, -5,
      -5,  0,  0,  0,  0,  0,  0, -5,
      -5,  0,  0,  0,  0,  0,  0, -5,
     -10, -5,  0,  0,  0,  0, -5,-10,
      -5,  0,  5, 10, 10,  5,  0, -5],
    // queen
    [-20,-10,-10, -5, -5,-10,-10,-20,
     -10,  0,  0,  0,  0,  0,  0,-10,
     -10,  0,  5,  5,  5,  5,  0,-10,
      -5,  0,  5,  5,  5,  5,  0, -5,
      -5,  0,  5,  5,  5,  5,  0, -5,
     -10,  5,  5,  5,  5,  5,  0,-10,
     -10,  0,  5,  0,  0,  0,  0,-10,
     -20,-10,-10, -5, -5,-10,-10,-20],
    // king
    [-40,-50,-50,-60,-60,-50,-50,-40,
     -40,-50,-50,-60,-60,-50,-50,-40,
     -40,-50,-50,-60,-60,-50,-50,-40,
     -30,-40,-40,-50,-50,-40,-40,-30,
     -20,-30,-30,-40,-40,-30,-30,-20,
     -10,-20,-20,-25,-25,-20,-20,-10,
      15, 15, -5,-20,-20,-10, 15, 15,
      15, 35, 15,-10,  0,-10, 35, 20],
];

#[rustfmt::skip]
const PST_EG: [[i32; 64]; 6] = [
    // pawn
    [  0,  0,  0,  0,  0,  0,  0,  0,
      70, 70, 65, 60, 60, 65, 70, 70,
      40, 40, 35, 30, 30, 35, 40, 40,
      20, 18, 15, 10, 10, 15, 18, 20,
       8,  6,  4,  0,  0,  4,  6,  8,
       0,  0,  0,  0,  0,  0,  0,  0,
       0,  0,  0,  0,  0,  0,  0,  0,
       0,  0,  0,  0,  0,  0,  0,  0],
    // knight
    [-50,-35,-25,-20,-20,-25,-35,-50,
     -35,-15, -5,  0,  0, -5,-15,-35,
     -25, -5, 10, 15, 15, 10, -5,-25,
     -20,  0, 15, 20, 20, 15,  0,-20,
     -20,  0, 15, 20, 20, 15,  0,-20,
     -25, -5, 10, 15, 15, 10, -5,-25,
     -35,-15, -5,  0,  0, -5,-15,-35,
     -50,-35,-25,-20,-20,-25,-35,-50],
    // bishop
    [-15,-10, -8, -5, -5, -8,-10,-15,
     -10, -5,  0,  0,  0,  0, -5,-10,
      -8,  0,  5,  5,  5,  5,  0, -8,
      -5,  0,  5, 10, 10,  5,  0, -5,
      -5,  0,  5, 10, 10,  5,  0, -5,
      -8,  0,  5,  5,  5,  5,  0, -8,
     -10, -5,  0,  0,  0,  0, -5,-10,
     -15,-10, -8, -5, -5, -8,-10,-15],
    // rook
    [ 10, 10, 10, 10, 10, 10, 10, 10,
      15, 15, 15, 15, 15, 15, 15, 15,
       5,  5,  5,  5,  5,  5,  5,  5,
       0,  0,  0,  0,  0,  0,  0,  0,
       0,  0,  0,  0,  0,  0,  0,  0,
      -5, -5, -5, -5, -5, -5, -5, -5,
      -5, -5, -5, -5, -5, -5, -5, -5,
      -5, -5,  0,  0,  0,  0, -5, -5],
    // queen
    [-20,-10,-10, -5, -5,-10,-10,-20,
     -10,  0,  5,  5,  5,  5,  0,-10,
     -10,  5, 10, 10, 10, 10,  5,-10,
      -5,  5, 10, 15, 15, 10,  5, -5,
      -5,  5, 10, 15, 15, 10,  5, -5,
     -10,  5, 10, 10, 10, 10,  5,-10,
     -10,  0,  5,  5,  5,  5,  0,-10,
     -20,-10,-10, -5, -5,-10,-10,-20],
    // king
    [-50,-35,-25,-20,-20,-25,-35,-50,
     -30,-15, -5,  0,  0, -5,-15,-30,
     -25, -5, 15, 25, 25, 15, -5,-25,
     -20,  0, 25, 35, 35, 25,  0,-20,
     -20,  0, 25, 35, 35, 25,  0,-20,
     -25, -5, 15, 25, 25, 15, -5,-25,
     -35,-20, -5,  0,  0, -5,-20,-35,
     -55,-35,-25,-20,-20,-25,-35,-55],
];

const MAT_MG: [i32; 6] = [82, 337, 365, 477, 1025, 0];
const MAT_EG: [i32; 6] = [100, 290, 310, 530, 960, 0];
const PHASE_W: [i32; 6] = [0, 1, 1, 2, 4, 0];
const SEE_VAL: [i32; 6] = [100, 320, 330, 500, 950, 20000];

fn init_tables() {
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
    let mut tb = Box::new(Tables {
        knight: [0; 64],
        king: [0; 64],
        pawn: [[0; 64]; 2],
        rmask: [0; 64],
        rmagic: [0; 64],
        rshift: [0; 64],
        roff: [0; 64],
        bmask: [0; 64],
        bmagic: [0; 64],
        bshift: [0; 64],
        boff: [0; 64],
        att: Vec::with_capacity(110_000),
        zpiece: [[0; 64]; 12],
        zcastle: [0; 16],
        zep: [0; 8],
        zside: 0,
        passed: [[0; 64]; 2],
        front: [[0; 64]; 2],
        adj: [0; 8],
        files: [0; 8],
        lmr: [[0; 64]; 64],
        dist: [[0; 64]; 64],
        cmd: [0; 64],
        castle_mask: [15; 64],
        psq_mg: [[0; 64]; 12],
        psq_eg: [[0; 64]; 12],
    });
    for sq in 0..64usize {
        let (r, f) = ((sq / 8) as i32, (sq % 8) as i32);
        for (dr, df) in [(1, 2), (2, 1), (-1, 2), (-2, 1), (1, -2), (2, -1), (-1, -2), (-2, -1)] {
            if on_board(r + dr, f + df) {
                tb.knight[sq] |= bit(((r + dr) * 8 + f + df) as usize);
            }
        }
        for dr in -1..=1 {
            for df in -1..=1 {
                if (dr != 0 || df != 0) && on_board(r + dr, f + df) {
                    tb.king[sq] |= bit(((r + dr) * 8 + f + df) as usize);
                }
            }
        }
        for df in [-1, 1] {
            if on_board(r + 1, f + df) {
                tb.pawn[WHITE][sq] |= bit(((r + 1) * 8 + f + df) as usize);
            }
            if on_board(r - 1, f + df) {
                tb.pawn[BLACK][sq] |= bit(((r - 1) * 8 + f + df) as usize);
            }
        }
        for s2 in 0..64usize {
            let (r2, f2) = ((s2 / 8) as i32, (s2 % 8) as i32);
            tb.dist[sq][s2] = (r - r2).abs().max((f - f2).abs());
            if (f2 - f).abs() <= 1 {
                if r2 > r {
                    tb.passed[WHITE][sq] |= bit(s2);
                }
                if r2 < r {
                    tb.passed[BLACK][sq] |= bit(s2);
                }
            }
            if f2 == f {
                if r2 > r {
                    tb.front[WHITE][sq] |= bit(s2);
                }
                if r2 < r {
                    tb.front[BLACK][sq] |= bit(s2);
                }
            }
        }
        tb.cmd[sq] = (3 - f).max(f - 4) + (3 - r).max(r - 4);
    }
    for f in 0..8 {
        tb.files[f] = FILE_A << f;
    }
    for f in 0..8 {
        if f > 0 {
            tb.adj[f] |= tb.files[f - 1];
        }
        if f < 7 {
            tb.adj[f] |= tb.files[f + 1];
        }
    }
    let mut att = std::mem::take(&mut tb.att);
    for sq in 0..64 {
        let (m, mg, sh, off) = find_magic(sq, &ROOK_DIRS, ROOK_MAGICS[sq], &mut rng, &mut att);
        tb.rmask[sq] = m;
        tb.rmagic[sq] = mg;
        tb.rshift[sq] = sh;
        tb.roff[sq] = off;
        let (m, mg, sh, off) = find_magic(sq, &BISHOP_DIRS, BISHOP_MAGICS[sq], &mut rng, &mut att);
        tb.bmask[sq] = m;
        tb.bmagic[sq] = mg;
        tb.bshift[sq] = sh;
        tb.boff[sq] = off;
    }
    tb.att = att;
    for p in 0..12 {
        for sq in 0..64 {
            tb.zpiece[p][sq] = rng.next();
        }
    }
    for i in 0..16 {
        tb.zcastle[i] = rng.next();
    }
    for i in 0..8 {
        tb.zep[i] = rng.next();
    }
    tb.zside = rng.next();
    for d in 1..64 {
        for m in 1..64 {
            tb.lmr[d][m] = (0.75 + (d as f64).ln() * (m as f64).ln() / 2.25) as i32;
        }
    }
    tb.castle_mask[0] &= !2;
    tb.castle_mask[4] &= !3;
    tb.castle_mask[7] &= !1;
    tb.castle_mask[56] &= !8;
    tb.castle_mask[60] &= !12;
    tb.castle_mask[63] &= !4;
    for pt in 0..6 {
        for sq in 0..64 {
            // white piece on sq -> table index sq ^ 56; black -> sq
            tb.psq_mg[pt][sq] = MAT_MG[pt] + PST_MG[pt][sq ^ 56];
            tb.psq_eg[pt][sq] = MAT_EG[pt] + PST_EG[pt][sq ^ 56];
            tb.psq_mg[6 + pt][sq] = -(MAT_MG[pt] + PST_MG[pt][sq]);
            tb.psq_eg[6 + pt][sq] = -(MAT_EG[pt] + PST_EG[pt][sq]);
        }
    }
    let _ = TABLES.set(tb);
}

#[inline(always)]
fn rook_att(sq: usize, occ: u64) -> u64 {
    let tb = t();
    let idx = ((occ & tb.rmask[sq]).wrapping_mul(tb.rmagic[sq]) >> tb.rshift[sq]) as usize;
    unsafe { *tb.att.get_unchecked(tb.roff[sq] + idx) }
}
#[inline(always)]
fn bishop_att(sq: usize, occ: u64) -> u64 {
    let tb = t();
    let idx = ((occ & tb.bmask[sq]).wrapping_mul(tb.bmagic[sq]) >> tb.bshift[sq]) as usize;
    unsafe { *tb.att.get_unchecked(tb.boff[sq] + idx) }
}

// ---------------------------------------------------------------- moves

type Move = u16;
// flags: 0 quiet, 1 double push, 2 O-O, 3 O-O-O, 4 capture, 5 en passant,
//        8..11 promo N,B,R,Q, 12..15 capture-promo N,B,R,Q
#[inline(always)]
fn mk(from: usize, to: usize, flag: u16) -> Move {
    from as u16 | (to as u16) << 6 | flag << 12
}
#[inline(always)]
fn m_from(m: Move) -> usize {
    (m & 63) as usize
}
#[inline(always)]
fn m_to(m: Move) -> usize {
    ((m >> 6) & 63) as usize
}
#[inline(always)]
fn m_flag(m: Move) -> u16 {
    m >> 12
}
#[inline(always)]
fn is_cap(m: Move) -> bool {
    m_flag(m) & 4 != 0
}
#[inline(always)]
fn is_promo(m: Move) -> bool {
    m_flag(m) & 8 != 0
}
#[inline(always)]
fn promo_type(m: Move) -> usize {
    (m_flag(m) & 3) as usize + 1
}

struct MoveList {
    m: [Move; 256],
    s: [i32; 256],
    n: usize,
}
impl MoveList {
    fn new() -> Self {
        MoveList { m: [0; 256], s: [0; 256], n: 0 }
    }
    #[inline(always)]
    fn push(&mut self, m: Move) {
        self.m[self.n] = m;
        self.n += 1;
    }
    /// Selection step: move the best-scored remaining move to index i.
    #[inline]
    fn pick(&mut self, i: usize) -> Move {
        let mut best = i;
        for j in i + 1..self.n {
            if self.s[j] > self.s[best] {
                best = j;
            }
        }
        self.m.swap(i, best);
        self.s.swap(i, best);
        self.m[i]
    }
}

fn sq_name(sq: usize) -> String {
    let f = (b'a' + (sq % 8) as u8) as char;
    let r = (b'1' + (sq / 8) as u8) as char;
    format!("{}{}", f, r)
}

// ---------------------------------------------------------------- position

#[derive(Clone, Copy)]
struct Pos {
    pc: [u64; 6],
    col: [u64; 2],
    board: [u8; 64],
    stm: usize,
    castle: u8,
    ep: u8,
    half: u32,
    hash: u64,
    mg: i32,
    eg: i32,
    phase: i32,
}

impl Pos {
    fn empty() -> Pos {
        Pos {
            pc: [0; 6],
            col: [0; 2],
            board: [NO_PIECE; 64],
            stm: WHITE,
            castle: 0,
            ep: NO_SQ,
            half: 0,
            hash: 0,
            mg: 0,
            eg: 0,
            phase: 0,
        }
    }

    #[inline(always)]
    fn add(&mut self, code: usize, sq: usize) {
        let tb = t();
        let b = bit(sq);
        self.pc[code % 6] |= b;
        self.col[code / 6] |= b;
        self.board[sq] = code as u8;
        self.hash ^= tb.zpiece[code][sq];
        self.mg += tb.psq_mg[code][sq];
        self.eg += tb.psq_eg[code][sq];
        self.phase += PHASE_W[code % 6];
    }

    #[inline(always)]
    fn remove(&mut self, sq: usize) {
        let tb = t();
        let code = self.board[sq] as usize;
        let b = bit(sq);
        self.pc[code % 6] &= !b;
        self.col[code / 6] &= !b;
        self.board[sq] = NO_PIECE;
        self.hash ^= tb.zpiece[code][sq];
        self.mg -= tb.psq_mg[code][sq];
        self.eg -= tb.psq_eg[code][sq];
        self.phase -= PHASE_W[code % 6];
    }

    #[inline(always)]
    fn occ(&self) -> u64 {
        self.col[0] | self.col[1]
    }

    #[inline(always)]
    fn pieces(&self, c: usize, pt: usize) -> u64 {
        self.pc[pt] & self.col[c]
    }

    #[inline(always)]
    fn king_sq(&self, c: usize) -> usize {
        lsb(self.pc[KING] & self.col[c])
    }

    fn from_fen(fen: &str) -> Option<Pos> {
        let mut p = Pos::empty();
        let parts: Vec<&str> = fen.split_whitespace().collect();
        if parts.is_empty() {
            return None;
        }
        let mut r = 7i32;
        let mut f = 0i32;
        for ch in parts[0].chars() {
            match ch {
                '/' => {
                    r -= 1;
                    f = 0;
                }
                '1'..='8' => f += ch as i32 - '0' as i32,
                _ => {
                    let lower = ch.to_ascii_lowercase();
                    let pt = match lower {
                        'p' => PAWN,
                        'n' => KNIGHT,
                        'b' => BISHOP,
                        'r' => ROOK,
                        'q' => QUEEN,
                        'k' => KING,
                        _ => return None,
                    };
                    let c = if ch.is_ascii_uppercase() { WHITE } else { BLACK };
                    if !(0..8).contains(&r) || !(0..8).contains(&f) {
                        return None;
                    }
                    p.add(c * 6 + pt, (r * 8 + f) as usize);
                    f += 1;
                }
            }
        }
        if cnt(p.pieces(WHITE, KING)) != 1 || cnt(p.pieces(BLACK, KING)) != 1 {
            return None;
        }
        let side = parts.get(1).copied().unwrap_or("w");
        p.stm = if side.starts_with('b') { BLACK } else { WHITE };
        if let Some(cs) = parts.get(2) {
            for ch in cs.chars() {
                match ch {
                    'K' => p.castle |= 1,
                    'Q' => p.castle |= 2,
                    'k' => p.castle |= 4,
                    'q' => p.castle |= 8,
                    _ => {}
                }
            }
        }
        // drop rights that the board cannot support
        if p.board[4] != KING as u8 {
            p.castle &= !3;
        }
        if p.board[7] != ROOK as u8 {
            p.castle &= !1;
        }
        if p.board[0] != ROOK as u8 {
            p.castle &= !2;
        }
        if p.board[60] != (6 + KING) as u8 {
            p.castle &= !12;
        }
        if p.board[63] != (6 + ROOK) as u8 {
            p.castle &= !4;
        }
        if p.board[56] != (6 + ROOK) as u8 {
            p.castle &= !8;
        }
        if let Some(eps) = parts.get(3) {
            let b = eps.as_bytes();
            if b.len() == 2 && (b'a'..=b'h').contains(&b[0]) && (b'1'..=b'8').contains(&b[1]) {
                let sq = ((b[1] - b'1') * 8 + (b[0] - b'a')) as usize;
                // keep only if a pawn can actually capture there
                if t().pawn[p.stm ^ 1][sq] & p.pieces(p.stm, PAWN) != 0 {
                    p.ep = sq as u8;
                }
            }
        }
        if let Some(h) = parts.get(4) {
            p.half = h.parse().unwrap_or(0);
        }
        let tb = t();
        p.hash ^= tb.zcastle[p.castle as usize];
        if p.ep != NO_SQ {
            p.hash ^= tb.zep[(p.ep & 7) as usize];
        }
        if p.stm == BLACK {
            p.hash ^= tb.zside;
        }
        Some(p)
    }

    #[inline]
    fn attackers_to(&self, sq: usize, occ: u64) -> u64 {
        let tb = t();
        (tb.pawn[BLACK][sq] & self.pieces(WHITE, PAWN))
            | (tb.pawn[WHITE][sq] & self.pieces(BLACK, PAWN))
            | (tb.knight[sq] & self.pc[KNIGHT])
            | (tb.king[sq] & self.pc[KING])
            | (bishop_att(sq, occ) & (self.pc[BISHOP] | self.pc[QUEEN]))
            | (rook_att(sq, occ) & (self.pc[ROOK] | self.pc[QUEEN]))
    }

    #[inline]
    fn attacked(&self, sq: usize, by: usize) -> bool {
        let tb = t();
        let them = self.col[by];
        if tb.pawn[by ^ 1][sq] & self.pc[PAWN] & them != 0 {
            return true;
        }
        if tb.knight[sq] & self.pc[KNIGHT] & them != 0 {
            return true;
        }
        if tb.king[sq] & self.pc[KING] & them != 0 {
            return true;
        }
        let occ = self.occ();
        if bishop_att(sq, occ) & (self.pc[BISHOP] | self.pc[QUEEN]) & them != 0 {
            return true;
        }
        rook_att(sq, occ) & (self.pc[ROOK] | self.pc[QUEEN]) & them != 0
    }

    #[inline]
    fn in_check(&self) -> bool {
        self.attacked(self.king_sq(self.stm), self.stm ^ 1)
    }

    /// True if the side that just moved left its own king in check.
    #[inline]
    fn illegal(&self) -> bool {
        self.attacked(self.king_sq(self.stm ^ 1), self.stm)
    }

    fn make(&self, m: Move) -> Pos {
        let tb = t();
        let mut p = *self;
        let from = m_from(m);
        let to = m_to(m);
        let flag = m_flag(m);
        let us = self.stm;
        let code = self.board[from] as usize;
        p.hash ^= tb.zcastle[p.castle as usize];
        if p.ep != NO_SQ {
            p.hash ^= tb.zep[(p.ep & 7) as usize];
            p.ep = NO_SQ;
        }
        p.half += 1;
        if flag == 5 {
            let cap = if us == WHITE { to - 8 } else { to + 8 };
            p.remove(cap);
        } else if flag & 4 != 0 {
            p.remove(to);
            p.half = 0;
        }
        p.remove(from);
        if flag & 8 != 0 {
            p.add(us * 6 + promo_type(m), to);
        } else {
            p.add(code, to);
        }
        if code % 6 == PAWN {
            p.half = 0;
            if flag == 1 {
                let ep = (from + to) / 2;
                if tb.pawn[us][ep] & p.pieces(us ^ 1, PAWN) != 0 {
                    p.ep = ep as u8;
                    p.hash ^= tb.zep[ep & 7];
                }
            }
        } else if flag == 2 {
            p.remove(from + 3);
            p.add(us * 6 + ROOK, from + 1);
        } else if flag == 3 {
            p.remove(from - 4);
            p.add(us * 6 + ROOK, from - 1);
        }
        p.castle &= tb.castle_mask[from] & tb.castle_mask[to];
        p.hash ^= tb.zcastle[p.castle as usize];
        p.stm ^= 1;
        p.hash ^= tb.zside;
        p
    }

    fn make_null(&self) -> Pos {
        let tb = t();
        let mut p = *self;
        if p.ep != NO_SQ {
            p.hash ^= tb.zep[(p.ep & 7) as usize];
            p.ep = NO_SQ;
        }
        p.stm ^= 1;
        p.hash ^= tb.zside;
        p.half = 0;
        p
    }

    fn gen(&self, ml: &mut MoveList, tactical: bool) {
        let tb = t();
        let us = self.stm;
        let them = us ^ 1;
        let occ = self.occ();
        let own = self.col[us];
        let enemy = self.col[them];
        let targets = if tactical { enemy } else { !own };

        // pawns
        let pawns = self.pieces(us, PAWN);
        let (rank7, rank3) = if us == WHITE { (RANK_7, RANK_3) } else { (RANK_2, RANK_6) };
        let promo = pawns & rank7;
        let normal = pawns & !rank7;
        let fwd = |b: u64| if us == WHITE { b << 8 } else { b >> 8 };
        let up: i32 = if us == WHITE { 8 } else { -8 };
        if !tactical {
            let p1 = fwd(normal) & !occ;
            let p2 = fwd(p1 & rank3) & !occ;
            let mut b = p1;
            while b != 0 {
                let to = pop_lsb(&mut b);
                ml.push(mk((to as i32 - up) as usize, to, 0));
            }
            let mut b = p2;
            while b != 0 {
                let to = pop_lsb(&mut b);
                ml.push(mk((to as i32 - 2 * up) as usize, to, 1));
            }
        }
        // captures (left = towards a-file, right = towards h-file)
        let (capl, capr, dl, dr) = if us == WHITE {
            (((normal | promo) & !FILE_A) << 7, ((normal | promo) & !FILE_H) << 9, 7i32, 9i32)
        } else {
            (((normal | promo) & !FILE_A) >> 9, ((normal | promo) & !FILE_H) >> 7, -9i32, -7i32)
        };
        for (caps, d) in [(capl & enemy, dl), (capr & enemy, dr)] {
            let mut b = caps;
            while b != 0 {
                let to = pop_lsb(&mut b);
                let from = (to as i32 - d) as usize;
                if bit(from) & promo != 0 {
                    for f in (12..=15).rev() {
                        ml.push(mk(from, to, f));
                    }
                } else {
                    ml.push(mk(from, to, 4));
                }
            }
        }
        // promotions by push
        let mut b = fwd(promo) & !occ;
        while b != 0 {
            let to = pop_lsb(&mut b);
            let from = (to as i32 - up) as usize;
            ml.push(mk(from, to, 11));
            if !tactical {
                ml.push(mk(from, to, 8));
                ml.push(mk(from, to, 9));
                ml.push(mk(from, to, 10));
            }
        }
        if self.ep != NO_SQ {
            let ep = self.ep as usize;
            let mut b = tb.pawn[them][ep] & normal;
            while b != 0 {
                let from = pop_lsb(&mut b);
                ml.push(mk(from, ep, 5));
            }
        }

        // pieces
        for pt in KNIGHT..=KING {
            let mut pcs = self.pieces(us, pt);
            while pcs != 0 {
                let from = pop_lsb(&mut pcs);
                let a = match pt {
                    KNIGHT => tb.knight[from],
                    BISHOP => bishop_att(from, occ),
                    ROOK => rook_att(from, occ),
                    QUEEN => bishop_att(from, occ) | rook_att(from, occ),
                    _ => tb.king[from],
                } & targets;
                let mut b = a;
                while b != 0 {
                    let to = pop_lsb(&mut b);
                    ml.push(mk(from, to, if enemy & bit(to) != 0 { 4 } else { 0 }));
                }
            }
        }

        // castling
        if !tactical && self.castle != 0 {
            let base = if us == WHITE { 0 } else { 56 };
            let (kr, qr) = if us == WHITE { (1u8, 2u8) } else { (4u8, 8u8) };
            let k = base + 4;
            if self.board[k] as usize == us * 6 + KING {
                if self.castle & kr != 0
                    && occ & (bit(base + 5) | bit(base + 6)) == 0
                    && self.board[base + 7] as usize == us * 6 + ROOK
                    && !self.attacked(k, them)
                    && !self.attacked(base + 5, them)
                    && !self.attacked(base + 6, them)
                {
                    ml.push(mk(k, base + 6, 2));
                }
                if self.castle & qr != 0
                    && occ & (bit(base + 1) | bit(base + 2) | bit(base + 3)) == 0
                    && self.board[base] as usize == us * 6 + ROOK
                    && !self.attacked(k, them)
                    && !self.attacked(base + 3, them)
                    && !self.attacked(base + 2, them)
                {
                    ml.push(mk(k, base + 2, 3));
                }
            }
        }
    }

    fn legal_moves(&self) -> Vec<Move> {
        let mut ml = MoveList::new();
        self.gen(&mut ml, false);
        let mut v = Vec::new();
        for i in 0..ml.n {
            if !self.make(ml.m[i]).illegal() {
                v.push(ml.m[i]);
            }
        }
        v
    }

    /// Static exchange evaluation: is the material outcome of m >= thr?
    fn see_ge(&self, m: Move, thr: i32) -> bool {
        let flag = m_flag(m);
        if flag == 2 || flag == 3 || flag == 5 || is_promo(m) {
            return 0 >= thr;
        }
        let from = m_from(m);
        let to = m_to(m);
        let victim = self.board[to];
        let mut swap = if victim == NO_PIECE { 0 } else { SEE_VAL[victim as usize % 6] } - thr;
        if swap < 0 {
            return false;
        }
        swap = SEE_VAL[self.board[from] as usize % 6] - swap;
        if swap <= 0 {
            return true;
        }
        let mut occ = self.occ() ^ bit(from) ^ bit(to);
        let mut stm = self.stm;
        let mut attackers = self.attackers_to(to, occ);
        let bq = self.pc[BISHOP] | self.pc[QUEEN];
        let rq = self.pc[ROOK] | self.pc[QUEEN];
        let mut res = 1;
        loop {
            stm ^= 1;
            attackers &= occ;
            let stm_att = attackers & self.col[stm];
            if stm_att == 0 {
                break;
            }
            res ^= 1;
            let b;
            if { b = stm_att & self.pc[PAWN]; b != 0 } {
                swap = SEE_VAL[PAWN] - swap;
                if swap < res {
                    break;
                }
                occ ^= b & b.wrapping_neg();
                attackers |= bishop_att(to, occ) & bq;
            } else if stm_att & self.pc[KNIGHT] != 0 {
                let b = stm_att & self.pc[KNIGHT];
                swap = SEE_VAL[KNIGHT] - swap;
                if swap < res {
                    break;
                }
                occ ^= b & b.wrapping_neg();
            } else if stm_att & self.pc[BISHOP] != 0 {
                let b = stm_att & self.pc[BISHOP];
                swap = SEE_VAL[BISHOP] - swap;
                if swap < res {
                    break;
                }
                occ ^= b & b.wrapping_neg();
                attackers |= bishop_att(to, occ) & bq;
            } else if stm_att & self.pc[ROOK] != 0 {
                let b = stm_att & self.pc[ROOK];
                swap = SEE_VAL[ROOK] - swap;
                if swap < res {
                    break;
                }
                occ ^= b & b.wrapping_neg();
                attackers |= rook_att(to, occ) & rq;
            } else if stm_att & self.pc[QUEEN] != 0 {
                let b = stm_att & self.pc[QUEEN];
                swap = SEE_VAL[QUEEN] - swap;
                if swap < res {
                    break;
                }
                occ ^= b & b.wrapping_neg();
                attackers |= (bishop_att(to, occ) & bq) | (rook_att(to, occ) & rq);
            } else {
                // king: may capture only if the opponent has no attackers left
                return if attackers & !self.col[stm] & occ != 0 { res ^ 1 != 0 } else { res != 0 };
            }
        }
        res != 0
    }

    fn non_pawn(&self, c: usize) -> bool {
        self.col[c] & !(self.pc[PAWN] | self.pc[KING]) != 0
    }

    fn insufficient(&self) -> bool {
        if self.pc[PAWN] | self.pc[ROOK] | self.pc[QUEEN] != 0 {
            return false;
        }
        cnt(self.pc[KNIGHT] | self.pc[BISHOP]) <= 1
    }
}

fn perft(p: &Pos, d: u32) -> u64 {
    if d == 0 {
        return 1;
    }
    let mut ml = MoveList::new();
    p.gen(&mut ml, false);
    let mut n = 0;
    for i in 0..ml.n {
        let np = p.make(ml.m[i]);
        if np.illegal() {
            continue;
        }
        n += perft(&np, d - 1);
    }
    n
}

// ---------------------------------------------------------------- evaluation

const PASS_MG: [i32; 8] = [0, 0, 5, 10, 25, 45, 70, 0];
const PASS_EG: [i32; 8] = [0, 10, 15, 30, 55, 90, 140, 0];
const ATT_W: [i32; 6] = [0, 20, 20, 40, 80, 0];
const ATT_SCALE: [i32; 8] = [0, 0, 50, 75, 88, 94, 97, 99];

fn evaluate(p: &Pos) -> i32 {
    let tb = t();
    if p.insufficient() {
        return 0;
    }
    let mut mg = p.mg;
    let mut eg = p.eg;
    let occ = p.occ();
    let wp = p.pieces(WHITE, PAWN);
    let bp = p.pieces(BLACK, PAWN);
    let patt = [((wp & !FILE_A) << 7) | ((wp & !FILE_H) << 9), ((bp & !FILE_A) >> 9) | ((bp & !FILE_H) >> 7)];
    let kings = [p.king_sq(WHITE), p.king_sq(BLACK)];

    for c in 0..2 {
        let sign = if c == WHITE { 1 } else { -1 };
        let them = c ^ 1;
        let own = p.col[c];
        let own_p = p.pieces(c, PAWN);
        let enemy_p = p.pieces(them, PAWN);
        let mob_area = !own & !patt[them];
        let ek = kings[them];
        let kzone = tb.king[ek] | bit(ek);
        let (mut m, mut e) = (0i32, 0i32);
        let mut att_n = 0;
        let mut att_w = 0;

        let mut b = p.pieces(c, KNIGHT);
        while b != 0 {
            let sq = pop_lsb(&mut b);
            let a = tb.knight[sq];
            let mob = cnt(a & mob_area);
            m += 4 * (mob - 4);
            e += 4 * (mob - 4);
            if a & kzone != 0 {
                att_n += 1;
                att_w += ATT_W[KNIGHT] + 4 * cnt(a & kzone);
            }
            if bit(sq) & patt[them] != 0 {
                m -= 35;
                e -= 25;
            }
            // outpost: defended by own pawn, cannot be chased by enemy pawns
            let rel = if c == WHITE { sq / 8 } else { 7 - sq / 8 };
            if rel >= 3 && rel <= 5 && bit(sq) & patt[c] != 0 && enemy_p & tb.passed[c][sq] & tb.adj[sq & 7] == 0 {
                m += 20;
                e += 10;
            }
        }
        let mut b = p.pieces(c, BISHOP);
        if cnt(b) >= 2 {
            m += 30;
            e += 50;
        }
        while b != 0 {
            let sq = pop_lsb(&mut b);
            let a = bishop_att(sq, occ ^ p.pieces(c, QUEEN));
            let mob = cnt(a & mob_area);
            m += 5 * (mob - 6);
            e += 5 * (mob - 6);
            if a & kzone != 0 {
                att_n += 1;
                att_w += ATT_W[BISHOP] + 4 * cnt(a & kzone);
            }
            if bit(sq) & patt[them] != 0 {
                m -= 35;
                e -= 25;
            }
        }
        let mut b = p.pieces(c, ROOK);
        while b != 0 {
            let sq = pop_lsb(&mut b);
            let a = rook_att(sq, occ ^ p.pieces(c, ROOK) ^ p.pieces(c, QUEEN));
            let mob = cnt(a & mob_area);
            m += 2 * (mob - 7);
            e += 4 * (mob - 7);
            if a & kzone != 0 {
                att_n += 1;
                att_w += ATT_W[ROOK] + 4 * cnt(a & kzone);
            }
            let fm = tb.files[sq & 7];
            if own_p & fm == 0 {
                if enemy_p & fm == 0 {
                    m += 25;
                    e += 10;
                } else {
                    m += 12;
                    e += 5;
                }
            }
            let rel = if c == WHITE { sq / 8 } else { 7 - sq / 8 };
            let ekrel = if c == WHITE { ek / 8 } else { 7 - ek / 8 };
            if rel == 6 && ekrel == 7 {
                m += 15;
                e += 25;
            }
            if bit(sq) & patt[them] != 0 {
                m -= 40;
                e -= 30;
            }
        }
        let mut b = p.pieces(c, QUEEN);
        while b != 0 {
            let sq = pop_lsb(&mut b);
            let a = bishop_att(sq, occ) | rook_att(sq, occ);
            let mob = cnt(a & mob_area);
            m += mob - 13;
            e += 2 * (mob - 13);
            if a & kzone != 0 {
                att_n += 1;
                att_w += ATT_W[QUEEN] + 4 * cnt(a & kzone);
            }
            if bit(sq) & patt[them] != 0 {
                m -= 50;
                e -= 30;
            }
        }
        if p.pieces(c, QUEEN) != 0 || att_n >= 3 {
            m += att_w * ATT_SCALE[att_n.min(7) as usize] / 100;
        }

        // pawns
        let mut b = own_p;
        while b != 0 {
            let sq = pop_lsb(&mut b);
            let f = sq & 7;
            let rel = if c == WHITE { sq / 8 } else { 7 - sq / 8 };
            if own_p & tb.adj[f] == 0 {
                m -= 10;
                e -= 15;
            }
            if own_p & tb.front[c][sq] != 0 {
                m -= 10;
                e -= 20;
            }
            if bit(sq) & patt[c] != 0 {
                m += 6;
                e += 8;
            }
            if enemy_p & tb.passed[c][sq] == 0 && own_p & tb.front[c][sq] == 0 {
                m += PASS_MG[rel];
                e += PASS_EG[rel];
                let stop = if c == WHITE { sq + 8 } else { sq - 8 };
                if rel >= 3 {
                    let w = rel as i32 - 2;
                    e += (tb.dist[ek][stop] * 5 - tb.dist[kings[c]][stop] * 2) * w;
                    if occ & bit(stop) != 0 {
                        e -= PASS_EG[rel] / 3;
                    } else if p.col[them] & tb.front[c][sq] == 0 && !p.non_pawn(them) {
                        // square rule vs a bare king (plus pawns)
                        let promo_sq = if c == WHITE { 56 + f } else { f };
                        let ptm = if p.stm == c { 0 } else { 1 };
                        let dist_p = 7 - rel as i32 - if rel == 1 { 1 } else { 0 };
                        if tb.dist[ek][promo_sq] - ptm > dist_p {
                            e += 400;
                        }
                    }
                }
            }
        }

        // king shelter (middlegame)
        let k = kings[c];
        let krel = if c == WHITE { k / 8 } else { 7 - k / 8 };
        if krel <= 1 {
            let kf = (k & 7) as i32;
            let shield = own_p & tb.passed[c][k];
            for f in (kf - 1).max(0)..=(kf + 1).min(7) {
                let fp = shield & tb.files[f as usize];
                if fp == 0 {
                    m -= 25;
                    if enemy_p & tb.files[f as usize] == 0 {
                        m -= 10;
                    }
                } else {
                    let nearest = if c == WHITE { lsb(fp) } else { 63 - fp.leading_zeros() as usize };
                    let d = tb.dist[k][nearest].max(((nearest / 8) as i32 - (k / 8) as i32).abs());
                    if d == 2 {
                        m -= 8;
                    } else if d >= 3 {
                        m -= 18;
                    }
                }
            }
        }

        mg += sign * m;
        eg += sign * e;
    }

    let phase = p.phase.min(24);
    let mut score = (mg * phase + eg * (24 - phase)) / 24;

    // endgame scaling
    let strong = if score > 0 { WHITE } else { BLACK };
    let weak = strong ^ 1;
    let npm = |c: usize| {
        cnt(p.pieces(c, KNIGHT)) * 320 + cnt(p.pieces(c, BISHOP)) * 330 + cnt(p.pieces(c, ROOK)) * 500 + cnt(p.pieces(c, QUEEN)) * 950
    };
    let (ns, nw) = (npm(strong), npm(weak));
    if p.pieces(strong, PAWN) == 0 {
        if ns - nw < 400 {
            score /= 8;
        } else if nw == 0 && ns == 640 && p.pieces(strong, BISHOP) == 0 {
            score /= 16; // KNN vs K
        }
    }
    if ns == 330 && nw == 330 {
        let wb = p.pieces(WHITE, BISHOP);
        let bb = p.pieces(BLACK, BISHOP);
        const LIGHT: u64 = 0x55AA_55AA_55AA_55AA;
        if wb != 0 && bb != 0 && ((wb & LIGHT != 0) != (bb & LIGHT != 0)) {
            score = score * 5 / 8;
        }
    }
    // mop-up: drive a bare king to the edge
    if p.col[weak] == p.pieces(weak, KING) && ns >= 500 {
        let wk = p.king_sq(weak);
        let sk = p.king_sq(strong);
        let bonus = 12 * tb.cmd[wk] + 6 * (14 - (((wk & 7) as i32 - (sk & 7) as i32).abs() + ((wk / 8) as i32 - (sk / 8) as i32).abs()));
        // KBN: push to a corner of the bishop's colour
        let mut extra = 0;
        if ns == 650 && p.pieces(strong, BISHOP) != 0 && p.pieces(strong, KNIGHT) != 0 {
            const LIGHT: u64 = 0x55AA_55AA_55AA_55AA;
            let light = p.pieces(strong, BISHOP) & LIGHT != 0;
            let corners: [usize; 2] = if light { [7, 56] } else { [0, 63] };
            let d = tb.dist[wk][corners[0]].min(tb.dist[wk][corners[1]]);
            extra = 20 * (7 - d);
        }
        score += if strong == WHITE { bonus + extra } else { -(bonus + extra) };
    }

    let s = if p.stm == WHITE { score } else { -score };
    s + 12
}

// ---------------------------------------------------------------- search

const MAX_PLY: usize = 128;
const INF: i32 = 32500;
const MATE: i32 = 32000;
const MATE_BOUND: i32 = 31000;
const NONE_EVAL: i32 = -32600;

const B_LOWER: u8 = 1;
const B_UPPER: u8 = 2;
const B_EXACT: u8 = 3;

#[derive(Clone, Copy, Default)]
struct TTE {
    key: u32,
    mv: u16,
    score: i16,
    eval: i16,
    depth: i8,
    flag: u8, // bound in low 2 bits, generation in the rest
}

struct Searcher {
    tt: Vec<TTE>,
    tt_mask: usize,
    gen: u8,
    hist: Vec<[[i32; 64]; 64]>,
    counter: Vec<[Move; 64]>,
    killers: [[Move; 2]; MAX_PLY + 8],
    ss_eval: [i32; MAX_PLY + 8],
    ss_move: [Move; MAX_PLY + 8],
    ss_piece: [u8; MAX_PLY + 8],
    rep: Vec<u64>,
    nodes: u64,
    stop: bool,
    can_stop: bool,
    start: Instant,
    hard_ms: u64,
    node_limit: u64,
    root_best: Move,
    sel_depth: usize,
}

fn score_to_tt(s: i32, ply: usize) -> i32 {
    if s >= MATE_BOUND {
        s + ply as i32
    } else if s <= -MATE_BOUND {
        s - ply as i32
    } else {
        s
    }
}
fn score_from_tt(s: i32, ply: usize) -> i32 {
    if s >= MATE_BOUND {
        s - ply as i32
    } else if s <= -MATE_BOUND {
        s + ply as i32
    } else {
        s
    }
}

impl Searcher {
    fn new(tt_bits: u32) -> Self {
        let n = 1usize << tt_bits;
        Searcher {
            tt: vec![TTE::default(); n],
            tt_mask: n - 1,
            gen: 0,
            hist: vec![[[0; 64]; 64]; 2],
            counter: vec![[0; 64]; 12],
            killers: [[0; 2]; MAX_PLY + 8],
            ss_eval: [0; MAX_PLY + 8],
            ss_move: [0; MAX_PLY + 8],
            ss_piece: [0; MAX_PLY + 8],
            rep: Vec::with_capacity(1024),
            nodes: 0,
            stop: false,
            can_stop: false,
            start: Instant::now(),
            hard_ms: 1000,
            node_limit: 0,
            root_best: 0,
            sel_depth: 0,
        }
    }

    #[inline]
    fn probe(&self, h: u64) -> Option<TTE> {
        let e = self.tt[h as usize & self.tt_mask];
        if e.key == (h >> 32) as u32 && e.flag & 3 != 0 {
            Some(e)
        } else {
            None
        }
    }

    #[inline]
    fn store(&mut self, h: u64, mv: Move, score: i32, eval: i32, depth: i32, bound: u8, ply: usize) {
        let gen = self.gen;
        let e = &mut self.tt[h as usize & self.tt_mask];
        let key = (h >> 32) as u32;
        let same = e.key == key;
        if !same || bound == B_EXACT || depth + 3 >= e.depth as i32 || (e.flag >> 2) != gen {
            let mv = if mv == 0 && same { e.mv } else { mv };
            *e = TTE {
                key,
                mv,
                score: score_to_tt(score, ply) as i16,
                eval: eval.clamp(-32000, 32000) as i16,
                depth: depth.clamp(-1, 127) as i8,
                flag: bound | (gen << 2),
            };
        }
    }

    #[inline]
    fn check_time(&mut self) {
        if self.node_limit > 0 && self.nodes >= self.node_limit && self.can_stop {
            self.stop = true;
        }
        if self.nodes & 1023 == 0 && self.can_stop && self.start.elapsed().as_millis() as u64 >= self.hard_ms {
            self.stop = true;
        }
    }

    fn is_rep(&self, p: &Pos) -> bool {
        let n = self.rep.len();
        let lim = (p.half as usize).min(n.saturating_sub(1));
        let mut k = 2;
        while k <= lim {
            if self.rep[n - 1 - k] == p.hash {
                return true;
            }
            k += 2;
        }
        false
    }

    fn score_moves(&self, p: &Pos, ml: &mut MoveList, tt_move: Move, ply: usize) {
        let us = p.stm;
        let (k0, k1) = (self.killers[ply][0], self.killers[ply][1]);
        let cm = if ply > 0 && self.ss_move[ply - 1] != 0 {
            self.counter[self.ss_piece[ply - 1] as usize][m_to(self.ss_move[ply - 1])]
        } else {
            0
        };
        for i in 0..ml.n {
            let m = ml.m[i];
            ml.s[i] = if m == tt_move {
                30_000_000
            } else if is_cap(m) {
                let victim = if m_flag(m) == 5 { PAWN } else { p.board[m_to(m)] as usize % 6 };
                let attacker = p.board[m_from(m)] as usize % 6;
                let mvv = SEE_VAL[victim] * 8 - attacker as i32 + if is_promo(m) { 5000 } else { 0 };
                if p.see_ge(m, -50) {
                    20_000_000 + mvv
                } else {
                    -5_000_000 + mvv
                }
            } else if is_promo(m) {
                if promo_type(m) == QUEEN {
                    19_000_000
                } else {
                    -6_000_000
                }
            } else if m == k0 {
                18_000_000
            } else if m == k1 {
                17_900_000
            } else if m == cm {
                17_800_000
            } else {
                self.hist[us][m_from(m)][m_to(m)]
            }
        }
    }

    fn update_hist(&mut self, us: usize, m: Move, bonus: i32) {
        let h = &mut self.hist[us][m_from(m)][m_to(m)];
        *h += bonus - *h * bonus.abs() / 16384;
    }

    fn qsearch(&mut self, p: &Pos, mut alpha: i32, beta: i32, ply: usize) -> i32 {
        self.nodes += 1;
        self.check_time();
        if self.stop {
            return 0;
        }
        if ply > self.sel_depth {
            self.sel_depth = ply;
        }
        if ply >= MAX_PLY {
            return evaluate(p);
        }
        let in_check = p.in_check();
        let tte = self.probe(p.hash);
        let mut tt_move = 0;
        if let Some(e) = tte {
            let s = score_from_tt(e.score as i32, ply);
            let bnd = e.flag & 3;
            if (bnd == B_EXACT) || (bnd == B_LOWER && s >= beta) || (bnd == B_UPPER && s <= alpha) {
                return s;
            }
            tt_move = e.mv;
        }
        let mut best;
        let stand;
        if in_check {
            best = -MATE + ply as i32;
            stand = NONE_EVAL;
        } else {
            stand = match tte {
                Some(e) => e.eval as i32,
                None => evaluate(p),
            };
            if stand >= beta {
                return stand;
            }
            if stand > alpha {
                alpha = stand;
            }
            best = stand;
        }
        let mut ml = MoveList::new();
        p.gen(&mut ml, !in_check);
        self.score_moves(p, &mut ml, if tt_move != 0 && (in_check || is_cap(tt_move) || is_promo(tt_move)) { tt_move } else { 0 }, ply);
        let mut legal = 0;
        let mut best_move = 0;
        for i in 0..ml.n {
            let m = ml.pick(i);
            if !in_check {
                if ml.s[i] < 0 {
                    break; // remaining captures lose material
                }
                if !is_promo(m) {
                    let victim = if m_flag(m) == 5 { PAWN } else { p.board[m_to(m)] as usize % 6 };
                    if stand + SEE_VAL[victim] + 180 <= alpha {
                        continue;
                    }
                    if !p.see_ge(m, 0) {
                        continue;
                    }
                }
            }
            let np = p.make(m);
            if np.illegal() {
                continue;
            }
            legal += 1;
            let v = -self.qsearch(&np, -beta, -alpha, ply + 1);
            if self.stop {
                return 0;
            }
            if v > best {
                best = v;
                if v > alpha {
                    alpha = v;
                    best_move = m;
                    if v >= beta {
                        break;
                    }
                }
            }
        }
        if in_check && legal == 0 {
            return -MATE + ply as i32;
        }
        let bound = if best >= beta { B_LOWER } else { B_UPPER };
        self.store(p.hash, best_move, best, stand, 0, bound, ply);
        best
    }

    fn search(&mut self, p: &Pos, mut depth: i32, mut alpha: i32, mut beta: i32, ply: usize, pv: bool, cut: bool) -> i32 {
        let root = ply == 0;
        if !root {
            if p.half >= 100 || p.insufficient() || self.is_rep(p) {
                return 0;
            }
            // mate distance pruning
            alpha = alpha.max(-MATE + ply as i32);
            beta = beta.min(MATE - ply as i32 - 1);
            if alpha >= beta {
                return alpha;
            }
        }
        let in_check = p.in_check();
        if in_check && ply < MAX_PLY / 2 {
            depth += 1;
        }
        if depth <= 0 {
            return self.qsearch(p, alpha, beta, ply);
        }
        self.nodes += 1;
        self.check_time();
        if self.stop {
            return 0;
        }
        if ply >= MAX_PLY - 2 {
            return evaluate(p);
        }

        let tte = self.probe(p.hash);
        let mut tt_move = 0;
        let mut tt_score = NONE_EVAL;
        let mut tt_bound = 0;
        let mut tt_depth = -10;
        if let Some(e) = tte {
            tt_move = e.mv;
            tt_score = score_from_tt(e.score as i32, ply);
            tt_bound = e.flag & 3;
            tt_depth = e.depth as i32;
            if !pv && tt_depth >= depth {
                if (tt_bound == B_EXACT)
                    || (tt_bound == B_LOWER && tt_score >= beta)
                    || (tt_bound == B_UPPER && tt_score <= alpha)
                {
                    return tt_score;
                }
            }
        }

        let raw_eval;
        let mut eval;
        if in_check {
            raw_eval = NONE_EVAL;
            eval = NONE_EVAL;
        } else {
            raw_eval = match tte {
                Some(e) => e.eval as i32,
                None => evaluate(p),
            };
            eval = raw_eval;
            if tt_score != NONE_EVAL
                && ((tt_bound == B_LOWER && tt_score > eval) || (tt_bound == B_UPPER && tt_score < eval) || tt_bound == B_EXACT)
            {
                eval = tt_score;
            }
        }
        self.ss_eval[ply] = eval;
        let improving = !in_check && ply >= 2 && self.ss_eval[ply - 2] != NONE_EVAL && eval > self.ss_eval[ply - 2];
        self.killers[ply + 1] = [0, 0];

        if !pv && !in_check {
            // reverse futility pruning
            if depth <= 8 && eval - 75 * (depth - improving as i32) >= beta && eval.abs() < MATE_BOUND {
                return eval;
            }
            // razoring
            if depth <= 2 && eval + 200 + 150 * depth <= alpha {
                let v = self.qsearch(p, alpha, alpha + 1, ply);
                if v <= alpha {
                    return v;
                }
            }
            // null move
            if depth >= 3
                && eval >= beta
                && self.ss_move[ply.saturating_sub(1)] != 0
                && ply > 0
                && p.non_pawn(p.stm)
                && beta.abs() < MATE_BOUND
            {
                let r = 3 + depth / 4 + ((eval - beta) / 200).min(3);
                let np = p.make_null();
                self.ss_move[ply] = 0;
                self.ss_piece[ply] = 0;
                self.rep.push(np.hash);
                let v = -self.search(&np, depth - 1 - r, -beta, -beta + 1, ply + 1, false, !cut);
                self.rep.pop();
                if self.stop {
                    return 0;
                }
                if v >= beta {
                    if depth < 10 {
                        return if v >= MATE_BOUND { beta } else { v };
                    }
                    // verification search at high depth
                    let v2 = self.search(p, depth - 1 - r, beta - 1, beta, ply, false, false);
                    if v2 >= beta {
                        return if v >= MATE_BOUND { beta } else { v };
                    }
                }
            }
        }

        // internal iterative reduction
        if depth >= 4 && tt_move == 0 && (pv || cut) {
            depth -= 1;
        }

        let mut ml = MoveList::new();
        p.gen(&mut ml, false);
        self.score_moves(p, &mut ml, tt_move, ply);

        let us = p.stm;
        let orig_alpha = alpha;
        let mut best = -INF;
        let mut best_move: Move = 0;
        let mut legal = 0;
        let mut quiets: [Move; 64] = [0; 64];
        let mut nq = 0usize;
        let mut skip_quiets = false;
        let lmp_limit = (3 + depth * depth) / if improving { 1 } else { 2 };

        for i in 0..ml.n {
            let m = ml.pick(i);
            let quiet = !is_cap(m) && !is_promo(m);
            if quiet && skip_quiets {
                continue;
            }

            if !root && best > -MATE_BOUND && p.non_pawn(us) {
                if quiet {
                    if !pv && !in_check && legal >= lmp_limit as usize && depth <= 8 {
                        skip_quiets = true;
                        continue;
                    }
                    let lmr_d = (depth - 1 - t().lmr[depth.min(63) as usize][(legal).min(63)]).max(0);
                    if !in_check && lmr_d <= 7 && eval + 90 + 85 * lmr_d <= alpha && ml.s[i] < 17_000_000 {
                        // futility: only skip if the move doesn't give check
                        let np = p.make(m);
                        if !np.illegal() && !np.in_check() {
                            continue;
                        }
                    }
                    if depth <= 8 && !p.see_ge(m, -25 * depth * depth) {
                        continue;
                    }
                } else if depth <= 8 && !p.see_ge(m, -90 * depth) {
                    continue;
                }
            }

            let np = p.make(m);
            if np.illegal() {
                continue;
            }
            legal += 1;
            let gives_check = np.in_check();
            self.ss_move[ply] = m;
            self.ss_piece[ply] = p.board[m_from(m)];
            self.rep.push(np.hash);

            let new_depth = depth - 1;
            let mut v;
            if legal == 1 {
                v = -self.search(&np, new_depth, -beta, -alpha, ply + 1, pv, false);
            } else {
                let mut r = 0;
                if depth >= 3 && legal > 1 + pv as usize && (quiet || ml.s[i] < 0) {
                    r = t().lmr[depth.min(63) as usize][legal.min(63)];
                    if !pv {
                        r += 1;
                    }
                    if cut {
                        r += 1;
                    }
                    if !improving {
                        r += 1;
                    }
                    if gives_check {
                        r -= 1;
                    }
                    if ml.s[i] >= 17_000_000 {
                        r -= 1; // killers / counter-move
                    }
                    if quiet {
                        r -= ml.s[i] / 6000;
                    }
                    if tt_move != 0 && is_cap(tt_move) && quiet {
                        r += 1;
                    }
                    r = r.clamp(0, new_depth - 1).max(0);
                }
                v = -self.search(&np, new_depth - r, -alpha - 1, -alpha, ply + 1, false, true);
                if v > alpha && r > 0 {
                    v = -self.search(&np, new_depth, -alpha - 1, -alpha, ply + 1, false, !cut);
                }
                if v > alpha && v < beta && pv {
                    v = -self.search(&np, new_depth, -beta, -alpha, ply + 1, true, false);
                }
            }
            self.rep.pop();
            if self.stop {
                return 0;
            }

            if v > best {
                best = v;
                if v > alpha {
                    best_move = m;
                    if root {
                        self.root_best = m;
                    }
                    alpha = v;
                    if v >= beta {
                        if quiet {
                            let bonus = (depth * depth * 16 + 32 * depth).min(1600);
                            if self.killers[ply][0] != m {
                                self.killers[ply][1] = self.killers[ply][0];
                                self.killers[ply][0] = m;
                            }
                            self.update_hist(us, m, bonus);
                            for &q in &quiets[..nq] {
                                self.update_hist(us, q, -bonus);
                            }
                            if ply > 0 && self.ss_move[ply - 1] != 0 {
                                let pp = self.ss_piece[ply - 1] as usize;
                                let pt = m_to(self.ss_move[ply - 1]);
                                self.counter[pp][pt] = m;
                            }
                        }
                        break;
                    }
                }
            }
            if quiet && nq < 64 {
                quiets[nq] = m;
                nq += 1;
            }
        }

        if legal == 0 {
            // either no legal moves, or every move was pruned (cannot happen at
            // best == -INF because pruning requires best > -MATE_BOUND)
            return if in_check { -MATE + ply as i32 } else { 0 };
        }

        let bound = if best >= beta {
            B_LOWER
        } else if best > orig_alpha {
            B_EXACT
        } else {
            B_UPPER
        };
        self.store(p.hash, best_move, best, raw_eval, depth, bound, ply);
        let _ = tt_depth;
        best
    }

    /// Iterative deepening driver. Returns the best move.
    fn think(&mut self, p: &Pos, legal: &[Move], soft_ms: u64, hard_ms: u64, max_depth: i32, verbose: bool) -> (Move, i32) {
        self.start = Instant::now();
        self.hard_ms = hard_ms;
        self.nodes = 0;
        self.stop = false;
        self.can_stop = false;
        self.gen = (self.gen + 1) & 63;
        for row in self.hist.iter_mut() {
            for r in row.iter_mut() {
                for h in r.iter_mut() {
                    *h /= 2;
                }
            }
        }
        let mut best = legal[0];
        let mut best_score = 0;
        let mut prev = 0;
        for depth in 1..=max_depth.min(MAX_PLY as i32 - 10) {
            self.root_best = 0;
            self.sel_depth = 0;
            let mut delta = 20;
            let (mut a, mut b) = if depth >= 5 { (prev - delta, prev + delta) } else { (-INF, INF) };
            let mut score;
            loop {
                score = self.search(p, depth, a, b, 0, true, false);
                if self.stop {
                    break;
                }
                if score <= a {
                    b = (a + b) / 2;
                    a = (score - delta).max(-INF);
                } else if score >= b {
                    b = (score + delta).min(INF);
                } else {
                    break;
                }
                delta += delta;
                if delta > 1000 {
                    a = -INF;
                    b = INF;
                }
            }
            if self.root_best != 0 && legal.contains(&self.root_best) {
                best = self.root_best;
                if !self.stop {
                    best_score = score;
                }
            }
            if self.stop {
                break;
            }
            self.can_stop = true;
            prev = score;
            let el = self.start.elapsed().as_millis() as u64;
            if verbose {
                eprintln!(
                    "info depth {} seldepth {} score {} nodes {} time {} nps {} best {}{}",
                    depth,
                    self.sel_depth,
                    score,
                    self.nodes,
                    el,
                    self.nodes * 1000 / (el + 1),
                    sq_name(m_from(best)),
                    sq_name(m_to(best))
                );
            }
            if self.node_limit > 0 && self.nodes >= self.node_limit {
                break;
            }
            if el >= soft_ms {
                break;
            }
            if score.abs() >= MATE_BOUND && depth >= 2 * (MATE - score.abs()) + 4 {
                break;
            }
        }
        (best, best_score)
    }
}

// ---------------------------------------------------------------- protocol

fn json_skip_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && (b[i] as char).is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn json_parse_str(b: &[u8], mut i: usize) -> Option<(String, usize)> {
    if i >= b.len() || b[i] != b'"' {
        return None;
    }
    i += 1;
    let mut out = Vec::new();
    while i < b.len() {
        match b[i] {
            b'"' => return Some((String::from_utf8_lossy(&out).into_owned(), i + 1)),
            b'\\' => {
                i += 1;
                if i < b.len() {
                    match b[i] {
                        b'n' => out.push(b'\n'),
                        b't' => out.push(b'\t'),
                        b'u' => {
                            out.push(b'?');
                            i += 4;
                        }
                        c => out.push(c),
                    }
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    None
}

/// Position just after `"key"` + optional whitespace + ':' + whitespace.
fn json_value_pos(line: &str, key: &str) -> Option<usize> {
    let b = line.as_bytes();
    let pat = format!("\"{}\"", key);
    let mut from = 0;
    while let Some(off) = line[from..].find(&pat) {
        let mut i = json_skip_ws(b, from + off + pat.len());
        if i < b.len() && b[i] == b':' {
            i = json_skip_ws(b, i + 1);
            return Some(i);
        }
        from += off + pat.len();
    }
    None
}

fn json_str(line: &str, key: &str) -> Option<String> {
    let i = json_value_pos(line, key)?;
    json_parse_str(line.as_bytes(), i).map(|(s, _)| s)
}

fn json_str_array(line: &str, key: &str) -> Vec<String> {
    let mut v = Vec::new();
    let b = line.as_bytes();
    if let Some(mut i) = json_value_pos(line, key) {
        if i < b.len() && b[i] == b'[' {
            i += 1;
            loop {
                i = json_skip_ws(b, i);
                if i >= b.len() || b[i] == b']' {
                    break;
                }
                if b[i] == b',' {
                    i += 1;
                    continue;
                }
                match json_parse_str(b, i) {
                    Some((s, j)) => {
                        v.push(s);
                        i = j;
                    }
                    None => break,
                }
            }
        }
    }
    v
}

fn json_is_null_or_missing(line: &str, key: &str) -> bool {
    match json_value_pos(line, key) {
        None => true,
        Some(i) => line[i..].starts_with("null"),
    }
}

fn json_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

struct Game {
    hist: Vec<u64>,
    last_after: Option<Pos>,
    last_root: Option<Pos>,
    used_ms: u64,
}

fn same_board(a: &Pos, b: &Pos) -> bool {
    a.stm == b.stm && a.board == b.board
}

struct Opts {
    budget_ms: u64,
    nodes: u64,
    depth: i32,
    verbose: bool,
    cpu_budget_ms: u64,
}

fn handle(line: &str, game: &mut Game, s: &mut Searcher, o: &Opts) -> Option<String> {
    let t0 = Instant::now();
    let ty = json_str(line, "type");
    if ty.as_deref() != Some("choose") {
        return None;
    }
    let legal_san = json_str_array(line, "legal_moves");
    let fallback = || legal_san.first().map(|m| format!("{{\"type\":\"move\",\"san\":\"{}\"}}", json_escape(m)));
    let has_error = !json_is_null_or_missing(line, "error");
    let fen = match json_str(line, "fen") {
        Some(f) => f,
        None => return fallback(),
    };
    let mut pos = match Pos::from_fen(&fen) {
        Some(p) => p,
        None => return fallback(),
    };

    // --- reconstruct game history for repetition / 50-move detection
    let mut cont = None;
    if let Some(prev) = game.last_after {
        for m in prev.legal_moves() {
            let np = prev.make(m);
            if same_board(&np, &pos) {
                cont = Some(np.half);
                break;
            }
        }
    }
    let fen_half = pos.half;
    if let Some(h) = cont {
        pos.half = h.max(fen_half);
        game.hist.push(pos.hash);
    } else if let (true, Some(r)) = (has_error, game.last_root) {
        if same_board(&r, &pos) {
            if game.hist.len() >= 2 {
                game.hist.pop(); // our rejected move never happened
            }
            pos.half = r.half;
        } else {
            game.hist = vec![pos.hash];
        }
    } else {
        game.hist = vec![pos.hash];
    }
    if game.hist.last() != Some(&pos.hash) {
        game.hist.push(pos.hash);
    }

    let legal = pos.legal_moves();
    if legal.is_empty() {
        return fallback();
    }
    if !legal_san.is_empty() && legal.len() != legal_san.len() && o.verbose {
        eprintln!("warning: move count mismatch ({} vs {})", legal.len(), legal_san.len());
    }

    let best = if legal.len() == 1 {
        legal[0]
    } else {
        let (soft, hard, max_depth) = if o.depth > 0 {
            (u64::MAX / 4, 60_000, o.depth)
        } else if o.nodes > 0 {
            (u64::MAX / 4, 900, MAX_PLY as i32)
        } else {
            let remaining = o.cpu_budget_ms.saturating_sub(game.used_ms);
            let per = o.budget_ms.min(remaining / 30).max(20);
            (per * 55 / 100, per, MAX_PLY as i32)
        };
        s.node_limit = o.nodes;
        s.rep.clear();
        s.rep.extend_from_slice(&game.hist);
        let (m, _score) = s.think(&pos, &legal, soft, hard, max_depth, o.verbose);
        m
    };

    let after = pos.make(best);
    game.hist.push(after.hash);
    game.last_after = Some(after);
    game.last_root = Some(pos);
    game.used_ms += t0.elapsed().as_millis() as u64;

    let mut out = format!(
        "{{\"type\":\"move\",\"from\":\"{}\",\"to\":\"{}\"",
        sq_name(m_from(best)),
        sq_name(m_to(best))
    );
    if is_promo(best) {
        out.push_str(&format!(",\"promotion\":\"{}\"", ['n', 'b', 'r', 'q'][promo_type(best) - 1]));
    }
    out.push('}');
    Some(out)
}

fn main() {
    init_tables();
    let args: Vec<String> = std::env::args().collect();
    let mut o = Opts { budget_ms: 600, nodes: 0, depth: 0, verbose: false, cpu_budget_ms: 105_000 };
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--budget-ms" => {
                o.budget_ms = args.get(i + 1).and_then(|v| v.parse().ok()).unwrap_or(o.budget_ms);
                i += 1;
            }
            "--nodes" => {
                o.nodes = args.get(i + 1).and_then(|v| v.parse().ok()).unwrap_or(0);
                i += 1;
            }
            "--depth" => {
                o.depth = args.get(i + 1).and_then(|v| v.parse().ok()).unwrap_or(0);
                i += 1;
            }
            "--cpu-budget-ms" => {
                o.cpu_budget_ms = args.get(i + 1).and_then(|v| v.parse().ok()).unwrap_or(o.cpu_budget_ms);
                i += 1;
            }
            "--verbose" | "-v" => o.verbose = true,
            "magics" => {
                let tb = t();
                println!("const ROOK_MAGICS: [u64; 64] = {:?};", tb.rmagic);
                println!("const BISHOP_MAGICS: [u64; 64] = {:?};", tb.bmagic);
                return;
            }
            "perft" => {
                let d: u32 = args.get(i + 1).and_then(|v| v.parse().ok()).unwrap_or(4);
                let fen = if args.len() > i + 2 {
                    args[i + 2..].join(" ")
                } else {
                    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1".to_string()
                };
                let p = Pos::from_fen(&fen).expect("bad fen");
                let t0 = Instant::now();
                let n = perft(&p, d);
                println!("perft {} = {} ({} ms)", d, n, t0.elapsed().as_millis());
                return;
            }
            _ => {}
        }
        i += 1;
    }

    let mut searcher = Searcher::new(22);
    let mut game = Game { hist: Vec::new(), last_after: None, last_root: None, used_ms: 0 };
    let stdin = io::stdin();
    let stdout = io::stdout();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(reply) = handle(line, &mut game, &mut searcher, &o) {
            let mut out = stdout.lock();
            let _ = writeln!(out, "{}", reply);
            let _ = out.flush();
        }
    }
}
