// Shift wall time only. Network timeouts and elapsed execution time use the real monotonic clock.
#define _GNU_SOURCE
#include <stdlib.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static time_t offset;

__attribute__((constructor)) static void init_offset(void) {
    const char *value = getenv("BAYN_REPLAY_OFFSET_SECONDS");
    if (value) offset = strtoll(value, NULL, 10);
}

int clock_gettime(clockid_t id, struct timespec *ts) {
    int rc = syscall(SYS_clock_gettime, id, ts);
    if (rc == 0 && id == CLOCK_REALTIME) ts->tv_sec += offset;
    return rc;
}

int gettimeofday(struct timeval *tv, void *tz) {
    int rc = syscall(SYS_gettimeofday, tv, tz);
    if (rc == 0) tv->tv_sec += offset;
    return rc;
}

time_t time(time_t *out) {
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts)) return -1;
    if (out) *out = ts.tv_sec;
    return ts.tv_sec;
}
