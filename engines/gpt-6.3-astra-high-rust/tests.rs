use super::*;

fn perft(b: &Board, d: u8) -> usize {
    if d == 0 {
        return 1;
    }
    let mut moves = Moves::new();
    b.generate(false, &mut moves);
    moves
        .slice()
        .iter()
        .filter_map(|&m| b.play(m))
        .map(|child| perft(&child, d - 1))
        .sum()
}
#[test]
fn counts() {
    for (fen, d, n) in [
        (START, 5, 4865609),
        (
            "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
            4,
            4085603,
        ),
        ("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 5, 674624),
        (
            "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
            4,
            422333,
        ),
        (
            "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
            4,
            2103487,
        ),
    ] {
        assert_eq!(perft(&Board::parse(fen), d), n, "{fen}");
    }
}
fn play(b: &Board, name: &str) -> Board {
    let legal = b.legal();
    b.play(*legal.iter().find(|&&m| san(b, m, &legal) == name).unwrap())
        .unwrap()
}
#[test]
fn incremental() {
    let mut b = Board::parse(START);
    for name in [
        "e4", "c5", "e5", "d5", "exd6", "Qxd6", "Nf3", "Nf6", "Be2", "g6", "O-O",
    ] {
        b = play(&b, name);
    }
    let other = Board::parse("rnb1kb1r/pp2pp1p/3q1np1/2p5/8/5N2/PPPPBPPP/RNBQ1RK1 black kq -");
    assert_eq!(b.key, other.key);
    assert_eq!(b.pawns, other.pawns);
    assert_eq!(b.psqt, other.psqt);
    assert_eq!(b.phase, other.phase);
}
#[test]
fn repertoire_and_san() {
    let mut e = Engine {
        search: Search::new(),
        seed: 0,
    };
    assert_eq!(e.choose(START, "a4 e4 Nf3", 0), 1);
    assert!(e.choose(START, "a4 c4", 0) <= 1);
    assert_eq!(e.choose("7k/6pp/8/8/8/8/8/K3R3 w - -", "Rb1 Re8#", 0), 1);
    let b = Board::parse("1k6/5P2/8/8/8/8/8/1N2KN2 w - -");
    for name in ["Nbd2", "Nfd2", "f8=N", "f8=Q"] {
        play(&b, name);
    }
}
#[test]
fn tactics() {
    // Légal's mate, a back rank mate, and the Opera Game finish.
    for (fen, answer) in [
        (
            "r2qkbnr/ppp2ppp/2np4/4N3/2B1P3/2N5/PPPP1PPP/R1BbK2R w KQkq -",
            "Bxf7",
        ),
        ("6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - -", "Rd8"),
        (
            "4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 16",
            "Qb8",
        ),
    ] {
        let b = Board::parse(fen);
        let mut engine = Search::new();
        let legal = b.legal();
        let m = engine.choose(&b, 0, legal.clone(), None, 85000);
        assert_eq!(san(&b, m, &legal), answer);
        assert!(engine.score > 29000);
    }
}
#[test]
fn exchange() {
    let b = Board::parse("6k1/8/2p5/3p4/2P2N2/8/8/K7 w - -");
    // White can exchange pawns on d5 and recapture with the knight.
    let m = Move::new(26, 35, 0);
    assert!(b.see(m, 100));
    assert!(!b.see(m, 101));
    let m = Move::new(29, 35, 0);
    assert!(!b.see(m, 0));
    assert!(b.see(m, -125));
}
#[test]
#[ignore]
fn bench() {
    for fen in [
        START,
        "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
        "r1bq1rk1/pp3ppp/2nbpn2/2pp4/3P4/2PBPN2/PP1N1PPP/R1BQ1RK1 w - - 0 1",
        "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
    ] {
        let b = Board::parse(fen);
        let mut e = Search::new();
        let legal = b.legal();
        let t = std::time::Instant::now();
        let m = e.choose(&b, 0, legal.clone(), None, 250000);
        eprintln!(
            "{}: {} d{} score {} nodes {} {:?}",
            fen,
            san(&b, m, &legal),
            e.depth,
            e.score,
            e.nodes,
            t.elapsed()
        );
    }
}
