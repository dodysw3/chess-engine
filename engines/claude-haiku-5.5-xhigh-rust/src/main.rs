//! claude-haiku-5.5-xhigh-rust: a Rust chess engine speaking the external JSON-lines protocol.
//!
//! Protocol mode (no arguments): one request per stdin line, one reply per line on stdout.
//! Developer modes: `perft <fen> <depth>`, `legal <fen>`, `analyze <fen> <ms>`.

mod board;
mod eval;
mod json;
mod search;
mod tables;

use board::{Board, Move, MoveList};
use json::Json;
use search::Searcher;
use std::io::{self, BufRead, Write};
use std::time::{Duration, Instant};

/// Per-move ceiling in milliseconds. The runner's hard limit is one second.
const MAX_MOVE_MS: f64 = 800.0;
/// Time budget for the whole process, kept under the sandbox's 120 s CPU rlimit.
const CPU_BUDGET_MS: f64 = 100_000.0;
const TT_MB: usize = 64;

struct Engine {
    searcher: Searcher,
    /// Zobrist keys of positions seen in this game (used for repetition detection).
    history: Vec<u64>,
    /// True when the last entry of `history` is the position after our own move.
    pending_child: bool,
    last_move: Option<Move>,
    last_ply: i64,
    spent_ms: f64,
}

impl Engine {
    fn new() -> Self {
        Engine {
            searcher: Searcher::new(TT_MB),
            history: Vec::with_capacity(512),
            pending_child: false,
            last_move: None,
            last_ply: -1,
            spent_ms: 0.0,
        }
    }

    fn choose(&mut self, req: &Json) -> String {
        let runner_moves: Vec<String> = req
            .get("legal_moves")
            .and_then(Json::as_arr)
            .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
            .unwrap_or_default();

        let Some(board) = req.get("fen").and_then(Json::as_str).and_then(Board::from_fen) else {
            return san_reply(&runner_moves);
        };
        let ply = req.get("ply").and_then(Json::as_f64).unwrap_or(0.0) as i64;
        let retry = req.get("error").is_some_and(|e| !e.is_null());

        // A new game starts at ply 0 (or whenever the ply counter goes backwards).
        if ply == 0 || ply < self.last_ply {
            self.history.clear();
            self.pending_child = false;
            self.last_move = None;
            // The sandbox's CPU limit is per process; each game gets a fresh budget.
            self.spent_ms = 0.0;
        }
        self.last_ply = ply;

        // A rejected move: forget the position it would have produced and avoid replaying it.
        let mut excluded = None;
        if retry {
            if self.pending_child {
                self.history.pop();
            }
            excluded = self.last_move;
        }
        self.pending_child = false;
        if self.history.last() != Some(&board.key) {
            self.history.push(board.key);
        }

        let mut list = MoveList::new();
        board.gen_moves(&mut list, false);
        let legal: Vec<Move> = (0..list.n)
            .map(|i| list.m[i])
            .filter(|&m| board.legal_child(m).is_some())
            .collect();
        if !runner_moves.is_empty() && legal.len() != runner_moves.len() {
            eprintln!(
                "warning: legal move count differs (engine {}, runner {})",
                legal.len(),
                runner_moves.len()
            );
        }
        if legal.is_empty() {
            return san_reply(&runner_moves);
        }

        let chosen = if legal.len() == 1 {
            legal[0]
        } else {
            let moves_left = ((300.0 - ply as f64) / 2.0).max(20.0);
            let remaining = (CPU_BUDGET_MS - self.spent_ms).max(0.0);
            let alloc_ms = (remaining / moves_left).min(MAX_MOVE_MS).max(10.0);
            let hard = Duration::from_micros((alloc_ms * 1000.0) as u64);
            let t0 = Instant::now();
            let res = self.searcher.search(&board, &self.history, hard, excluded);
            self.spent_ms += t0.elapsed().as_secs_f64() * 1000.0;
            if legal.contains(&res.best) {
                res.best
            } else {
                legal[0]
            }
        };

        let child = board.make(chosen);
        self.history.push(child.key);
        self.pending_child = true;
        self.last_move = Some(chosen);
        move_reply(chosen)
    }
}

fn sq_name(sq: u8) -> String {
    let s = sq as usize;
    format!("{}{}", (b'a' + (s % 8) as u8) as char, (b'1' + (s / 8) as u8) as char)
}

/// Coordinate notation, e.g. `e2e4` or `a7a8q`.
pub fn uci_move(m: Move) -> String {
    let promo = match m.promo {
        1 => "n",
        2 => "b",
        3 => "r",
        4 => "q",
        _ => "",
    };
    format!("{}{}{}", sq_name(m.from), sq_name(m.to), promo)
}

fn move_reply(m: Move) -> String {
    let promo = match m.promo {
        1 => ",\"promotion\":\"n\"",
        2 => ",\"promotion\":\"b\"",
        3 => ",\"promotion\":\"r\"",
        4 => ",\"promotion\":\"q\"",
        _ => "",
    };
    format!(
        "{{\"type\":\"move\",\"from\":\"{}\",\"to\":\"{}\"{}}}",
        sq_name(m.from),
        sq_name(m.to),
        promo
    )
}

/// Last-resort reply: the runner's first legal SAN (never reached in normal play).
fn san_reply(runner_moves: &[String]) -> String {
    match runner_moves.first() {
        Some(san) => format!("{{\"type\":\"move\",\"san\":\"{}\"}}", san),
        None => "{\"type\":\"move\",\"san\":\"\"}".to_string(),
    }
}

/// Developer entry points. Returns false if the arguments are not recognised.
fn dev_cli(args: &[String]) -> bool {
    match args[1].as_str() {
        "perft" if args.len() >= 4 => {
            let Some(b) = Board::from_fen(&args[2]) else { return false };
            let depth: u32 = args[3].parse().unwrap_or(1);
            let t = Instant::now();
            let n = board::perft(&b, depth);
            println!("{} nodes in {:?}", n, t.elapsed());
            true
        }
        "legal" if args.len() >= 3 => {
            let Some(b) = Board::from_fen(&args[2]) else { return false };
            for m in b.legal_moves() {
                println!("{}", uci_move(m));
            }
            true
        }
        "analyze" if args.len() >= 4 => {
            let Some(b) = Board::from_fen(&args[2]) else { return false };
            let ms: u64 = args[3].parse().unwrap_or(1000);
            let mut s = Searcher::new(TT_MB);
            s.verbose = true;
            let r = s.search(&b, &[b.key], Duration::from_millis(ms), None);
            println!("bestmove {} score {} depth {} nodes {}", uci_move(r.best), r.score, r.depth, r.nodes);
            true
        }
        _ => false,
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() > 1 {
        if dev_cli(&args) {
            return;
        }
        eprintln!("usage: perft <fen> <depth> | legal <fen> | analyze <fen> <ms>");
        std::process::exit(2);
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut engine = Engine::new();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let req = match json::parse(line) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("ignoring malformed line: {e}");
                continue;
            }
        };
        if req.get("type").and_then(Json::as_str) != Some("choose") {
            continue;
        }
        // A bug must not kill the process: fall back to the runner's first legal SAN.
        let runner_moves: Vec<String> = req
            .get("legal_moves")
            .and_then(Json::as_arr)
            .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
            .unwrap_or_default();
        let reply = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| engine.choose(&req)))
            .unwrap_or_else(|_| san_reply(&runner_moves));
        if writeln!(out, "{reply}").and_then(|_| out.flush()).is_err() {
            break;
        }
    }
}
