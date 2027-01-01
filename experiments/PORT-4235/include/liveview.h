// Pull-based live list ABI (experiment PORT-4235).
//
// Contract:
//  - The producer calls lv_apply from one or more background threads.
//  - `wake` is edge triggered: at most ONE wake is outstanding between two
//    lv_frame calls, however many rows changed. It runs on a producer thread,
//    without any core lock held. It must only schedule a frame.
//  - The host calls lv_frame from its UI thread, once per display frame. All
//    memory is owned by the caller; lv_frame never allocates.
//  - No call may race lv_close. Stop producers first; after that no wake fires.
#ifndef LIVEVIEW_H
#define LIVEVIEW_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif

enum { LV_WAITING = 0, LV_FAILED, LV_RUNNING, LV_QUEUED, LV_FINISHED, LV_OTHER,
       LV_STATUS_COUNT };
#define LV_ALL (-1)

enum { LV_OK = 0, LV_UNCHANGED = 1, LV_TOO_SMALL = 2, LV_INVALID = 3 };

typedef struct lv_core lv_core_t;
typedef void (*lv_wake_fn)(void *userdata);

typedef struct {
  const char *pk;   size_t pk_len;
  const char *json; size_t json_len; // NULL json == delete
} lv_delta_t;

typedef struct {
  int32_t  status;        // LV_ALL or one LV_* status
  uint32_t first;         // rank of the first visible row, newest first
  uint32_t count;         // rows wanted
  uint32_t reserved;
  uint64_t since_revision; // 0 forces a full frame
} lv_query_t;

typedef struct { // offsets are into the caller's text buffer
  uint32_t id_off, id_len, title_off, title_len;
  int64_t  updated_ms;    // INT64_MIN when unknown
  int32_t  status;
  uint32_t reserved;
} lv_row_t;

typedef struct {
  uint64_t revision;
  uint32_t total;                    // rows matching the query
  uint32_t row_count;                // rows written
  uint32_t counts[LV_STATUS_COUNT];  // exact, over every row
  uint64_t text_len;                 // on LV_TOO_SMALL: bytes required
} lv_frame_t;

lv_core_t *lv_open(lv_wake_fn wake, void *userdata);
void       lv_close(lv_core_t *core);
// Returns how many deltas were rejected (malformed JSON keeps the old row).
size_t     lv_apply(lv_core_t *core, const lv_delta_t *deltas, size_t n);
int        lv_frame(lv_core_t *core, const lv_query_t *query, lv_frame_t *out,
                    lv_row_t *rows, size_t row_cap, char *text, size_t text_cap);
#ifdef __cplusplus
}
#endif
#endif
