/* The client core that the Mac app, the iPhone app and the browser share.
 *
 * It performs no input or output. The caller owns the socket, the clock and the screen:
 *
 *   socket opened      -> sm_opened, then drain sm_next_out
 *   text frame arrived -> sm_ingest, then drain sm_next_out, then redraw if sm_rev changed
 *   socket closed      -> sm_closed, then connect again at sm_retry_at
 *
 * Every function runs on one thread per core. Pointers that the core returns stay valid until the
 * next call that is not marked "read". Strings are UTF-8 with a length and no terminator.
 * The protocol is docs/PROTOCOL.md.
 *
 * In the browser, a function that returns sm_str takes the address of the result as its first
 * argument, and uint64_t is a BigInt. The module also exports sm_alloc(len) and sm_dealloc(ptr, len). */
#ifndef SMITHERS_CORE_H
#define SMITHERS_CORE_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif

#define SM_ABI 1u

typedef struct sm_core sm_core;
typedef struct { const uint8_t *ptr; size_t len; } sm_str;

enum { SM_OK = 0, SM_E_FRAME = -1, SM_E_ORDER = -2, SM_E_LIMIT = -3, SM_E_MEMORY = -4, SM_E_VERSION = -5 };
enum { SM_LINK_CLOSED = 0, SM_LINK_OPENING = 1, SM_LINK_LIVE = 2 };
enum { SM_SPACE = 0, SM_RUN = 1, SM_VIEW = 2, SM_ASK = 3, SM_AGENT = 4, SM_ROUTE = 5, SM_PLUGIN = 6, SM_TABLES = 7 };

/* Row kinds. 1 is a person's message, 10 to 17 are Markdown blocks, 30 to 34 are whole items. */
enum {
  SM_ROW_YOU = 1,
  SM_ROW_TEXT = 10, SM_ROW_HEADING = 11, SM_ROW_BULLET = 12, SM_ROW_NUMBER = 13,
  SM_ROW_CODE = 14, SM_ROW_QUOTE = 15, SM_ROW_RULE = 16, SM_ROW_TABLE = 17,
  SM_ROW_RUN = 30, SM_ROW_VIEW = 31, SM_ROW_ASK = 32, SM_ROW_NOTE = 33, SM_ROW_TOOL = 34
};
/* LIVE, PENDING and FAILED are on every row of an item. FIRST and LAST are its first and last row.
 * OPEN is a code block whose closing fence has not come. MEASURED stays while a measured row grows:
 * `height` grows by an estimate, and `version` tells when to measure again. */
enum { SM_LIVE = 1, SM_PENDING = 2, SM_FAILED = 4, SM_FIRST = 8, SM_LAST = 16, SM_OPEN = 32, SM_MEASURED = 64 };

/* One drawable row: a Markdown block, or a whole item. 48 bytes. Ranges point into sm_item_text. */
typedef struct {
  uint64_t key;       /* stable for the life of the row: item handle << 20 | block ordinal */
  uint32_t item;      /* item handle */
  uint32_t off, len;  /* content without its Markdown marker */
  uint32_t aux_off;   /* code language */
  uint32_t version;   /* grows when the content or flags change, but not for SM_MEASURED */
  float height;       /* the measured height, or an estimate */
  uint16_t aux_len;
  uint16_t kind, flags;
  uint16_t level;     /* heading level, or list depth from 0. Other blocks: the lists around them */
  uint16_t ordinal;   /* number of an ordered list entry */
  uint16_t reserved[3];
} sm_row;

enum { SM_SPAN_PLAIN = 0, SM_SPAN_BOLD = 1, SM_SPAN_ITALIC = 2, SM_SPAN_CODE = 4, SM_SPAN_LINK = 8, SM_SPAN_STRIKE = 16 };
/* One run of text with one style. off and len are the visible text, url is the link target. */
typedef struct { uint32_t off, len, url_off, url_len, style; } sm_span;

uint32_t sm_abi(void);
sm_core *sm_new(const uint8_t client[16]);
void sm_free(sm_core *core);

/* Connection */
int32_t sm_opened(sm_core *core, const uint8_t *token, size_t token_len);
void sm_closed(sm_core *core, uint64_t now_ms, uint32_t random);
int32_t sm_ingest(sm_core *core, const uint8_t *frame, size_t len); /* below 0: close the socket */
size_t sm_next_out(sm_core *core, const uint8_t **frame);           /* 0: nothing to send */
uint64_t sm_retry_at(const sm_core *core);                          /* read. 0: no retry is due */
uint32_t sm_link(const sm_core *core);                              /* read */

/* Intent. sm_op returns the operation's handle, or 0 when memory or a limit stops it.
 * sm_say also draws the message at once, before the host answers. It sends the operation `say` with
 * {scope, text, via}, and the host's item with that operation id as `cid` takes the place of the row.
 * The JSON of a row that waits or failed has "op": the handle.
 * The reply is the whole `done` frame. Read its `ok`. Forget an operation when you have read it.
 * sm_op_forget on a failed say also removes its row. On a waiting one the operation still happens. */
uint32_t sm_op(sm_core *core, const uint8_t *name, size_t name_len, const uint8_t *args, size_t args_len);
uint32_t sm_say(sm_core *core, uint32_t timeline, const uint8_t *text, size_t len, const uint8_t *via, size_t via_len);
int32_t sm_op_result(const sm_core *core, uint32_t op, sm_str *reply); /* read. 1 done, 0 waiting, -1 unknown */
void sm_op_forget(sm_core *core, uint32_t op);

/* Tables, as JSON. Order: `at` descending, then id. */
uint64_t sm_rev(const sm_core *core);                       /* read. Grows with every visible change */
uint64_t sm_table_rev(const sm_core *core, uint32_t table); /* read */
uint32_t sm_count(const sm_core *core, uint32_t table);     /* read */
int32_t sm_row_at(const sm_core *core, uint32_t table, uint32_t index, sm_str *id, sm_str *json, uint64_t *rev); /* read */
int32_t sm_row_find(const sm_core *core, uint32_t table, const uint8_t *id, size_t id_len, sm_str *json, uint64_t *rev); /* read */
sm_str sm_welcome(const sm_core *core);                     /* read. The last welcome frame */

/* Timelines. One per open conversation or step log. The host allows 64 at a time. */
uint32_t sm_timeline(sm_core *core, const uint8_t *scope, size_t len); /* opens or returns it, and watches. 0: a limit */
void sm_timeline_close(sm_core *core, uint32_t timeline);
int32_t sm_timeline_more(sm_core *core, uint32_t timeline);            /* 1: a page was asked for or is on its way. 0: no more */
const sm_row *sm_rows(const sm_core *core, uint32_t timeline, uint32_t *count); /* read */
void sm_measured(sm_core *core, uint32_t timeline, uint64_t key, float height);
void sm_width_changed(sm_core *core, uint32_t timeline);               /* forgets every measured height */
double sm_height(const sm_core *core, uint32_t timeline);              /* read */
double sm_row_y(const sm_core *core, uint32_t timeline, uint32_t row); /* read */
uint32_t sm_row_at_y(const sm_core *core, uint32_t timeline, double y);/* read. Clamped to the last row */
int64_t sm_row_index(const sm_core *core, uint32_t timeline, uint64_t key); /* read. -1: gone */

/* Items. sm_spans returns how many spans it wrote. When that is `cap`, text may be missing: call it
 * again with more room. Any range of a row works, for example one cell of a table. The core does not
 * judge a URL, so check its scheme before you open it. */
sm_str sm_item_text(const sm_core *core, uint32_t item); /* read */
sm_str sm_item_json(const sm_core *core, uint32_t item); /* read */
uint32_t sm_spans(const sm_core *core, uint32_t item, uint32_t off, uint32_t len, sm_span *out, uint32_t cap); /* read */

#ifdef __cplusplus
}
#endif
#endif
