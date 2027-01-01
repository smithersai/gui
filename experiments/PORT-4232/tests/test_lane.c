// Contract tests. Built once per store; journal builds also run crash/corruption sweeps.
#include "../core/lane.h"
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
static int checks;
#define OK(x) do { checks++; if (!(x)) { fprintf(stderr, "FAIL %s:%d %s\n", __FILE__, __LINE__, #x); exit(1); } } while (0)
static char dir[512]; static int serial;
static const char *fresh_path(void) { static char p[600]; snprintf(p, sizeof p, "%s/t%d-%d.db", dir, (int)getpid(), serial++); return p; }
static lane *op(const char *p) { lane *l = NULL; OK(lane_open(p, 1000000, &l) == 0); return l; }
static int in(lane *l, const char *j, int64_t t) { return lane_ingest(l, "o", "r", j, strlen(j), t); }
static int have(const lane *l, const char *id, lane_item *o) {
  for (size_t i = 0; i < lane_count(l); i++) { lane_get(l, i, o); if (!strcmp(o->id, id)) return 1; }
  return 0;
}
static int state(const lane *l, const char *id) { lane_item o; return have(l, id, &o) ? (int)o.state : -1; }
static int decide(lane *l, const char *id, int d, int64_t t) { lane_item o; OK(have(l, id, &o)); return lane_decide(l, o.key, o.rev, d, t); }
static int step(lane *l, int64_t t) { lane_request q; OK(lane_next(l, t, &q) == 0); return (int)q.step; }
static int res(lane *l, int st, const char *b, int64_t t) { return lane_result(l, st, b, strlen(b), t); }
#define TWO "[{\"id\":\"a\",\"title\":\"A\",\"status\":\"pending\"},{\"id\":\"b\",\"title\":\"B\",\"state\":\"waiting\"}]"

static void text_and_json(void) {
  lane *l = op(fresh_path()); lane_item o;
  OK(in(l, "{\"approvals\":[{\"approval_id\":7,\"title\":\"\\ud83d\\ude80 \\u00e9 \xf0\x9f\x9a\x80 \\ud800 \\u0000|\\\"\\\\\\/\\n\",\"extra\":{\"id\":\"no\"},\"description\":null}]}", 1) == 0);
  OK(have(l, "7", &o));
  OK(!strcmp(o.title, "\xf0\x9f\x9a\x80 \xc3\xa9 \xf0\x9f\x9a\x80 \xef\xbf\xbd \xef\xbf\xbd|\"\\/\n") && !*o.description);
  static const char *bad[] = {"", "{}", "null", "[1]", "[{]", "[{\"id\":\"x\"}", "[{\"id\":\"x\"}] x", "{\"login\":\"Cafe\"}",
    "{\"data\":{}}", "[{\"id\":\"\\x\"}]", "[{\"id\":\"\\u12\"}]", "[{\"id\":01}]", "<html>", "[{\"id\":\"a\n\"}]"};
  for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) { OK(in(l, bad[i], 2) == LANE_E_JSON); OK(lane_count(l) == 1); }
  char deep[400]; memset(deep, '[', 399); deep[399] = 0;
  OK(in(l, deep, 2) == LANE_E_JSON);
  OK(in(l, "[{\"title\":\"no id\"},{\"id\":\"z\"}]", 2) == 0 && lane_count(l) == 1 && state(l, "z") == LANE_PENDING);
  OK(in(l, "[]", 3) == 0 && lane_count(l) == 0);
  lane_close(l);
}
static void outcomes(void) {
  lane *l = op(fresh_path()); lane_item o;
  OK(in(l, TWO, 0) == 0 && step(l, 0) == LANE_IDLE);
  // Fresh list: online tap costs one request, same as today.
  OK(decide(l, "a", LANE_APPROVE, 10) == 0 && step(l, 10) == LANE_POST_DECISION);
  OK(state(l, "a") == LANE_UNCONFIRMED && decide(l, "a", LANE_REJECT, 11) == LANE_E_ALREADY_SENT);
  OK(res(l, 200, "{}", 11) == 0 && state(l, "a") == LANE_CONFIRMED && step(l, 12) == LANE_IDLE);
  // Lost answer -> backoff -> read -> confirmed, never re-posted.
  OK(decide(l, "b", LANE_REJECT, 20) == 0 && step(l, 20) == LANE_POST_DECISION && res(l, 0, "", 21) == 0);
  OK(step(l, 22) == LANE_WAIT && step(l, 5000) == LANE_GET_LIST);
  OK(res(l, 200, "[{\"id\":\"b\",\"title\":\"B\",\"status\":\"denied\",\"decided_by\":\"me\"}]", 5000) == 0);
  OK(state(l, "b") == LANE_CONFIRMED && step(l, 5001) == LANE_IDLE);
  // Someone else won: 409 then read.
  OK(in(l, "[{\"id\":\"c\",\"title\":\"C\"},{\"id\":\"d\",\"title\":\"D\"},{\"id\":\"e\",\"title\":\"E\"},{\"id\":\"f\",\"title\":\"F\"}]", 6000) == 0);
  OK(decide(l, "c", LANE_APPROVE, 6001) == 0 && step(l, 6001) == LANE_POST_DECISION && res(l, 409, "{}", 6002) == 0);
  OK(step(l, 6003) == LANE_GET_LIST);
  OK(res(l, 200, "[{\"id\":\"c\",\"status\":\"rejected\",\"decided_by\":\"sam\"},{\"id\":\"d\",\"title\":\"D\"},{\"id\":\"e\",\"title\":\"E\"},{\"id\":\"f\",\"title\":\"F\"}]", 6004) == 0);
  OK(have(l, "c", &o) && o.state == LANE_SUPERSEDED && !strcmp(o.note, "sam"));
  // Content changed after review -> held back; a stale tap is refused; a new review is allowed.
  OK(have(l, "d", &o)); uint32_t old = o.rev;
  OK(decide(l, "d", LANE_APPROVE, 20000) == 0 && step(l, 20000) == LANE_GET_LIST);
  OK(res(l, 200, "[{\"id\":\"d\",\"title\":\"D now deletes prod\"},{\"id\":\"e\",\"title\":\"E\"},{\"id\":\"f\",\"title\":\"F\"}]", 20001) == 0);
  OK(state(l, "d") == LANE_CHANGED && step(l, 20002) == LANE_IDLE);
  OK(have(l, "d", &o) && lane_decide(l, o.key, old, LANE_APPROVE, 20002) == LANE_E_STALE);
  OK(decide(l, "d", LANE_REJECT, 20003) == 0 && lane_undo(l, o.key) == 0 && state(l, "d") == LANE_PENDING);
  // TTL
  OK(decide(l, "e", LANE_APPROVE, 30000) == 0 && step(l, 1040000) == LANE_GET_LIST);
  OK(res(l, 200, "[{\"id\":\"d\",\"title\":\"D now deletes prod\"},{\"id\":\"e\",\"title\":\"E\"},{\"id\":\"f\",\"title\":\"F\"}]", 1040000) == 0 && state(l, "e") == LANE_EXPIRED);
  // Auth pause and resume; refusal; portal payload is not an answer.
  OK(decide(l, "f", LANE_APPROVE, 1040001) == 0 && step(l, 1040001) == LANE_POST_DECISION && res(l, 401, "", 1040002) == 0);
  OK(step(l, 1040002) == LANE_NEED_AUTH); lane_auth_refreshed(l);
  OK(step(l, 1040003) == LANE_GET_LIST && res(l, 200, "{\"login\":1}", 1040004) == 0 && state(l, "f") == LANE_UNCONFIRMED);
  OK(step(l, 1050000) == LANE_GET_LIST && res(l, 403, "", 1050000) == 0 && state(l, "f") == LANE_REFUSED);
  OK(have(l, "f", &o) && !strcmp(o.note, "HTTP 403") && lane_dismiss(l, o.key) == 0 && state(l, "f") == -1);
  lane_close(l);
}
static void restart_lock_wipe(void) {
  const char *p = fresh_path(); lane *l = op(p), *m = NULL; lane_item o;
  OK(in(l, TWO, 5) == 0 && decide(l, "a", LANE_APPROVE, 50000) == 0);
  OK(lane_open(p, 1, &m) == LANE_E_BUSY);
  lane_close(l); l = op(p);
  OK(have(l, "a", &o) && o.state == LANE_QUEUED && o.decision == LANE_APPROVE && o.synced_ms == 5 && !strcmp(o.title, "A"));
  OK(step(l, 50001) == LANE_GET_LIST); // re-verified after restart
  OK(res(l, 200, TWO, 50002) == 0 && step(l, 50003) == LANE_POST_DECISION);
  lane_close(l); l = op(p);            // killed while the POST was in flight
  OK(state(l, "a") == LANE_UNCONFIRMED && have(l, "a", &o) && lane_undo(l, o.key) == LANE_E_ALREADY_SENT);
  OK(in(l, "[{\"id\":\"a\",\"title\":\"SECRETMARK\"}]", 6) == 0 && lane_wipe(l) == 0 && lane_count(l) == 0);
  OK(in(l, TWO, 7) == 0 && lane_count(l) == 2 && lane_wipe(l) == 0);
  lane_close(l);
  static const char *suf[] = {"", "-wal", "-shm", "-journal", ".new"};
  for (int i = 0; i < 5; i++) {
    char f[700]; snprintf(f, sizeof f, "%s%s", p, suf[i]);
    FILE *h = fopen(f, "rb"); if (!h) continue;
    static char b[1 << 20]; size_t n = fread(b, 1, sizeof b, h); fclose(h);
    OK(!memmem(b, n, "SECRETMARK", 10));
  }
  l = op(p); OK(lane_count(l) == 0); lane_close(l);
}
// Acknowledged decisions survive SIGKILL at arbitrary moments.
static void kill_sweep(int rounds) {
  int survived = 0;
  for (int r = 0; r < rounds; r++) {
    const char *p = fresh_path(); lane *l = op(p);
    char j[8192] = "["; size_t n = 1;
    for (int i = 0; i < 100; i++) n += (size_t)snprintf(j + n, sizeof j - n, "%s{\"id\":\"k%d\",\"title\":\"T%d\"}", i ? "," : "", i, i);
    strcpy(j + n, "]"); OK(in(l, j, 1) == 0); lane_close(l);
    int fd[2]; OK(pipe(fd) == 0);
    pid_t pid = fork();
    if (!pid) {
      lane *c = NULL; if (lane_open(p, 0, &c)) _exit(2);
      for (int i = 0; i < 100; i++) { char id[16]; snprintf(id, sizeof id, "k%d", i); if (decide(c, id, 1 + i % 2, 100000)) _exit(3); unsigned char b = (unsigned char)i; if (write(fd[1], &b, 1) != 1) _exit(4); }
      pause(); _exit(0);
    }
    close(fd[1]);
    int acked = 0; unsigned char b; int stop = (r * 37) % 100;
    while (acked <= stop && read(fd[0], &b, 1) == 1) acked++;
    usleep((useconds_t)(r * 13 % 300));
    kill(pid, 9); while (read(fd[0], &b, 1) == 1) acked++;
    close(fd[0]); waitpid(pid, NULL, 0);
    l = op(p); lane_item o; OK(!lane_damaged(l));
    for (int i = 0; i < acked; i++) { char id[16]; snprintf(id, sizeof id, "k%d", i); OK(have(l, id, &o) && o.state == LANE_QUEUED && o.decision == 1 + i % 2); survived++; }
    lane_close(l);
  }
  printf("  %d acknowledged decisions, 0 lost across %d SIGKILLs\n", survived, rounds);
}
static void put_file(const char *p, const char *b, size_t n) { FILE *f = fopen(p, "wb"); OK(f && fwrite(b, 1, n, f) == n); fclose(f); }
static void journal_damage(void) {
  const char *p = fresh_path(); lane *l = op(p);
  OK(in(l, TWO, 1) == 0); struct stat s1, s2; OK(stat(p, &s1) == 0);
  OK(decide(l, "a", LANE_APPROVE, 9) == 0); OK(stat(p, &s2) == 0); lane_close(l);
  static char b[1 << 16]; FILE *f = fopen(p, "rb"); size_t n = fread(b, 1, sizeof b, f); fclose(f);
  OK((off_t)n == s2.st_size);
  char q[700]; snprintf(q, sizeof q, "%s.cut", p);
  for (size_t cut = 0; cut <= n; cut++) { // power loss may leave any prefix
    put_file(q, b, cut); l = op(q);
    OK(!lane_damaged(l) && lane_count(l) == (cut >= (size_t)s1.st_size ? 2u : 0u));
    if (cut >= (size_t)s1.st_size) OK(state(l, "a") == (cut == n ? LANE_QUEUED : LANE_PENDING));
    lane_close(l);
  }
  for (size_t i = 0; i < n * 8; i++) { // every single-bit flip is detected, never misread
    b[i / 8] ^= (char)(1 << i % 8); put_file(q, b, n); b[i / 8] ^= (char)(1 << i % 8);
    l = op(q); lane_item o;
    if (i / 8 < (size_t)s1.st_size) OK(lane_damaged(l) && have(l, "a", &o) && o.state == LANE_QUEUED);
    else OK(state(l, "a") == LANE_PENDING);
    lane_close(l);
  }
  printf("  %zu truncations and %zu bit flips handled\n", n + 1, n * 8);
}
static void compaction(void) {
  const char *p = fresh_path(); lane *l = op(p); struct stat s;
  OK(in(l, TWO, 1) == 0); lane_item o;
  for (int i = 0; i < 20000; i++) { char j[128]; snprintf(j, sizeof j, "[{\"id\":\"a\",\"title\":\"A%d\"},{\"id\":\"b\",\"title\":\"B\"}]", i); OK(in(l, j, i + 2) == 0); }
  OK(decide(l, "b", LANE_REJECT, 30000) == 0); lane_close(l);
  OK(stat(p, &s) == 0 && s.st_size < 600000); l = op(p);
  OK(have(l, "a", &o) && !strcmp(o.title, "A19999") && state(l, "b") == LANE_QUEUED); lane_close(l);
}
static void fuzz(int rounds) {
  const char *seed = "{\"items\":[{\"id\":\"a\",\"title\":\"\\ud83d\\ude80\",\"status\":\"pending\",\"n\":[1,2.5e3,{\"x\":null}]},{\"id\":2,\"state\":\"denied\"}]}";
  size_t n = strlen(seed); unsigned r = 12345; lane *l = op(fresh_path()); int accepted = 0;
  for (int i = 0; i < rounds; i++) {
    r = r * 1103515245u + 12345u; size_t len = r % 5 ? n : (r >> 8) % (n + 1);
    char *x = malloc(len ? len : 1); memcpy(x, seed, len); // exact-size heap copy: ASan sees any overread
    for (unsigned k = 0; k < 1 + (r >> 4) % 4 && len; k++) { r = r * 1103515245u + 12345u; x[(r >> 8) % len] = (char)((r >> 20) % 3 ? "{}[]\",:\\u0a"[(r >> 12) % 11] : (char)(r >> 16)); }
    int rc = lane_ingest(l, "o", "r", x, len, i); OK(rc == 0 || rc == LANE_E_JSON); accepted += !rc; free(x);
  }
  printf("  fuzz: %d payloads, %d accepted\n", rounds, accepted); lane_close(l);
}
int main(int c, char **v) {
  snprintf(dir, sizeof dir, "%s", c > 1 ? v[1] : "."); int journal = !strcmp(lane_store_name(), "journal");
  text_and_json(); outcomes(); restart_lock_wipe(); kill_sweep(c > 2 ? atoi(v[2]) : 25);
  if (journal) { journal_damage(); compaction(); }
  fuzz(journal ? 20000 : 2000);
  printf("%s: %d checks passed\n", lane_store_name(), checks); return 0;
}
