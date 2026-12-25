// Tiny durable key/value transaction log used by the decision lane.
// Two interchangeable implementations are linked for comparison:
//   store_journal.c  custom append-only checksummed file (candidate)
//   store_sqlite.c   SQLite WAL, synchronous=FULL (best improvement on today's stack)
#ifndef STORE_H
#define STORE_H
#include <stddef.h>
#include <stdint.h>
typedef struct store store;
typedef int (*store_each)(void *ud, const uint8_t *k, size_t kn, const uint8_t *v, size_t vn);
enum { ST_OK = 0, ST_IO = -1, ST_BUSY = -2, ST_NOMEM = -3 };

// Opens (creating if needed), takes an exclusive cross-process lock and replays
// every live pair into `each`. *damaged is set if intact data followed corrupt data.
int store_open(const char *path, store_each each, void *ud, int *damaged, store **out);
// put/del buffer into the current transaction. v == NULL deletes.
int store_put(store *, const char *k, const uint8_t *v, size_t vn);
// Atomic. When durable != 0 the data has reached fdatasync/fsync before return.
int store_commit(store *, int durable);
void store_abort(store *);
int store_wipe(store *); // no previously stored byte remains readable in the files
void store_close(store *);
const char *store_name(void);
#endif
