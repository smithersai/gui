/* Uses the core like the Mac app does: through the header and the archive only. */
#include "smithers_core.h"
#include <math.h>
#include <stdio.h>
#include <string.h>

_Static_assert(sizeof(sm_row) == 48, "row size");
_Static_assert(offsetof(sm_row, item) == 8 && offsetof(sm_row, off) == 12 && offsetof(sm_row, len) == 16, "row head");
_Static_assert(offsetof(sm_row, aux_off) == 20 && offsetof(sm_row, version) == 24 && offsetof(sm_row, height) == 28, "row middle");
_Static_assert(offsetof(sm_row, aux_len) == 32 && offsetof(sm_row, kind) == 34 && offsetof(sm_row, flags) == 36, "row tail");
_Static_assert(offsetof(sm_row, level) == 38 && offsetof(sm_row, ordinal) == 40, "row end");
_Static_assert(sizeof(sm_span) == 20 && offsetof(sm_span, style) == 16, "span");

static int failures;
#define CHECK(x) ((x) ? (void)0 : (void)(failures++, fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #x)))

static const uint8_t *u(const char *text) { return (const uint8_t *)text; }
static int32_t feed(sm_core *core, const char *frame) { return sm_ingest(core, u(frame), strlen(frame)); }
static int is(sm_str have, const char *want) { return have.len == strlen(want) && memcmp(have.ptr, want, have.len) == 0; }
static int next_is(sm_core *core, const char *part) {
  const uint8_t *frame = NULL;
  size_t len = sm_next_out(core, &frame);
  return len >= strlen(part) && memcmp(frame, part, strlen(part)) == 0;
}

int main(void) {
  uint8_t client[16] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16};
  const uint8_t *frame = NULL;
  CHECK(sm_abi() == SM_ABI);
  sm_core *core = sm_new(client);
  CHECK(core != NULL && sm_link(core) == SM_LINK_CLOSED && sm_retry_at(core) == 0);
  CHECK(feed(core, "{}") == SM_E_ORDER);
  CHECK(sm_opened(core, u("token"), 5) == SM_OK && sm_link(core) == SM_LINK_OPENING);
  CHECK(next_is(core, "{\"t\":\"hello\",\"v\":1,\"client\":\"01020304-0506-0708-090a-0b0c0d0e0f10\""));
  CHECK(sm_next_out(core, &frame) == 0);
  CHECK(feed(core, "{\"t\":\"welcome\",\"v\":9,\"epoch\":\"e\",\"cursor\":1}") == SM_E_VERSION);
  CHECK(feed(core, "{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e\",\"cursor\":1}") == SM_OK && sm_link(core) == SM_LINK_LIVE);
  CHECK(is(sm_welcome(core), "{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e\",\"cursor\":1}"));
  uint64_t rev = sm_rev(core);
  CHECK(feed(core, "{\"t\":\"rows\",\"cursor\":1,\"full\":true,\"put\":[[\"run\",\"r_1\",4,{\"at\":1}],[\"run\",\"r_2\",5,{\"at\":2}]]}") == SM_OK);
  CHECK(sm_rev(core) > rev && sm_table_rev(core, SM_RUN) > 0 && sm_table_rev(core, 99) == 0);
  CHECK(feed(core, "nonsense") == SM_E_FRAME);
  CHECK(feed(core, "{\"t\":\"rows\",\"cursor\":9}") == SM_E_ORDER);

  sm_str id, json;
  uint64_t row_rev = 0;
  CHECK(sm_count(core, SM_RUN) == 2 && sm_count(core, SM_SPACE) == 0 && sm_count(core, SM_TABLES) == 0);
  CHECK(sm_row_at(core, SM_RUN, 0, &id, &json, &row_rev) == 1 && is(id, "r_2") && is(json, "{\"at\":2}") && row_rev == 5);
  CHECK(sm_row_at(core, SM_RUN, 2, &id, &json, &row_rev) == 0);
  CHECK(sm_row_find(core, SM_RUN, u("r_1"), 3, &json, NULL) == 1 && is(json, "{\"at\":1}"));
  CHECK(sm_row_find(core, SM_RUN, u("r_9"), 3, &json, NULL) == 0);

  uint32_t timeline = sm_timeline(core, u("s_1"), 3), count = 99;
  CHECK(timeline != 0 && next_is(core, "{\"t\":\"watch\",\"scope\":\"s_1\""));
  CHECK(sm_rows(core, timeline, &count) != NULL || count == 0);
  CHECK(sm_rows(core, 12345, &count) == NULL && count == 0);
  CHECK(feed(core, "{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_5\",1,{\"n\":5,\"kind\":\"say\",\"live\":true},"
                   "\"# Head\\n\\n2. a **b**\\n\\n```c\\nx\"]],\"more\":true}") == SM_OK);
  const sm_row *rows = sm_rows(core, timeline, &count);
  CHECK(count == 3);
  CHECK(rows[0].kind == SM_ROW_HEADING && rows[0].level == 1 && rows[0].flags == (SM_LIVE | SM_FIRST));
  CHECK(rows[1].kind == SM_ROW_NUMBER && rows[1].ordinal == 2 && rows[1].key == (((uint64_t)rows[1].item << 20) | 1));
  CHECK(rows[2].kind == SM_ROW_CODE && rows[2].flags == (SM_LIVE | SM_LAST | SM_OPEN) && rows[2].aux_len == 1);
  sm_str text = sm_item_text(core, rows[1].item);
  CHECK(text.ptr[rows[2].aux_off] == 'c');
  sm_span spans[4];
  CHECK(sm_spans(core, rows[1].item, rows[1].off, rows[1].len, spans, 4) == 2 && spans[1].style == SM_SPAN_BOLD);
  CHECK(sm_spans(core, rows[1].item, rows[1].off, rows[1].len, spans, 1) == 1);
  CHECK(is(sm_item_json(core, rows[0].item), "{\"n\":5,\"kind\":\"say\",\"live\":true}"));
  CHECK(sm_item_text(core, 0).len == 0 && sm_item_json(core, 77).len == 0);

  uint64_t key = rows[1].key;
  sm_measured(core, timeline, key, 40.5f);
  CHECK(sm_rows(core, timeline, &count)[1].flags & SM_MEASURED);
  CHECK(sm_row_y(core, timeline, 2) - sm_row_y(core, timeline, 1) == 40.5);
  CHECK(sm_row_at_y(core, timeline, sm_row_y(core, timeline, 1) + 1) == 1 && sm_row_at_y(core, timeline, 1e9) == 2);
  CHECK(sm_height(core, timeline) == sm_row_y(core, timeline, 3));
  CHECK(sm_row_index(core, timeline, key) == 1 && sm_row_index(core, timeline, key + 9) == -1);
  sm_width_changed(core, timeline);
  CHECK(!(sm_rows(core, timeline, &count)[1].flags & SM_MEASURED));
  CHECK(sm_timeline_more(core, timeline) == 1 && next_is(core, "{\"t\":\"watch\",\"scope\":\"s_1\",\"before\":5"));

  CHECK(sm_op(core, u("x"), 1, u("[]"), 2) == 0);
  uint32_t op = sm_op(core, u("x"), 1, u("{}"), 2);
  sm_str reply;
  CHECK(op != 0 && sm_op_result(core, op, &reply) == 0 && sm_op_result(core, 99, &reply) == -1);
  uint32_t say = sm_say(core, timeline, u("hi"), 2, u("mac"), 3);
  rows = sm_rows(core, timeline, &count);
  CHECK(say != 0 && count == 4 && rows[3].kind == SM_ROW_YOU && rows[3].flags == (SM_PENDING | SM_FIRST | SM_LAST));
  CHECK(next_is(core, "{\"t\":\"op\",\"id\":\"0102030405060708090a0b0c0d0e0f10-1\",\"name\":\"x\""));
  CHECK(feed(core, "{\"t\":\"done\",\"id\":\"0102030405060708090a0b0c0d0e0f10-1\",\"ok\":true}") == SM_OK);
  CHECK(sm_op_result(core, op, &reply) == 1 && reply.len > 0);
  sm_op_forget(core, op);
  CHECK(sm_op_result(core, op, &reply) == -1);
  CHECK(feed(core, "{\"t\":\"done\",\"id\":\"0102030405060708090a0b0c0d0e0f10-2\",\"ok\":false}") == SM_OK);
  CHECK(sm_rows(core, timeline, &count)[3].flags & SM_FAILED);

  sm_timeline_close(core, timeline);
  CHECK(sm_rows(core, timeline, &count) == NULL);
  sm_closed(core, 1000, 0);
  CHECK(sm_link(core) == SM_LINK_CLOSED && sm_retry_at(core) == 1000);
  sm_free(core);
  sm_free(NULL);
  if (failures == 0) puts("abi: every function of the header works from C");
  return failures != 0;
}
