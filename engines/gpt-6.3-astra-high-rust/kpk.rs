//! Exact king-and-pawn versus king. Normalize to a white pawn on files a–d.
//! Zero means no forced conversion. A nonzero entry is 1 plus the distance
//! in plies to promotion, with the defender trying to delay it.
use crate::board::*;
use std::sync::OnceLock;

const SIZE: usize = 24 * 2 * 64 * 64;
static TABLE: OnceLock<Vec<u8>> = OnceLock::new();
fn index(p: usize, w: usize, b: usize, turn: usize) -> usize {
    (((p / 8 - 1) * 4 + p % 8) * 2 + turn) * 4096 + w * 64 + b
}
fn build() -> Vec<u8> {
    let mut t = vec![0u8; SIZE];
    // Pawn pushes lead to an already solved rank. Within a rank propagate
    // forced wins back through legal king moves until reaching a fixed point.
    for rank in (1..=6).rev() {
        for file in 0..4 {
            let p = rank * 8 + file;
            loop {
                let mut changed = false;
                for w in 0..64 {
                    if p == w {
                        continue;
                    }
                    let forbidden = KING[w] | bit(w) | bit(p);
                    let mut black = !forbidden;
                    while black != 0 {
                        let b = pop(&mut black);
                        let i = index(p, w, b, 1);
                        let mut replies = KING[b] & !(forbidden | PAWN[0][p]);
                        if KING[b] & bit(p) == 0 || KING[w] & bit(p) != 0 {
                            let mut longest = 0;
                            while replies != 0 {
                                let v = t[index(p, w, pop(&mut replies), 0)];
                                if v == 0 {
                                    longest = 0;
                                    break;
                                }
                                longest = longest.max(v);
                            }
                            if longest != 0 && (t[i] == 0 || t[i] > longest + 1) {
                                t[i] = longest + 1;
                                changed = true;
                            }
                        }
                        if PAWN[0][p] & bit(b) != 0 {
                            continue;
                        }
                        let i = index(p, w, b, 0);
                        let mut shortest = u8::MAX;
                        let mut moves = KING[w] & !(KING[b] | bit(p) | bit(b));
                        while moves != 0 {
                            let v = t[index(p, pop(&mut moves), b, 1)];
                            if v != 0 {
                                shortest = shortest.min(v);
                            }
                        }
                        if p + 8 != w && p + 8 != b {
                            if rank == 6 {
                                if KING[b] & bit(p + 8) == 0 || KING[w] & bit(p + 8) != 0 {
                                    shortest = 1;
                                }
                            } else {
                                let v = t[index(p + 8, w, b, 1)];
                                if v != 0 {
                                    shortest = shortest.min(v);
                                }
                                if rank == 1 && p + 16 != w && p + 16 != b {
                                    let v = t[index(p + 16, w, b, 1)];
                                    if v != 0 {
                                        shortest = shortest.min(v);
                                    }
                                }
                            }
                        }
                        if shortest != u8::MAX && (t[i] == 0 || t[i] > shortest + 1) {
                            t[i] = shortest + 1;
                            changed = true;
                        }
                    }
                }
                if !changed {
                    break;
                }
            }
        }
    }
    t
}
pub fn init() {
    TABLE.get_or_init(build);
}
#[inline]
pub fn probe(b: &Board) -> Option<i32> {
    if b.phase != 0 || b.pieces[P].count_ones() != 1 {
        return None;
    }
    let p = first(b.pieces[P]);
    let c = (b.by[1] & bit(p) != 0) as usize;
    let flip = 56 * c + 7 * ((p % 8 > 3) as usize);
    let i = index(p ^ flip, b.king(c) ^ flip, b.king(c ^ 1) ^ flip, c ^ b.side);
    let d = TABLE.get_or_init(build)[i] as i32;
    Some(if d == 0 {
        0
    } else if c == b.side {
        800 - 4 * d
    } else {
        4 * d - 800
    })
}
#[test]
fn wins() {
    assert_eq!(
        TABLE.get_or_init(build).iter().filter(|&&v| v != 0).count(),
        111282
    );
    for (fen, wins) in [
        ("k7/P7/2K5/8/8/8/8/8 w - -", false),
        ("8/2P5/2K5/8/8/8/8/5k2 w - -", true),
        ("8/8/8/8/8/5k2/7p/7K b - -", false),
    ] {
        assert_eq!(probe(&Board::parse(fen)).unwrap() > 0, wins);
    }
}
