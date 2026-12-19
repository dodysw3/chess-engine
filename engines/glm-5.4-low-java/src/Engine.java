import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.lang.management.ManagementFactory;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/** Entry point: JSON-lines engine protocol plus dev modes (bench, perft via Test). */
public final class Engine {
    static final String START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR white KQkq -";
    static final long NS_PER_MS = 1_000_000L;
    static final long START = System.nanoTime();

    static final boolean STARTUP_LOG = System.getenv("GLM_STARTUP_LOG") != null;
    static final boolean DEBUG_FILE = new java.io.File("DEBUG").exists();   // sandbox: env is cleared, so a marker file enables logging
    static long budgetMs = 800;          // default wall budget per move
    static final long CPU_TARGET_NS = 110_000L * NS_PER_MS;   // of the 120 s process CPU cap
    static final long SAFETY_MS = 100;    // headroom for I/O + process spawn under the 1 s timeout

    static com.sun.management.OperatingSystemMXBean os;

    public static void main(String[] args) throws Exception {
        String mode = "play";
        for (int i = 0; i < args.length; i++) {
            if (args[i].equals("--budget-ms") && i + 1 < args.length) budgetMs = Long.parseLong(args[++i]);
            else if (args[i].startsWith("--budget-ms=")) budgetMs = Long.parseLong(args[i].substring(12));
            else if (args[i].equals("bench")) mode = "bench";
            else if (args[i].equals("eval")) mode = "eval";
        }
        if (mode.equals("bench")) { bench(); return; }
        if (mode.equals("eval")) { evalMode(); return; }

        os = (com.sun.management.OperatingSystemMXBean) ManagementFactory.getOperatingSystemMXBean();
        if (STARTUP_LOG) err("jvm boot + class init done at");
        Board board = new Board();
        board.setFen(START_FEN);
        sharedSearch = new Search(board, histKeys);
        warmup(board);
        if (STARTUP_LOG) err("warmup done at");

        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8), 1 << 16);
        while (true) {
            String line = in.readLine();
            if (line == null) break;
            line = line.trim();
            if (line.isEmpty()) continue;
            if (!line.startsWith("{")) continue;
            try {
                handle(line);
            } catch (Throwable t) {
                // never die on a bad request: answer with the first legal SAN we were given
                try {
                    String[] legal = jsonArray(line, "legal_moves");
                    String san = legal.length > 0 ? legal[0] : null;
                    if (san != null) respond("{\"type\":\"move\",\"san\":" + jsonString(san) + "}");
                } catch (Throwable ignore) { }
                System.err.println("engine error: " + t);
            }
        }
    }

    // -- game state across requests ------------------------------------------------
    static Board prev = null;          // position after our last move
    static Board prevBefore = null;    // position before our last move (rollback on rejection)
    static int histLenBefore = 0;
    static int lastPly = -10;
    static final long[] histKeys = new long[1024];
    static int histLen = 0;
    static Search search;
    static Search sharedSearch;
    static boolean firstMove = true;

    static void handle(String line) throws Exception {
        String fen = jsonString(line, "fen");
        String turn = jsonString(line, "turn");
        String[] legal = jsonArray(line, "legal_moves");
        String err = jsonString(line, "error");
        Integer ply = jsonInt(line, "ply");
        int plyNo = ply == null ? -1 : ply;
        if (fen == null || turn == null) throw new IllegalArgumentException("bad request");

        long tReq = System.nanoTime();
        Board now = new Board();
        now.setFen(fen);

        // Reconstruct the game history: `prev` already contains our own last move; if this position is
        // one legal move on from it, replay the opponent's move so keys / the halfmove clock chain.
        // (Our own rejected move: fall back to the position before it.)
        boolean chained = false;
        if (prevBefore != null && plyNo >= 0 && plyNo <= lastPly && samePlacement(prevBefore, now)) {
            prev = prevBefore;
            prevBefore = null;
            histLen = histLenBefore;
            lastPly = plyNo;
        }
        if (prev != null && plyNo >= 0 && lastPly >= 0) {
            if (plyNo == lastPly && samePlacement(prev, now)) {
                chained = true;   // same position re-requested
            } else if (plyNo == lastPly + 1) {
                int[] ms = new int[256];
                int n = prev.genLegal(ms);
                for (int i = 0; i < n; i++) {
                    int m = ms[i];
                    prev.make(m);
                    boolean eq = samePlacement(prev, now);
                    prev.unmake(m);
                    if (eq) {
                        if (histLen < histKeys.length) histKeys[histLen++] = prev.key;
                        prev.make(m);
                        chained = true;
                        break;
                    }
                }
            }
        }
        if (!chained && prev != null) System.err.println("WARN history chain lost at ply " + plyNo + " (fen " + fen + ")");
        if (!chained) {
            // history unknown (fresh process mid-game, or a new game): only the clock the FEN carries
            histLen = 0;
            prev = now;
        }
        lastPly = plyNo + 1;
        long tChain = System.nanoTime();

        Board b = prev;
        int[] ms = new int[256];
        int n = b.genLegal(ms);
        if (n == 0) throw new IllegalStateException("no legal moves");
        long budget = budget(plyNo);
        firstMove = false;
        search = sharedSearch;          // one instance per process: re-allocating a 17 MB TT every move is costly under load
        search.b.copyFrom(b);
        search.histLen = histLen;
        long t0 = System.nanoTime();
        int chosen = n == 1 ? ms[0] : search.think(budget * NS_PER_MS);
        long tSearch = System.nanoTime();
        int m = chosen;
        long spent = (System.nanoTime() - t0) / NS_PER_MS;
        if (STARTUP_LOG) err("search finished (" + spent + "ms search), ply " + plyNo);

        // The reply must be in the caller's legal list: answer by SAN so it is re-verifiable.
        String san = b.san(m);
        String reply = null;
        for (String s : legal) if (strip(san).equals(strip(s))) { reply = san; break; }
        if (reply == null) {
            System.err.println("WARN chosen move not in legal list: " + san + " fen=" + fen);
            for (String s : legal) {
                for (int i = 0; i < n; i++) if (strip(b.san(ms[i])).equals(strip(s))) { m = ms[i]; reply = b.san(ms[i]); }
            }
        }
        if (reply == null && legal.length > 0) {
            System.err.println("WARN no common legal move; playing " + legal[0]);
            respond("{\"type\":\"move\",\"san\":" + jsonString(legal[0]) + "}");
            return;
        }
        if (reply == null) throw new IllegalStateException("no legal reply");
        // remember our move as played; if it is rejected the next request rolls this back
        prevBefore = new Board();
        prevBefore.copyFrom(b);
        histLenBefore = histLen;
        if (histLen < histKeys.length) histKeys[histLen++] = b.key;
        b.make(m);
        prev = b;
        if (err != null) System.err.println("note: previous move was rejected: " + err);

        StringBuilder sb = new StringBuilder("{\"type\":\"move\",\"from\":\"").append(Att.sqName(Board.mFrom(m)))
                .append("\",\"to\":\"").append(Att.sqName(Board.mTo(m))).append('"');
        if (Board.mPromo(m) != 0) sb.append(",\"promotion\":\"").append("nbrq".charAt(Board.mPromo(m) - 1)).append('"');
        sb.append('}');
        respond(sb.toString());
        long tReply = System.nanoTime();
        if (DEBUG_FILE) try (java.io.FileWriter fw = new java.io.FileWriter("debug.log", true)) { fw.write("phases ply " + plyNo + ": chain " + (tChain - tReq) / 1000000 + " setup " + (t0 - tChain) / 1000000 + " search " + (tSearch - t0) / 1000000 + " reply " + (tReply - tSearch) / 1000000 + "\n"); } catch (Exception ignore) { }
        if (STARTUP_LOG) System.err.println("phases ply " + plyNo + ": chain " + (tChain - tReq) / 1000000 + " setup " + (t0 - tChain) / 1000000 + " search " + (tSearch - t0) / 1000000 + " reply " + (tReply - tSearch) / 1000000 + " ms");
        System.err.println("ply " + plyNo + " " + san + " depth " + search.lastDepth + " score " + search.lastScore
                + " nodes " + search.lastNodes + " " + spent + "ms budget " + budget + " hist " + histLen);
    }

    static boolean samePlacement(Board a, Board x) {
        if (a.stm != x.stm || a.castling != x.castling || a.occW != x.occW || a.occB != x.occB) return false;
        for (int p = 0; p < 12; p++) if (a.bb[p] != x.bb[p]) return false;
        return true;
    }

    static String strip(String san) {
        return san.endsWith("+") || san.endsWith("#") ? san.substring(0, san.length() - 1) : san;
    }

    /** Wall-clock budget for this move: the configured budget, tapered so total process CPU stays under the cap. */
    static long budget(int ply) {
        long cpu = os == null ? 0 : os.getProcessCpuTime();
        long leftMs = CPU_TARGET_NS / NS_PER_MS - cpu / NS_PER_MS;
        int endEstimate = Math.max(160, ply + 40);
        long movesLeft = Math.max(4, (endEstimate - ply) / 2);
        long byCpu = leftMs / movesLeft;
        long budget = Math.min(budgetMs, byCpu);
        if (firstMove) {
            // the 1 s timeout covers JVM start, class init and warm-up as well
            long startupMs = (System.nanoTime() - START) / NS_PER_MS;
            // under load everything before the search stretches, and the un-JITted code after it too
            budget = Math.min(budget, budgetMs - startupMs - 260);
        }
        budget = Math.max(20, Math.min(budgetMs, budget - SAFETY_MS));
        return budget;
    }

    static final FileOutputStream OUT = new FileOutputStream(FileDescriptor.out);
    static final Object OUT_LOCK = new Object();

    static void err(String what) {
        System.err.println("startup: " + what + " " + (System.nanoTime() - START) / 1000000 + "ms after main() entry");
    }

    static void respond(String json) throws Exception {
        synchronized (OUT_LOCK) {
            OUT.write((json + "\n").getBytes(StandardCharsets.UTF_8));
            OUT.flush();
        }
    }

    /** Short search to get the hot loops compiled before the first request's clock starts. */
    static void warmup(Board b) {
        // A slow start means the machine is loaded: warming up would only eat into the first move's timeout.
        if ((System.nanoTime() - START) / NS_PER_MS > 120) return;
        try {
            Search s = sharedSearch;
            s.b.copyFrom(b);
            s.histLen = 0;
            s.think(60 * NS_PER_MS);
            // the reply path (SAN, JSON) runs un-compiled on the first real move otherwise
            for (int i = 0; i < s.rootCount; i++) { String x = b.san(s.rootMoves[i]); jsonString(x); jsonArray("[\"" + x + "\"]", "legal_moves"); }
            if (os != null) {
                long deadline = System.nanoTime() + 20 * NS_PER_MS;
                while (System.nanoTime() < deadline) { Thread.sleep(1); }
            }
        } catch (Throwable ignore) { }
    }

    // -- minimal JSON -----------------------------------------------------------------
    static String jsonString(String s, String key) {
        int k = s.indexOf("\"" + key + "\"");
        if (k < 0) return null;
        int i = s.indexOf(':', k + key.length() + 2);
        if (i < 0) return null;
        i++;
        while (i < s.length() && s.charAt(i) == ' ') i++;
        if (i >= s.length()) return null;
        char c = s.charAt(i);
        if (c == 'n') return null;
        if (c != '"') return "";   // non-string value (number/object): not needed as text
        StringBuilder sb = new StringBuilder();
        for (i++; i < s.length(); i++) {
            char d = s.charAt(i);
            if (d == '\\') { i++; if (i < s.length()) sb.append(s.charAt(i)); continue; }
            if (d == '"') break;
            sb.append(d);
        }
        return sb.toString();
    }

    static Integer jsonInt(String s, String key) {
        int k = s.indexOf("\"" + key + "\"");
        if (k < 0) return null;
        int i = s.indexOf(':', k + key.length() + 2);
        if (i < 0) return null;
        i++;
        while (i < s.length() && s.charAt(i) == ' ') i++;
        int j = i;
        while (j < s.length() && (Character.isDigit(s.charAt(j)) || s.charAt(j) == '-')) j++;
        if (j == i) return null;
        return Integer.parseInt(s.substring(i, j));
    }

    static String[] jsonArray(String s, String key) {
        int k = s.indexOf("\"" + key + "\"");
        if (k < 0) return new String[0];
        int i = s.indexOf('[', k + key.length() + 2);
        if (i < 0) return new String[0];
        List<String> out = new ArrayList<>();
        StringBuilder sb = new StringBuilder();
        boolean inStr = false;
        for (i++; i < s.length(); i++) {
            char c = s.charAt(i);
            if (inStr) {
                if (c == '\\') { i++; if (i < s.length()) sb.append(s.charAt(i)); }
                else if (c == '"') { inStr = false; out.add(sb.toString()); sb.setLength(0); }
                else sb.append(c);
            } else if (c == '"') inStr = true;
            else if (c == ']') break;
        }
        return out.toArray(new String[0]);
    }

    static String jsonString(String s) {
        StringBuilder sb = new StringBuilder("\"");
        for (char c : s.toCharArray()) {
            if (c == '"' || c == '\\') sb.append('\\');
            sb.append(c);
        }
        return sb.append('"').toString();
    }

    // -- dev modes ----------------------------------------------------------------------
    static void evalMode() {
        Board b = new Board();
        try (BufferedReader in = new BufferedReader(new InputStreamReader(System.in))) {
            String line;
            while ((line = in.readLine()) != null) {
                if (line.trim().isEmpty()) continue;
                b.setFen(line.trim());
                System.out.println(Eval.evaluate(b));
            }
        } catch (Exception e) { throw new RuntimeException(e); }
    }

    static final String[] BENCH = {
        START_FEN,
        "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -",
        "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -",
        "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
        "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
        "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10",
        "6k1/5ppp/8/8/8/8/1Q3PPP/6K1 w - -",
        "8/5bk1/6p1/8/7P/8/5PP1/6K1 b - -",
        "4k3/8/8/8/8/8/8/4K2R w K - 0 1",
        "r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 8",
    };

    static void bench() {
        long totalNodes = 0;
        long t0 = System.nanoTime();
        for (int rep = 0; rep < 2; rep++) {
            for (int i = rep == 0 ? 0 : BENCH.length / 2; i < BENCH.length; i++) {
                Board b = new Board();
                b.setFen(BENCH[i]);
                Search s = new Search(b, new long[0]);
                long ms = budgetMs;
                int m = s.think(ms * NS_PER_MS);
                if (rep == 1) totalNodes += s.lastNodes;
                System.out.printf("%2d d%2d %6d %9d nps %8.0fk  %s%n", i, s.lastDepth, s.lastScore, s.lastNodes,
                        s.lastNodes * 1000.0 / ms, Board.moveStr(m));
            }
        }
        long ms = (System.nanoTime() - t0) / NS_PER_MS;
        System.out.printf("warm pass: %d nodes, %.0f knps overall%n", totalNodes, totalNodes * 1000.0 / (ms / 2));
    }
}
