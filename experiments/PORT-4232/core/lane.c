#include "lane.h"
#include "store.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define FRESH_MS 5000 // a list read this recently needs no second read before sending
#define SEP '\x1f'

enum { F_KEY, F_ID, F_OWNER, F_REPO, F_TITLE, F_DESC, F_CREATED, F_NOTE, F_COUNT };
typedef enum { P_CHECK = 0, P_READY } phase;

typedef struct {
  char *f[F_COUNT];
  uint32_t rev;
  uint8_t decision, state;
  int64_t decided_ms;
  // not persisted: a restart always re-checks the server
  uint8_t phase, seen, live;
  uint32_t fails;
  int64_t not_before;
} item;
typedef struct { char *owner, *repo; int64_t at; int fresh; } repo_sync;

struct lane {
  store *st;
  item *v; size_t n, cap;
  uint32_t *idx; size_t idx_cap;
  repo_sync *r; size_t rn, rcap;
  int64_t ttl;
  int damaged, auth;
  lane_step pending;
  char *p_owner, *p_repo, *p_key;
};

static char *dup_n(const char *s, size_t n) {
  char *d = malloc(n + 1);
  if (d) { memcpy(d, s, n); d[n] = 0; }
  return d;
}
static char *dup_s(const char *s) { return dup_n(s, strlen(s)); }
static int set(char **dst, const char *s) {
  char *d = dup_s(s);
  if (!d) return LANE_E_NOMEM;
  free(*dst); *dst = d;
  return 0;
}

// ---- index ---------------------------------------------------------------
static uint32_t *slot(const lane *l, const char *k) {
  uint32_t h = 2166136261u;
  for (const char *c = k; *c; c++) h = (h ^ (uint8_t)*c) * 16777619u;
  size_t m = l->idx_cap - 1, i = h & m;
  while (l->idx[i] && strcmp(l->v[l->idx[i] - 1].f[F_KEY], k)) i = (i + 1) & m;
  return &l->idx[i];
}
static item *find(const lane *l, const char *k) {
  if (!l->idx_cap) return NULL;
  uint32_t i = *slot(l, k);
  return i ? &l->v[i - 1] : NULL;
}
static int rebuild(lane *l, size_t cap) {
  uint32_t *ni = calloc(cap * 2, sizeof *ni);
  if (!ni) return LANE_E_NOMEM;
  free(l->idx); l->idx = ni; l->idx_cap = cap * 2;
  for (size_t i = 0; i < l->n; i++) *slot(l, l->v[i].f[F_KEY]) = (uint32_t)i + 1;
  return 0;
}
static item *add(lane *l, const char *key) {
  if (l->n == l->cap) {
    size_t cap = l->cap ? l->cap * 2 : 64;
    item *nv = realloc(l->v, cap * sizeof *nv);
    if (!nv) return NULL;
    l->v = nv; l->cap = cap;
    if (rebuild(l, cap)) return NULL;
  }
  item *it = &l->v[l->n];
  memset(it, 0, sizeof *it);
  for (int i = 0; i < F_COUNT; i++)
    if (!(it->f[i] = dup_s(i == F_KEY ? key : ""))) { while (i--) free(it->f[i]); return NULL; }
  *slot(l, key) = (uint32_t)++l->n;
  return it;
}
static void free_item(item *it) { for (int i = 0; i < F_COUNT; i++) free(it->f[i]); }
static int sweep(lane *l) { // drop items whose key was cleared
  size_t w = 0;
  for (size_t i = 0; i < l->n; i++) {
    if (l->v[i].live == 0xff) { free_item(&l->v[i]); continue; }
    l->v[w++] = l->v[i];
  }
  if (w == l->n) return 0;
  l->n = w;
  memset(l->idx, 0, l->idx_cap * sizeof *l->idx);
  for (size_t i = 0; i < w; i++) *slot(l, l->v[i].f[F_KEY]) = (uint32_t)i + 1;
  return 0;
}

// ---- persistence -----------------------------------------------------------
static int save(lane *l, const item *it) {
  size_t n = 14;
  for (int i = F_ID; i < F_COUNT; i++) n += strlen(it->f[i]) + 1;
  uint8_t *b = malloc(n), *w = b;
  if (!b) return LANE_E_NOMEM;
  memcpy(w, &it->rev, 4); w[4] = it->decision; w[5] = it->state; memcpy(w + 6, &it->decided_ms, 8);
  w += 14;
  for (int i = F_ID; i < F_COUNT; i++) { size_t k = strlen(it->f[i]) + 1; memcpy(w, it->f[i], k); w += k; }
  int rc = store_put(l->st, it->f[F_KEY], b, n);
  free(b);
  return rc;
}
static repo_sync *repo_of(lane *l, const char *o, const char *r) {
  for (size_t i = 0; i < l->rn; i++) if (!strcmp(l->r[i].owner, o) && !strcmp(l->r[i].repo, r)) return &l->r[i];
  if (l->rn == l->rcap) {
    size_t c = l->rcap ? l->rcap * 2 : 16;
    repo_sync *q = realloc(l->r, c * sizeof *q);
    if (!q) return NULL;
    l->r = q; l->rcap = c;
  }
  repo_sync *q = &l->r[l->rn];
  memset(q, 0, sizeof *q);
  q->owner = dup_s(o); q->repo = dup_s(r);
  if (!q->owner || !q->repo) { free(q->owner); free(q->repo); return NULL; }
  l->rn++;
  return q;
}
static int on_load(void *ud, const uint8_t *k, size_t kn, const uint8_t *v, size_t vn) {
  lane *l = ud;
  char *key = dup_n((const char *)k, kn);
  if (!key) return LANE_E_NOMEM;
  int rc = 0;
  if (kn && key[0] == SEP) { // repo timestamp: SEP owner SEP repo
    char *mid = strchr(key + 1, SEP);
    if (mid && vn == 8) {
      *mid = 0;
      repo_sync *r = repo_of(l, key + 1, mid + 1);
      if (r) memcpy(&r->at, v, 8); else rc = LANE_E_NOMEM;
    }
  } else if (vn > 14 && v[vn - 1] == 0) {
    int nul = 0;
    for (size_t i = 14; i < vn; i++) nul += !v[i];
    if (nul == F_COUNT - 1) {
      item *it = add(l, key);
      if (!it) rc = LANE_E_NOMEM;
      else {
        memcpy(&it->rev, v, 4); it->decision = v[4]; it->state = v[5]; memcpy(&it->decided_ms, v + 6, 8);
        const char *p = (const char *)v + 14;
        for (int i = F_ID; i < F_COUNT && !rc; i++) { rc = set(&it->f[i], p); p += strlen(p) + 1; }
      }
    }
  }
  free(key);
  return rc;
}
static int done(lane *l, int rc, int durable) {
  if (rc) { store_abort(l->st); return rc; }
  return store_commit(l->st, durable);
}

int lane_open(const char *path, int64_t ttl_ms, lane **out) {
  lane *l = calloc(1, sizeof *l);
  if (!l) return LANE_E_NOMEM;
  l->ttl = ttl_ms;
  int rc = rebuild(l, 64);
  if (!rc) rc = store_open(path, on_load, l, &l->damaged, &l->st);
  if (rc) { lane_close(l); return rc; }
  *out = l;
  return 0;
}
static void clear_mem(lane *l) {
  for (size_t i = 0; i < l->n; i++) free_item(&l->v[i]);
  for (size_t i = 0; i < l->rn; i++) { free(l->r[i].owner); free(l->r[i].repo); }
  l->n = l->rn = 0;
  if (l->idx) memset(l->idx, 0, l->idx_cap * sizeof *l->idx);
}
void lane_close(lane *l) {
  if (!l) return;
  store_close(l->st);
  clear_mem(l);
  free(l->v); free(l->idx); free(l->r); free(l->p_owner); free(l->p_repo); free(l->p_key);
  free(l);
}
int lane_damaged(const lane *l) { return l->damaged; }
const char *lane_store_name(void) { return store_name(); }
size_t lane_count(const lane *l) { return l->n; }
void lane_get(const lane *l, size_t i, lane_item *o) {
  const item *t = &l->v[i];
  *o = (lane_item){t->f[F_KEY], t->f[F_ID], t->f[F_OWNER], t->f[F_REPO], t->f[F_TITLE], t->f[F_DESC],
                   t->f[F_CREATED], t->f[F_NOTE], t->rev, t->decision, (lane_state)t->state, 0};
  for (size_t r = 0; r < l->rn; r++)
    if (!strcmp(l->r[r].owner, o->owner) && !strcmp(l->r[r].repo, o->repo)) o->synced_ms = l->r[r].at;
}

// ---- JSON: validate everything first, then read members by span --------------
typedef struct { const char *p, *e; } cur;
static void ws(cur *c) { while (c->p < c->e && (*c->p == ' ' || *c->p == '\t' || *c->p == '\n' || *c->p == '\r')) c->p++; }
static int hex4(const char *p, const char *e, unsigned *o) {
  if (e - p < 4) return 0;
  *o = 0;
  for (int i = 0; i < 4; i++) {
    int c = p[i], d = c >= '0' && c <= '9' ? c - '0' : (c | 32) >= 'a' && (c | 32) <= 'f' ? (c | 32) - 'a' + 10 : -1;
    if (d < 0) return 0;
    *o = *o * 16 + (unsigned)d;
  }
  return 1;
}
static int j_str(cur *c) {
  if (c->p >= c->e || *c->p != '"') return 0;
  for (c->p++; c->p < c->e; c->p++) {
    unsigned char ch = (unsigned char)*c->p; unsigned h;
    if (ch == '"') { c->p++; return 1; }
    if (ch < 0x20) return 0;
    if (ch != '\\') continue;
    if (++c->p >= c->e) return 0;
    if (*c->p == 'u') { if (!hex4(c->p + 1, c->e, &h)) return 0; c->p += 4; }
    else if (!*c->p || !strchr("\"\\/bfnrt", *c->p)) return 0;
  }
  return 0;
}
static int digits(cur *c) { const char *s = c->p; while (c->p < c->e && *c->p >= '0' && *c->p <= '9') c->p++; return c->p > s; }
static int j_num(cur *c) {
  if (c->p < c->e && *c->p == '-') c->p++;
  if (c->p < c->e && *c->p == '0') c->p++; else if (!digits(c)) return 0;
  if (c->p < c->e && *c->p == '.') { c->p++; if (!digits(c)) return 0; }
  if (c->p < c->e && (*c->p | 32) == 'e') {
    c->p++;
    if (c->p < c->e && (*c->p == '+' || *c->p == '-')) c->p++;
    if (!digits(c)) return 0;
  }
  return 1;
}
static int j_val(cur *c, int depth) {
  ws(c);
  if (c->p >= c->e || depth > 64) return 0;
  char o = *c->p;
  if (o == '"') return j_str(c);
  if (o == '{' || o == '[') {
    char close = o == '{' ? '}' : ']';
    c->p++; ws(c);
    if (c->p < c->e && *c->p == close) { c->p++; return 1; }
    for (;;) {
      if (o == '{') { ws(c); if (!j_str(c)) return 0; ws(c); if (c->p >= c->e || *c->p++ != ':') return 0; }
      if (!j_val(c, depth + 1)) return 0;
      ws(c);
      if (c->p >= c->e) return 0;
      if (*c->p == close) { c->p++; return 1; }
      if (*c->p++ != ',') return 0;
    }
  }
  static const char *lit[] = {"true", "false", "null"};
  for (int i = 0; i < 3; i++) {
    size_t n = strlen(lit[i]);
    if ((size_t)(c->e - c->p) >= n && !memcmp(c->p, lit[i], n)) { c->p += n; return 1; }
  }
  return j_num(c);
}
static cur take(cur *c) { ws(c); cur v = {c->p, c->p}; j_val(c, 0); v.e = c->p; return v; }
// Iterate a validated container. Returns 0 at the end.
static int next_member(cur *c, cur *k, cur *v) {
  ws(c);
  if (*c->p == '{' || *c->p == '[' || *c->p == ',') c->p++;
  ws(c);
  if (*c->p == '}' || *c->p == ']') return 0;
  if (k) { *k = take(c); ws(c); c->p++; }
  *v = take(c);
  return 1;
}
static size_t put_utf8(char *w, unsigned u) {
  if (u < 0x80) { w[0] = (char)u; return 1; }
  if (u < 0x800) { w[0] = (char)(0xc0 | u >> 6); w[1] = (char)(0x80 | (u & 63)); return 2; }
  if (u < 0x10000) { w[0] = (char)(0xe0 | u >> 12); w[1] = (char)(0x80 | (u >> 6 & 63)); w[2] = (char)(0x80 | (u & 63)); return 3; }
  w[0] = (char)(0xf0 | u >> 18); w[1] = (char)(0x80 | (u >> 12 & 63)); w[2] = (char)(0x80 | (u >> 6 & 63)); w[3] = (char)(0x80 | (u & 63));
  return 4;
}
static int utf8_len(const unsigned char *p, const unsigned char *e) {
  int n = *p < 0x80 ? 1 : *p >= 0xc2 && *p < 0xe0 ? 2 : *p >= 0xe0 && *p < 0xf0 ? 3 : *p >= 0xf0 && *p < 0xf5 ? 4 : 0;
  if (!n || e - p < n) return 0;
  for (int i = 1; i < n; i++) if ((p[i] & 0xc0) != 0x80) return 0;
  if ((*p == 0xe0 && p[1] < 0xa0) || (*p == 0xed && p[1] > 0x9f) || (*p == 0xf0 && p[1] < 0x90) || (*p == 0xf4 && p[1] > 0x8f)) return 0;
  return n;
}
// Strings decode to clean NUL-free UTF-8; numbers keep their text; null -> "".
static char *text(cur v) {
  size_t n = (size_t)(v.e - v.p);
  char *o = malloc(n * 3 + 4), *w = o;
  if (!o) return NULL;
  if (*v.p == 'n') { *o = 0; return o; }
  if (*v.p != '"') { memcpy(o, v.p, n); o[n] = 0; return o; }
  const char *p = v.p + 1, *e = v.e - 1;
  while (p < e) {
    if (*p != '\\') {
      int k = utf8_len((const unsigned char *)p, (const unsigned char *)e);
      if (k) { memcpy(w, p, (size_t)k); w += k; p += k; } else { w += put_utf8(w, 0xfffd); p++; }
      continue;
    }
    p++;
    if (*p == 'u') {
      unsigned u, lo;
      hex4(p + 1, e, &u); p += 5;
      if (u >= 0xd800 && u < 0xdc00 && e - p >= 6 && p[0] == '\\' && p[1] == 'u' && hex4(p + 2, e, &lo) && lo >= 0xdc00 && lo < 0xe000) {
        u = 0x10000 + ((u - 0xd800) << 10) + (lo - 0xdc00); p += 6;
      } else if (u >= 0xd800 && u < 0xe000) u = 0xfffd;
      w += put_utf8(w, u ? u : 0xfffd);
    } else {
      const char *from = "bfnrt", *to = "\b\f\n\r\t", *at = strchr(from, *p);
      *w++ = at ? to[at - from] : *p;
      p++;
    }
  }
  *w = 0;
  return o;
}
static int is(cur k, const char *s) {
  size_t n = strlen(s);
  return (size_t)(k.e - k.p) == n + 2 && !memcmp(k.p + 1, s, n);
}

// ---- reconcile -----------------------------------------------------------------
// 0 pending, LANE_APPROVE, LANE_REJECT, -1 other. Mirrors ApprovalInboxDTO.isPending
// and the e2e suite's ApprovalRow.normalize.
static int norm_status(const char *raw) {
  char s[24]; size_t n = 0;
  while (*raw == ' ' || *raw == '\n' || *raw == '\t') raw++;
  for (; *raw && *raw != ' ' && *raw != '\n' && n < sizeof s - 1; raw++) s[n++] = (char)(*raw >= 'A' && *raw <= 'Z' ? *raw + 32 : *raw);
  s[n] = 0;
  static const char *pend[] = {"", "pending", "waiting", "waiting-approval", "blocked", "paused"};
  for (size_t i = 0; i < 6; i++) if (!strcmp(s, pend[i])) return 0;
  if (!strcmp(s, "approve") || !strcmp(s, "approved")) return LANE_APPROVE;
  if (!strcmp(s, "deny") || !strcmp(s, "denied") || !strcmp(s, "reject") || !strcmp(s, "rejected")) return LANE_REJECT;
  return -1;
}
static int active(const item *it) { return it->state == LANE_QUEUED || it->state == LANE_UNCONFIRMED; }

static int finish(lane *l, item *it, lane_state s, const char *note) {
  it->state = (uint8_t)s; it->phase = P_CHECK; it->fails = 0; it->not_before = 0;
  int rc = set(&it->f[F_NOTE], note);
  return rc ? rc : save(l, it);
}

enum { C_ID, C_AID, C_STATUS, C_STATE, C_TITLE, C_DESC, C_CREATED, C_BY, C_N };
static int ingest_one(lane *l, const char *owner, const char *repo, cur obj, int64_t now) {
  static const char *names[C_N] = {"id", "approval_id", "status", "state", "title", "description", "created_at", "decided_by"};
  char *f[C_N] = {0}, *key = NULL;
  cur c = obj, k, v;
  int rc = LANE_E_NOMEM;
  while (next_member(&c, &k, &v))
    for (int i = 0; i < C_N; i++)
      if (is(k, names[i]) && *v.p != '{' && *v.p != '[') { free(f[i]); if (!(f[i] = text(v))) goto out; }
  for (int i = 0; i < C_N; i++) if (!f[i] && !(f[i] = dup_s(""))) goto out;
  const char *id = *f[C_AID] ? f[C_AID] : f[C_ID];
  if (!*id || strchr(id, SEP) || strchr(id, '/')) { rc = LANE_E_JSON; goto out; }
  size_t kn = strlen(owner) + strlen(repo) + strlen(id) + 3;
  if (!(key = malloc(kn))) goto out;
  snprintf(key, kn, "%s%c%s%c%s", owner, SEP, repo, SEP, id);
  int st = norm_status(*f[C_STATUS] ? f[C_STATUS] : f[C_STATE]);
  item *it = find(l, key);
  rc = 0;
  if (!it) {
    if (st) goto out; // decided elsewhere, never shown here
    if (!(it = add(l, key))) { rc = LANE_E_NOMEM; goto out; }
    if ((rc = set(&it->f[F_ID], id)) || (rc = set(&it->f[F_OWNER], owner)) || (rc = set(&it->f[F_REPO], repo))) goto out;
  }
  it->seen = 1;
  int changed = strcmp(it->f[F_TITLE], f[C_TITLE]) || strcmp(it->f[F_DESC], f[C_DESC]);
  if (st == 0) {
    if (changed || !it->rev || strcmp(it->f[F_CREATED], f[C_CREATED])) {
      if (changed || !it->rev) it->rev++;
      if ((rc = set(&it->f[F_TITLE], f[C_TITLE])) || (rc = set(&it->f[F_DESC], f[C_DESC])) ||
          (rc = set(&it->f[F_CREATED], f[C_CREATED])) || (rc = save(l, it))) goto out;
    }
    if (active(it)) {
#ifdef LANE_NEGATIVE_CONTROL_NO_REVIEW_CHECK
      (void)now; // deliberately unsafe build: proves the scenario suite notices
#else
      if (changed) { rc = finish(l, it, LANE_CHANGED, ""); goto out; }
      if (it->state == LANE_QUEUED && l->ttl > 0 && now - it->decided_ms > l->ttl) { rc = finish(l, it, LANE_EXPIRED, ""); goto out; }
#endif
      it->phase = P_READY;
    } else if (it->state == LANE_CONFIRMED || it->state == LANE_SUPERSEDED || it->state == LANE_GONE) {
      it->decision = 0; rc = finish(l, it, LANE_PENDING, ""); // reopened on the server
    }
  } else if (active(it)) {
    rc = st == it->decision ? finish(l, it, LANE_CONFIRMED, f[C_BY])
       : st < 0 ? finish(l, it, LANE_GONE, f[C_STATUS]) : finish(l, it, LANE_SUPERSEDED, f[C_BY]);
  } else if (it->state == LANE_PENDING || it->state == LANE_CHANGED || it->state == LANE_EXPIRED) {
    it->live = 0xff; rc = store_put(l->st, key, NULL, 0);
  }
out:
  for (int i = 0; i < C_N; i++) free(f[i]);
  free(key);
  return rc;
}

int lane_ingest(lane *l, const char *owner, const char *repo, const char *json, size_t n, int64_t now) {
  cur c = {json, json + n}, k, v, arr = {0};
  if (!*owner || !*repo || strchr(owner, SEP) || strchr(repo, SEP)) return LANE_E_JSON;
  ws(&c);
  cur top = c;
  if (c.p < c.e) {
    if (!j_val(&c, 0)) return LANE_E_JSON;
    ws(&c);
    if (c.p != c.e) return LANE_E_JSON;
    if (*top.p == '[') arr = top;
    else if (*top.p == '{') {
      static const char *env[] = {"approvals", "items", "results", "data"};
      for (int i = 0; i < 4 && !arr.p; i++)
        for (cur t = top; next_member(&t, &k, &v);) if (is(k, env[i]) && *v.p == '[') { arr = v; break; }
    }
    if (!arr.p) return LANE_E_JSON; // e.g. a captive portal's {"error":..}: never treat as "no approvals"
    for (cur t = arr; next_member(&t, NULL, &v);) if (*v.p != '{') return LANE_E_JSON;
  } else return LANE_E_JSON;
  for (size_t i = 0; i < l->n; i++) l->v[i].seen = 0;
  int rc = 0;
  for (cur t = arr; !rc && next_member(&t, NULL, &v);) {
    rc = ingest_one(l, owner, repo, v, now);
    if (rc == LANE_E_JSON) rc = 0; // one row without a usable id does not hide the others
  }
  for (size_t i = 0; i < l->n && !rc; i++) {
    item *it = &l->v[i];
    if (it->seen || strcmp(it->f[F_OWNER], owner) || strcmp(it->f[F_REPO], repo)) continue;
    if (active(it)) rc = finish(l, it, LANE_GONE, "");
    else if (it->state == LANE_PENDING || it->state == LANE_CHANGED || it->state == LANE_EXPIRED) { it->live = 0xff; rc = store_put(l->st, it->f[F_KEY], NULL, 0); }
  }
  repo_sync *r = rc ? NULL : repo_of(l, owner, repo);
  if (!rc && !r) rc = LANE_E_NOMEM;
  if (!rc) {
    r->at = now; r->fresh = 1;
    size_t kn = strlen(owner) + strlen(repo) + 3;
    char *key = malloc(kn);
    if (!key) rc = LANE_E_NOMEM;
    else { snprintf(key, kn, "%c%s%c%s", SEP, owner, SEP, repo); rc = store_put(l->st, key, (uint8_t *)&now, 8); free(key); }
  }
  sweep(l);
  return done(l, rc, 0);
}

int lane_decide(lane *l, const char *key, uint32_t rev, int decision, int64_t now) {
  item *it = find(l, key);
  if (!it || (decision != LANE_APPROVE && decision != LANE_REJECT)) return LANE_E_NOT_FOUND;
  if (it->rev != rev) return LANE_E_STALE;
  if (it->state == LANE_UNCONFIRMED || it->state == LANE_CONFIRMED || it->state == LANE_SUPERSEDED || it->state == LANE_GONE) return LANE_E_ALREADY_SENT;
  item old = *it;
  it->decision = (uint8_t)decision; it->state = LANE_QUEUED; it->decided_ms = now;
  repo_sync *r = repo_of(l, it->f[F_OWNER], it->f[F_REPO]);
  it->phase = r && r->fresh && now >= r->at && now - r->at <= FRESH_MS ? P_READY : P_CHECK;
  it->fails = 0; it->not_before = 0;
  int rc = done(l, save(l, it), 1);
  if (rc) *it = old; // never show "queued" for something that is not on disk
  return rc;
}
int lane_undo(lane *l, const char *key) {
  item *it = find(l, key);
  if (!it) return LANE_E_NOT_FOUND;
  if (it->state != LANE_QUEUED) return LANE_E_ALREADY_SENT;
  item old = *it;
  it->decision = 0; it->state = LANE_PENDING;
  int rc = done(l, save(l, it), 1);
  if (rc) *it = old;
  return rc;
}
int lane_dismiss(lane *l, const char *key) {
  item *it = find(l, key);
  if (!it) return LANE_E_NOT_FOUND;
  if (it->state < LANE_CONFIRMED) return LANE_E_ALREADY_SENT;
  int rc = done(l, store_put(l->st, key, NULL, 0), 0);
  if (!rc) { it->live = 0xff; sweep(l); }
  return rc;
}

int lane_next(lane *l, int64_t now, lane_request *o) {
  *o = (lane_request){0};
  l->pending = LANE_IDLE;
  int64_t wait = 0; item *best = NULL;
  for (size_t i = 0; i < l->n; i++) {
    item *it = &l->v[i];
    if (!active(it)) continue;
    if (l->auth) { o->step = LANE_NEED_AUTH; return 0; }
    if (it->not_before > now) { if (!wait || it->not_before < wait) wait = it->not_before; continue; }
    if (!best || (it->phase == P_READY && best->phase == P_CHECK) ||
        (it->phase == best->phase && it->decided_ms < best->decided_ms)) best = it;
  }
  if (!best) { if (wait) { o->step = LANE_WAIT; o->wait_until_ms = wait; } return 0; }
  int rc;
  if ((rc = set(&l->p_owner, best->f[F_OWNER])) || (rc = set(&l->p_repo, best->f[F_REPO])) || (rc = set(&l->p_key, best->f[F_KEY]))) return rc;
  if (best->phase == P_READY && best->state != LANE_UNCONFIRMED) {
    // Durable BEFORE the bytes leave: after a crash we know the answer is unknown.
    best->state = LANE_UNCONFIRMED;
    if ((rc = done(l, save(l, best), 1))) { best->state = LANE_QUEUED; return rc; }
  }
  o->owner = l->p_owner; o->repo = l->p_repo; o->id = best->f[F_ID];
  o->decision = best->decision == LANE_APPROVE ? "approved" : "rejected";
  o->step = l->pending = best->phase == P_READY ? LANE_POST_DECISION : LANE_GET_LIST;
  return 0;
}
static void back_off(item *it, int64_t now) {
  it->phase = P_CHECK; // outcome unknown: read the server before trying again
  if (it->fails < 6) it->fails++;
  it->not_before = now + (500LL << it->fails);
}
int lane_result(lane *l, int status, const char *body, size_t n, int64_t now) {
  lane_step p = l->pending;
  l->pending = LANE_IDLE;
  if (p != LANE_GET_LIST && p != LANE_POST_DECISION) return LANE_E_NOT_FOUND;
  if (status == 401) {
    l->auth = 1;
    item *it = p == LANE_POST_DECISION ? find(l, l->p_key) : NULL;
    if (it) it->phase = P_CHECK;
    return 0;
  }
  int transient = status == 0 || status == 408 || status == 429 || status >= 500 || (status >= 300 && status < 400);
  if (p == LANE_POST_DECISION) {
    item *it = find(l, l->p_key);
    if (!it) return LANE_E_NOT_FOUND;
    if (status >= 200 && status < 300) return done(l, finish(l, it, LANE_CONFIRMED, ""), 0);
    if (status == 409) { it->phase = P_CHECK; repo_of(l, l->p_owner, l->p_repo)->fresh = 0; return 0; } // whose decision won? ask.
    if (transient) { back_off(it, now); return 0; }
    char note[24]; snprintf(note, sizeof note, "HTTP %d", status);
    return done(l, finish(l, it, LANE_REFUSED, note), 0);
  }
  if (status == 200) {
    int rc = lane_ingest(l, l->p_owner, l->p_repo, body, n, now);
    if (rc != LANE_E_JSON) return rc;
    transient = 1;
  }
  int rc = 0; char note[24]; snprintf(note, sizeof note, "HTTP %d", status);
  for (size_t i = 0; i < l->n && !rc; i++) {
    item *it = &l->v[i];
    if (!active(it) || strcmp(it->f[F_OWNER], l->p_owner) || strcmp(it->f[F_REPO], l->p_repo)) continue;
    if (transient) back_off(it, now); else rc = finish(l, it, LANE_REFUSED, note);
  }
  return done(l, rc, 0);
}
void lane_auth_refreshed(lane *l) { l->auth = 0; }
int lane_wipe(lane *l) {
  int rc = store_wipe(l->st);
  clear_mem(l);
  l->pending = LANE_IDLE; l->auth = 0;
  return rc;
}
