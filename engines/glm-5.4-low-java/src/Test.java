/** Dev harness: perft / SAN / uci-legal-move listing, for validating against verify.py. */
public final class Test {
    static final String[][] PERFT = {
        {"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -", "20", "400", "8902", "197281", "4865609"},
        {"r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -", "48", "2039", "97862", "4085603"},
        {"8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -", "14", "191", "2812", "43238", "674624"},
        {"r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", "6", "264", "9467", "422333"},
        {"rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", "44", "1486", "62379", "2103487"},
        {"r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10", "46", "2079", "89890", "3894594"},
    };

    public static void main(String[] args) throws Exception {
        if (args.length > 0 && args[0].equals("perft")) {   // perft positions assume the laws of chess
            Board.CASTLE_KEEP = Board.CASTLE_KEEP_STD;
            Board.STRICT_CASTLING = true;
        }
        java.io.BufferedReader in = new java.io.BufferedReader(new java.io.InputStreamReader(System.in));
        String mode = args[0];
        java.io.PrintStream out = System.out;
        if (mode.equals("perft")) {
            boolean ok = true;
            for (String[] c : PERFT) {
                Board b = new Board();
                b.setFen(c[0]);
                for (int d = 1; d < c.length; d++) {
                    long t0 = System.nanoTime();
                    long n = b.perft(d), expect = Long.parseLong(c[d]);
                    out.println(c[0].substring(0, 20) + " d" + d + " " + n + " " + (n == expect ? "ok" : "FAIL expected " + expect)
                            + " " + (System.nanoTime() - t0) / 1000000 + "ms");
                    out.flush();
                    if (n != expect) ok = false;
                }
            }
            System.exit(ok ? 0 : 1);
        }
        int[] ms = new int[256];
        String line;
        while ((line = in.readLine()) != null) {
            line = line.trim();
            if (line.isEmpty()) continue;
            Board b = new Board();
            b.setFen(line);
            int n = b.genLegal(ms);
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < n; i++) {
                if (i > 0) sb.append(' ');
                sb.append(mode.equals("san") ? b.san(ms[i]) : Board.moveStr(ms[i]));
            }
            out.println(sb);
        }
    }
}
