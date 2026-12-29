/*
 * DinoForgeOS ELF64 `.dinoforge.app` metadata section (`DinoAppMetaV1`, 232 bytes).
 */
#include <stdint.h>

typedef struct __attribute__((packed, aligned(8))) DinoAppMetaV1 {
    uint8_t  magic[4];
    uint16_t version;
    uint16_t flags;
    uint8_t  id[32];
    uint8_t  display_name[32];
    uint8_t  category[16];
    uint8_t  publisher_id[32];
    uint8_t  publisher_pubkey_sha256[32];
    uint32_t icon_builtin_id;
    uint32_t accent_rgba;
    uint8_t  requested_services[64];
    uint64_t declared_caps;
} DinoAppMetaV1;

_Static_assert(sizeof(DinoAppMetaV1) == 232, "DinoAppMetaV1 must be 232 bytes");

__attribute__((section(".dinoforge.app"), used, retain, aligned(8)))
const DinoAppMetaV1 DINOFORGE_APP_META = {
    .magic = { 'D', 'F', 'A', 'P' },
    .version = 1u,
    .flags = 1u, /* APP_FLAG_PIN_DOCK */
    .id = "org.dinoforge.vscode",
    .display_name = "VS Code",
    .category = "development",
    .publisher_id = "org.dinoforge",
    .publisher_pubkey_sha256 = { 0 },
    .icon_builtin_id = 10u, /* ICON_STUDIO */
    .accent_rgba = 0x007ACCFFu,
    .requested_services = "fs,ipc,window,proc,gpu",
    .declared_caps = (1ULL << 0)  /* CAP_FS */
                   | (1ULL << 2)  /* CAP_GPU */
                   | (1ULL << 3)  /* CAP_IPC */
                   | (1ULL << 7)  /* CAP_DISPLAY */
                   | (1ULL << 8)  /* CAP_INPUT */
                   | (1ULL << 10) /* CAP_PROC */
};
