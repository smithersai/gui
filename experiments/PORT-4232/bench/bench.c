// Runs on a desktop or, unchanged, on a phone via `adb shell`. Prints one JSON line per size.
#include "../core/lane.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
static double ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (double)t.tv_sec * 1e3 + (double)t.tv_nsec / 1e6; }
static int cmp(const void *a, const void *b) { double x = *(const double *)a, y = *(const double *)b; return (x > y) - (x < y); }
static double pc(double *v, int n, double q) { qsort(v, (size_t)n, sizeof *v, cmp); int i = (int)(q * n); return v[i < n ? i : n - 1]; }
#define DIE(x) do { if (x) { fprintf(stderr, "bench failed: %s\n", #x); return 1; } } while (0)
int main(int c, char **v) {
  const char *dir = c > 1 ? v[1] : "."; int reps = c > 2 ? atoi(v[2]) : 200;
  static const int sizes[] = {10, 500, 5000};
  double *t = malloc(sizeof *t * (size_t)reps); DIE(!t || reps < 1);
  for (int z = 0; z < 3; z++) {
    int n = sizes[z]; char path[600]; snprintf(path, sizeof path, "%s/bench-%s-%d-%d.db", dir, lane_store_name(), (int)getpid(), n);
    size_t cap = (size_t)n * 420 + 16, k = 1; char *j = malloc(cap); DIE(!j); j[0] = '[';
    for (int i = 0; i < n; i++) k += (size_t)snprintf(j + k, cap - k, "%s{\"id\":\"apr_%08d\",\"status\":\"pending\",\"title\":\"Deploy build %d to production\",\"description\":\"%0200d\",\"created_at\":\"2026-12-25T00:00:00Z\"}", i ? "," : "", i, i, i);
    j[k++] = ']';
    lane *l; lane_item o; DIE(lane_open(path, 0, &l));
    double a = ms(); DIE(lane_ingest(l, "acme", "app", j, k, 1)); double ingest = ms() - a; lane_close(l);
    size_t sum = 0;
    for (int r = 0; r < reps; r++) {
      a = ms(); DIE(lane_open(path, 0, &l)); size_t m = lane_count(l);
      for (size_t i = 0; i < m; i++) { lane_get(l, i, &o); sum += strlen(o.title); }
      t[r] = ms() - a; DIE(m != (size_t)n); lane_close(l);
    }
    double o50 = pc(t, reps, .5), o95 = pc(t, reps, .95);
    DIE(lane_open(path, 0, &l));
    for (int r = 0; r < reps; r++) {
      lane_get(l, (size_t)(r % n), &o); char key[128]; snprintf(key, sizeof key, "%s", o.key);
      a = ms(); DIE(lane_decide(l, key, o.rev, 1 + r % 2, 100000 + r)); t[r] = ms() - a;
      if (n <= r) continue;
    }
    double d50 = pc(t, reps, .5), d99 = pc(t, reps, .99);
    lane_close(l); struct stat st; DIE(stat(path, &st));
    printf("{\"store\":\"%s\",\"rows\":%d,\"reps\":%d,\"cold_inbox_ms_p50\":%.3f,\"cold_inbox_ms_p95\":%.3f,\"tap_durable_ms_p50\":%.3f,\"tap_durable_ms_p99\":%.3f,\"ingest_ms\":%.3f,\"file_kb\":%lld,\"check\":%zu}\n",
           lane_store_name(), n, reps, o50, o95, d50, d99, ingest, (long long)st.st_size / 1024, sum);
    free(j);
  }
  free(t); return 0;
}
