#include "store.h"
#include <sqlite3.h>
#include <stdlib.h>
#include <string.h>

// Same contract on SQLite: WAL + synchronous=FULL, one fsync per durable commit.
struct store { sqlite3 *db; sqlite3_stmt *put, *del; int open_tx; };
const char *store_name(void) { return "sqlite"; }

static int ex(store *s, const char *q) { return sqlite3_exec(s->db, q, 0, 0, 0) == SQLITE_OK ? 0 : ST_IO; }

int store_open(const char *path, store_each each, void *ud, int *damaged, store **out) {
  *damaged = 0;
  store *s = calloc(1, sizeof *s);
  if (!s) return ST_NOMEM;
  int rc = ST_IO;
  sqlite3_stmt *q = NULL;
  if (sqlite3_open(path, &s->db) != SQLITE_OK) goto bad;
  if (ex(s, "PRAGMA locking_mode=EXCLUSIVE;PRAGMA journal_mode=WAL;"
            "PRAGMA synchronous=FULL;PRAGMA secure_delete=ON;"
            "CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID;"
            "BEGIN IMMEDIATE;COMMIT;")) {
    if ((sqlite3_errcode(s->db) & 255) == SQLITE_BUSY) rc = ST_BUSY;
    goto bad;
  }
  if (sqlite3_prepare_v2(s->db, "INSERT INTO kv VALUES(?1,?2) ON CONFLICT(k) DO UPDATE SET v=excluded.v", -1, &s->put, 0) ||
      sqlite3_prepare_v2(s->db, "DELETE FROM kv WHERE k=?1", -1, &s->del, 0) ||
      sqlite3_prepare_v2(s->db, "SELECT k,v FROM kv", -1, &q, 0)) goto bad;
  int st;
  while ((st = sqlite3_step(q)) == SQLITE_ROW) {
    rc = each(ud, sqlite3_column_text(q, 0), (size_t)sqlite3_column_bytes(q, 0),
              sqlite3_column_blob(q, 1), (size_t)sqlite3_column_bytes(q, 1));
    if (rc) goto bad;
  }
  sqlite3_finalize(q); q = NULL;
  rc = ST_IO;
  if (st != SQLITE_DONE) goto bad;
  *out = s;
  return 0;
bad:
  sqlite3_finalize(q);
  store_close(s);
  return rc;
}
int store_put(store *s, const char *k, const uint8_t *v, size_t vn) {
  if (!s->open_tx) { if (ex(s, "BEGIN IMMEDIATE")) return ST_IO; s->open_tx = 1; }
  sqlite3_stmt *q = v ? s->put : s->del;
  sqlite3_reset(q);
  sqlite3_bind_text(q, 1, k, -1, SQLITE_TRANSIENT);
  if (v) sqlite3_bind_blob(q, 2, v, (int)vn, SQLITE_TRANSIENT);
  int rc = sqlite3_step(q) == SQLITE_DONE ? 0 : ST_IO;
  sqlite3_reset(q);
  return rc;
}
void store_abort(store *s) { if (s->open_tx) { ex(s, "ROLLBACK"); s->open_tx = 0; } }
int store_commit(store *s, int durable) {
  if (!s->open_tx) return 0;
  s->open_tx = 0;
  (void)durable; // PRAGMA synchronous cannot change inside a transaction; always durable
  if (ex(s, "COMMIT")) { ex(s, "ROLLBACK"); return ST_IO; }
  return 0;
}
int store_wipe(store *s) {
  store_abort(s);
  return ex(s, "DELETE FROM kv; PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
}
void store_close(store *s) {
  if (!s) return;
  store_abort(s);
  sqlite3_finalize(s->put); sqlite3_finalize(s->del);
  sqlite3_close(s->db);
  free(s);
}
