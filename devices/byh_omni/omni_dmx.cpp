#include "omni_dmx.h"

#include <Arduino.h>
#include <driver/uart.h>
#include <driver/gpio.h>
#include <esp_heap_caps.h>
#include <esp_rom_sys.h>
#include <hal/uart_ll.h>
#include <new>
#include "omni_dmx_engine.h"
#include "omni_dmx_line.h"
#include "omni_dmx_parse.h"
#include "omni_pins.h"
#include "omni_rdm.h"

namespace omni_dmx {
namespace {
constexpr uart_port_t Port = UART_NUM_1;
constexpr gpio_num_t DriverEnable = (gpio_num_t)SHIFT_OUT_CLOCK;
constexpr unsigned FrameBytes = 513;
constexpr unsigned PeriodMs = 25;
constexpr unsigned StackBytes = 3072;

// All sizeable data exists only on a provisioned DMX receiver. The engine
// writes staged, the main loop publishes a snapshot, and the task owns sent
// through the following read-back. The start code stays zero.
struct Runtime {
  uint8_t staged[512] = {}, published[FrameBytes] = {}, sent[FrameBytes] = {};
  DmxEngine engine;
  const bool haveShowBuffer;
  OmniRdm rdm;
  StaticSemaphore_t storage;
  SemaphoreHandle_t rdmLock;
  DmxState rdmState = DMX_EMPTY;
  portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
  uint8_t fault = 0, fps = 0;
  uint32_t lastPublish = 0, maxGap = 0;
  char serialLine[USB_CAP];
  bool benchPending = false;
  uint8_t benchId = 0, printIndex = 0, printCount = 0;
  uint32_t printRevision = 0;

  explicit Runtime(uint8_t *show) : engine(show, staged), haveShowBuffer(show != nullptr),
      rdmLock(xSemaphoreCreateMutexStatic(&storage)) {}
};
Runtime *rt = nullptr;

// The lock covers only portable state-machine calls, never wire time,
// serial printing, PSRAM access or validation of a show.
struct RdmGuard {
  RdmGuard() { xSemaphoreTake(rt->rdmLock, portMAX_DELAY); }
  ~RdmGuard() { xSemaphoreGive(rt->rdmLock); }
};

void publish() {
  uint32_t now = millis();
  if (rt->lastPublish && now - rt->lastPublish > rt->maxGap) rt->maxGap = now - rt->lastPublish;
  rt->lastPublish = now;
  portENTER_CRITICAL(&rt->mux);
  memcpy(rt->published + 1, rt->staged, 512);
  portEXIT_CRITICAL(&rt->mux);
}

// Enter with idle TX. Block delivery of the break's spurious RX byte to
// the driver's ring. Put the start code directly in the FIFO so a radio
// preemption cannot stretch the mark after break. An entire RDM request
// fits in the FIFO, but a full universe uses the driver's buffered TX.
void beginPacket(const uint8_t *bytes, size_t count) {
  uart_dev_t *hw = UART_LL_GET_HW(Port);
  uart_flush_input(Port);
  uart_disable_rx_intr(Port);
  uart_set_line_inverse(Port, UART_SIGNAL_TXD_INV);
  esp_rom_delay_us(200);
  portENTER_CRITICAL(&rt->mux);
  uart_set_line_inverse(Port, 0);
  esp_rom_delay_us(20);
  uart_ll_rxfifo_rst(hw);
  uart_ll_write_txfifo(hw, bytes, count);
  portEXIT_CRITICAL(&rt->mux);
}

void sendFrame() {
  portENTER_CRITICAL(&rt->mux);
  memcpy(rt->sent, rt->published, FrameBytes);
  portEXIT_CRITICAL(&rt->mux);
  constexpr size_t lead = 32;
  beginPacket(rt->sent, lead);
  uart_enable_rx_intr(Port);
  uart_write_bytes(Port, rt->sent + lead, FrameBytes - lead);
}

uint8_t checkFrame(DmxReadback &check) {
  // Read just the first 513 bytes, in small chunks off the task stack.
  size_t n = 0;
  bool same = true;
  while (n < FrameBytes) {
    uint8_t chunk[64];
    size_t want = FrameBytes - n;
    if (want > sizeof(chunk)) want = sizeof(chunk);
    int got = uart_read_bytes(Port, chunk, want, 0);
    if (got <= 0) break;
    if (memcmp(rt->sent + n, chunk, got)) same = false;
    n += got;
  }
  return check.observe(n != 0, same && n == FrameBytes);
}

// A discovery collision can produce a framing error but no readable
// characters. Preserve those flags until the end of the response window.
constexpr uint32_t ActivityMask = UART_INTR_FRAM_ERR | UART_INTR_BRK_DET | UART_INTR_GLITCH_DET;

// Leave RX interrupts off through our own echo. Only the last character
// needs the short critical section for the DE turnaround. Never spin with
// interrupts disabled on a stuck peripheral.
bool sendRequest(const RdmPacket &packet, uint32_t &restoreMask) {
  uart_dev_t *hw = UART_LL_GET_HW(Port);
  beginPacket(packet.data, packet.len);
  uint32_t started = micros();
  while (uart_ll_get_txfifo_len(hw) < UART_LL_FIFO_DEF_LEN && micros() - started < 2500) {}
  portENTER_CRITICAL(&rt->mux);
  uint32_t tail = micros();
  while (!uart_ll_is_tx_idle(hw) && micros() - tail < 64) {}
  bool done = uart_ll_is_tx_idle(hw);
  esp_rom_delay_us(4);
  restoreMask = uart_ll_get_intr_ena_status(hw) & ActivityMask;
  uart_ll_disable_intr_mask(hw, ActivityMask);
  uart_ll_rxfifo_rst(hw);
  uart_ll_clr_intsts_mask(hw, ActivityMask);
  if (!packet.broadcast && done) gpio_set_level(DriverEnable, 0);
  portEXIT_CRITICAL(&rt->mux);
  return done;
}

void exchange(const RdmPacket &packet) {
  // Max message length 255 + checksum, with room for the break byte.
  uint8_t data[258];
  size_t n = 0;
  uint32_t restoreMask;
  bool sent = sendRequest(packet, restoreMask);
  uart_dev_t *hw = UART_LL_GET_HW(Port);
  bool activity = false;
  if (sent && !packet.broadcast) {
    uint32_t start = micros(), last = start;
    // A normal response must start within 3 ms, but may take longer to
    // finish. Discovery always listens for the entire collision window.
    for (;;) {
      // Poll the hardware FIFO directly while the RX interrupts are
      // masked. Waiting for the driver timeout would make an in-progress
      // reply look like silence at the 3 ms deadline.
      size_t got = uart_ll_get_rxfifo_len(hw);
      if (got > sizeof(data) - n) got = sizeof(data) - n;
      if (got) uart_ll_read_rxfifo(hw, data + n, got);
      uint32_t now = micros();
      if (got || (!activity && (uart_ll_get_intraw_mask(hw) & ActivityMask))) {
        activity = true;
        n += got;
        last = now;
      }
      if (packet.search) {
        if (now - start >= 5800) break;
      } else if (now - start >= 3000 &&
                 (!activity || now - last >= 350 || now - start >= 16000)) {
        break;
      }
      // Give the receiver loop time to process STOP or cancel this job
      // between exchanges. One tick at 1 kHz is about 23 characters.
      vTaskDelay(1);
    }
    esp_rom_delay_us(176);
    gpio_set_level(DriverEnable, 1);
  } else {
    if (!sent) uart_wait_tx_done(Port, pdMS_TO_TICKS(3));
    esp_rom_delay_us(176);
  }
  portENTER_CRITICAL(&rt->mux);
  uart_ll_clr_intsts_mask(hw, ActivityMask);
  uart_ll_ena_intr_mask(hw, restoreMask);
  portEXIT_CRITICAL(&rt->mux);
  uart_enable_rx_intr(Port);
  size_t skip = 0;
  if (!packet.search) while (skip < n && data[skip] == 0) ++skip;
  RdmGuard guard;
  rt->rdm.receive(millis(), data + skip, n - skip, activity);
}

void outputTask(void *) {
  DmxReadback check;
  uint32_t window = millis();
  uint8_t frames = 0;
  for (;;) {
    TickType_t wake = xTaskGetTickCount();
    sendFrame();
    ++frames;
    vTaskDelayUntil(&wake, pdMS_TO_TICKS(PeriodMs));
    // Flash writes may have delayed the UART ISR. Never break into the
    // preceding frame and never count its last bytes as an RDM response.
    while (uart_wait_tx_done(Port, pdMS_TO_TICKS(2)) != ESP_OK) vTaskDelay(1);
    uint8_t faults = checkFrame(check);
    uint32_t now = millis();
    portENTER_CRITICAL(&rt->mux);
    rt->fault = faults;
    if (now - window >= 1000) {
      rt->fps = frames;
      window = now;
      frames = 0;
    }
    portEXIT_CRITICAL(&rt->mux);
    for (unsigned i = 0; i < 2; ++i) {
      RdmPacket packet;
      {
        RdmGuard guard;
        if (!rt->rdm.next(millis(), packet, rt->rdmState)) break;
      }
      exchange(packet);
    }
  }
}

bool configureUart() {
  uart_config_t cfg = {};
  cfg.baud_rate = 250000;
  cfg.data_bits = UART_DATA_8_BITS;
  cfg.parity = UART_PARITY_DISABLE;
  cfg.stop_bits = UART_STOP_BITS_2;
  cfg.flow_ctrl = UART_HW_FLOWCTRL_DISABLE;
  cfg.source_clk = UART_SCLK_APB;
  return uart_param_config(Port, &cfg) == ESP_OK &&
         uart_set_pin(Port, SHIFT_OUT_DATA, SHIFT_IN_DATA, UART_PIN_NO_CHANGE,
                      UART_PIN_NO_CHANGE) == ESP_OK &&
         uart_driver_install(Port, 1024, 1024, 0, nullptr, 0) == ESP_OK &&
         uart_set_rx_timeout(Port, 2) == ESP_OK;
}

void printLight(uint8_t index, const DmxRdmLight &l) {
  Serial.printf("RDM %u %02x%02x%02x%02x%02x%02x address=%u footprint=%u mode=%u/%u model=%u flags=%u\n",
                index, l.uid[0], l.uid[1], l.uid[2], l.uid[3], l.uid[4], l.uid[5],
                l.address, l.footprint, l.mode, l.modes, l.model, l.flags);
}

// No command waits for discovery. Send at most one light per loop and
// abort listing if another request starts modifying the list.
void serviceBench() {
  if (rt->benchPending) {
    uint8_t reply[32];
    {
      RdmGuard guard;
      if (rt->rdm.lastReply(reply, true) < sizeof(DmxRdmReply) ||
          reply[1] != rt->benchId || reply[3] == RDM_WORKING) return;
      rt->benchPending = false;
      if (reply[2] == RDM_FIND && reply[3] != RDM_NOT_NOW) {
        rt->printRevision = rt->rdm.revision();
        rt->printCount = rt->rdm.count();
        rt->printIndex = 0;
      }
    }
    Serial.printf("RDM result=%u total=%u\n", reply[3], reply[5]);
    if (reply[2] == RDM_SET_ADDRESS && reply[3] == RDM_OK) {
      DmxRdmLight light;
      memcpy(&light, reply + sizeof(DmxRdmReply), sizeof(light));
      printLight(reply[4], light);
    }
  } else if (rt->printIndex < rt->printCount) {
    DmxRdmLight light;
    {
      RdmGuard guard;
      const DmxRdmLight *p = rt->rdm.light(rt->printIndex);
      if (!p || rt->printRevision != rt->rdm.revision()) {
        rt->printCount = 0;
        return;
      }
      light = *p;
    }
    printLight(rt->printIndex++, light);
  }
}
}  // namespace

bool start() {
  gpio_set_level(DriverEnable, 0);
  void *mem = heap_caps_malloc(sizeof(Runtime), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  if (!mem) return false;
  // ESP32-S2FN4R2 has 2 MiB in-package PSRAM. Never fall back to
  // internal memory for a show if PSRAM did not initialize.
  auto *show = (uint8_t*)heap_caps_malloc(DMX_SHOW_MAX_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  rt = new (mem) Runtime(show);
  rt->rdm.init((uint32_t)(ESP.getEfuseMac() >> 16));
  // The published zero frame is ready before enabling the driver. The
  // task starts only after all pins, buffers and the APB UART are ready.
  if (rt->rdmLock && configureUart()) {
    gpio_set_level(DriverEnable, 1);
    if (xTaskCreate(outputTask, "dmx_tx", StackBytes, nullptr, 5, nullptr) == pdPASS) return true;
  }
  gpio_set_level(DriverEnable, 0);
  if (uart_is_driver_installed(Port)) uart_driver_delete(Port);
  if (rt->rdmLock) vSemaphoreDelete(rt->rdmLock);
  rt->~Runtime();
  rt = nullptr;
  heap_caps_free(show);
  heap_caps_free(mem);
  return false;
}

char *usbBuffer() { return rt ? rt->serialLine : nullptr; }
uint16_t showId() { return rt ? rt->engine.showId() : 0; }
bool loaded() { return rt && rt->engine.loaded(); }

DmxStatus status() {
  if (!rt) {
    DmxStatus failed = {};
    failed.fault = DMX_DRIVER;
    failed.version = 1;
    return failed;
  }
  DmxStatus d = rt->engine.status();
  portENTER_CRITICAL(&rt->mux);
  d.fault = rt->fault;
  d.fps = rt->fps;
  portEXIT_CRITICAL(&rt->mux);
  RdmGuard guard;
  if (rt->rdm.busy()) d.flags |= 2;
  return d;
}

void cancelRdm() {
  if (!rt) return;
  RdmGuard guard;
  rt->rdm.cancel(false);
}

void stop() {
  if (!rt) return;
  if (rt->engine.stop()) publish();
  RdmGuard guard;
  rt->rdm.cancel(true);
  rt->rdmState = rt->engine.state();
}

void reset() {
  if (!rt) return;
  if (rt->engine.reset()) publish();
  RdmGuard guard;
  rt->rdm.cancel(false);
  // Inhibit even scheduled identify cleanups until the next normal loop
  // pass. OTA owns dispatch until it aborts or reboots into a fresh image.
  rt->rdmState = DMX_LOADING;
}

void tick(uint64_t baseMinusPause, uint64_t startTime, bool playing, bool paused) {
  if (!rt) return;
  if (rt->engine.tick(millis(), baseMinusPause, startTime, playing, paused)) publish();
  {
    RdmGuard guard;
    rt->rdmState = rt->engine.state();
  }
  serviceBench();
}

uint8_t handleFrame(const uint8_t *buf, uint8_t len, bool sx, bool &newLoad, uint8_t reply[32]) {
  newLoad = false;
  if (!rt || !len) return 0;
  switch (buf[0]) {
    case DMX_LOAD_BEGIN:
      if (len == sizeof(DmxLoadBeginMessage)) {
        {
          RdmGuard guard;
          rt->rdm.cancel(false);
          rt->rdmState = DMX_LOADING;
        }
        newLoad = rt->engine.begin(*(const DmxLoadBeginMessage*)buf, sx ? DMX_PIECE_SX : DMX_PIECE_NRF);
      }
      break;
    case DMX_LOAD_DATA:
      if (len > sizeof(DmxLoadDataMessage)) {
        rt->engine.data(*(const DmxLoadDataMessage*)buf, buf + sizeof(DmxLoadDataMessage),
                        len - sizeof(DmxLoadDataMessage));
      }
      break;
    case DMX_LOAD_COMMIT:
      if (len == sizeof(DmxLoadCommitMessage)) rt->engine.commit(*(const DmxLoadCommitMessage*)buf);
      break;
    case DMX_SET:
      if (len > sizeof(DmxSetMessage) &&
          len <= sizeof(DmxSetMessage) + (sx ? DMX_SET_MAX_SX : DMX_SET_MAX_NRF)) {
        rt->engine.set(*(const DmxSetMessage*)buf, buf + sizeof(DmxSetMessage),
                       len - sizeof(DmxSetMessage), millis());
      }
      break;
    case DMX_RDM:
      if (len == sizeof(DmxRdmMessage)) {
        RdmGuard guard;
        return rt->rdm.request(*(const DmxRdmMessage*)buf, rt->engine.state(), reply);
      }
      break;
  }
  return 0;
}

bool handleUsb(const char *line, bool receiver, bool updating) {
  bool stat = !strcmp(line, "DMXSTAT"), find = !strcmp(line, "RDMFIND");
  bool set = !strncmp(line, "DMXSET ", 7), address = !strncmp(line, "RDMADDR ", 8);
  if (!stat && !find && !set && !address) return false;
  if (!receiver) {
    Serial.println(F("ERR not a DMX receiver"));
  } else if (stat) {
    DmxStatus d = status();
    Serial.printf("DMX state=%u fault=%u fps=%u err=%u gen=%u seq=%u crc=%lu events=%u "
                  "lit=%u rdm=%u heap=%lu psram=%lu psram_total=%lu show_buffer=%u max_gap_ms=%lu\n",
                  d.state, d.fault, d.fps, d.loadError, d.gen, d.nextSeq, (unsigned long)d.crc32,
                  d.eventCount, d.flags & 1, (d.flags >> 1) & 1,
                  (unsigned long)ESP.getFreeHeap(), (unsigned long)ESP.getFreePsram(),
                  (unsigned long)ESP.getPsramSize(), rt && rt->haveShowBuffer ? DMX_SHOW_MAX_BYTES : 0,
                  (unsigned long)(rt ? rt->maxGap : 0));
  } else if (!rt || updating) {
    Serial.println(F("ERR DMX unavailable"));
  } else if (set) {
    uint8_t buf[sizeof(DmxSetMessage) + DMX_SET_MAX_SX], len;
    bool ok = dmxParseSet(line + 7, DMX_SET_MAX_SX, 0, buf, len) &&
              rt->engine.set(*(const DmxSetMessage*)buf, buf + sizeof(DmxSetMessage),
                             len - sizeof(DmxSetMessage), millis(), true);
    Serial.println(ok ? F("OK DMXSET") : F("ERR DMXSET"));
  } else {
    DmxRdmMessage req = {};
    req.type = DMX_RDM;
    req.op = find ? RDM_FIND : RDM_SET_ADDRESS;
    if (address) {
      const char *uid = line + 8;
      const char *end = strchr(uid, ' ');
      uint32_t value;
      char text[13] = {};
      if (end && end - uid == 12) memcpy(text, uid, 12);
      if (!end || !dmxParseUid(text, req.uid) || !nextDecimal(end, 512, value) || !value || *end) {
        Serial.println(F("ERR RDMADDR"));
        return true;
      }
      req.value = value;
    }
    uint8_t reply[32];
    bool accepted = false;
    {
      RdmGuard guard;
      if (!rt->benchPending && !rt->rdm.busy()) {
        req.id = ++rt->benchId;
        rt->rdm.request(req, rt->engine.state(), reply, true);
        rt->benchPending = reply[3] == RDM_WORKING;
        accepted = true;
      }
    }
    if (!accepted) Serial.println(F("ERR RDM busy"));
    else if (rt->benchPending) Serial.println(F("OK RDM"));
    else Serial.printf("RDM result=%u total=%u\n", reply[3], reply[5]);
  }
  return true;
}
}  // namespace omni_dmx
