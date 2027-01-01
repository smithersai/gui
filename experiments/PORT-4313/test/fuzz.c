/* Native ASan/UBSan fuzz: hostile bytes, random chunking, resizes, keyframe round trips.
 * Checks memory safety, cursor bounds, chunking independence and corrupt-keyframe rejection.
 * Usage: build/fuzz [seconds-worth of rounds] */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../engine/reel.c"

static u32 seed = 1;
static u32 rnd(u32 n) { seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5; return seed % n; }
#define NEED(c) do { if (!(c)) { fprintf(stderr, "FAILED line %d: %s\n", __LINE__, #c); exit(1); } } while (0)

static u8 msg[8192], keep[2][sizeof snap];
static int build(void) {
  static const char *seq[] = {"\x1b[", "\x1b]0;t\x07", "\x1b[?1049h", "\x1b[?1049l", "\x1b[?6h", "\x1b[4h", "\x1b[4l", "\x1b[?7l", "\x1b[?7h", "\x1bM", "\x1b" "D", "\x1b" "7", "\x1b" "8",
    "\x1b[2J", "\x1b[K", "\x1b[L", "\x1b[M", "\x1b[P", "\x1b[@", "\r\n", "\n", "\r", "\t", "\b", "\xe4\xb8\xad", "\xf0\x9f\x98\x80", "e\xcc\x81", "\x1b(0", "\x1b(B", "\x1bP", "\x1b\\", "\x1b[?2026h", "\x1b[?2026l", "\x1b#8", "\x1b" "c"};
  int n = 0;
  while (n < 4000) switch (rnd(9)) {
    case 0: msg[n++] = rnd(255); break; /* never 0xFF: that byte is the host's */
    case 1: case 2: { const char *s = seq[rnd(sizeof seq / sizeof *seq)]; int l = (int)strlen(s); memcpy(msg + n, s, l); n += l; break; }
    case 3: n += sprintf((char *)msg + n, "\x1b[%u;%u%c", rnd(60), rnd(200), "ABCDEFGHIJKLMPSTXZabdefghlmrsu@"[rnd(31)]); break;
    case 4: n += sprintf((char *)msg + n, "\x1b[%u%c", rnd(4) ? rnd(9) : 4000000000u, "ABCDEFGHIJKLMPSTXZabdefghlmrsu@"[rnd(31)]); break;
    case 5: { u32 c = 1 + rnd(rnd(8) ? 40 : 600), r = 1 + rnd(rnd(8) ? 12 : 300); msg[n++] = 0xFF; msg[n++] = 1; msg[n++] = c >> 7; msg[n++] = c & 127; msg[n++] = r >> 7; msg[n++] = r & 127; break; }
    case 6: if (!rnd(20)) { msg[n++] = 0xFF; msg[n++] = 2; } break;
    default: for (int k = rnd(30); k--;) msg[n++] = 32 + rnd(95);
  }
  return n;
}
static void run(int n, int chunked) {
  for (int at = 0; at < n;) {
    int k = chunked ? 1 + rnd(40) : n - at;
    if (k > n - at) k = n - at;
    memcpy(in, msg + at, k);
    for (int i = 0; (i = feed(i, k)) < k;) drain();
    settle(k, !rnd(4));
    for (u32 e = 0; e < nent; e++) NEED(ent[e].off + ent[e].len <= ntxt && ent[e].pos <= (u32)k && ent[e].row < MAXR);
    drain();
    NEED(T.cx >= 0 && T.cx < T.cols && T.cy >= 0 && T.cy < T.rows && T.top <= T.bot && T.bot < T.rows);
    at += k;
  }
}
int main(int argc, char **argv) {
  int rounds = argc > 1 ? atoi(argv[1]) : 2000;
  for (int r = 1; r <= rounds; r++) {
    seed = r * 2654435761u | 1;
    int n = build(), cut = rnd(n);
    set_index(1); init(20, 8); run(n, 1);
    int a = snapshot(); memcpy(keep[0], snap, a);
    set_index(0); init(20, 8); run(n, 0);
    int b = snapshot();
    NEED(a == b && !memcmp(keep[0], snap, a)); /* chunking and indexing never change the screen */
    init(20, 8); run(cut, 0);
    int k = snapshot(); memcpy(keep[1], snap, k);
    init(3, 3); memcpy(snap, keep[1], k); NEED(restore(k));
    memmove(msg, msg + cut, n - cut); run(n - cut, 0);
    b = snapshot();
    NEED(a == b && !memcmp(keep[0], snap, a)); /* keyframe + suffix == whole */
    memcpy(snap, keep[1], k); NEED(!restore(k - 1)); NEED(!restore(k + 1)); NEED(!restore(3));
    ((Head *)snap)->cols = 100000; NEED(!restore(k));
  }
  printf("fuzz ok: %d rounds, about %d bytes each\n", rounds, 4000);
}
