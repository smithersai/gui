// C reference host: a producer thread streams run updates while the "UI" thread
// draws a frame only when woken. Shows the filter a user needs most: which runs
// are waiting for me, in a fleet far larger than the shipped 500-row window.
#define _POSIX_C_SOURCE 200809L
#include "liveview.h"
#include <assert.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

enum { RUNS = 20000, WINDOW = 5, BATCH = 100 };
static const char *const names[] = {"waiting-approval", "failed", "running",
                                    "queued", "finished", "paused"};

typedef struct {
  pthread_mutex_t mu;
  pthread_cond_t cv;
  bool dirty, done;
  unsigned wakes;
} loop_t;

static void on_wake(void *ud) { // producer thread: only schedule a frame
  loop_t *l = ud;
  pthread_mutex_lock(&l->mu);
  l->dirty = true;
  l->wakes++;
  pthread_cond_signal(&l->cv);
  pthread_mutex_unlock(&l->mu);
}

typedef struct { lv_core_t *core; loop_t *loop; } producer_t;

static void *produce(void *arg) {
  producer_t *p = arg;
  for (int i = 0; i < RUNS; i += BATCH) {
    char pk[BATCH][24], json[BATCH][192];
    lv_delta_t d[BATCH];
    for (int j = 0; j < BATCH; j++) {
      int n = i + j, s = n % 1000 == 7 ? 0 : n % 97 == 0 ? 1 : n % 11 == 0 ? 2 : 4;
      size_t pl = (size_t)snprintf(pk[j], sizeof pk[j], "run-%05d", n);
      size_t jl = (size_t)snprintf(json[j], sizeof json[j],
          "{\"run_id\":\"run-%05d\",\"status\":\"%s\",\"updated_at\":%lld,"
          "\"summary\":\"Task %d\"}", n, names[s], 1776000000000LL + n, n);
      d[j] = (lv_delta_t){pk[j], pl, json[j], jl};
    }
    size_t rejected = lv_apply(p->core, d, BATCH);
    assert(rejected == 0);
    (void)rejected;
  }
  pthread_mutex_lock(&p->loop->mu);
  p->loop->done = true;
  pthread_cond_signal(&p->loop->cv);
  pthread_mutex_unlock(&p->loop->mu);
  return NULL;
}

int main(void) {
  loop_t loop = {PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, false, false, 0};
  lv_core_t *core = lv_open(on_wake, &loop);
  if (!core) return 1;
  producer_t p = {core, &loop};
  pthread_t th;
  if (pthread_create(&th, NULL, produce, &p)) return 1;

  lv_query_t q = {.status = LV_WAITING, .first = 0, .count = WINDOW};
  lv_frame_t f = {0};
  lv_row_t rows[WINDOW];
  char text[1024];
  unsigned frames = 0;
  bool done = false;
  while (!done) {
    pthread_mutex_lock(&loop.mu);
    while (!loop.dirty && !loop.done) pthread_cond_wait(&loop.cv, &loop.mu);
    // `done` is only trusted together with the frame drawn after it.
    done = loop.done;
    loop.dirty = false;
    pthread_mutex_unlock(&loop.mu);
    if (lv_frame(core, &q, &f, rows, WINDOW, text, sizeof text) == LV_OK) {
      frames++;
      q.since_revision = f.revision;
    }
  }
  pthread_join(th, NULL);

  printf("%d run updates, %u wakes, %u frames\n", RUNS, loop.wakes, frames);
  printf("Waiting for you: %u   Failed: %u   Running: %u   Finished: %u\n",
         f.counts[LV_WAITING], f.counts[LV_FAILED], f.counts[LV_RUNNING],
         f.counts[LV_FINISHED]);
  for (uint32_t i = 0; i < f.row_count; i++)
    printf("  %.*s  %.*s\n", (int)rows[i].id_len, text + rows[i].id_off,
           (int)rows[i].title_len, text + rows[i].title_off);
  bool ok = f.total == 20 && f.row_count == WINDOW && loop.wakes <= frames + 1 &&
            !memcmp(text + rows[0].id_off, "run-19007", 9);
  lv_close(core);
  puts(ok ? "PASS" : "FAIL");
  return !ok;
}
