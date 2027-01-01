#ifndef PORT4234_H
#define PORT4234_H
#include <stdint.h>

// engine: 0 = tuned SQLite, 1 = memory-mapped snapshot + log.
int32_t port4234_seed(int32_t engine, const char *dir, uint32_t rows);
// Nanoseconds to open, read and decode the first inbox page.
// -1 = error, -2 = page differs from the oracle, -3 = unknown engine.
int64_t port4234_first_page_ns(int32_t engine, const char *dir, uint32_t rows);

#endif
