package lane;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * Host side of the decision lane. Uses only java.* APIs that also exist on
 * Android (HttpURLConnection gives platform TLS and proxy handling), so the
 * same class runs in a desktop JVM and in an app or BroadcastReceiver.
 */
public final class ApprovalLane implements AutoCloseable {
    public enum State { PENDING, QUEUED, UNCONFIRMED, CONFIRMED, SUPERSEDED, CHANGED, EXPIRED, REFUSED, GONE }
    public static final int APPROVE = 1, REJECT = 2;
    public static final int OK = 0, E_BUSY = -2, E_STALE = -6, E_ALREADY_SENT = -7;

    /** Returns the current bearer token, or null when the person must sign in. */
    public interface Bearer { String token(boolean previousRejected); }

    public static final class Item {
        public int rev, decision; public State state; public long syncedMs;
        public String key, id, owner, repo, title, description, createdAt, note;
    }

    private static final int WAIT = 1, GET_LIST = 2, POST = 3, NEED_AUTH = 4;
    private final String base; private final Bearer bearer; private final int timeoutMs;
    private long h;

    public ApprovalLane(String path, String baseUrl, Bearer bearer, long ttlMs, int timeoutMs) throws IOException {
        this.base = baseUrl; this.bearer = bearer; this.timeoutMs = timeoutMs;
        h = Native.open(utf(path), ttlMs);
        if (h <= 0) { long e = h; h = 0; throw new IOException(e == E_BUSY ? "inbox is open in another process" : "cannot open inbox: " + e); }
    }

    public synchronized List<Item> items() {
        ByteBuffer b = ByteBuffer.wrap(Native.snapshot(live()));
        int n = b.getInt();
        List<Item> out = new ArrayList<>(n);
        for (int i = 0; i < n; i++) {
            Item t = new Item();
            t.rev = b.getInt(); t.decision = b.getInt(); t.state = State.values()[b.getInt()]; t.syncedMs = b.getLong();
            t.key = str(b); t.id = str(b); t.owner = str(b); t.repo = str(b);
            t.title = str(b); t.description = str(b); t.createdAt = str(b); t.note = str(b);
            out.add(t);
        }
        return out;
    }

    /** Returns once the decision is on disk. Safe to call offline and from a notification action. */
    public synchronized int decide(Item shown, int decision) {
        return Native.decide(live(), utf(shown.key), shown.rev, decision, System.currentTimeMillis());
    }
    public synchronized int undo(Item t) { return Native.undo(live(), utf(t.key)); }
    public synchronized int dismiss(Item t) { return Native.dismiss(live(), utf(t.key)); }
    public synchronized boolean damaged() { return Native.damaged(live()) != 0; }
    public synchronized int signOut() { return Native.wipe(live()); }

    /** Pull one repository's approvals. Returns the HTTP status, 0 when unreachable, -4 for a non-inbox payload. */
    public int refresh(String owner, String repo) {
        Reply r = call("GET", listPath(owner, repo), null);
        if (r.status != 200) return r.status;
        synchronized (this) {
            int rc = Native.ingest(live(), utf(owner), utf(repo), r.body, System.currentTimeMillis());
            return rc == OK ? 200 : rc;
        }
    }

    /** Deliver queued decisions. Returns 0 when nothing is left, else the epoch ms to try again, or -1 for sign-in. */
    public long flush() throws IOException {
        for (;;) {
            int step; long until; String owner, repo, id, decision;
            synchronized (this) {
                ByteBuffer b = ByteBuffer.wrap(Native.next(live(), System.currentTimeMillis()));
                step = b.getInt(); until = b.getLong();
                owner = str(b); repo = str(b); id = str(b); decision = str(b);
            }
            if (step < 0) throw new IOException("inbox storage failed: " + step);
            if (step == 0) return 0;
            if (step == WAIT) return until;
            if (step == NEED_AUTH) {
                if (bearer.token(true) == null) return -1;
                synchronized (this) { Native.authRefreshed(live()); }
                continue;
            }
            Reply r = step == GET_LIST ? call("GET", listPath(owner, repo), null)
                : call("POST", listPath(owner, repo) + "/" + enc(id) + "/decide",
                       utf("{\"decision\":\"" + decision + "\"}"));
            int rc;
            synchronized (this) { rc = Native.result(live(), r.status, r.body, System.currentTimeMillis()); }
            if (rc != OK) throw new IOException("inbox storage failed: " + rc);
            if (r.status == 401 && bearer.token(true) == null) return -1;
        }
    }

    @Override public synchronized void close() { if (h != 0) Native.close(h); h = 0; }

    private static final class Reply { int status; byte[] body = new byte[0]; }

    private Reply call(String method, String path, byte[] body) {
        Reply r = new Reply();
        String token = bearer.token(false);
        if (token == null) { r.status = 401; return r; }
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(base + path).openConnection();
            c.setRequestMethod(method);
            c.setConnectTimeout(timeoutMs); c.setReadTimeout(timeoutMs);
            c.setInstanceFollowRedirects(false); // a captive portal must not look like an answer
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("Authorization", "Bearer " + token);
            if (body != null) {
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                // Streaming mode disables HttpURLConnection's silent POST retry.
                c.setFixedLengthStreamingMode(body.length);
                try (OutputStream o = c.getOutputStream()) { o.write(body); }
            }
            int st = c.getResponseCode();
            try (InputStream in = st >= 400 ? c.getErrorStream() : c.getInputStream()) { if (in != null) r.body = all(in); }
            r.status = st;
        } catch (IOException e) {
            r.status = 0; r.body = new byte[0];
        } finally { if (c != null) c.disconnect(); }
        return r;
    }
    private static String listPath(String o, String r) { return "/api/repos/" + enc(o) + "/" + enc(r) + "/approvals"; }
    private static String enc(String s) {
        try { return URLEncoder.encode(s, "UTF-8").replace("+", "%20"); } catch (IOException e) { throw new AssertionError(e); }
    }
    private static byte[] all(InputStream in) throws IOException {
        ByteArrayOutputStream o = new ByteArrayOutputStream(); byte[] b = new byte[8192];
        for (int n; (n = in.read(b)) > 0;) { o.write(b, 0, n); if (o.size() > (16 << 20)) throw new IOException("response too large"); }
        return o.toByteArray();
    }
    private long live() { if (h == 0) throw new IllegalStateException("closed"); return h; }
    private static byte[] utf(String s) { return s.getBytes(StandardCharsets.UTF_8); }
    private static String str(ByteBuffer b) { byte[] s = new byte[b.getInt()]; b.get(s); return new String(s, StandardCharsets.UTF_8); }
}
