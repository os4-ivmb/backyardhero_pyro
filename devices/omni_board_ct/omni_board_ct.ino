// Standalone USB bench sketch for Omni PCB v12 only. Keep OE disabled.
// Never clock a shift register, probe a radio or act on a measured role.
#include <Arduino.h>
#include "../byh_omni/omni_board_sense.h"

constexpr int pcb = 12, boardCtPin = 4, oePin = 14;  // OMNI_PINS_V12 in omni_hw.cpp

// Steps 1-12 always match the number of capped cue modules.
static const char* const plan[] = {
  "cue_1", "cue_2", "cue_3", "cue_4", "cue_5", "cue_6", "cue_7", "cue_8",
  "cue_9", "cue_10", "cue_11", "cue_12", "promoter", "open", "end_cap", "cue_8_open"
};
constexpr int steps = sizeof(plan) / sizeof(plan[0]);
constexpr int windows = 32;
constexpr int width = 8;
constexpr char header[] =
    "chip,pcb,gpio,fixture,source,n,raw_min,raw_mean,raw_max,avg8_min,avg8_max,zeros,full_scale,boot_votes";

// Use the same passive classifier as Omni without configuring any role.
static const char* const bands[] = {
  "unclassified", "cue_1", "cue_2", "cue_3", "cue_4", "cue_5", "cue_6", "cue_7",
  "cue_8", "cue_9", "cue_10", "cue_11", "cue_12", "ground", "dmx", "high"
};
constexpr int bandCount = sizeof(bands) / sizeof(bands[0]);
static_assert(bandCount == CUE_DETECT_MAX + 4, "missing ADC band labels");
static int band(int lo, int avg, int hi) {
  const OmniBoardSense sense = {avg, lo, hi};
  if (sense.grounded()) return CUE_DETECT_MAX + 1;
  if (sense.dmx()) return CUE_DETECT_MAX + 2;
  if (sense.high()) return CUE_DETECT_MAX + 3;
  return sense.cueCount();
}

static int step;
static char chip[13];

struct Capture {
  const char* fixture;
  int samples = 0, lo = 8191, hi = 0, total = 0, avgLo = 8191, avgHi = 0, zeros = 0, full = 0;
  uint8_t votes[bandCount] = {};

  void measure(int groups = windows) {
    for (int w = 0; w < groups; ++w) {
      int low = 8191, high = 0, sum = 0;
      // Same default attenuation, cadence and integer division as readBoardSense().
      for (int i = 0; i < width; ++i) {
        const int x = analogRead(boardCtPin);
        low = min(low, x);
        high = max(high, x);
        sum += x;
        zeros += x == 0;
        full += x == 8191;
        delay(2);
      }
      const int avg = sum / width;
      ++votes[band(low, avg, high)];
      lo = min(lo, low);
      hi = max(hi, high);
      avgLo = min(avgLo, avg);
      avgHi = max(avgHi, avg);
      total += sum;
      samples += width;
    }
  }

  void print(bool csv) const {
    if (csv) {
      Serial.printf("%s,%d,%d,%s", chip, pcb, boardCtPin, fixture);
      Serial.printf(",%s,%d,%d,%.2f,%d,%d,%d,%d,%d,", samples == width ? "boot" : "settled",
                    samples, lo, total / double(samples), hi, avgLo, avgHi, zeros, full);
    } else {
      Serial.printf("Mean %.1f   raw %d..%d   avg8 %d..%d   zero/full %d/%d   ",
                    total / double(samples), lo, hi, avgLo, avgHi, zeros, full);
    }
    bool first = true;
    for (int i = 0; i < bandCount; ++i) {
      if (!votes[i]) continue;
      Serial.printf("%s%s=%u", first ? "" : "|", bands[i], unsigned(votes[i]));
      first = false;
    }
    Serial.println();
  }
};

constexpr int capacity = 128;
static Capture rows[capacity], startup;
static bool startupSaved;
static int count;

static void describe(int index) {
  Serial.printf("[%d/%d] %s ", index + 1, steps, plan[index]);
  if (index < CUE_DETECT_MAX) Serial.println("+ end cap on the last module");
  else if (index == CUE_DETECT_MAX) Serial.println("(promoter alone)");
  else if (index == CUE_DETECT_MAX+1) Serial.println("(nothing attached)");
  else if (index == CUE_DETECT_MAX+2) Serial.println("(end cap directly on Omni)");
  else Serial.println("(eight cue modules, far end open, no cap)");
}

static void prompt() {
  if (step < steps) {
    describe(step);
  } else {
    Serial.println("Sweep complete. Use t for CSV or g N to revisit.");
  }
  Serial.printf("CT_READY %s %d %d\n", chip, pcb, step + 1);
}

static int number(const char* s, int limit) {
  int n = 0;
  for (; *s; ++s) {
    if (*s < '0' || *s > '9') return 0;
    n = n * 10 + *s - '0';
    if (n > limit) return 0;
  }
  return n;
}

static void command(const char* line) {
  if (!strcmp(line, "?")) {
    Serial.println("Omni v12 BOARD_CT GPIO4 | USB only | unloaded modules only");
    Serial.println("Power off before changing modules.");
    Serial.println("Enter capture   s skip   a again   g N go to step   l list");
    Serial.println("p preview   t CSV since reset   ? help");
    Serial.println("b save startup sample ONLY if this fixture was connected at boot");
    Serial.print("At boot    ");
    startup.print(false);
    Serial.printf("CT_FIELDS %s\n", header);
  } else if (!strcmp(line, "l")) {
    for (int i = 0; i < steps; ++i) describe(i);
  } else if (!strcmp(line, "t")) {
    Serial.println(header);
    for (int i = 0; i < count; ++i) rows[i].print(true);
  } else if (!strcmp(line, "s") && step < steps) {
    ++step;
  } else if (!strncmp(line, "g ", 2) && number(line + 2, steps + 1)) {
    step = number(line + 2, steps + 1) - 1;
  } else if (!strcmp(line, "p")) {
    Capture preview{};
    preview.measure();
    preview.print(false);
  } else {
    const char* f;
    const bool boot = !strcmp(line, "b") && !startupSaved;
    if ((!*line || boot) && step < steps) f = plan[step];
    else if (!strcmp(line, "a") && count) f = rows[count - 1].fixture;
    else {
      Serial.println("No capture. Send ? for commands.");
      return;
    }
    if (count == capacity) {
      Serial.println("Table full. Export with t before restarting.");
      return;
    }
    Capture& row = rows[count++];
    if (boot) {
      row = startup;
      startupSaved = true;
    } else {
      delay(250);
      row.measure();
    }
    row.fixture = f;
    row.print(false);
    Serial.print("CT_ROW ");
    row.print(true);
    if (!*line) ++step;
  }
}

void setup() {
  pinMode(oePin, OUTPUT);
  digitalWrite(oePin, LOW);  // v12 has an inverting OE driver
  Serial.begin(115200);
  delay(100);
  analogReadResolution(13);
  startup.measure(1);  // Capture before the USB operator can change the fixture.
  snprintf(chip, sizeof(chip), "%012llX", (unsigned long long)ESP.getEfuseMac());
}

void loop() {
  static char line[40];
  static size_t used;
  static bool cr;
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' && cr) { cr = false; continue; }
    cr = c == '\r';
    if (cr || c == '\n') {
      if (used < sizeof(line)) {
        line[used] = 0;
        command(line);
      } else Serial.println("Line too long.");
      used = 0;
      prompt();
    } else if (used < sizeof(line)) line[used++] = c;
  }
  delay(2);
}
