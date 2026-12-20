mod board;
mod eval;
mod pst;
mod search;
mod tables;

use std::io::{self, BufRead, Write};

use board::*;
use search::Engine;
use tables::{init_tables, tables, WHITE};

const DEFAULT_BUDGET_MS: u64 = 750;

fn default_budget_ms() -> u64 {
    std::env::var("CHESS_BUDGET_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|v| *v >= 5 && *v <= 5000)
        .unwrap_or(DEFAULT_BUDGET_MS)
}

fn main() {
    init_tables();
    let args: Vec<String> = std::env::args().collect();
    if args.len() > 1 && args[1] == "--perft" {
        run_perft(&args);
        return;
    }
    if args.len() > 1 && args[1] == "--selftest" {
        run_selftest();
        return;
    }
    if args.len() > 1 && args[1] == "--bench" {
        run_bench(&args);
        return;
    }
    if args.len() > 1 && args[1] == "--benchd" {
        let depth: i32 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(10);
        let fen = args.get(3).map(|s| s.as_str()).unwrap_or(START_FEN);
        let mut board = Board::parse_fen(fen).expect("bad fen");
        let mut engine = Engine::new(120_000);
        engine.set_depth_limit(depth);
        let start = std::time::Instant::now();
        let mv = engine.choose(&mut board);
        let elapsed = start.elapsed().as_millis() as u64;
        println!(
            "best={}{} depth={} score={} nodes={} time={}ms",
            if mv == Move::NONE { "none".to_string() } else { sq_name(mv.from() as usize) },
            if mv == Move::NONE { "".to_string() } else { sq_name(mv.to() as usize) },
            engine.last_depth,
            engine.last_score,
            engine.nodes(),
            elapsed
        );
        return;
    }
    if args.len() > 1 && args[1] == "--evalbench" {
        let n: u64 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(1_000_000);
        let fen = args.get(3).map(|s| s.as_str()).unwrap_or(START_FEN);
        let board = Board::parse_fen(fen).expect("bad fen");
        let start = std::time::Instant::now();
        let mut sum = 0i64;
        for _ in 0..n {
            sum += eval::evaluate(&board) as i64;
        }
        let elapsed = start.elapsed();
        println!("sum={} n={} time={:?} ns_per={:.1}", sum, n, elapsed, elapsed.as_nanos() as f64 / n as f64);
        return;
    }
    if args.len() > 1 && args[1] == "--eval" {
        let fen = args.get(2).map(|s| s.as_str()).unwrap_or(START_FEN);
        let board = Board::parse_fen(fen).expect("bad fen");
        let e = eval::evaluate(&board);
        let raw = if board.side == WHITE { e } else { -e };
        println!(
            "stm={} eval_stm={} eval_white={} hash={:x}",
            if board.side == WHITE { "white" } else { "black" },
            e,
            raw,
            board.hash
        );
        for color in 0..2usize {
            let mut total = 0;
            for p in 0..6 {
                total += board.bb[color * 6 + p].count_ones();
            }
            println!(
                "{} pieces={} pawns={} knights={} bishops={} rooks={} queens={} king={}",
                if color == 0 { "white" } else { "black" },
                total,
                board.bb[color * 6].count_ones(),
                board.bb[color * 6 + 1].count_ones(),
                board.bb[color * 6 + 2].count_ones(),
                board.bb[color * 6 + 3].count_ones(),
                board.bb[color * 6 + 4].count_ones(),
                board.king_sq[color]
            );
        }
        return;
    }

    let mut engine = if let Ok(v) = std::env::var("CHESS_DEPTH_LIMIT") {
        let mut e = Engine::new(60_000);
        if let Ok(d) = v.parse::<i32>() {
            e.set_depth_limit(d);
        }
        e
    } else {
        Engine::new(default_budget_ms())
    };
    let stdin = io::stdin();
    let mut stdout = io::stdout();

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let typ = json_string_field(line, "type").unwrap_or_default();
        if typ != "choose" {
            continue;
        }
        let fen = json_string_field(line, "fen");
        let legal_sans = json_string_array_field(line, "legal_moves");
        if json_int_field(line, "ply") == Some(0) {
            engine.reset_game();
        }

        let mut resp = None;
        if let Some(fen) = fen.as_deref() {
            if let Some(mut board) = Board::parse_fen(fen) {
                let mv = engine.choose(&mut board);
                if mv != Move::NONE {
                    resp = Some(move_to_json(mv));
                }
            }
        }
        if resp.is_none() {
            if let Some(sans) = legal_sans {
                if let Some(first) = sans.first() {
                    resp = Some(format!(
                        "{{\"type\":\"move\",\"san\":\"{}\"}}",
                        escape_json(first)
                    ));
                }
            }
        }
        if let Some(json) = resp {
            let _ = writeln!(stdout, "{}", json);
            let _ = stdout.flush();
        }
    }
}

fn move_to_json(mv: Move) -> String {
    let from = sq_name(mv.from() as usize);
    let to = sq_name(mv.to() as usize);
    if mv.is_promotion() {
        let c = match mv.kind() - KIND_PROMO_N {
            0 => 'n',
            1 => 'b',
            2 => 'r',
            _ => 'q',
        };
        format!(
            "{{\"type\":\"move\",\"from\":\"{}\",\"to\":\"{}\",\"promotion\":\"{}\"}}",
            from, to, c
        )
    } else {
        format!(
            "{{\"type\":\"move\",\"from\":\"{}\",\"to\":\"{}\"}}",
            from, to
        )
    }
}

fn json_string_field(line: &str, key: &str) -> Option<String> {
    let needle = format!("\"{}\"", key);
    let mut search_from = 0usize;
    while let Some(pos) = line[search_from..].find(&needle) {
        let key_end = search_from + pos + needle.len();
        let bytes = line.as_bytes();
        let mut i = key_end;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b':' {
            search_from = key_end;
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'"' {
            return None;
        }
        i += 1;
        let mut out = String::new();
        let mut escaped = false;
        while i < bytes.len() {
            let ch = line[i..].chars().next()?;
            i += ch.len_utf8();
            if escaped {
                match ch {
                    'n' => out.push('\n'),
                    't' => out.push('\t'),
                    'r' => out.push('\r'),
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    '/' => out.push('/'),
                    _ => out.push(ch),
                }
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                return Some(out);
            } else {
                out.push(ch);
            }
        }
        return None;
    }
    None
}

fn json_int_field(line: &str, key: &str) -> Option<i64> {
    let needle = format!("\"{}\"", key);
    let mut search_from = 0usize;
    while let Some(pos) = line[search_from..].find(&needle) {
        let key_end = search_from + pos + needle.len();
        let bytes = line.as_bytes();
        let mut i = key_end;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b':' {
            search_from = key_end;
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let start = i;
        if i < bytes.len() && (bytes[i] == b'-' || bytes[i] == b'+') {
            i += 1;
        }
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return None;
        }
        return line[start..i].parse::<i64>().ok();
    }
    None
}

fn json_string_array_field(line: &str, key: &str) -> Option<Vec<String>> {
    let needle = format!("\"{}\"", key);
    let pos = line.find(&needle)?;
    let bytes = line.as_bytes();
    let mut i = pos + needle.len();
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() || bytes[i] != b':' {
        return None;
    }
    i += 1;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() || bytes[i] != b'[' {
        return None;
    }
    i += 1;
    let mut out = Vec::new();
    while i < bytes.len() {
        while i < bytes.len()
            && (bytes[i].is_ascii_whitespace() || bytes[i] == b',')
        {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b']' {
            return Some(out);
        }
        if bytes[i] != b'"' {
            i += 1;
            continue;
        }
        i += 1;
        let mut s = String::new();
        let mut escaped = false;
        while i < bytes.len() {
            let ch = line[i..].chars().next()?;
            i += ch.len_utf8();
            if escaped {
                match ch {
                    'n' => s.push('\n'),
                    't' => s.push('\t'),
                    'r' => s.push('\r'),
                    '"' => s.push('"'),
                    '\\' => s.push('\\'),
                    '/' => s.push('/'),
                    _ => s.push(ch),
                }
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                break;
            } else {
                s.push(ch);
            }
        }
        out.push(s);
    }
    Some(out)
}

fn escape_json(s: &str) -> String {
    let mut out = String::new();
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            _ => out.push(ch),
        }
    }
    out
}

fn run_perft(args: &[String]) {
    let depth: i32 = args
        .get(2)
        .and_then(|s| s.parse().ok())
        .unwrap_or(4);
    let fen = args.get(3).map(|s| s.as_str()).unwrap_or(START_FEN);
    let mut board = Board::parse_fen(fen).expect("bad fen");
    let start = std::time::Instant::now();
    let n = board.perft(depth);
    println!("perft({}) = {} in {:?}", depth, n, start.elapsed());
}

fn run_bench(args: &[String]) {
    let budget: u64 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(750);
    let fen = args.get(3).map(|s| s.as_str()).unwrap_or(START_FEN);
    let mut board = Board::parse_fen(fen).expect("bad fen");
    let mut engine = Engine::new(budget);
    let start = std::time::Instant::now();
    let mv = engine.choose(&mut board);
    let elapsed = start.elapsed().as_millis() as u64;
    let n = engine.nodes();
    let nps = if elapsed > 0 { n * 1000 / elapsed } else { 0 };
    println!(
        "best={} depth={} score={} nodes={} time={}ms nps={} qnodes={} tthits={}",
        if mv == Move::NONE { "none".to_string() } else { format!("{}{}", sq_name(mv.from() as usize), sq_name(mv.to() as usize)) },
        engine.last_depth,
        engine.last_score,
        n,
        elapsed,
        nps,
        engine.qnodes(),
        engine.tt_hits()
    );
}

fn verify_hash_tree(b: &mut Board, depth: i32, count: &mut u64) -> Result<(), String> {
    if b.hash != b.compute_hash() {
        return Err(format!("hash mismatch at root {:x} vs {:x}", b.hash, b.compute_hash()));
    }
    if depth == 0 {
        return Ok(());
    }
    let before_hash = b.hash;
    let before_snap = (b.bb, b.occ, b.all, b.mailbox, b.side, b.castling, b.ep, b.king_sq, b.halfmove, b.fullmove);
    let moves = b.generate_legal_moves();
    for mv in moves.iter() {
        let undo = b.make_move(mv);
        *count += 1;
        if b.hash != b.compute_hash() {
            return Err(format!("hash mismatch after move {:?}: {:x} vs {:x}", mv, b.hash, b.compute_hash()));
        }
        verify_hash_tree(b, depth - 1, count)?;
        b.unmake_move(mv, undo);
        let after = (b.bb, b.occ, b.all, b.mailbox, b.side, b.castling, b.ep, b.king_sq, b.halfmove, b.fullmove);
        if b.hash != before_hash || after != before_snap {
            return Err(format!("unmake mismatch after move {:?}", mv));
        }
    }
    Ok(())
}

fn run_selftest() {
    let _ = tables();
    let cases: &[(&str, i32, u64)] = &[
        (START_FEN, 1, 20),
        (START_FEN, 2, 400),
        (START_FEN, 3, 8902),
        (START_FEN, 4, 197281),
        ("r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 1, 48),
        ("r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 2, 2039),
        ("r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 3, 97862),
        ("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 1, 14),
        ("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 2, 191),
        ("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 3, 2812),
        ("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 4, 43238),
        ("r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", 1, 6),
        ("r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", 2, 264),
        ("r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", 3, 9467),
        ("rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 1, 44),
        ("rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 2, 1486),
        ("rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 3, 62379),
    ];
    let mut ok = true;
    for (fen, d, expect) in cases {
        let mut b = Board::parse_fen(fen).expect("bad fen");
        let got = b.perft(*d);
        if got != *expect {
            println!("FAIL perft {} {}: got {} expected {}", d, fen, got, expect);
            ok = false;
        }
    }
    // Verify incremental Zobrist hashing across make/unmake in tactical positions.
    let hash_cases: &[(&str, i32)] = &[
        (START_FEN, 3),
        ("r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 2),
        ("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 3),
        ("r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", 2),
        ("rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 2),
    ];
    for (fen, d) in hash_cases {
        let mut b = Board::parse_fen(fen).expect("bad fen");
        let mut count = 0u64;
        if let Err(msg) = verify_hash_tree(&mut b, *d, &mut count) {
            println!("FAIL hash {}: {} ({})", fen, msg, count);
            ok = false;
        }
    }
    if ok {
        println!("selftest ok");
    } else {
        std::process::exit(1);
    }
}
