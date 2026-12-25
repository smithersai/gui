/* Reel: a terminal screen that can be put back to any byte it has ever received.
 *
 * Freestanding C. The state is a deterministic function of the byte stream, whatever
 * the chunking, so (keyframe + following bytes) rebuilds any past screen exactly.
 * While it parses, it also emits each row's text just before that text is destroyed
 * (overwritten, erased, scrolled away) or when a write ends. That is what makes text
 * searchable after a full-screen program has painted over it.
 *
 * In-band records (0xFF never occurs in UTF-8, and the host strips it from raw input):
 *   FF 01 cc cc rr rr   resize, 7 bits per byte, high first
 *   FF 02               new attachment: reset everything, including a half-read escape
 */
typedef unsigned char u8;
typedef unsigned short u16;
typedef unsigned int u32;
#include "width.h"

#ifdef __wasm__
#define EXPORT(n) __attribute__((export_name(#n))) n
#else
#define EXPORT(n) n
#endif

enum { MAXC = 500, MAXR = 200, NPAR = 32, INCAP = 1 << 18, TXTCAP = 1 << 22, ENTCAP = 1 << 16 };
enum { BOLD = 1, DIM = 2, ITALIC = 4, UNDER = 8, BLINK = 16, INVERSE = 32, HIDDEN = 64, STRIKE = 128, WIDE = 256, SPACER = 512 };
enum { GROUND, ESC, ESCI, CSI, CSIX, OSC, STR, STRESC };
enum { M_WRAP = 1, M_ORIGIN = 2, M_INSERT = 4, M_CURSOR = 8, M_APPCUR = 16, M_PASTE = 32, M_ALT = 64, M_SYNC = 128, M_LNM = 256 };
enum { R_DIRTY = 1, R_SPENT = 2 }; /* text not yet indexed / already indexed during this pass */

typedef struct { u32 cp, comb, fg, bg, fl; } Cell; /* colour: 0 default, 1<<24|index, 2<<24|rgb */
typedef struct { int cx, cy, wrapn, origin; Cell pen; u8 cs[2], gl, pad; } Saved;

typedef struct {
  int cols, rows, cx, cy, wrapn, top, bot;
  u32 modes;
  Cell pen;
  u8 cs[2], gl;
  Saved saved[2];
  u8 tabs[MAXC];
  u16 map[2][MAXR]; /* visual row -> physical row, so scrolling moves no cells */
  int st, np, prefix, inter;
  u32 par[NPAR];
  u8 sub[NPAR]; /* parameter followed a ':' */
  u32 ucp; int uneed; u32 umin;
  u32 last; /* for REP */
  int ctl, ctln; u8 ctlb[4]; /* in-band record */
} Head;

static Head T;
static Cell G[2][MAXR][MAXC];
static u8 rflag[2][MAXR];
static u32 rhash[2][MAXR], rver[2][MAXR], ver;
static int indexing, pos;

static u8 in[INCAP];
static u8 txt[TXTCAP];
static struct { u32 pos, off, len, row; } ent[ENTCAP];
static u32 ntxt, nent;
static u8 snap[sizeof(Head) + 2 * MAXR * (4 + MAXC * sizeof(Cell))];

#define B ((T.modes & M_ALT) ? 1 : 0)

static void cpy(void *d, const void *s, u32 n) { __builtin_memcpy(d, s, n); }
#ifdef __wasm__
void *memcpy(void *d, const void *s, unsigned long n) { u8 *a = d; const u8 *b = s; while (n--) *a++ = *b++; return d; }
void *memset(void *d, int c, unsigned long n) { u8 *a = d; while (n--) *a++ = (u8)c; return d; }
#endif

static int in_table(const u32 (*t)[2], int n, u32 cp) {
  int lo = 0, hi = n - 1;
  while (lo <= hi) {
    int m = (lo + hi) / 2;
    if (cp < t[m][0]) hi = m - 1; else if (cp > t[m][1]) lo = m + 1; else return 1;
  }
  return 0;
}
static int width(u32 cp) {
  if (cp < 0x300) return 1;
  if (in_table(ZERO_WIDTH, sizeof ZERO_WIDTH / sizeof *ZERO_WIDTH, cp)) return 0;
  return in_table(TWO_WIDE, sizeof TWO_WIDE / sizeof *TWO_WIDE, cp) ? 2 : 1;
}

/* ---- index ---- */
static u32 enc(u8 *o, u32 c) {
  if (c < 0x80) { o[0] = (u8)c; return 1; }
  if (c < 0x800) { o[0] = 0xC0 | c >> 6; o[1] = 0x80 | (c & 63); return 2; }
  if (c < 0x10000) { o[0] = 0xE0 | c >> 12; o[1] = 0x80 | (c >> 6 & 63); o[2] = 0x80 | (c & 63); return 3; }
  o[0] = 0xF0 | c >> 18; o[1] = 0x80 | (c >> 12 & 63); o[2] = 0x80 | (c >> 6 & 63); o[3] = 0x80 | (c & 63);
  return 4;
}
/* Index visual row y as it stands. The screen "just before byte pos" shows this text. */
static void commit(int b, int y) {
  int p = T.map[b][y];
  if (!indexing || !(rflag[b][p] & R_DIRTY)) return;
  rflag[b][p] = R_SPENT;
  Cell *c = G[b][p];
  int n = T.cols;
  while (n && (!c[n - 1].cp || c[n - 1].cp == ' ')) n--;
  if (!n) return;
  u32 h = 2166136261u;
  for (int i = 0; i < n; i++) if (!(c[i].fl & SPACER)) h = ((h ^ c[i].cp) * 16777619u ^ c[i].comb) * 16777619u;
  if (h == rhash[b][p]) return;
  rhash[b][p] = h;
  u32 s = ntxt;
  for (int i = 0; i < n; i++) {
    if (c[i].fl & SPACER) continue;
    ntxt += enc(txt + ntxt, c[i].cp ? c[i].cp : ' ');
    if (c[i].comb) ntxt += enc(txt + ntxt, c[i].comb);
  }
  ent[nent].pos = pos; ent[nent].off = s; ent[nent].len = ntxt - s; ent[nent].row = y;
  nent++;
  txt[ntxt++] = '\n';
}
static void commit_all(void) { for (int y = 0; y < T.rows; y++) commit(B, y); }

/* ---- cells ---- */
static Cell *row(int y) { return G[B][T.map[B][y]]; }
static void touch(int y) { int p = T.map[B][y]; rflag[B][p] |= R_DIRTY; rver[B][p] = ++ver; }
static Cell blank(void) { Cell c = {0, 0, 0, T.pen.bg, 0}; return c; }
/* Leaving a row, or returning to its start, begins a new pass over it. */
static void rearm(void) { rflag[B][T.map[B][T.cy]] &= ~R_SPENT; }

/* A wide glyph never survives losing one of its halves; both become z. */
static void split(Cell *r, int x, Cell z) {
  if (x > 0 && x < T.cols && (r[x].fl & SPACER)) r[x - 1] = r[x] = z;
}
static void erase(int y, int a, int b) {
  if (a < 0) a = 0;
  if (b > T.cols) b = T.cols;
  if (a >= b) return;
  Cell *r = row(y), z = blank();
  for (int i = a; i < b; i++) if (r[i].cp && r[i].cp != ' ') { commit(B, y); break; }
  split(r, a, z); split(r, b, z);
  for (int i = a; i < b; i++) r[i] = z;
  touch(y);
}
/* Rotate rows [t..b] by n: n>0 moves text up. */
static void scroll(int t, int b, int n) {
  int h = b - t + 1, k = n < 0 ? -n : n, buf = B;
  if (k > h) k = h;
  if (k <= 0) return;
  u16 *m = T.map[buf], tmp[MAXR];
  for (int i = 0; i < k; i++) commit(buf, n > 0 ? t + i : b - i);
  for (int i = 0; i < h; i++) tmp[i] = m[t + i];
  for (int i = 0; i < h; i++) m[t + (n > 0 ? i + h - k : i + k) % h] = tmp[i];
  Cell z = blank();
  for (int i = 0; i < k; i++) {
    int p = m[n > 0 ? b - i : t + i];
    for (int x = 0; x < T.cols; x++) G[buf][p][x] = z;
    rflag[buf][p] = 0; rhash[buf][p] = 0; rver[buf][p] = ++ver;
  }
}
static void linefeed(void) {
  rearm(); T.wrapn = 0;
  if (T.cy == T.bot) scroll(T.top, T.bot, 1);
  else if (T.cy < T.rows - 1) T.cy++;
  rearm();
}
static void reverse_lf(void) {
  rearm(); T.wrapn = 0;
  if (T.cy == T.top) scroll(T.top, T.bot, -1);
  else if (T.cy > 0) T.cy--;
  rearm();
}
static void go(int x, int y) {
  rearm();
  T.cx = x < 0 ? 0 : x >= T.cols ? T.cols - 1 : x;
  T.cy = y < 0 ? 0 : y >= T.rows ? T.rows - 1 : y;
  T.wrapn = 0;
  rearm();
}
/* Vertical moves stop at the scroll margins when they start inside them. */
static void updown(int d) {
  int y = T.cy + d;
  if (d < 0 && T.cy >= T.top && y < T.top) y = T.top;
  if (d > 0 && T.cy <= T.bot && y > T.bot) y = T.bot;
  go(T.cx, y);
}
static void address(int x, int y) {
  if (T.modes & M_ORIGIN) { y += T.top; if (y > T.bot) y = T.bot; }
  go(x, y);
}
static void shift(int n) { /* n>0 insert, n<0 delete, at the cursor */
  Cell *r = row(T.cy), z = blank();
  int x = T.cx, c = T.cols, k = n < 0 ? -n : n;
  if (k > c - x) k = c - x;
  commit(B, T.cy);
  split(r, x, z);
  if (n > 0) {
    split(r, c - k, z);
    for (int i = c - 1; i >= x + k; i--) r[i] = r[i - k];
    for (int i = x; i < x + k; i++) r[i] = z;
  } else {
    split(r, x + k, z);
    for (int i = x; i < c - k; i++) r[i] = r[i + k];
    for (int i = c - k; i < c; i++) r[i] = z;
  }
  T.wrapn = 0;
  touch(T.cy);
}

static const u16 LINES[31] = { /* DEC special graphics, 0x60..0x7e */
  0x25C6, 0x2592, 0x2409, 0x240C, 0x240D, 0x240A, 0xB0, 0xB1, 0x2424, 0x240B, 0x2518, 0x2510, 0x250C, 0x2514, 0x253C, 0x23BA,
  0x23BB, 0x2500, 0x23BC, 0x23BD, 0x251C, 0x2524, 0x2534, 0x252C, 0x2502, 0x2264, 0x2265, 0x3C0, 0x2260, 0xA3, 0xB7 };

static void put(u32 cp) {
  int w = width(cp);
  if (!w) {
    int x = T.wrapn ? T.cx : T.cx - 1;
    if (x < 0) return;
    Cell *r = row(T.cy);
    if (r[x].fl & SPACER) x--;
    if (r[x].cp && !r[x].comb) { r[x].comb = cp; touch(T.cy); }
    return;
  }
  if (w > T.cols) return;
  if ((T.wrapn || T.cx + w > T.cols) && (T.modes & M_WRAP)) {
    if (!T.wrapn) { erase(T.cy, T.cx, T.cols); row(T.cy)[T.cx] = T.pen; } /* one column left, too narrow */
    linefeed(); T.cx = 0;
  }
  if (T.cx + w > T.cols || (w == 2 && T.wrapn)) return; /* no wrap and no room */
  T.wrapn = 0;
  if (T.modes & M_INSERT) shift(w);
  Cell *r = row(T.cy);
  int x = T.cx, p = T.map[B][T.cy];
  if ((rflag[B][p] & (R_DIRTY | R_SPENT)) == R_DIRTY && r[x].cp && r[x].cp != ' ' && r[x].cp != cp) commit(B, T.cy);
  split(r, x, T.pen); split(r, x + w, T.pen);
  r[x] = T.pen; r[x].cp = cp;
  if (w == 2) { r[x].fl |= WIDE; r[x + 1] = T.pen; r[x + 1].fl |= SPACER; }
  touch(T.cy);
  T.cx += w;
  if (T.cx >= T.cols) { T.cx = T.cols - 1; T.wrapn = 1; }
  T.last = cp;
}

static void clear_buf(int b) {
  for (int y = 0; y < MAXR; y++) {
    __builtin_memset(G[b][y], 0, sizeof G[b][y]);
    T.map[b][y] = (u16)y; rflag[b][y] = 0; rhash[b][y] = 0; rver[b][y] = ++ver;
  }
}
static void reset(void) {
  int c = T.cols, r = T.rows, ctl = T.ctl;
  commit_all();
  __builtin_memset(&T, 0, sizeof T);
  T.cols = c; T.rows = r; T.bot = r - 1; T.modes = M_WRAP | M_CURSOR; T.ctl = ctl;
  for (int i = 0; i < MAXC; i += 8) T.tabs[i] = 1;
  clear_buf(0); clear_buf(1);
}
/* No reflow: rows are kept from the bottom up so the cursor's line stays, and programs repaint. */
static void resize(int c, int r) {
  if (c < 1) c = 1; if (c > MAXC) c = MAXC;
  if (r < 1) r = 1; if (r > MAXR) r = MAXR;
  if (c == T.cols && r == T.rows) return;
  commit_all();
  int cut = T.cy - (r - 1);
  if (cut > 0) {
    int t = T.top, b = T.bot;
    scroll(0, T.rows - 1, cut);
    T.top = t; T.bot = b; T.cy -= cut;
  }
  for (int b = 0; b < 2; b++) {
    for (int y = 0; y < MAXR; y++) {
      Cell *g = G[b][T.map[b][y]];
      if (c < T.cols) { Cell z = {0}; split(g, c, z); }
      for (int x = c < T.cols ? c : T.cols; x < MAXC; x++) { Cell z = {0}; g[x] = z; }
      if (y >= (r < T.rows ? r : T.rows)) { __builtin_memset(g, 0, sizeof G[b][0]); rflag[b][T.map[b][y]] = 0; rhash[b][T.map[b][y]] = 0; }
      rver[b][y] = ++ver;
    }
    if (T.saved[b].cx >= c) T.saved[b].cx = c - 1;
    if (T.saved[b].cy >= r) T.saved[b].cy = r - 1;
  }
  T.cols = c; T.rows = r; T.top = 0; T.bot = r - 1; T.wrapn = 0;
  if (T.cx >= c) T.cx = c - 1;
}

static void save(void) {
  Saved s = {T.cx, T.cy, T.wrapn, (T.modes & M_ORIGIN) != 0, T.pen, {T.cs[0], T.cs[1]}, T.gl, 0};
  T.saved[B] = s;
}
static void restore_cursor(void) {
  Saved s = T.saved[B];
  T.modes = s.origin ? T.modes | M_ORIGIN : T.modes & ~M_ORIGIN;
  go(s.cx, s.cy);
  T.wrapn = s.wrapn; T.pen = s.pen; T.cs[0] = s.cs[0]; T.cs[1] = s.cs[1]; T.gl = s.gl;
}
static void alt(int on) {
  if (on == B) return;
  commit_all();
  if (on) {
    T.modes |= M_ALT;
    clear_buf(1);
    Cell z = blank();
    for (int y = 0; y < T.rows; y++) for (int x = 0; x < T.cols; x++) G[1][y][x] = z;
  } else {
    T.modes &= ~M_ALT;
    for (int y = 0; y < MAXR; y++) rver[0][y] = ++ver;
  }
  T.wrapn = 0;
}

static u32 par(int i, u32 d) { return i < T.np && T.par[i] ? T.par[i] : d; }

static void mode(int on) {
  for (int i = 0; i < T.np; i++) {
    u32 bit = 0, p = T.par[i];
    if (T.prefix == '?') switch (p) {
      case 1: bit = M_APPCUR; break;
      case 6: T.modes = on ? T.modes | M_ORIGIN : T.modes & ~M_ORIGIN; address(0, 0); break;
      case 7: bit = M_WRAP; break;
      case 25: bit = M_CURSOR; break;
      case 2004: bit = M_PASTE; break;
      case 2026: bit = M_SYNC; break;
      case 47: case 1047: alt(on); break;
      case 1048: if (on) save(); else restore_cursor(); break;
      case 1049: if (on) { if (!B) save(); alt(1); } else { alt(0); restore_cursor(); } break;
    }
    else if (!T.prefix) { if (p == 4) bit = M_INSERT; if (p == 20) bit = M_LNM; }
    T.modes = on ? T.modes | bit : T.modes & ~bit;
  }
}

static u32 colour(int *i) { /* par[*i] is 38 or 48; returns ~0 if malformed */
  int n = T.np, k = *i + 1, colon = k < n && T.sub[k];
  u32 v = ~0u;
  if (k < n && T.par[k] == 5) { if (k + 1 < n) v = 1u << 24 | (T.par[k + 1] & 255); k += 2; }
  else if (k < n && T.par[k] == 2) {
    int c = k + 1, end = c;
    while (colon && end < n && T.sub[end]) end++;
    if (colon && end - c >= 4) c++; /* 38:2:<space>:r:g:b */
    if (c + 2 < n) v = 2u << 24 | (T.par[c] & 255) << 16 | (T.par[c + 1] & 255) << 8 | (T.par[c + 2] & 255);
    k = c + 3;
  } else k++;
  while (colon && k < n && T.sub[k]) k++;
  *i = k - 1;
  return v;
}
static void sgr(void) {
  Cell *p = &T.pen;
  if (!T.np) { Cell z = {0}; *p = z; }
  for (int i = 0; i < T.np; i++) {
    u32 v = T.par[i], c;
    if (T.sub[i]) continue;
    switch (v) {
      case 0: { Cell z = {0}; *p = z; break; }
      case 1: p->fl |= BOLD; break;
      case 2: p->fl |= DIM; break;
      case 3: p->fl |= ITALIC; break;
      case 4: if (i + 1 < T.np && T.sub[i + 1] && !T.par[i + 1]) p->fl &= ~UNDER; else p->fl |= UNDER; break;
      case 5: case 6: p->fl |= BLINK; break;
      case 7: p->fl |= INVERSE; break;
      case 8: p->fl |= HIDDEN; break;
      case 9: p->fl |= STRIKE; break;
      case 21: p->fl |= UNDER; break;
      case 22: p->fl &= ~(BOLD | DIM); break;
      case 23: p->fl &= ~ITALIC; break;
      case 24: p->fl &= ~UNDER; break;
      case 25: p->fl &= ~BLINK; break;
      case 27: p->fl &= ~INVERSE; break;
      case 28: p->fl &= ~HIDDEN; break;
      case 29: p->fl &= ~STRIKE; break;
      case 38: if ((c = colour(&i)) != ~0u) p->fg = c; break;
      case 48: if ((c = colour(&i)) != ~0u) p->bg = c; break;
      case 58: colour(&i); break;
      case 39: p->fg = 0; break;
      case 49: p->bg = 0; break;
      default:
        if (v >= 30 && v < 38) p->fg = 1u << 24 | (v - 30);
        else if (v >= 40 && v < 48) p->bg = 1u << 24 | (v - 40);
        else if (v >= 90 && v < 98) p->fg = 1u << 24 | (v - 82);
        else if (v >= 100 && v < 108) p->bg = 1u << 24 | (v - 92);
    }
  }
}

static void tab(int n) {
  int x = T.cx;
  if (T.wrapn) return;
  while (n > 0 && x < T.cols - 1) if (T.tabs[++x]) n--;
  while (n < 0 && x > 0) if (T.tabs[--x]) n++;
  T.cx = x;
}

static void csi(u8 f) {
  int n = (int)par(0, 1), x = T.cx, y = T.cy;
  if (n > 9999) n = 9999;
  if (T.inter) return;
  if (T.prefix && !(T.prefix == '?' && (f == 'h' || f == 'l' || f == 'J' || f == 'K'))) return;
  switch (f) {
    case '@': shift(n); break;
    case 'A': updown(-n); break;
    case 'B': updown(n); break;
    case 'e': go(x, y + n); break;
    case 'C': case 'a': go(x + n, y); break;
    case 'D': go(x - n, y); break;
    case 'E': updown(n); T.cx = 0; break;
    case 'F': updown(-n); T.cx = 0; break;
    case 'G': case '`': go(n - 1, y); break;
    case 'H': case 'f': { int c = (int)par(1, 1); address((c > 9999 ? 9999 : c) - 1, n - 1); break; }
    case 'd': address(x, n - 1); break;
    case 'I': tab(n); break;
    case 'Z': tab(-n); break;
    case 'J': {
      u32 k = par(0, 0); /* a full row waiting to wrap keeps its last character, as in tmux and xterm.js */
      if (k == 0) { erase(y, x + T.wrapn, T.cols); for (int i = y + 1; i < T.rows; i++) erase(i, 0, T.cols); }
      if (k == 1) { for (int i = 0; i < y; i++) erase(i, 0, T.cols); erase(y, 0, x + 1); }
      if (k == 2) for (int i = 0; i < T.rows; i++) erase(i, 0, T.cols);
      break;
    }
    case 'K': {
      u32 k = par(0, 0);
      if (k < 3) erase(y, k ? 0 : x + T.wrapn, k == 1 ? x + 1 : T.cols);
      break;
    }
    case 'L': case 'M':
      T.wrapn = 0;
      if (y >= T.top && y <= T.bot) { scroll(y, T.bot, f == 'L' ? -n : n); T.cx = 0; }
      break;
    case 'P': shift(-n); break;
    case 'X': T.wrapn = 0; erase(y, x, x + n); break;
    case 'S': scroll(T.top, T.bot, n); break;
    case 'T': if (T.np <= 1) scroll(T.top, T.bot, -n); break;
    case 'b': if (T.last) { if (n > T.cols * T.rows) n = T.cols * T.rows; while (n--) put(T.last); } break;
    case 'g': { u32 k = par(0, 0); if (!k) T.tabs[x] = 0; if (k == 3) __builtin_memset(T.tabs, 0, MAXC); break; }
    case 'h': mode(1); break;
    case 'l': mode(0); break;
    case 'm': sgr(); break;
    case 'r': {
      int t = n - 1, b = (int)par(1, T.rows);
      if (b > T.rows) b = T.rows;
      if (t < b - 1) { T.top = t; T.bot = b - 1; address(0, 0); }
      break;
    }
    case 's': save(); break;
    case 'u': restore_cursor(); break;
  }
}

static void control(u8 c) {
  switch (c) {
    case 8: go(T.cx - 1, T.cy); break;
    case 9: tab(1); break;
    case 10: case 11: case 12: linefeed(); if (T.modes & M_LNM) T.cx = 0; break;
    case 13: rearm(); T.cx = 0; T.wrapn = 0; break;
    case 14: T.gl = 1; break;
    case 15: T.gl = 0; break;
  }
}

static void escape(u8 c) {
  T.st = GROUND; if (c != '[') T.last = 0;
  if (T.inter) {
    if (T.inter == '(' || T.inter == ')') T.cs[T.inter == ')'] = c == '0';
    if (T.inter == '#' && c == '8') {
      commit_all();
      for (int y = 0; y < T.rows; y++) { Cell *r = row(y); for (int x = 0; x < T.cols; x++) { Cell e = {'E', 0, 0, 0, 0}; r[x] = e; } touch(y); }
      T.top = 0; T.bot = T.rows - 1; go(0, 0);
    }
    return;
  }
  switch (c) {
    case '[': T.st = CSI; T.np = 0; T.prefix = 0; T.par[0] = 0; T.sub[0] = 0; break;
    case ']': T.st = OSC; break;
    case 'P': case 'X': case '^': case '_': T.st = STR; break;
    case '7': save(); break;
    case '8': restore_cursor(); break;
    case 'D': linefeed(); break;
    case 'E': linefeed(); T.cx = 0; break;
    case 'M': reverse_lf(); break;
    case 'H': T.tabs[T.cx] = 1; break;
    case 'c': reset(); break;
  }
}

static void glyph(u32 cp) {
  if (T.cs[T.gl] && cp >= 0x60 && cp <= 0x7e) cp = LINES[cp - 0x60];
  put(cp);
}

static void step(u8 c) {
  if (T.ctl) { /* inside an in-band record */
    if (T.ctl == 1) {
      if (c == 2) { reset(); T.ctl = 0; }
      else T.ctl = c == 1 ? 2 : 0;
      T.ctln = 0;
      return;
    }
    T.ctlb[T.ctln++] = c & 127;
    if (T.ctln == 4) { T.ctl = 0; resize(T.ctlb[0] << 7 | T.ctlb[1], T.ctlb[2] << 7 | T.ctlb[3]); }
    return;
  }
  if (c == 0xFF) { T.ctl = 1; return; }
  if (T.st == GROUND && (c >= 0x80 || T.uneed)) {
    if (T.uneed) {
      if ((c & 0xC0) == 0x80) {
        T.ucp = T.ucp << 6 | (c & 63);
        if (--T.uneed) return;
        u32 u = T.ucp;
        put(u < T.umin || u > 0x10FFFF || (u >= 0xD800 && u < 0xE000) ? 0xFFFD : u >= 0x80 && u < 0xA0 ? 0xFFFD : u);
        return;
      }
      T.uneed = 0;
      put(0xFFFD); /* then handle c normally */
    }
    if (c >= 0x80) {
      if (c >= 0xC2 && c < 0xE0) { T.ucp = c & 31; T.uneed = 1; T.umin = 0x80; }
      else if (c >= 0xE0 && c < 0xF0) { T.ucp = c & 15; T.uneed = 2; T.umin = 0x800; }
      else if (c >= 0xF0 && c < 0xF5) { T.ucp = c & 7; T.uneed = 3; T.umin = 0x10000; }
      else put(0xFFFD);
      return;
    }
  }
  if (c == 0x18 || c == 0x1A) { T.st = GROUND; return; }
  if (c == 0x1B) {
    if (T.st == OSC || T.st == STR) { T.st = STRESC; return; }
    T.st = ESC; T.inter = 0;
    return;
  }
  switch (T.st) {
    case GROUND:
      if (c < 32) { control(c); T.last = 0; } else if (c != 127) glyph(c);
      return;
    case ESC: case ESCI:
      if (c < 32) control(c);
      else if (c < 0x30) { T.inter = c; T.st = ESCI; }
      else if (c < 127) escape(c);
      return;
    case CSI:
      if (c < 32) control(c);
      else if (c >= '0' && c <= '9') { if (!T.np) T.np = 1; u32 *p = &T.par[T.np - 1]; if (*p < 100000) *p = *p * 10 + (c - '0'); }
      else if (c == ';' || c == ':') {
        if (!T.np) T.np = 1;
        if (T.np == NPAR) { T.st = CSIX; return; }
        T.par[T.np] = 0; T.sub[T.np++] = c == ':';
      }
      else if (c >= 0x3C && c <= 0x3F) { if (T.np || T.inter) T.st = CSIX; else T.prefix = c; }
      else if (c < 0x30) T.inter = c;
      else if (c < 127) { T.st = GROUND; csi(c); T.last = 0; } /* REP only follows a printed character */
      return;
    case CSIX: if (c < 32) control(c); else if (c >= 0x40 && c < 127) T.st = GROUND; return;
    case OSC: if (c == 7) T.st = GROUND; return;
    case STR: return;
    case STRESC:
      if (c == '\\') T.st = GROUND; else { T.st = ESC; T.inter = 0; step(c); }
      return;
  }
}

/* ---- host interface ---- */
void EXPORT(init)(int cols, int rows) {
  T.cols = cols < 1 ? 1 : cols > MAXC ? MAXC : cols;
  T.rows = rows < 1 ? 1 : rows > MAXR ? MAXR : rows;
  T.ctl = 0; ntxt = nent = 0;
  int was = indexing; indexing = 0; reset(); indexing = was;
}
void EXPORT(set_index)(int on) { indexing = on; }
u8 *EXPORT(input)(void) { return in; }
int EXPORT(input_cap)(void) { return INCAP; }

/* Parse in[from..n). Returns the bytes consumed, short only when the index buffer needs draining. */
int EXPORT(feed)(int from, int n) {
  for (pos = from; pos < n; pos++) {
    if (nent > ENTCAP - 2 * MAXR || ntxt > TXTCAP - MAXR * MAXC * 8) return pos;
    u8 c = in[pos];
    if (T.st == GROUND && !T.ctl && !T.uneed && c >= 32 && c < 127 && !T.wrapn && !T.cs[T.gl] && !(T.modes & M_INSERT)) {
      /* Plain text run: the same effect as put(), without per-character bookkeeping. */
      Cell *r = row(T.cy);
      int p = T.map[B][T.cy], x = T.cx, c1 = T.cols, start = pos;
      Cell z = T.pen;
      while (pos < n && x < c1 && (c = in[pos]) >= 32 && c < 127) {
        u32 o = r[x].cp;
        if (o && o != ' ' && o != c && (rflag[B][p] & (R_DIRTY | R_SPENT)) == R_DIRTY) commit(B, T.cy);
        if (r[x].fl & (WIDE | SPACER)) { split(r, x, T.pen); split(r, x + 1, T.pen); }
        z.cp = c; r[x++] = z;
        rflag[B][p] |= R_DIRTY;
        pos++;
      }
      if (pos > start) { T.last = in[pos - 1]; rver[B][p] = ++ver; }
      T.cx = x;
      if (x >= c1) { T.cx = c1 - 1; T.wrapn = 1; }
      pos--;
      continue;
    }
    step(c);
  }
  return n;
}
/* End of one write: index what is on screen. The cursor's row is still being typed unless `all`. */
void EXPORT(settle)(int at, int all) {
  pos = at;
  if ((T.modes & M_SYNC) && !all) return;
  for (int y = 0; y < T.rows; y++) if (all || y != T.cy) commit(B, y);
}
u32 EXPORT(entries)(void) { return nent; }
void *EXPORT(entry_ptr)(void) { return ent; }
u8 *EXPORT(text_ptr)(void) { return txt; }
void EXPORT(drain)(void) { nent = ntxt = 0; }

int EXPORT(cols)(void) { return T.cols; }
int EXPORT(rows)(void) { return T.rows; }
int EXPORT(cursor_x)(void) { return T.cx; }
int EXPORT(cursor_y)(void) { return T.cy; }
u32 EXPORT(modes)(void) { return T.modes; }
Cell *EXPORT(row_ptr)(int y) { return row(y); }
u32 EXPORT(row_version)(int y) { return rver[B][T.map[B][y]]; }

u8 *EXPORT(snapshot_ptr)(void) { return snap; }
int EXPORT(snapshot_cap)(void) { return sizeof snap; }
/* Keyframe: the header, then each row without its trailing default cells. */
int EXPORT(snapshot)(void) {
  u32 n = sizeof T;
  cpy(snap, &T, n);
  __builtin_memset(((Head *)snap)->map, 0, sizeof T.map); /* rows are written in visual order */
  for (int b = 0; b < 2; b++) for (int y = 0; y < T.rows; y++) {
    Cell *c = G[b][T.map[b][y]];
    int k = T.cols;
    while (k && !(c[k - 1].cp | c[k - 1].comb | c[k - 1].fg | c[k - 1].bg | c[k - 1].fl)) k--;
    cpy(snap + n, &k, 4); n += 4;
    cpy(snap + n, c, k * sizeof(Cell)); n += k * sizeof(Cell);
  }
  return (int)n;
}
/* Returns 0 and leaves the screen alone if `len` does not match what the keyframe describes. */
int EXPORT(restore)(int len) {
  Head h;
  u32 n = sizeof h;
  if (len < (int)n || len > (int)sizeof snap) return 0;
  cpy(&h, snap, n);
  if (h.cols < 1 || h.cols > MAXC || h.rows < 1 || h.rows > MAXR) return 0;
  for (int i = 0; i < 2 * h.rows; i++) {
    int k;
    if (n + 4 > (u32)len) return 0;
    cpy(&k, snap + n, 4); n += 4;
    if (k < 0 || k > h.cols || n + k * sizeof(Cell) > (u32)len) return 0;
    n += k * sizeof(Cell);
  }
  if (n != (u32)len) return 0;
  T = h;
  n = sizeof h;
  for (int b = 0; b < 2; b++) { clear_buf(b); for (int y = 0; y < T.rows; y++) {
    int k;
    cpy(&k, snap + n, 4); n += 4;
    cpy(G[b][y], snap + n, k * sizeof(Cell)); n += k * sizeof(Cell);
  } }
  return 1;
}
