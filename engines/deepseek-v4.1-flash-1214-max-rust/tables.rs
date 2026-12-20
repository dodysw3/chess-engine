use std::sync::OnceLock;

use crate::pst::*;

pub const PAWN: usize = 0;
pub const KNIGHT: usize = 1;
pub const BISHOP: usize = 2;
pub const ROOK: usize = 3;
pub const QUEEN: usize = 4;
pub const KING: usize = 5;
pub const EMPTY: u8 = 12;

pub const WHITE: u8 = 0;
pub const BLACK: u8 = 1;

pub const PIECE_VALUE: [i32; 6] = [100, 320, 330, 500, 900, 20000];
pub const PHASE_VALUE: [i32; 6] = [0, 1, 1, 2, 4, 0];

pub const ROOK_MAGICS: [u64; 64] = [
    0x9080001184204004, 0x00c01008a0004000, 0x0500081100c12000, 0x4700090084203000,
    0x9200060068210410, 0x0080020014000980, 0x00801a0001005080, 0x0900018021450002,
    0x3000800220400480, 0x2000400042201000, 0x2201001020010940, 0x8000801000800800,
    0x09010008020c1100, 0x0602001012000884, 0x0441002402000100, 0x0140800244802100,
    0x9220608000c00090, 0x0090054000c82000, 0x0001010010406001, 0x4801848018003000,
    0x0404050010080100, 0x0001010006040008, 0x0900040048900621, 0x000102000a81004c,
    0x1c0440008004208c, 0x1020100340042040, 0x8d02002200348040, 0x0000080080100080,
    0x1084240080080280, 0x14890c0080020080, 0x0081284400223001, 0x0100884600108114,
    0x0002400020800880, 0x0002814000802000, 0x0020806000801004, 0x800a002112004008,
    0x02c2800400800803, 0x0040800400800200, 0x08408a2804000110, 0x040280c582000104,
    0x0080044460044004, 0x6200a01000404001, 0x0101002000450010, 0x408a00c008120020,
    0x0201002800110004, 0x2002008084008002, 0x0813000600110004, 0x0801000040810002,
    0xa001014024800500, 0x02c0a08240090100, 0x0c0a20001106c100, 0x00a8000880100480,
    0x200908020c008080, 0x020200504804c200, 0x01010042000c1100, 0x000580010000d080,
    0x0400209201048042, 0x4a01015080400721, 0x0702091020010045, 0x0888100100082045,
    0x0013001004080023, 0xc022000425081002, 0xc201000200008401, 0xc0000510e4440082,
];

pub const BISHOP_MAGICS: [u64; 64] = [
    0x0088a00c04420420, 0x0002840902021000, 0x0008008102002000, 0x0114124200105200,
    0x00051040400910c0, 0x0042051008231410, 0x00184c0444c01000, 0x0000420050080400,
    0x0000102018430442, 0x1080200444104440, 0x0003280805002000, 0x000108060b480010,
    0x0608011040800024, 0x00020d1016500040, 0x100904040c040601, 0x0c04410900900400,
    0x4108000c08081842, 0x4402001010021088, 0x101000080081a228, 0x0008094882044040,
    0x0084000081a00050, 0x0001002210008401, 0x0001002044022000, 0x0600271100821000,
    0x4108200040840104, 0x1004a00042080b00, 0x80910100100408a2, 0x220500c00c004200,
    0x08410040a4054000, 0x0848060110c10088, 0x10a4008704088c00, 0x0423120001098980,
    0x0041041002202000, 0x0284100c11488104, 0x2012034040240100, 0xa020120080080080,
    0x8802008400020160, 0x0a05014200010500, 0x0202020050040444, 0x4304108028328410,
    0x0204090c40101001, 0x0182008420004404, 0x0000082088013000, 0x7000204200806800,
    0x2033400811400202, 0x0001100102000110, 0x0345412602002400, 0x0031240400810048,
    0x014300d004200480, 0x0202048601108000, 0x0018305200901080, 0x0880058105882002,
    0x0008045082020000, 0x1004303010012000, 0x204002821c01000a, 0x0804108400408144,
    0x0001008210030400, 0x00001a0a12120611, 0x0081008042080c00, 0x1002002044840400,
    0x2820040010020202, 0x2008024052041101, 0x8000206002888100, 0x0028020400440100,
];

pub struct Tables {
    pub pawn_attacks: [[u64; 64]; 2],
    pub knight_attacks: [u64; 64],
    pub king_attacks: [u64; 64],
    pub king_ring: [u64; 64],
    pub rays: [[u64; 64]; 8],
    pub ray_inc: [bool; 8],
    rook_masks: [u64; 64],
    bishop_masks: [u64; 64],
    rook_shifts: [u8; 64],
    bishop_shifts: [u8; 64],
    rook_offsets: [usize; 64],
    bishop_offsets: [usize; 64],
    rook_table: Vec<u64>,
    bishop_table: Vec<u64>,
    pub zobrist_piece: [[u64; 64]; 12],
    pub zobrist_castle: [u64; 16],
    pub zobrist_ep: [u64; 64],
    pub zobrist_side: u64,
    pub pst_mg: [[i32; 64]; 6],
    pub pst_eg: [[i32; 64]; 6],
    pub passed_mask: [[u64; 64]; 2],
    pub file_mask: [u64; 8],
    pub adjacent_files: [u64; 8],
    pub dist: [[u8; 64]; 64],
    pub lmr: [[u8; 64]; 64],
    pub between: [[u64; 64]; 64],
}

static TABLES: OnceLock<Tables> = OnceLock::new();

pub fn init_tables() -> &'static Tables {
    TABLES.get_or_init(Tables::new)
}

pub fn tables() -> &'static Tables {
    TABLES.get().expect("tables not initialized")
}

impl Tables {
    fn new() -> Tables {
        let mut pawn_attacks = [[0u64; 64]; 2];
        let mut knight_attacks = [0u64; 64];
        let mut king_attacks = [0u64; 64];
        let mut king_ring = [0u64; 64];
        let mut rays = [[0u64; 64]; 8];
        let mut ray_inc = [false; 8];
        {
            const DIRS: [(i32, i32); 8] = [
                (1, 0), (-1, 0), (0, 1), (0, -1),
                (1, 1), (-1, 1), (1, -1), (-1, -1),
            ];
            for (di, (df, dr)) in DIRS.iter().enumerate() {
                ray_inc[di] = dr * 8 + df > 0;
                for sq in 0..64 {
                    let mut r = (sq / 8) as i32 + dr;
                    let mut f = (sq % 8) as i32 + df;
                    while (0..8).contains(&r) && (0..8).contains(&f) {
                        rays[di][sq] |= 1u64 << (r * 8 + f);
                        r += dr;
                        f += df;
                    }
                }
            }
        }
        let mut file_mask = [0u64; 8];
        let mut adjacent_files = [0u64; 8];
        for f in 0..8 {
            for r in 0..8 {
                file_mask[f] |= 1u64 << (r * 8 + f);
            }
        }
        for f in 0..8 {
            if f > 0 {
                adjacent_files[f] |= file_mask[f - 1];
            }
            if f < 7 {
                adjacent_files[f] |= file_mask[f + 1];
            }
        }
        for sq in 0..64 {
            let r = (sq / 8) as i32;
            let f = (sq % 8) as i32;
            for color in 0..2 {
                let dr = if color == 0 { 1 } else { -1 };
                for df in [-1, 1] {
                    let rr = r + dr;
                    let ff = f + df;
                    if (0..8).contains(&rr) && (0..8).contains(&ff) {
                        pawn_attacks[color][sq] |= 1u64 << (rr * 8 + ff);
                    }
                }
            }
            for (dr, df) in [
                (1, 2), (2, 1), (-1, 2), (-2, 1),
                (1, -2), (2, -1), (-1, -2), (-2, -1),
            ] {
                let rr = r + dr;
                let ff = f + df;
                if (0..8).contains(&rr) && (0..8).contains(&ff) {
                    knight_attacks[sq] |= 1u64 << (rr * 8 + ff);
                }
            }
            for dr in -1..=1 {
                for df in -1..=1 {
                    if dr == 0 && df == 0 {
                        continue;
                    }
                    let rr = r + dr;
                    let ff = f + df;
                    if (0..8).contains(&rr) && (0..8).contains(&ff) {
                        king_attacks[sq] |= 1u64 << (rr * 8 + ff);
                    }
                }
            }
            king_ring[sq] = king_attacks[sq] | (1u64 << sq);
        }

        let (rook_offsets, rook_table) = build_magic(true);
        let (bishop_offsets, bishop_table) = build_magic(false);

        let mut rook_masks = [0u64; 64];
        let mut bishop_masks = [0u64; 64];
        let mut rook_shifts = [0u8; 64];
        let mut bishop_shifts = [0u8; 64];
        for sq in 0..64 {
            rook_masks[sq] = rook_mask(sq);
            bishop_masks[sq] = bishop_mask(sq);
            rook_shifts[sq] = 64 - rook_masks[sq].count_ones() as u8;
            bishop_shifts[sq] = 64 - bishop_masks[sq].count_ones() as u8;
        }

        let mut zobrist_piece = [[0u64; 64]; 12];
        let mut zobrist_castle = [0u64; 16];
        let mut zobrist_ep = [0u64; 64];
        let mut state = 0x1234_5678_9abc_def0u64;
        for p in 0..12 {
            for sq in 0..64 {
                zobrist_piece[p][sq] = splitmix64(&mut state);
            }
        }
        zobrist_castle[0] = 0;
        for i in 1..16 {
            zobrist_castle[i] = splitmix64(&mut state);
        }
        for sq in 0..64 {
            zobrist_ep[sq] = splitmix64(&mut state);
        }
        let zobrist_side = splitmix64(&mut state);

        let mut pst_mg = [[0i32; 64]; 6];
        let mut pst_eg = [[0i32; 64]; 6];
        let mg_tables = [MG_PAWN, MG_KNIGHT, MG_BISHOP, MG_ROOK, MG_QUEEN, MG_KING];
        let eg_tables = [EG_PAWN, EG_KNIGHT, EG_BISHOP, EG_ROOK, EG_QUEEN, EG_KING];
        for p in 0..6 {
            for sq in 0..64 {
                pst_mg[p][sq] = MG_VALUE[p] + mg_tables[p][sq];
                pst_eg[p][sq] = EG_VALUE[p] + eg_tables[p][sq];
            }
        }

        let mut passed_mask = [[0u64; 64]; 2];
        for sq in 0..64 {
            let r = (sq / 8) as i32;
            let f = (sq % 8) as i32;
            for df in -1..=1 {
                let ff = f + df;
                if !(0..8).contains(&ff) {
                    continue;
                }
                for rr in (r + 1)..8 {
                    passed_mask[0][sq] |= 1u64 << (rr * 8 + ff);
                }
                for rr in 0..r {
                    passed_mask[1][sq] |= 1u64 << (rr * 8 + ff);
                }
            }
        }

        let mut dist = [[0u8; 64]; 64];
        for a in 0..64 {
            for b in 0..64 {
                let dr = ((a / 8) as i32 - (b / 8) as i32).abs();
                let df = ((a % 8) as i32 - (b % 8) as i32).abs();
                dist[a][b] = dr.max(df) as u8;
            }
        }

        let mut between = [[0u64; 64]; 64];
        for a in 0..64 {
            let ar = (a / 8) as i32;
            let af = (a % 8) as i32;
            for b in 0..64 {
                if a == b {
                    continue;
                }
                let br = (b / 8) as i32;
                let bf = (b % 8) as i32;
                let dr = br - ar;
                let df = bf - af;
                if dr == 0 || df == 0 || dr.abs() == df.abs() {
                    let steps = dr.abs().max(df.abs());
                    let sr = dr.signum();
                    let sf = df.signum();
                    let mut mask = 0u64;
                    for k in 1..steps {
                        let r = ar + sr * k;
                        let f = af + sf * k;
                        mask |= 1u64 << (r * 8 + f);
                    }
                    between[a][b] = mask;
                }
            }
        }

        let mut lmr = [[0u8; 64]; 64];
        for d in 0..64 {
            for m in 0..64 {
                let r = if d < 3 || m < 3 {
                    0.0
                } else {
                    0.75 + (d as f64).ln() * (m as f64).ln() / 2.0
                };
                lmr[d][m] = r.max(0.0).min(10.0) as u8;
            }
        }

        Tables {
            pawn_attacks,
            knight_attacks,
            king_attacks,
            king_ring,
            rays,
            ray_inc,
            rook_masks,
            bishop_masks,
            rook_shifts,
            bishop_shifts,
            rook_offsets,
            bishop_offsets,
            rook_table,
            bishop_table,
            zobrist_piece,
            zobrist_castle,
            zobrist_ep,
            zobrist_side,
            pst_mg,
            pst_eg,
            passed_mask,
            file_mask,
            adjacent_files,
            dist,
            lmr,
            between,
        }
    }

    #[inline(always)]
    pub fn rook_attacks(&self, sq: usize, occ: u64) -> u64 {
        let idx = ((occ & self.rook_masks[sq]).wrapping_mul(ROOK_MAGICS[sq])
            >> self.rook_shifts[sq]) as usize;
        self.rook_table[self.rook_offsets[sq] + idx]
    }

    #[inline(always)]
    pub fn bishop_attacks(&self, sq: usize, occ: u64) -> u64 {
        let idx = ((occ & self.bishop_masks[sq]).wrapping_mul(BISHOP_MAGICS[sq])
            >> self.bishop_shifts[sq]) as usize;
        self.bishop_table[self.bishop_offsets[sq] + idx]
    }
}

fn splitmix64(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

fn rook_mask(sq: usize) -> u64 {
    let r = (sq / 8) as i32;
    let f = (sq % 8) as i32;
    let mut m = 0u64;
    for (dr, df) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
        let mut rr = r + dr;
        let mut ff = f + df;
        while (0..8).contains(&(rr + dr)) && (0..8).contains(&(ff + df)) {
            m |= 1u64 << (rr * 8 + ff);
            rr += dr;
            ff += df;
        }
    }
    m
}

fn bishop_mask(sq: usize) -> u64 {
    let r = (sq / 8) as i32;
    let f = (sq % 8) as i32;
    let mut m = 0u64;
    for (dr, df) in [(1, 1), (1, -1), (-1, 1), (-1, -1)] {
        let mut rr = r + dr;
        let mut ff = f + df;
        while (0..8).contains(&(rr + dr)) && (0..8).contains(&(ff + df)) {
            m |= 1u64 << (rr * 8 + ff);
            rr += dr;
            ff += df;
        }
    }
    m
}

fn slow_rook_attacks(sq: usize, occ: u64) -> u64 {
    let r = (sq / 8) as i32;
    let f = (sq % 8) as i32;
    let mut a = 0u64;
    for (dr, df) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
        let mut rr = r + dr;
        let mut ff = f + df;
        while (0..8).contains(&rr) && (0..8).contains(&ff) {
            let s = (rr * 8 + ff) as usize;
            a |= 1u64 << s;
            if occ & (1u64 << s) != 0 {
                break;
            }
            rr += dr;
            ff += df;
        }
    }
    a
}

fn slow_bishop_attacks(sq: usize, occ: u64) -> u64 {
    let r = (sq / 8) as i32;
    let f = (sq % 8) as i32;
    let mut a = 0u64;
    for (dr, df) in [(1, 1), (1, -1), (-1, 1), (-1, -1)] {
        let mut rr = r + dr;
        let mut ff = f + df;
        while (0..8).contains(&rr) && (0..8).contains(&ff) {
            let s = (rr * 8 + ff) as usize;
            a |= 1u64 << s;
            if occ & (1u64 << s) != 0 {
                break;
            }
            rr += dr;
            ff += df;
        }
    }
    a
}

fn build_magic(rook: bool) -> ([usize; 64], Vec<u64>) {
    let mut offsets = [0usize; 64];
    let mut total = 0usize;
    for sq in 0..64 {
        let mask = if rook { rook_mask(sq) } else { bishop_mask(sq) };
        offsets[sq] = total;
        total += 1usize << mask.count_ones();
    }
    let mut table = vec![0u64; total];
    for sq in 0..64 {
        let mask = if rook { rook_mask(sq) } else { bishop_mask(sq) };
        let magic = if rook { ROOK_MAGICS[sq] } else { BISHOP_MAGICS[sq] };
        let shift = 64 - mask.count_ones() as u32;
        let mut occ = 0u64;
        loop {
            let idx = ((occ.wrapping_mul(magic)) >> shift) as usize;
            let att = if rook {
                slow_rook_attacks(sq, occ)
            } else {
                slow_bishop_attacks(sq, occ)
            };
            let slot = &mut table[offsets[sq] + idx];
            if *slot != 0 && *slot != att {
                panic!("bad magic for square {sq}");
            }
            *slot = att;
            occ = occ.wrapping_sub(mask) & mask;
            if occ == 0 {
                break;
            }
        }
    }
    (offsets, table)
}
