// Runs the EXISTING production core (libsmithers, include/smithers.h) through
// the same tasks, unmodified:  current BASE_URL inbox | decide OWNER REPO ID approved|rejected
#include <smithers.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
static volatile int acked, deltas;
static bool creds(void *u, smithers_credentials_s *o) { (void)u; o->bearer = "demo-token"; o->expires_unix_ms = 0; o->refresh_token = NULL; return true; }
static void on_event(void *u, smithers_core_event_tag_e t, const char *p) {
  (void)u;
  if (t == SMITHERS_CORE_EVENT_SHAPE_DELTA) deltas++;
  if (t == SMITHERS_CORE_EVENT_WRITE_ACK) { printf("ack %s\n", p ? p : ""); fflush(stdout); acked = 1; }
}
int main(int c, char **v) {
  if (c < 3) return 2;
  smithers_error_s e = {0};
  smithers_core_t core = smithers_core_new(creds, NULL, &e);
  smithers_core_engine_config_s cfg = {.engine_id = "e1", .base_url = v[1], .shape_proxy_url = v[1], .cache_dir = "."};
  smithers_core_session_t s = core ? smithers_core_connect(core, &cfg, &e) : NULL;
  if (!s) { printf("connect failed %s\n", e.msg ? e.msg : ""); return 1; }
  smithers_core_register_callback(s, on_event, NULL);
  if (!strcmp(v[2], "inbox")) {
    smithers_subscription_t h = smithers_core_subscribe(s, "approvals", "{}", &e);
    smithers_core_pin(s, h);
    usleep(1500 * 1000);
    smithers_string_s r = smithers_core_cache_query(s, "approvals", NULL, 500, 0, &e);
    printf("deltas %d cached %.*s\n", deltas, (int)r.len, r.ptr ? r.ptr : "");
    smithers_string_free(r);
  } else if (c == 7) {
    char b[512];
    snprintf(b, sizeof b, "{\"repo_owner\":\"%s\",\"repo_name\":\"%s\",\"approval_id\":\"%s\",\"decision\":\"%s\"}", v[3], v[4], v[5], v[6]);
    smithers_core_write(s, "approval.decide", b, &e);
    for (int i = 0; i < 300 && !acked; i++) usleep(10000);
    if (!acked) printf("no ack\n");
  }
  smithers_core_disconnect(s);
  smithers_core_free(core);
  return 0;
}
