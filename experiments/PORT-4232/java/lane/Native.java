package lane;

/** Raw JNI surface. Handles are opaque; see ApprovalLane for the safe API. */
final class Native {
    private Native() {}
    static native long open(byte[] path, long ttlMs);
    static native void close(long h);
    static native int damaged(long h);
    static native int wipe(long h);
    static native void authRefreshed(long h);
    static native int ingest(long h, byte[] owner, byte[] repo, byte[] json, long nowMs);
    static native int decide(long h, byte[] key, int rev, int decision, long nowMs);
    static native int undo(long h, byte[] key);
    static native int dismiss(long h, byte[] key);
    static native byte[] snapshot(long h);
    static native byte[] next(long h, long nowMs);
    static native int result(long h, int status, byte[] body, long nowMs);
}
