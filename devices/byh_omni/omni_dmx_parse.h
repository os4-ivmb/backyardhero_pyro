#pragma once

#include <string.h>
#include "omni_proto_ext.h"

// Shared by the dongle line parser and the receiver's USB bench commands.
// Parse before narrowing. A partially numeric token must never become a
// valid position, level, address or time.
inline bool nextDecimal(const char*& cursor, uint32_t limit, uint32_t& value) {
  while (*cursor == ' ') ++cursor;
  if (*cursor < '0' || *cursor > '9') return false;
  value = 0;
  do {
    uint32_t digit = *cursor++ - '0';
    if (value > limit / 10 || (value == limit / 10 && digit > limit % 10)) return false;
    value = value * 10 + digit;
  } while (*cursor >= '0' && *cursor <= '9');
  if (*cursor && *cursor != ' ') return false;
  while (*cursor == ' ') ++cursor;
  return true;
}

inline int dmxNibble(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

inline bool dmxParseHex(const char *s, uint8_t *out, uint8_t limit, uint8_t &len) {
  len = 0;
  while (*s) {
    if (len >= limit) return false;
    int hi = dmxNibble(*s++), lo = dmxNibble(*s++);
    if (hi < 0 || lo < 0) return false;
    out[len++] = (hi << 4) | lo;
  }
  return len != 0;
}

inline bool dmxParseUid(const char *s, uint8_t *out) {
  if (!strcmp(s, "0")) {
    memset(out, 0, 6);
    return true;
  }
  uint8_t n;
  return dmxParseHex(s, out, 6, n) && n == 6;
}

// args starts at the channel. out has room for the header + maxValues.
// Only the radio (and receiver bench) limit the size of a single command.
// The repeat form transports a single byte for up to 256 channels.
inline bool dmxParseSet(const char *args, uint8_t maxValues, uint8_t id,
                        uint8_t *out, uint8_t &len) {
  uint32_t channel, fade, hold, count;
  if (!nextDecimal(args, 512, channel) || !channel ||
      !nextDecimal(args, 655350, fade) || !nextDecimal(args, 655350, hold)) return false;
  uint8_t kind = 0, n;
  uint8_t *values = out + sizeof(DmxSetMessage);
  const char *star = strchr(args, '*');
  if (star) {
    if (star != args + 2 || !maxValues || star[1] < '0' || star[1] > '9') return false;
    int hi = dmxNibble(args[0]), lo = dmxNibble(args[1]);
    args = star + 1;
    if (hi < 0 || lo < 0 || !nextDecimal(args, 256, count) || !count || *args) return false;
    values[0] = (hi << 4) | lo;
    n = 1;
    kind = 1;
  } else {
    if (args[0] == 'w' && args[1] == ':') {
      args += 2;
      kind = 2;
    }
    if (!dmxParseHex(args, values, maxValues, n) || (kind == 2 && (n & 1))) return false;
    count = n;
  }
  if (channel - 1 + count > 512) return false;
  DmxSetMessage msg = {DMX_SET, id, (uint16_t)((kind << 9) | (channel - 1)),
                       (uint16_t)(fade / 10), (uint16_t)(hold / 10), (uint8_t)(count - 1)};
  memcpy(out, &msg, sizeof(msg));
  len = sizeof(msg) + n;
  return true;
}
