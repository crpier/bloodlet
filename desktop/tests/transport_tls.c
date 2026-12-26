#include "radio.h"
#define BLOODLET_CHANNEL_IMPL
#include "channel.h"
#include <stdio.h>
#include <string.h>
#include <gio/gio.h>

static uint64_t clock_tick(void *context, double offset, uint64_t revision, uint64_t until,
                           const uint8_t *session, size_t length) {
    if (length) {
        if (length != 4 || memcmp(session, "test", 4) || offset != 1000 || revision != 2 || until != 50000)
            return 0;
        ++*(unsigned *)context;
    }
    return 100;
}

int main(int argc, char **argv) {
    if (argc != 2 && argc != 3) return 1;
    if (argc == 3) {
        GTlsDatabase *db = g_tls_file_database_new(argv[2], NULL);
        if (!db) return 7;
        g_tls_backend_set_default_database(g_tls_backend_get_default(), db);
        g_object_unref(db);
    }
    const uint8_t *base = (const uint8_t *)argv[1];
    const uint8_t id[] = "test", query[] = "at=1";
    uint8_t cue[16384], body[60000];
    unsigned grants = 0;
    BloodletChannel channel = {&grants, clock_tick};
    uint32_t status = bl_control((uintptr_t)&channel, 0, 1, base, strlen(argv[1]), id, 4, NULL, 0);
    if (blood_last_trap_code()) return 2;
    if (grants != (status == 4003 ? 3 : 0)) return 4;
    int32_t bytes = bl_fetch_music(0, base, strlen(argv[1]), id, 4, NULL, 0, id, 4, query, 4,
                                   cue, sizeof cue, body, sizeof body);
    if (blood_last_trap_code()) return 3;
    uint8_t directory[524288], auth[128];
    const uint8_t route[] = "/api/stations";
    int challenge = bl_resource(0, base, strlen(argv[1]), route, sizeof route - 1, NULL, 0,
                                directory, sizeof directory);
    int n = bl_basic((const uint8_t *)"u", 1, (const uint8_t *)"p", 1, auth, sizeof auth);
    if (n != 10) return 5;
    int signed_in = bl_resource(0, base, strlen(argv[1]), route, sizeof route - 1, auth, n, directory, sizeof directory);
    if (signed_in && (signed_in != 2 || memcmp(directory, "[]", 2))) return 6;
    printf("%u %d %d %d\n", status, bytes, challenge, signed_in);
    return 0;
}
