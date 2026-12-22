#pragma once

#include <stddef.h>
#include <stdint.h>

// Line queue between the dongle's print calls and the USB CDC port (v54).
//
// USBCDC::write() spins for as long as the port looks open and its 64-byte
// FIFO is full, so a host that stops reading without closing the port used
// to hang the loop until the task watchdog rebooted the base. This queue
// only ever hands the port what fits. Lines go out whole: one that doesn't
// fit is dropped whole, and one cut off partway is ended with a newline.
// While the host is reading, a line has normally left by the time the write
// returns, as before; the queue only fills when the host hesitates. The last
// RESERVE bytes are kept for command acks ("K ...") and switch reports
// ({"gpio"...), so a backlog of status or trace lines can't push them out.
//
// It also tracks whether anyone is really there:
//   CLOSED   port not open, bus suspended (cable pulled while on battery,
//            laptop asleep) or not enumerated
//   ACTIVE   open, and output is draining
//   STALLED  open, but nothing has drained for STALL_MS. The dongle prints
//            a status line every second, so this needs no host keepalive.
//
// Port supplies the hardware, and a simulated one in tests:
//   bool     connected();                         open and bus not suspended
//   int      space();                             free FIFO bytes
//   size_t   send(const uint8_t* data, size_t n); n <= space()
//   uint32_t now();                               milliseconds
//   void     relax();                             wait well under 1 ms

enum UsbSession : uint8_t { USB_CLOSED = 0, USB_ACTIVE, USB_STALLED };

template <class Port, size_t CAP, size_t RESERVE>
class UsbLineQueue {
 public:
  static constexpr uint32_t STALL_MS = 3000;
  // Longest wait for the first free byte in a full queue. A host that is
  // reading frees some within a millisecond or two.
  static constexpr uint32_t NO_PROGRESS_MS = 20;
  // How long a finished line may wait for the port to take more of it.
  static constexpr uint32_t LINE_WAIT_MS = 2;

  // Storage for CAP bytes. The session stays CLOSED until it is set.
  void begin(uint8_t* storage) { buf = storage; }

  UsbSession state() const { return session; }
  uint32_t droppedLines() const { return dropped; }

  // Call every loop pass. Moves queued bytes out and updates the state.
  UsbSession service() {
    if (!isOpen()) {
      if (session != USB_CLOSED) { reset(); session = USB_CLOSED; }
      return session;
    }
    if (session == USB_CLOSED) open();
    if (session == USB_STALLED) {
      if (port.space() <= 0) return session;
      open();
    }
    pump();
    if (used == 0) {
      lastProgressMs = port.now();
    } else if ((uint32_t)(port.now() - lastProgressMs) >= STALL_MS) {
      // Whatever is queued is stale by the time a reader returns.
      reset();
      session = USB_STALLED;
    }
    return session;
  }

  // Queues bytes, waiting briefly for room only while the host is reading.
  // Returns 0 when nothing was kept.
  size_t write(const uint8_t* data, size_t n) {
    if (n == 0) return 0;
    if (session == USB_CLOSED && isOpen()) open();
    if (session != USB_ACTIVE) {
      // If the port opens before this line ends, its tail is not a line.
      discard = data[n - 1] != '\n';
      return 0;
    }
    size_t kept = 0;
    bool sawNewline = false;
    for (size_t i = 0; i < n; i++) {
      uint8_t c = data[i];
      if (discard) {
        if (c == '\n') discard = false;
        continue;
      }
      if (needBreak && c != '\n' && !push('\n')) { dropLine(c); continue; }
      needBreak = false;
      if (!push(c)) { dropLine(c); continue; }
      kept++;
      if (c == '\n') { lineQueued = 0; lineSplit = false; sawNewline = true; }
      else lineQueued++;
    }
    if (sawNewline) sendLines();
    return kept;
  }

  // Queues a complete line, or drops it, without ever waiting. `line` has
  // no newline.
  bool writeLine(const char* line, size_t n) {
    if (session == USB_CLOSED && isOpen()) open();
    if (session != USB_ACTIVE) return false;
    pump();
    if (used + n + 2 > CAP - RESERVE) { dropped++; return false; }
    noWait = true;
    write((const uint8_t*)line, n);
    write((const uint8_t*)"\n", 1);
    noWait = false;
    return true;
  }

  // Bytes that would reach the port immediately. 0 while older output is
  // still queued, so the OTA code sees a blocked port as blocked.
  int spaceNow() {
    if (session == USB_CLOSED && isOpen()) open();
    if (session != USB_ACTIVE) return 0;
    pump();
    return used == 0 ? port.space() : 0;
  }

  // Sends what is queued, for at most timeoutMs. True when nothing is left
  // and the port can take more, or when it is closed (writes then return at
  // once). False when the host isn't reading.
  bool drain(uint32_t timeoutMs) {
    uint32_t start = port.now();
    while (service() == USB_ACTIVE && (used > 0 || port.space() <= 0)) {
      if ((uint32_t)(port.now() - start) >= timeoutMs) return false;
      port.relax();
    }
    return session != USB_STALLED;
  }

 private:
  bool isOpen() { return buf != nullptr && port.connected(); }

  void open() {
    session = USB_ACTIVE;
    congested = lagging = false;
    lastProgressMs = port.now();
  }

  void pump() {
    bool progress = false;
    while (used > 0) {
      int space = port.space();
      if (space <= 0) break;
      size_t n = used < CAP - head ? used : CAP - head;
      if (n > (size_t)space) n = (size_t)space;
      size_t sent = port.send(buf + head, n);
      if (sent == 0) break;
      head = (head + sent) % CAP;
      used -= sent;
      if (lineQueued > used) { lineQueued = used; lineSplit = true; }
      progress = true;
    }
    if (progress) { lastProgressMs = port.now(); congested = lagging = false; }
  }

  // Sends finished lines as fast as the port takes them. Gives up when it
  // stops taking them, and then doesn't wait again until it has.
  void sendLines() {
    pump();
    while (used > 0 && !lagging && !noWait) {
      if ((uint32_t)(port.now() - lastProgressMs) > LINE_WAIT_MS) { lagging = true; return; }
      port.relax();
      pump();
    }
  }

  // The line being written is an ack or a switch report, or too short to
  // tell yet.
  bool keepLine() const {
    if (lineSplit) return false;
    if (lineQueued < 3) return true;
    size_t start = head + used - lineQueued;
    return buf[start % CAP] == 'K' ||
           (buf[start % CAP] == '{' && buf[(start + 2) % CAP] == 'g');
  }

  bool hasRoom() const { return used < CAP - RESERVE || (used < CAP && keepLine()); }

  bool push(uint8_t c) {
    if (!hasRoom() && !makeRoom()) return false;
    buf[(head + used) % CAP] = c;
    used++;
    return true;
  }

  bool makeRoom() {
    pump();
    if (hasRoom()) return true;
    // One wait per blockage; later lines are dropped at once until the host
    // reads again.
    if (congested) return false;
    uint32_t start = port.now();
    while (port.connected() && (uint32_t)(port.now() - start) < NO_PROGRESS_MS) {
      port.relax();
      pump();
      if (hasRoom()) return true;
    }
    congested = true;
    return false;
  }

  // Drops the line being written; `c` is the byte that didn't fit.
  void dropLine(uint8_t c) {
    used -= lineQueued;
    lineQueued = 0;
    if (lineSplit) needBreak = true;
    lineSplit = false;
    discard = c != '\n';
    dropped++;
  }

  void reset() {
    if (lineQueued > 0 || lineSplit) discard = true;
    head = used = lineQueued = 0;
    lineSplit = false;
    // The port may have lost bytes it had accepted, so always assume the
    // host was left partway through a line.
    needBreak = true;
  }

  Port       port;
  uint8_t*   buf = nullptr;
  size_t     head = 0;
  size_t     used = 0;
  size_t     lineQueued = 0;       // queued bytes of the unfinished line
  bool       lineSplit = false;    // its start has already been sent
  bool       discard = false;      // skip input up to the next newline
  bool       needBreak = false;    // end a cut-off line before the next one
  bool       congested = false;    // waiting for room failed; no progress since
  bool       lagging = false;      // sendLines() gave up; no progress since
  bool       noWait = false;       // inside writeLine()
  uint32_t   lastProgressMs = 0;
  uint32_t   dropped = 0;
  UsbSession session = USB_CLOSED;
};
