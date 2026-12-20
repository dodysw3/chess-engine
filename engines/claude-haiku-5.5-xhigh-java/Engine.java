import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Protocol-level engine: turns a "choose" request into a move. The runner's legal SAN list is
 * the authority; every internal move is matched against it by SAN, and the reply uses the
 * runner's own spelling of that move.
 */
final class Engine {
    private final Board board = new Board();
    private final Search search;
    private final long baseBudgetMs;
    private final boolean debug;
    private long spentNs;
    private String lastFen;
    private int lastMove;

    Engine(long budgetMs, boolean debug) {
        this.baseBudgetMs = budgetMs;
        this.debug = debug;
        this.search = new Search(board, new Search.TT(21), debug);
    }

    /** Returns the reply line for a "choose" request, or null when there is nothing to choose. */
    String choose(Map<?, ?> msg) {
        Object fenObj = msg.get("fen");
        Object legalObj = msg.get("legal_moves");
        if (!(fenObj instanceof String fenIn) || !(legalObj instanceof List<?> legalRaw) || legalRaw.isEmpty()) {
            return null;
        }
        // The request's turn is authoritative: make the FEN's side-to-move field agree with it.
        String fen = fenIn;
        String[] parts = fenIn.trim().split("\\s+");
        if (parts.length > 1 && ("white".equals(msg.get("turn")) || "black".equals(msg.get("turn")))) {
            parts[1] = "white".equals(msg.get("turn")) ? "w" : "b";
            fen = String.join(" ", parts);
        }
        Map<String, String> givenByBase = new HashMap<>();
        for (Object o : legalRaw) {
            if (o instanceof String s) givenByBase.putIfAbsent(base(s), s);
        }

        board.setFen(fen);
        int[] legal = new int[256];
        int nLegal = board.legalMoves(legal);

        int[] allowed = new int[Math.max(1, nLegal)];
        int na = 0;
        for (int i = 0; i < nLegal; i++) {
            if (givenByBase.containsKey(san(board, legal[i], legal, nLegal))) allowed[na++] = legal[i];
        }
        if (debug && na != nLegal) {
            System.err.println("SAN mismatch: " + (nLegal - na) + " of " + nLegal + " legal moves not in runner list for " + fen);
        }
        if (na == 0) {
            // Our move generator and the runner disagree; hand back the runner's first move.
            return fallback(msg);
        }

        // After an illegal-move rejection the runner retries the same position: avoid the same move.
        boolean retry = msg.get("error") != null && fen.equals(lastFen);
        if (retry && na > 1) {
            int k = 0;
            for (int i = 0; i < na; i++) if (allowed[i] != lastMove) allowed[k++] = allowed[i];
            na = k;
        }

        long t0 = System.nanoTime();
        int m = search.think(allowed, na, budgetNs());
        spentNs += System.nanoTime() - t0;
        if (m == 0) m = allowed[0];

        String given = givenByBase.get(san(board, m, legal, nLegal));
        lastFen = fen;
        lastMove = m;
        return reply(given);
    }

    /** A reply that is always legal: the runner's first listed move. */
    String fallback(Map<?, ?> msg) {
        Object legalObj = msg.get("legal_moves");
        if (legalObj instanceof List<?> legalRaw) {
            for (Object o : legalRaw) {
                if (o instanceof String s) return reply(s);
            }
        }
        return null;
    }

    private long budgetNs() {
        long ms = baseBudgetMs;
        // Per-game CPU budget is limited by the sandbox; shrink the per-move budget in long games.
        if (spentNs > 80_000_000_000L) ms = Math.min(ms, 80);
        else if (spentNs > 50_000_000_000L) ms = Math.min(ms, 250);
        return Math.max(10, ms) * 1_000_000L;
    }

    static String reply(String san) {
        return "{\"type\":\"move\",\"san\":\"" + san.replace("\\", "\\\\").replace("\"", "\\\"") + "\"}";
    }

    /** The runner's SAN with check/mate suffixes removed, used as a key for matching. */
    static String base(String s) {
        return s.replace("+", "").replace("#", "");
    }

    private static char fileChar(int s) {
        return (char) ('a' + (s & 7));
    }

    private static char rankChar(int s) {
        return (char) ('1' + (s >> 3));
    }

    private static String squareName(int s) {
        return "" + fileChar(s) + rankChar(s);
    }

    private static String pieceLetter(int type) {
        switch (type) {
            case Board.KNIGHT: return "N";
            case Board.BISHOP: return "B";
            case Board.ROOK: return "R";
            case Board.QUEEN: return "Q";
            case Board.KING: return "K";
            default: return "";
        }
    }

    /** Standard algebraic notation for move m in the root position, without check suffixes. */
    static String san(Board b, int m, int[] legal, int n) {
        int from = Board.from(m), to = Board.to(m), fl = Board.flag(m), pr = Board.promo(m);
        if (fl == Board.F_CASTLE) return to - from == 2 ? "O-O" : "O-O-O";
        int pc = b.sq[from];
        int type = pc % 6;
        boolean capture = b.sq[to] != Board.NONE || fl == Board.F_EP;
        StringBuilder sb = new StringBuilder();
        if (type == Board.PAWN) {
            if (capture) sb.append(fileChar(from)).append('x');
            sb.append(squareName(to));
            if (pr != 0) sb.append('=').append(pieceLetter(pr));
            return sb.toString();
        }
        sb.append(pieceLetter(type));
        boolean ambiguous = false, sameFile = false, sameRank = false;
        for (int i = 0; i < n; i++) {
            int o = legal[i];
            if (o == m || Board.to(o) != to || b.sq[Board.from(o)] != pc) continue;
            ambiguous = true;
            if ((Board.from(o) & 7) == (from & 7)) sameFile = true;
            if ((Board.from(o) >> 3) == (from >> 3)) sameRank = true;
        }
        if (ambiguous) {
            if (!sameFile) sb.append(fileChar(from));
            else if (!sameRank) sb.append(rankChar(from));
            else sb.append(squareName(from));
        }
        if (capture) sb.append('x');
        sb.append(squareName(to));
        return sb.toString();
    }
}
