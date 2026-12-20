//! Entry points for the engine adapter. All chess logic lives in Rust.
mod board;
mod eval;
mod kpk;
mod search;
use board::*;
use search::Search;
use std::{
    collections::HashMap,
    ffi::{c_char, CStr},
    sync::OnceLock,
};

const START: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

// SAN without check suffix. Only the runner can choose the spelling that
// goes back on the wire, so return an index into its list, never raw SAN.
fn san(b: &Board, m: Move, legal: &[Move]) -> String {
    let (f, t) = (m.from(), m.to());
    let p = b.at(f);
    if p == K && f.abs_diff(t) == 2 {
        return if t > f { "O-O" } else { "O-O-O" }.into();
    }
    let file = |s: usize| (b'a' + (s % 8) as u8) as char;
    let rank = |s: usize| (b'1' + (s / 8) as u8) as char;
    let mut name = String::with_capacity(8);
    let capture = b.victim(m) != 0;
    if p != P {
        name.push(LETTERS[p] as char);
        let (mut other, mut same_file, mut same_rank) = (false, false, false);
        for &n in legal {
            if n.to() == t && f != n.from() && b.at(n.from()) == p {
                other = true;
                same_file |= n.from() % 8 == f % 8;
                same_rank |= n.from() / 8 == f / 8;
            }
        }
        if other && (!same_file || same_rank) {
            name.push(file(f));
        }
        if same_file {
            name.push(rank(f));
        }
    } else if capture {
        name.push(file(f));
    }
    if capture {
        name.push('x');
    }
    name.push(file(t));
    name.push(rank(t));
    if m.promo() != 0 {
        name.push('=');
        name.push(LETTERS[m.promo()] as char);
    }
    name
}

// Short, hand-written repertoire. Keyed by position for transpositions.
const LINES: &[&str] = &[
    "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3",
    "e4 e5 Nf3 Nc6 Bb5 Nf6 O-O Nxe4 d4 Nd6 Bxc6 dxc6 dxe5 Nf5 Qxd8+ Kxd8 Nc3",
    "e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O Re1 a6 Bb3 Ba7 Nbd2",
    "e4 e5 Nf3 Nc6 Bc4 Nf6 d3 Bc5 c3 d6 O-O O-O",
    "e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6 Nxc6 bxc6 e5 Qe7 Qe2 Nd5",
    "e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4 d4 d5 Bd3 Nc6 O-O",
    "e4 e5 Nf3 d6 d4 exd4 Nxd4 Nf6 Nc3",
    "e4 e5 Nc3 Nf6 f4 d5 fxe5 Nxe4 Nf3 Be7",
    "e4 e5 f4 exf4 Nf3 d5 exd5 Nf6",
    "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3",
    "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6 Be3 Bg7 f3 O-O Qd2 Nc6 Bc4",
    "e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 e5 Ndb5 d6 Bg5 a6 Na3 b5 Nd5",
    "e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 g6 c4 Bg7 Be3",
    "e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nc6 Nc3 Qc7 Be3 a6 Qd2",
    "e4 c5 Nc3 Nc6 f4 g6 Nf3 Bg7 Bb5 Nd4",
    "e4 c5 c3 Nf6 e5 Nd5 d4 cxd4 Nf3 Nc6",
    "e4 e6 d4 d5 Nc3 Nf6 e5 Nfd7 f4 c5 Nf3 Nc6 Be3",
    "e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3 Bxc3+ bxc3 Ne7 Qg4",
    "e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5 O-O",
    "e4 d5 exd5 Qxd5 Nc3 Qa5 d4 Nf6 Nf3 c6 Bc4",
    "e4 d6 d4 Nf6 Nc3 g6 Be3 Bg7 Qd2 O-O O-O-O",
    "e4 g6 d4 Bg7 Nc3 d6 Be3",
    "e4 Nf6 e5 Nd5 d4 d6 Nf3",
    "d4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5 O-O Nc6",
    "d4 Nf6 c4 e6 Nc3 Bb4 Qc2 O-O a3 Bxc3+ Qxc3 d5",
    "d4 Nf6 c4 e6 Nf3 d5 Nc3 Be7 Bg5 O-O e3 h6 Bh4 b6",
    "d4 Nf6 c4 e6 g3 d5 Bg2 Be7 Nf3 O-O O-O dxc4 Qc2 a6",
    "d4 Nf6 Nf3 d5 Bf4 c5 e3 Nc6 c3 Qb6",
    "d4 Nf6 Bf4 d5 e3 c5 c3 Nc6 Nf3 Qb6",
    "d4 d5 c4 e6 Nc3 Nf6 cxd5 exd5 Bg5 Be7 e3 O-O Bd3",
    "d4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5 e3 e6 Bxc4",
    "d4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6 d5 Ne7",
    "d4 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5 e4 Nxc3 bxc3 Bg7 Nf3",
    "c4 e5 Nc3 Nf6 Nf3 Nc6 g3 d5 cxd5 Nxd5 Bg2 Nb6",
    "Nf3 d5 g3 Nf6 Bg2 e6 O-O Be7 d4 O-O c4",
    "Nf3 d5 c4 e6 g3 Nf6 Bg2 Be7 O-O O-O",
];
fn repertoire() -> &'static HashMap<u64, Vec<Move>> {
    static BOOK: OnceLock<HashMap<u64, Vec<Move>>> = OnceLock::new();
    BOOK.get_or_init(|| {
        let mut book = HashMap::<u64, Vec<Move>>::new();
        for line in LINES {
            let mut b = Board::parse(START);
            for name in line.split_whitespace() {
                let legal = b.legal();
                let m = legal
                    .iter()
                    .copied()
                    .find(|&m| san(&b, m, &legal) == name.trim_end_matches(['+', '#']))
                    .unwrap_or_else(|| panic!("invalid book move {name} in {line}"));
                let options = book.entry(b.key).or_default();
                if !options.contains(&m) {
                    options.push(m);
                }
                b = b.play(m).unwrap();
            }
        }
        book
    })
}

pub struct Engine {
    search: Search,
    seed: u64,
}
impl Engine {
    fn choose(&mut self, fen: &str, moves: &str, ply: usize) -> usize {
        let b = Board::parse(fen);
        let given: Vec<_> = moves.split_whitespace().collect();
        if let Some(i) = given.iter().position(|s| s.ends_with('#')) {
            return i;
        }
        let legal = b.legal();
        let mut indices = vec![];
        let mut allowed = vec![];
        for &m in &legal {
            let name = san(&b, m, &legal);
            if let Some(i) = given.iter().position(|s| s.trim_end_matches('+') == name) {
                indices.push(i);
                allowed.push(m);
            }
        }
        if allowed.is_empty() {
            return 0;
        }
        let book = repertoire().get(&b.key).map(|choices| {
            let i = self
                .seed
                .wrapping_mul(0x9e3779b97f4a7c15)
                .rotate_left((ply % 64) as u32);
            choices[((i as u128 * choices.len() as u128) >> 64) as usize]
        });
        let result = self.search.choose(&b, ply, allowed.clone(), book, 130_000);
        indices[allowed.iter().position(|&m| m == result).unwrap()]
    }
}

#[no_mangle]
pub extern "C" fn astra_new(seed: u64) -> *mut Engine {
    let search = Search::new();
    repertoire();
    Box::into_raw(Box::new(Engine { search, seed }))
}
/// # Safety
/// Pass a live handle from `astra_new` once, with no search in progress.
#[no_mangle]
pub unsafe extern "C" fn astra_free(engine: *mut Engine) {
    drop(Box::from_raw(engine));
}
/// # Safety
/// The caller exclusively owns the handle for the duration of the call and
/// provides two valid NUL-terminated ASCII strings.
#[no_mangle]
pub unsafe extern "C" fn astra_choose(
    engine: *mut Engine,
    fen: *const c_char,
    moves: *const c_char,
    ply: usize,
) -> usize {
    std::panic::catch_unwind(|| {
        (*engine).choose(
            CStr::from_ptr(fen).to_str().unwrap(),
            CStr::from_ptr(moves).to_str().unwrap(),
            ply,
        )
    })
    .unwrap_or(0)
}

#[cfg(test)]
mod tests;
