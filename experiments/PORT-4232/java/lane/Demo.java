package lane;

import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.List;

/** Terminal inbox: Demo LIB DATA_FILE BASE_URL COMMAND... (see README). */
public final class Demo {
    public static void main(String[] a) throws Exception {
        PrintStream out = new PrintStream(System.out, true, "UTF-8");
        System.load(a[0]);
        long ttl = Long.getLong("lane.ttlMs", 24 * 3600_000L);
        String token = System.getProperty("lane.token", "demo-token");
        long t0 = System.nanoTime();
        try (ApprovalLane l = new ApprovalLane(a[1], a[2], again -> again ? null : token, ttl, 1500)) {
            List<ApprovalLane.Item> items = l.items();
            long openUs = (System.nanoTime() - t0) / 1000;
            if (l.damaged()) out.println("! part of the saved inbox was unreadable; check the server");
            switch (a[3]) {
                case "inbox": print(out, items); out.println("ready " + items.size() + " items in " + openUs + " us"); break;
                case "refresh":
                    for (int i = 4; i < a.length; i++) { String[] r = a[i].split("/"); out.println("refresh " + a[i] + " " + l.refresh(r[0], r[1])); }
                    print(out, l.items()); break;
                case "approve": case "reject": case "undo": case "dismiss":
                    for (int i = 4; i < a.length; i++) {
                        ApprovalLane.Item t = null;
                        for (ApprovalLane.Item x : items) if (x.id.equals(a[i])) t = x;
                        int rc = t == null ? -5 : a[3].equals("undo") ? l.undo(t) : a[3].equals("dismiss") ? l.dismiss(t)
                            : l.decide(t, a[3].equals("approve") ? ApprovalLane.APPROVE : ApprovalLane.REJECT);
                        out.println(a[3] + " " + a[i] + " " + (rc == 0 ? "saved" : "error " + rc));
                    }
                    break;
                case "flush": {
                    long deadline = System.currentTimeMillis() + Long.getLong("lane.flushMs", 0);
                    for (;;) {
                        long next = l.flush();
                        if (next == -1) { out.println("sign-in needed"); break; }
                        if (next == 0) break;
                        if (next > deadline) { out.println("waiting for network"); break; }
                        Thread.sleep(Math.max(1, next - System.currentTimeMillis()));
                    }
                    print(out, l.items()); break;
                }
                case "signout": out.println("signout " + l.signOut()); break;
                default: throw new IllegalArgumentException(a[3]);
            }
        }
    }
    private static void print(PrintStream out, List<ApprovalLane.Item> items) {
        for (ApprovalLane.Item t : items)
            out.println("item " + t.id + " " + t.state + (t.decision == 0 ? "" : t.decision == 1 ? " approve" : " reject")
                + (t.note.isEmpty() ? "" : " (" + t.note + ")") + " | " + t.owner + "/" + t.repo + " | " + t.title);
    }
}
