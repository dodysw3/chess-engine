import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * claude-haiku-5.5-xhigh-java: JSON-lines chess engine (external protocol).
 *
 * Usage: java -cp . Main [budgetMs]    (default budget 500 ms per move)
 * One request per stdin line; one reply per "choose" request on stdout. Diagnostics go to stderr.
 */
public final class Main {
    static final long DEFAULT_BUDGET_MS = 500;

    public static void main(String[] args) throws IOException {
        long budgetMs = DEFAULT_BUDGET_MS;
        if (args.length > 0) {
            try {
                budgetMs = Long.parseLong(args[0].trim());
            } catch (NumberFormatException ignored) {
                // keep the default
            }
        }
        boolean debug = Boolean.getBoolean("chess.debug");
        Engine engine = new Engine(budgetMs, debug);

        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        Writer out = new BufferedWriter(new OutputStreamWriter(System.out, StandardCharsets.UTF_8));
        String line;
        while ((line = in.readLine()) != null) {
            line = line.trim();
            if (line.isEmpty()) continue;
            Object parsed;
            try {
                parsed = Json.parse(line);
            } catch (RuntimeException e) {
                System.err.println("ignored non-JSON line: " + e.getMessage());
                continue;
            }
            if (!(parsed instanceof Map<?, ?> msg) || !"choose".equals(msg.get("type"))) continue;

            String reply;
            try {
                reply = engine.choose(msg);
            } catch (RuntimeException | StackOverflowError e) {
                System.err.println("search error, falling back to first legal move: " + e);
                reply = engine.fallback(msg);
            }
            if (reply != null) {
                out.write(reply);
                out.write('\n');
                out.flush();
            }
        }
    }
}
