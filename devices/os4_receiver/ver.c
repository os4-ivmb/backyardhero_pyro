// Override the generic Arduino ESP-IDF app descriptor. Keep C linkage.
#include <stdint.h>
#include "firmware_version.h"
#include "esp_app_desc.h"

#ifndef IDF_VER
#define IDF_VER ""
#endif

#if defined(__APPLE__) && defined(CONFIG_IDF_TARGET_LINUX)
__attribute__((section("__RODATA_DESC,.rodata_desc")))
#else
__attribute__((section(".rodata_desc")))
#endif
const esp_app_desc_t esp_app_desc = {
    .magic_word = ESP_APP_DESC_MAGIC_WORD,
    .secure_version = 0,
    .reserv1 = {0, 0},
    .version = "byh-receiver " FW_STR(FW_VERSION),
    .project_name = "os4_receiver",
    .time = __TIME__,
    .date = __DATE__,
    .idf_ver = IDF_VER,
};

#include <stdbool.h>

// Override Arduino's weak hook so setup can verify the hardware first.
bool verifyRollbackLater(void) {
    return true;
}
