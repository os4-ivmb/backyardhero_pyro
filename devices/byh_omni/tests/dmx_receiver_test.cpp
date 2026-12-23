// Built by devices/tests/test_omni_dmx.py. The UART stand-in checks the
// sequence of calls and bytes. Only a scope can check physical timing.
#include <algorithm>
#include <cassert>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include <zlib.h>
#include "omni_pins.h"
#include "omni_version.h"

std::string mode;
uint32_t us;
uint32_t millis() { return us / 1000; }
uint32_t micros() { return us; }
void esp_rom_delay_us(unsigned n) { us += n; }
using TickType_t = unsigned;
TickType_t xTaskGetTickCount() { return millis(); }
void vTaskDelay(int n) { us += 1000 * n; }
void vTaskDelayUntil(TickType_t *then, unsigned n) { us = (*then + n) * 1000; }
enum { pdPASS = 1, portMAX_DELAY = -1, portMUX_INITIALIZER_UNLOCKED = 0 };
using portMUX_TYPE = int;
using StaticSemaphore_t = int;
using SemaphoreHandle_t = int*;
int *xSemaphoreCreateMutexStatic(int *p) { *p = 0; return p; }
void xSemaphoreTake(int *p, int) { assert(!(*p)++); }
void xSemaphoreGive(int *p) { assert(!--*p); }
void vSemaphoreDelete(int*) {}
void portENTER_CRITICAL(int *p) { assert(!(*p)++); }
void portEXIT_CRITICAL(int *p) { assert(!--*p); }
#define pdMS_TO_TICKS(n) (n)
#define F(s) s
enum { MALLOC_CAP_INTERNAL = 1, MALLOC_CAP_SPIRAM = 2, MALLOC_CAP_8BIT = 4 };
void *heap_caps_malloc(size_t n, int caps) {
  if (caps & MALLOC_CAP_SPIRAM) {
    assert(n == 131072);
    if (mode == "no-psram") return nullptr;
  } else {
    assert(caps & MALLOC_CAP_INTERNAL);
    if (mode == "no-heap") return nullptr;
  }
  return malloc(n);
}
void heap_caps_free(void *p) { free(p); }
struct {
  uint64_t getEfuseMac() { return 0x010203040506ULL; }
  unsigned getFreeHeap() { return 65536; }
  unsigned getPsramSize() { return mode == "no-psram" ? 0 : 2097152; }
  unsigned getFreePsram() { return mode == "no-psram" ? 0 : 1966080; }
} ESP;
struct {
  std::string input, output;
  int available() { return !input.empty(); }
  int read() { int ch = input.front(); input.erase(0, 1); return ch; }
  void println(const char *s) { output = s; }
  template<typename... A> void printf(const char *fmt, A... args) {
    char line[400];
    snprintf(line, sizeof(line), fmt, args...);
    output = line;
  }
} Serial;

using uart_port_t = int;
using gpio_num_t = int;
struct uart_dev_t {} uart;
struct uart_config_t { int baud_rate, data_bits, parity, stop_bits, flow_ctrl, source_clk; };
enum { UART_NUM_1 = 1, UART_DATA_8_BITS = 8, UART_PARITY_DISABLE = 0, UART_STOP_BITS_2 = 2,
       UART_HW_FLOWCTRL_DISABLE = 0, UART_SCLK_APB = 4, UART_SIGNAL_TXD_INV, UART_PIN_NO_CHANGE,
       UART_LL_FIFO_DEF_LEN = 128, ESP_OK = 0, RF24_FIFO_EMPTY = 0 };
bool de, installed, interrupts;
uint32_t lowAt, highAt;
std::vector<uint8_t> wire, rx;
OmniPinSet board;
const OmniPinSet *omniPins = &board;
void gpio_set_level(int pin, int level) { assert(pin == 10); de = level; }
int uart_param_config(int port, uart_config_t *cfg) {
  assert(!de && port == 1 && cfg->baud_rate == 250000 && cfg->data_bits == 8 &&
         cfg->parity == 0 && cfg->stop_bits == 2 && cfg->source_clk == UART_SCLK_APB);
  return 0;
}
int uart_set_pin(int, int tx, int rxPin, int, int) {
  assert(tx == 7 && rxPin == (mode == "sx" ? 13 : 12)); return 0;
}
int uart_driver_install(int, int r, int t, int, void*, int) {
  assert(!de && r >= 1024 && t >= 1024);
  installed = mode != "no-uart";
  return installed ? 0 : -1;
}
int uart_set_rx_timeout(int, int) { return 0; }
bool uart_is_driver_installed(int) { return installed; }
void uart_driver_delete(int) { installed = false; }
int xTaskCreate(void (*)(void*), const char *name, int, void*, int priority, void*) {
  assert(de && installed && !strcmp(name, "dmx_tx") && priority == 5);
  return mode != "no-task";
}
uart_dev_t *UART_LL_GET_HW(int) { return &uart; }
void uart_flush_input(int) { rx.clear(); }
void uart_enable_rx_intr(int) { interrupts = true; }
void uart_disable_rx_intr(int) { interrupts = false; }
void uart_set_line_inverse(int, int mask) {
  assert(de && !interrupts);
  if (mask) { lowAt = us; wire.clear(); rx.push_back(0); }
  else { highAt = us; assert(us - lowAt == 200); }
}
void uart_ll_rxfifo_rst(uart_dev_t*) { rx.clear(); }
void uart_ll_write_txfifo(uart_dev_t*, const uint8_t *p, size_t n) {
  assert(de && !interrupts && rx.empty() && us - highAt == 20 && n <= 128);
  wire.assign(p, p+n);
  rx = wire;
}
void uart_write_bytes(int, const uint8_t *p, size_t n) {
  assert(interrupts && de);
  wire.insert(wire.end(), p, p+n);
  rx = wire;
}
int uart_read_bytes(int, uint8_t *p, size_t n, int) {
  n = std::min(n, rx.size());
  std::copy_n(rx.begin(), n, p);
  rx.erase(rx.begin(), rx.begin()+n);
  return n;
}
int uart_ll_get_txfifo_len(uart_dev_t*) { return 128; }
bool uart_ll_is_tx_idle(uart_dev_t*) { return true; }
int uart_wait_tx_done(int, unsigned) { return 0; }
enum { UART_INTR_FRAM_ERR = 1, UART_INTR_BRK_DET = 2, UART_INTR_GLITCH_DET = 4 };
bool collision;
int uart_ll_get_intr_ena_status(uart_dev_t*) { return 3; }
void uart_ll_disable_intr_mask(uart_dev_t*, unsigned) {}
void uart_ll_ena_intr_mask(uart_dev_t*, unsigned mask) { assert(mask == 3); }
void uart_ll_clr_intsts_mask(uart_dev_t*, unsigned) {}
int uart_ll_get_intraw_mask(uart_dev_t*) { return collision ? UART_INTR_FRAM_ERR : 0; }
size_t uart_ll_get_rxfifo_len(uart_dev_t*) { assert(!de && !interrupts); return rx.size(); }
void uart_ll_read_rxfifo(uart_dev_t*, uint8_t *out, size_t n) { uart_read_bytes(1, out, n, 0); }

#include "omni_dmx.cpp"

#define DBG_PRINT(...)
#define DBG_PRINTLN(...)
uint64_t showStartTime, timePaused, showPauseTimeAcc;
bool isPlaying, isPaused, startReady, loadComplete, fireChanged, targetFiring[128];
bool noBoardsDetected = true, configResponsePending, lastAckPayloadValid;
uint8_t detectedBoards = 0;
int currentShowId, expectedTargets, beatFlashCount, NUM_BOARDS = 1;
int boardVersion = 12, NODE_ID = 0x1234, fireDurationMs = 200;
int rfChannel, rfSystemId, radioKind, BOARD_TYPE = 1;
const char *RECEIVER_IDENT = "RX4660";
uint32_t lastAckPayloadRefresh, lastCmdReceivedMs;
constexpr unsigned ACK_PAYLOAD_REFRESH_MS = 250;
struct { uint32_t buildMaxUs, cfgHold, loadsSame; } rft;
struct {
  bool available(uint8_t*) { return false; }
  int isFifo(bool) { return RF24_FIFO_EMPTY; }
  void flush_tx() { assert(!configResponsePending); }
} radio;
std::vector<uint8_t> ack;
bool radioLoadReply(const void *p, uint8_t n) {
  const uint8_t *b = (const uint8_t*)p;
  ack.assign(b, b+n);
  return true;
}
bool isDmxReceiver() { return true; }
bool isSx() { return mode == "sx"; }
namespace omni_sx { int effectiveChannel(int ch) { return ch; } }
uint64_t getSynchronizedTime() { return millis(); }
uint8_t calculateBatteryLevel() { return 100; }
int txPowerAppliedDbm() { return 0; }
int rfRxGainNow() { return 0; }
void zeroTargets() { assert(false); }
void refreshFiring() { assert(false); }
uint8_t *inputSnapshot() { assert(false); }
#include "controls.h"

void command(uint8_t type) {
  GenericMessage m{type};
  handleGeneric(&m, sizeof(m));
}
void frame(unsigned ms, uint8_t first, uint8_t last = 0) {
  us = ms * 1000;
  runDmxLoop();
  omni_dmx::sendFrame();
  assert(wire.size() == 513 && wire[0] == 0 && wire[1] == first && wire[512] == last);
  assert(std::all_of(wire.begin()+2, wire.end()-1, [](uint8_t v) { return v == 0; }));
}

int main(int argc, char **argv) {
  assert(argc == 2);
  mode = argv[1];
  board.contIn = isSx() ? 13 : 12;
  assert(omni_dmx::handleUsb("DMXSTAT", false, false) && Serial.output == "ERR not a DMX receiver");
  assert(!omni_dmx::handleUsb("dmxset RX1 1 0 0 ff", false, false));
  if (!omni_dmx::start()) {
    assert(mode == "no-uart" || mode == "no-heap" || mode == "no-task");
    assert(!de && !installed && omni_dmx::status().fault == DMX_DRIVER);
    return 0;
  }
  assert(mode == "nrf" || mode == "sx" || mode == "no-psram");
  frame(0, 0);
  DmxReadback monitor;
  for (int i = 1; i <= 10; ++i) {
    rx = wire; rx[512] ^= 1;
    assert(omni_dmx::checkFrame(monitor) == (i == 10 ? DMX_LINE : 0));
  }
  for (int i = 1; i <= 10; ++i)
    assert(omni_dmx::checkFrame(monitor) == (i == 10 ? 3 : 1));
  for (int i = 1; i <= 40; ++i) {
    rx = wire; rx.push_back(99);
    assert(omni_dmx::checkFrame(monitor) == (i == 40 ? 0 : 3));
  }
  char *line = omni_dmx::usbBuffer();
  Serial.input = std::string(300, 'x') + "DMXSET 1 0 0 ff\nDMXSET 512 0 0 7e\n";
  assert(!readSerialLine(line, omni_dmx::USB_CAP));
  assert(readSerialLine(line, omni_dmx::USB_CAP) && omni_dmx::handleUsb(line, true, false));
  refreshAckPayload(false);
  assert(ack[29] == 0);
  frame(20, 0, 126);
  serviceAckRefresh();
  assert(ack[29] == 1);
  assert(omni_dmx::handleUsb("DMXSTAT", true, false));
  assert(Serial.output.find(mode == "no-psram" ? "show_buffer=0" : "show_buffer=131072") != std::string::npos);

  uint8_t data[] = {DMX_LOAD_DATA, 17, 0, 0, 0,0,0,0, 10,0, 0,0, 0,200};
  uint32_t crc = crc32(0, data+4, sizeof(data)-4);
  DmxLoadBeginMessage begin{DMX_LOAD_BEGIN, 1, 17, 41, 10, crc,
                            uint8_t(isSx() ? DMX_PIECE_SX : DMX_PIECE_NRF), 0, 0};
  DmxLoadCommitMessage commit{DMX_LOAD_COMMIT, 0, 17, crc};
  assert(!handleDmxFrame((const uint8_t*)&begin, sizeof(begin)-1) && !currentShowId);
  assert(!handleDmxFrame((const uint8_t*)&begin, sizeof(begin)));
  if (mode == "no-psram") {
    assert(omni_dmx::status().loadError == DMX_NO_MEMORY && receiverIdleForOta());
    frame(45, 0, 126);
    command(GENERIC_STOP);
    frame(50, 0);
    return 0;
  }
  assert(currentShowId == 41 && !loadComplete && !receiverIdleForOta());
  assert(!handleDmxFrame(data, sizeof(data)));
  command(GENERIC_STOP);
  frame(45, 0);
  assert(omni_dmx::status().nextSeq == 1);
  assert(!handleDmxFrame((const uint8_t*)&commit, sizeof(commit)) && loadComplete);
  assert(!receiverIdleForOta());
  DmxRdmMessage find{DMX_RDM, 7, RDM_FIND, 0, {}, 0, 0, 0};
  assert(handleDmxFrame((uint8_t*)&find, sizeof(find)));
  refreshAckPayload(true);
  assert(ack.size() == 6 && ack[0] == DMX_RDM_REPLY && ack[3] == RDM_NOT_NOW && rft.cfgHold == 1);
  configResponsePending = false;
  refreshAckPayload(false);
  assert(ack.size() == 32 && ack[14] == STATE_FLAG_DMX && ack[15] == DMX_LOADED && ack[31] == 0x12);
  ReceiverConfigResponseMessage cfg;
  buildConfigResponse(&cfg);
  assert(!cfg.cuesAvailable && !cfg.numBoards && !(cfg.reserved[3] & RX_CAP_BEAT_FLASH));

  ShowStartMessage start{SHOW_START, 100, 0, 41};
  handleShowStart(&start);
  command(GENERIC_PLAY);
  frame(125, 50);
  command(GENERIC_PAUSE);
  frame(175, 50);
  assert(omni_dmx::status().state == DMX_PAUSED);
  command(GENERIC_PLAY);
  frame(200, 100);
  frame(260, 200);
  assert(!currentShowId && !isPlaying && !startReady && receiverIdleForOta());
  command(GENERIC_RESET);
  frame(265, 0);
  ++find.id;
  assert(handleDmxFrame((uint8_t*)&find, sizeof(find)) && ack[3] == RDM_WORKING);
  assert(omni_dmx::status().flags & 2);
  RdmPacket packet;
  auto &rdm = omni_dmx::rt->rdm;
  assert(rdm.next(millis(), packet) && packet.broadcast);
  omni_dmx::exchange(packet);
  assert(de && interrupts && rdm.next(millis(), packet) && packet.search);
  assert(packet.data[30] == 0xff);
  collision = true;  // bad framing without a readable byte must split the range
  omni_dmx::exchange(packet);
  assert(de && interrupts && rdm.next(millis(), packet) && packet.data[30] == 0x7f);
  command(GENERIC_STOP);
  assert(!(omni_dmx::status().flags & 2));
}
