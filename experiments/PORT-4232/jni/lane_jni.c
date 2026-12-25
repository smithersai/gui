// JNI edge. Text crosses as UTF-8 byte[]: NewStringUTF expects *modified* UTF-8,
// so an emoji in an approval title would be mangled (or abort under CheckJNI).
#include <jni.h>
#include <stdlib.h>
#include <string.h>
#include "../core/lane.h"
#define J(t, n) JNIEXPORT t JNICALL Java_lane_Native_##n
#define L(h) ((lane *)(intptr_t)(h))

static char *in(JNIEnv *e, jbyteArray a, size_t *n) {
  jsize k = a ? (*e)->GetArrayLength(e, a) : 0;
  char *s = malloc((size_t)k + 1);
  if (!s) return NULL;
  if (k) (*e)->GetByteArrayRegion(e, a, 0, k, (jbyte *)s);
  s[k] = 0;
  if (n) *n = (size_t)k;
  return s;
}
typedef struct { uint8_t *p; size_t n, cap; int bad; } buf;
static void raw(buf *b, const void *d, size_t n) {
  if (b->n + n > b->cap) {
    size_t c = (b->n + n) * 2; uint8_t *q = realloc(b->p, c);
    if (!q) { b->bad = 1; return; }
    b->p = q; b->cap = c;
  }
  memcpy(b->p + b->n, d, n); b->n += n;
}
static void be(buf *b, int64_t v, int bytes) { uint8_t t[8]; for (int i = 0; i < bytes; i++) t[i] = (uint8_t)((uint64_t)v >> 8 * (bytes - 1 - i)); raw(b, t, (size_t)bytes); }
static void str(buf *b, const char *s) { size_t n = s ? strlen(s) : 0; be(b, (int64_t)n, 4); if (n) raw(b, s, n); }
static jbyteArray out(JNIEnv *e, buf *b) {
  jbyteArray a = b->bad ? NULL : (*e)->NewByteArray(e, (jsize)b->n);
  if (a) (*e)->SetByteArrayRegion(e, a, 0, (jsize)b->n, (jbyte *)b->p);
  free(b->p);
  return a;
}
// Returns a handle (> 0) or a LANE_E_* code (< 0). User-space pointers are positive.
J(jlong, open)(JNIEnv *e, jclass c, jbyteArray path, jlong ttl) {
  (void)c; char *p = in(e, path, NULL); lane *l = NULL;
  int rc = p ? lane_open(p, ttl, &l) : LANE_E_NOMEM;
  free(p);
  return rc ? rc : (jlong)(intptr_t)l;
}
J(void, close)(JNIEnv *e, jclass c, jlong h) { (void)e; (void)c; lane_close(L(h)); }
J(jint, damaged)(JNIEnv *e, jclass c, jlong h) { (void)e; (void)c; return lane_damaged(L(h)); }
J(jint, wipe)(JNIEnv *e, jclass c, jlong h) { (void)e; (void)c; return lane_wipe(L(h)); }
J(void, authRefreshed)(JNIEnv *e, jclass c, jlong h) { (void)e; (void)c; lane_auth_refreshed(L(h)); }
J(jint, ingest)(JNIEnv *e, jclass c, jlong h, jbyteArray o, jbyteArray r, jbyteArray j, jlong now) {
  (void)c; size_t n = 0; char *a = in(e, o, NULL), *b = in(e, r, NULL), *d = in(e, j, &n);
  int rc = a && b && d ? lane_ingest(L(h), a, b, d, n, now) : LANE_E_NOMEM;
  free(a); free(b); free(d);
  return rc;
}
J(jint, decide)(JNIEnv *e, jclass c, jlong h, jbyteArray k, jint rev, jint d, jlong now) {
  (void)c; char *s = in(e, k, NULL);
  int rc = s ? lane_decide(L(h), s, (uint32_t)rev, d, now) : LANE_E_NOMEM;
  free(s);
  return rc;
}
J(jint, undo)(JNIEnv *e, jclass c, jlong h, jbyteArray k) { (void)c; char *s = in(e, k, NULL); int rc = s ? lane_undo(L(h), s) : LANE_E_NOMEM; free(s); return rc; }
J(jint, dismiss)(JNIEnv *e, jclass c, jlong h, jbyteArray k) { (void)c; char *s = in(e, k, NULL); int rc = s ? lane_dismiss(L(h), s) : LANE_E_NOMEM; free(s); return rc; }
// Whole inbox in one crossing, big-endian + length-prefixed (see ApprovalLane.items).
J(jbyteArray, snapshot)(JNIEnv *e, jclass c, jlong h) {
  (void)c; buf b = {0}; size_t n = lane_count(L(h));
  be(&b, (int64_t)n, 4);
  for (size_t i = 0; i < n; i++) {
    lane_item t; lane_get(L(h), i, &t);
    be(&b, t.rev, 4); be(&b, t.decision, 4); be(&b, t.state, 4); be(&b, t.synced_ms, 8);
    str(&b, t.key); str(&b, t.id); str(&b, t.owner); str(&b, t.repo);
    str(&b, t.title); str(&b, t.description); str(&b, t.created_at); str(&b, t.note);
  }
  return out(e, &b);
}
J(jbyteArray, next)(JNIEnv *e, jclass c, jlong h, jlong now) {
  (void)c; lane_request q; int rc = lane_next(L(h), now, &q); buf b = {0};
  be(&b, rc ? rc : (int64_t)q.step, 4); be(&b, q.wait_until_ms, 8);
  str(&b, q.owner); str(&b, q.repo); str(&b, q.id); str(&b, q.decision);
  return out(e, &b);
}
J(jint, result)(JNIEnv *e, jclass c, jlong h, jint st, jbyteArray body, jlong now) {
  (void)c; size_t n = 0; char *s = in(e, body, &n);
  int rc = s ? lane_result(L(h), st, s, n, now) : LANE_E_NOMEM;
  free(s);
  return rc;
}
