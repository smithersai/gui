#include "store.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

// Frame: magic u32 | len u32 | crc u32 | payload. One frame == one transaction.
// Payload: repeated { klen u32 | vlen u32 (NONE = delete) | key | value }.
#define MAGIC 0x31454e4cu // "LNE1"
#define NONE 0xffffffffu
#define HDR 12u
#define COMPACT_MIN (1u << 18)

typedef struct { uint8_t *k, *v; uint32_t kn, vn; } pair;
struct store {
  int fd, lock_fd, failed;
  char *path;
  off_t end;
  uint8_t *tx; size_t tx_n, tx_cap;
  pair *p; size_t n, cap;         // live pairs, needed for compaction
  uint32_t *idx; size_t idx_cap;  // open addressing, value = index+1
  size_t live;
};

const char *store_name(void) { return "journal"; }

static uint32_t crc_tab[256];
static void crc_init(void) {
  for (uint32_t i = 0; i < 256; i++) {
    uint32_t c = i;
    for (int j = 0; j < 8; j++) c = (c >> 1) ^ (0xedb88320u & (0u - (c & 1)));
    crc_tab[i] = c;
  }
}
static uint32_t crc32_of(const uint8_t *p, size_t n) {
  uint32_t c = ~0u;
  while (n--) c = crc_tab[(c ^ *p++) & 255] ^ (c >> 8);
  return ~c;
}
static uint32_t rd32(const uint8_t *p) { uint32_t v; memcpy(&v, p, 4); return v; }
static void wr32(uint8_t *p, uint32_t v) { memcpy(p, &v, 4); }
static uint32_t hash(const uint8_t *k, size_t n) {
  uint32_t h = 2166136261u;
  while (n--) h = (h ^ *k++) * 16777619u;
  return h;
}

static uint32_t *slot(store *s, const uint8_t *k, size_t kn) {
  size_t m = s->idx_cap - 1, i = hash(k, kn) & m;
  while (s->idx[i]) {
    pair *q = &s->p[s->idx[i] - 1];
    if (q->kn == kn && !memcmp(q->k, k, kn)) break;
    i = (i + 1) & m;
  }
  return &s->idx[i];
}
static int grow(store *s) {
  if (s->n < s->cap) return 0;
  size_t cap = s->cap ? s->cap * 2 : 64;
  pair *np = realloc(s->p, cap * sizeof *np);
  if (!np) return ST_NOMEM;
  s->p = np; s->cap = cap;
  uint32_t *ni = calloc(cap * 2, sizeof *ni);
  if (!ni) return ST_NOMEM;
  free(s->idx); s->idx = ni; s->idx_cap = cap * 2;
  for (size_t i = 0; i < s->n; i++) *slot(s, s->p[i].k, s->p[i].kn) = (uint32_t)i + 1;
  return 0;
}
// Deleted pairs keep their slot with v == NULL until compaction.
static int apply(store *s, const uint8_t *k, uint32_t kn, const uint8_t *v, uint32_t vn) {
  int rc = grow(s);
  if (rc) return rc;
  uint8_t *nv = NULL;
  if (v) { nv = malloc(vn ? vn : 1); if (!nv) return ST_NOMEM; memcpy(nv, v, vn); }
  uint32_t *at = slot(s, k, kn);
  if (!*at) {
    if (!v) return 0;
    uint8_t *nk = malloc(kn ? kn : 1);
    if (!nk) { free(nv); return ST_NOMEM; }
    memcpy(nk, k, kn);
    s->p[s->n] = (pair){nk, NULL, kn, 0};
    *at = (uint32_t)++s->n;
  }
  pair *q = &s->p[*at - 1];
  if (q->v) s->live -= 8 + q->kn + q->vn;
  free(q->v);
  q->v = nv; q->vn = v ? vn : 0;
  if (v) s->live += 8 + kn + vn;
  return 0;
}
static int payload_ok(const uint8_t *p, size_t n) {
  while (n) {
    if (n < 8) return 0;
    uint32_t kn = rd32(p), vn = rd32(p + 4);
    size_t need = 8 + (size_t)kn + (vn == NONE ? 0 : vn);
    if (need > n) return 0;
    p += need; n -= need;
  }
  return 1;
}
static int replay(store *s, const uint8_t *p, size_t n) {
  while (n) {
    uint32_t kn = rd32(p), vn = rd32(p + 4);
    int rc = apply(s, p + 8, kn, vn == NONE ? NULL : p + 8 + kn, vn == NONE ? 0 : vn);
    if (rc) return rc;
    size_t need = 8 + (size_t)kn + (vn == NONE ? 0 : vn);
    p += need; n -= need;
  }
  return 0;
}
static size_t frame_at(const uint8_t *m, size_t n, size_t o) {
  if (n - o < HDR || rd32(m + o) != MAGIC) return 0;
  size_t len = rd32(m + o + 4);
  if (len > n - o - HDR || crc32_of(m + o + HDR, len) != rd32(m + o + 8)) return 0;
  return payload_ok(m + o + HDR, len) ? HDR + len : 0;
}
static int write_all(int fd, const uint8_t *p, size_t n, off_t at) {
  while (n) {
    ssize_t w = pwrite(fd, p, n, at);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return ST_IO;
    p += w; n -= (size_t)w; at += w;
  }
  return 0;
}
static int sync_dir(const char *path) {
  char *d = strdup(path);
  if (!d) return ST_NOMEM;
  char *sl = strrchr(d, '/');
  if (sl == d) sl[1] = 0; else if (sl) *sl = 0; else strcpy(d, ".");
  int fd = open(d, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  free(d);
  if (fd < 0) return ST_IO;
  int rc = fsync(fd) ? ST_IO : 0;
  close(fd);
  return rc;
}
static int load(store *s, int *damaged) {
  struct stat st;
  if (fstat(s->fd, &st)) return ST_IO;
  size_t n = (size_t)st.st_size, o = 0, good = 0;
  if (!n) return 0;
  uint8_t *m = mmap(NULL, n, PROT_READ, MAP_PRIVATE, s->fd, 0);
  if (m == MAP_FAILED) return ST_IO;
  int rc = 0, skipping = 0;
  while (o < n && !rc) {
    size_t f = frame_at(m, n, o);
    if (!f) { skipping = 1; o++; continue; }
    if (skipping) { *damaged = 1; skipping = 0; }
    rc = replay(s, m + o + HDR, f - HDR);
    o += f; good = o;
  }
  munmap(m, n);
  if (rc) return rc;
  s->end = (off_t)good;            // a torn tail is an uncommitted transaction
  if (good < n && ftruncate(s->fd, s->end)) return ST_IO;
  return 0;
}
int store_open(const char *path, store_each each, void *ud, int *damaged, store **out) {
  crc_init();
  *damaged = 0;
  store *s = calloc(1, sizeof *s);
  if (!s) return ST_NOMEM;
  s->fd = s->lock_fd = -1;
  int rc = ST_NOMEM;
  size_t pn = strlen(path) + 6;
  char *lk = malloc(pn);
  s->path = strdup(path);
  if (!lk || !s->path) goto bad;
  snprintf(lk, pn, "%s.lock", path);
  rc = ST_IO;
  s->lock_fd = open(lk, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
  if (s->lock_fd < 0) goto bad;
  if (flock(s->lock_fd, LOCK_EX | LOCK_NB)) { rc = ST_BUSY; goto bad; }
  int fresh = access(path, F_OK) != 0;
  s->fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
  if (s->fd < 0 || (fresh && sync_dir(path))) goto bad;
  if ((rc = grow(s)) || (rc = load(s, damaged))) goto bad;
  for (size_t i = 0; i < s->n; i++)
    if (s->p[i].v && (rc = each(ud, s->p[i].k, s->p[i].kn, s->p[i].v, s->p[i].vn))) goto bad;
  free(lk);
  *out = s;
  return 0;
bad:
  free(lk);
  store_close(s);
  return rc;
}
static int tx_add(store *s, const void *k, uint32_t kn, const uint8_t *v, uint32_t vn) {
  size_t need = 8 + (size_t)kn + (v ? vn : 0);
  if (!s->tx_n) s->tx_n = HDR;
  if (s->tx_n + need > s->tx_cap) {
    size_t cap = (s->tx_n + need) * 2;
    uint8_t *t = realloc(s->tx, cap);
    if (!t) return ST_NOMEM;
    s->tx = t; s->tx_cap = cap;
  }
  uint8_t *w = s->tx + s->tx_n;
  wr32(w, kn); wr32(w + 4, v ? vn : NONE);
  memcpy(w + 8, k, kn);
  if (v && vn) memcpy(w + 8 + kn, v, vn);
  s->tx_n += need;
  return 0;
}
int store_put(store *s, const char *k, const uint8_t *v, size_t vn) {
  if (vn >= (1u << 26)) return ST_NOMEM;
  return tx_add(s, k, (uint32_t)strlen(k), v, (uint32_t)vn);
}
void store_abort(store *s) { s->tx_n = 0; }
static void seal(store *s) {
  size_t len = s->tx_n - HDR;
  wr32(s->tx, MAGIC); wr32(s->tx + 4, (uint32_t)len);
  wr32(s->tx + 8, crc32_of(s->tx + HDR, len));
}
// Rewrite only live pairs, then atomically replace. Any failure keeps the old file.
static void compact(store *s) {
  if ((size_t)s->end < COMPACT_MIN || (size_t)s->end < s->live * 4) return;
  size_t pn = strlen(s->path) + 5;
  char *tmp = malloc(pn);
  if (!tmp) return;
  snprintf(tmp, pn, "%s.new", s->path);
  int fd = open(tmp, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600), rc = fd < 0;
  s->tx_n = 0;
  for (size_t i = 0; i < s->n && !rc; i++)
    if (s->p[i].v) rc = tx_add(s, s->p[i].k, s->p[i].kn, s->p[i].v, s->p[i].vn);
  size_t n = s->tx_n;
  if (!rc && n) { seal(s); rc = write_all(fd, s->tx, n, 0); }
  if (!rc) rc = fdatasync(fd) || rename(tmp, s->path);
  if (rc) { if (fd >= 0) close(fd); }
  else { close(s->fd); s->fd = fd; s->end = (off_t)n; sync_dir(s->path); }
  s->tx_n = 0;
  free(tmp);
}
int store_commit(store *s, int durable) {
  if (s->failed) return ST_IO;
  if (!s->tx_n) return 0;
  seal(s);
  if (write_all(s->fd, s->tx, s->tx_n, s->end) || (durable && fdatasync(s->fd))) {
    // After a failed fsync the kernel may drop dirty pages; refuse further writes.
    if (ftruncate(s->fd, s->end)) { /* nothing more can be done */ }
    s->failed = 1; s->tx_n = 0;
    return ST_IO;
  }
  s->end += (off_t)s->tx_n;
  int rc = replay(s, s->tx + HDR, s->tx_n - HDR);
  s->tx_n = 0;
  if (rc) { s->failed = 1; return rc; }
  compact(s);
  return 0;
}
int store_wipe(store *s) {
  s->tx_n = 0;
  uint8_t z[4096] = {0};
  for (off_t o = 0; o < s->end; o += (off_t)sizeof z)
    if (write_all(s->fd, z, sizeof z, o)) return ST_IO;
  if (fdatasync(s->fd) || ftruncate(s->fd, 0) || fsync(s->fd)) return ST_IO;
  for (size_t i = 0; i < s->n; i++) { free(s->p[i].k); free(s->p[i].v); }
  s->n = 0; s->live = 0; s->end = 0; s->failed = 0;
  memset(s->idx, 0, s->idx_cap * sizeof *s->idx);
  return 0;
}
void store_close(store *s) {
  if (!s) return;
  for (size_t i = 0; i < s->n; i++) { free(s->p[i].k); free(s->p[i].v); }
  free(s->p); free(s->idx); free(s->tx); free(s->path);
  if (s->fd >= 0) close(s->fd);
  if (s->lock_fd >= 0) close(s->lock_fd);
  free(s);
}
