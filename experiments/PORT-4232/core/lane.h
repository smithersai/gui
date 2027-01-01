// Decision lane: an offline-first approvals inbox whose taps are durable.
//
// Sans-IO. The host owns TLS, auth and threads: it asks lane_next() what to
// send, performs the request with the platform HTTPS stack, and reports the
// result. No bearer token ever enters this library. Not thread-safe; one
// owner thread (or a lock) per handle. One handle per file across processes.
#ifndef LANE_H
#define LANE_H
#include <stddef.h>
#include <stdint.h>
#if defined(__GNUC__)
#define LANE_API __attribute__((visibility("default")))
#else
#define LANE_API
#endif
typedef struct lane lane;

enum {
  LANE_OK = 0, LANE_E_IO = -1, LANE_E_BUSY = -2, LANE_E_NOMEM = -3,
  LANE_E_JSON = -4,      // server payload rejected; inbox left untouched
  LANE_E_NOT_FOUND = -5,
  LANE_E_STALE = -6,     // row changed after it was displayed; show it again
  LANE_E_ALREADY_SENT = -7
};
enum { LANE_APPROVE = 1, LANE_REJECT = 2 };
typedef enum {
  LANE_PENDING = 0,     // waiting for the person
  LANE_QUEUED,          // durable on this device, not sent yet, can be undone
  LANE_UNCONFIRMED,     // may have reached the server; will be reconciled
  LANE_CONFIRMED,       // server state equals the person's decision
  LANE_SUPERSEDED,      // somebody else decided the opposite first
  LANE_CHANGED,         // request changed since it was reviewed; NOT sent
  LANE_EXPIRED,         // waited longer than the TTL; NOT sent
  LANE_REFUSED,         // server refused (note holds the HTTP status)
  LANE_GONE             // server no longer lists it
} lane_state;

typedef struct {
  const char *key, *id, *owner, *repo, *title, *description, *created_at, *note;
  uint32_t rev;          // pass back to lane_decide
  int decision;          // 0, LANE_APPROVE, LANE_REJECT
  lane_state state;
  int64_t synced_ms;     // when this repository was last read from the server
} lane_item;             // pointers valid until the next non-const call

typedef enum { LANE_IDLE = 0, LANE_WAIT, LANE_GET_LIST, LANE_POST_DECISION, LANE_NEED_AUTH } lane_step;
typedef struct {
  lane_step step;
  const char *owner, *repo, *id;
  const char *decision;  // "approved" / "rejected", the existing wire values
  int64_t wait_until_ms;
} lane_request;

LANE_API int lane_open(const char *path, int64_t ttl_ms, lane **out);
LANE_API void lane_close(lane *);
LANE_API int lane_damaged(const lane *);
LANE_API const char *lane_store_name(void);

LANE_API size_t lane_count(const lane *);
LANE_API void lane_get(const lane *, size_t i, lane_item *out);

LANE_API int lane_ingest(lane *, const char *owner, const char *repo, const char *json, size_t n, int64_t now_ms);
// Returns LANE_OK only after the decision is durable.
LANE_API int lane_decide(lane *, const char *key, uint32_t rev, int decision, int64_t now_ms);
LANE_API int lane_undo(lane *, const char *key);    // only before it may have been sent
LANE_API int lane_dismiss(lane *, const char *key); // forget a finished outcome

// Call lane_next, perform the request, call lane_result, repeat until IDLE/WAIT.
LANE_API int lane_next(lane *, int64_t now_ms, lane_request *out);
// http_status 0 means "no response" (offline, timeout, connection dropped).
LANE_API int lane_result(lane *, int http_status, const char *body, size_t n, int64_t now_ms);
LANE_API void lane_auth_refreshed(lane *);
LANE_API int lane_wipe(lane *);                     // sign-out
#endif
