/*
  Caelix MCU bridge - Arduino UNO Q (STM32U585 side)

  Speaks the tiny line protocol that server.py uses:

    host -> mcu : "B<0-100>"     set matrix brightness
                  "M<104 chars>" frame, row major, 13 columns x 8 rows,
                                 '1' = lit, anything else = dark
                  "P"            ping (the board answers with one frame at once)

    mcu  -> host: "T,<ms>,<a0>,<a1>,<tempC>"  telemetry, sent every 500 ms

  Only setPixel() is board specific: wire it to the UNO Q LED matrix API of
  your Arduino core, or to your own MAX7219 / NeoPixel chain. Everything else
  is plain Arduino and runs unchanged.
*/

const int COLS = 13;
const int ROWS = 8;
const int PIXELS = COLS * ROWS;

const unsigned long TELEMETRY_MS = 500;

bool frame[PIXELS];
uint8_t brightness = 60;
unsigned long lastTelemetry = 0;
unsigned long frames = 0;

char inbox[160];
uint8_t inboxLen = 0;

void setup() {
  Serial.begin(115200);

  for (int i = 0; i < PIXELS; i++) frame[i] = 0;

  // ---- board specific init goes here -------------------------------
  // matrix.begin();        // UNO Q LED matrix, when your core provides it
  // matrix.setBrightness(brightness);
  // ------------------------------------------------------------------
}

void loop() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      inbox[inboxLen] = '\0';
      handleLine(inbox, inboxLen);
      inboxLen = 0;
    } else if (inboxLen < sizeof(inbox) - 1) {
      inbox[inboxLen++] = c;
    } else {
      inboxLen = 0;  // overrun: drop the line and resync
    }
  }

  unsigned long now = millis();
  if (now - lastTelemetry >= TELEMETRY_MS) {
    lastTelemetry = now;
    sendTelemetry();
  }
}

void handleLine(const char *line, uint8_t len) {
  if (len == 0) return;

  if (line[0] == 'B') {
    long value = strtol(line + 1, NULL, 10);
    brightness = (uint8_t)constrain(value, 0, 100);
    applyBrightness(brightness);
  } else if (line[0] == 'M') {
    bool changed = false;
    for (int i = 0; i < PIXELS; i++) {
      bool bit = (i + 1 < len && line[i + 1] == '1');
      if (frame[i] != bit) {
        frame[i] = bit;
        changed = true;
      }
    }
    if (changed) {
      frames++;
      flushFrame();
    }
    // ack so the host knows the frame landed
    Serial.print(F("A,"));
    Serial.println((unsigned long)frames);
  } else if (line[0] == 'P') {
    sendTelemetry();
    flushFrame();
  }
}

void flushFrame() {
  for (int r = 0; r < ROWS; r++) {
    for (int c = 0; c < COLS; c++) {
      setPixel(r, c, frame[r * COLS + c]);
    }
  }
  showFrame();
}

void sendTelemetry() {
  long temp = readTempC();
  Serial.print(F("T,"));
  Serial.print(millis());
  Serial.print(',');
  Serial.print(analogRead(A0));
  Serial.print(',');
  Serial.print(analogRead(A1));
  Serial.print(',');
  Serial.println(temp);
}

long readTempC() {
  // The STM32 has a calibrated internal sensor; this is a cheap approximation
  // that stays useful without a datasheet in hand.
#if defined(AVREF_MV)
  long mv = analogReadTemp(AVREF_MV);
  return mv;
#else
  return analogReadTemp();
#endif
}

/* ---- board specific hooks --------------------------------------------- */

void setPixel(int row, int col, bool on) {
  // 1. UNO Q LED matrix (when the core exposes it):
  //      matrix.pixel(col, row, on ? LED_ON : LED_OFF);
  // 2. MAX7219 chain:
  //      matrix.setLed(0, col, row, on);
  // 3. NeoPixel strip, index = row * COLS + col:
  //      strip.setPixelColor(row * COLS + col, on ? color : 0);
  (void)row;
  (void)col;
  (void)on;
}

void showFrame() {
  // Push the frame to the hardware you filled in above.
  // matrix.show();   strip.show();
}

void applyBrightness(uint8_t level) {
  // matrix.setBrightness(level);   strip.setBrightness(level);
  (void)level;
}
