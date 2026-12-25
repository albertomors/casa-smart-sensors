// Temperature sensor firmware for the ESP32-C3 Super Mini.
//
// Each cycle: wake up, measure, keep the measure; when it is time to send, switch the Wi-Fi on,
// send everything kept so far, apply what the server answers, and sleep again.
//
// A sensor that cannot reach the Wi-Fi calls the other sensors by radio (ESP-NOW) and hands its
// measures to whichever one is listening; that one passes them on (see "relay between sensors").
//
// Nothing secret is compiled in: Wi-Fi name and password, server address and device key are
// typed over USB once (tools/provision.py) and stay in the flash of this board only.
#include <Arduino.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <NetworkClientSecure.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <esp_sleep.h>
#include <esp_wifi.h>
#include <esp_system.h>
#include <esp_now.h>
#include <esp_rtc_time.h>
#include <mbedtls/md.h>
#include <mbedtls/pk.h>
#include <mbedtls/ecdh.h>
#include <mbedtls/gcm.h>
#include <mbedtls/sha256.h>
#include <esp_ota_ops.h>
#include <esp_timer.h>
#include <Update.h>
#include <math.h>
#include "cable.h"
#include "store.h"
#include "update_key.h"   // public half of the key that signs firmware updates (nothing secret)

#ifndef FW_PATCH
#define FW_MAJOR 0
#define FW_MINOR 5
#define FW_PATCH 27
#endif
#define FW_TEXT_(x) #x
#define FW_TEXT(x) FW_TEXT_(x)
#define FW_NUMBER FW_TEXT(FW_MAJOR) "." FW_TEXT(FW_MINOR) "." FW_TEXT(FW_PATCH)
#define FW_VERSION FW_NUMBER
// Read back from the compiled file by tools/release.py, so a file cannot be signed under a wrong number.
const char FW_MARK[] = "sensor-firmware=" FW_VERSION ";";

const int BLUE_LED = 8;      // on-board blue LED, lit when the pin is LOW
const int PIN_BATTERY = 1;   // middle of the 220k / 300k divider
const int PIN_PROBE = 4;     // DS18B20 data
const float DIVIDER = 520.0f / 300.0f;
const int SEND_AT_ONCE = 48; // measures per message: after a long time without Wi-Fi they go in portions, oldest first
const int MAX_KEPT = 288;    // measures kept in memory while the time is not known (oldest dropped first): the others go to flash, store.h
const int SEND_MAX_PARTS = 20;   // messages in a row to catch up: the rest goes at the next sending, or the battery would pay for it all at once
const uint32_t BLINK_MAX_S = 16 * 60;

struct Measure { uint32_t at; int16_t centi; };   // centi = NO_TEMP when the probe gave nothing
const int16_t NO_TEMP = INT16_MIN;

// Relay between sensors (see further down).
const int BLOCK_HEAD = 60, SIGN = 8, BLOCK_MEASURES = 32;
const int BLOCK_MAX = BLOCK_HEAD + 4 * BLOCK_MEASURES + SIGN;   // 196 bytes: with DATA_HEAD it must stay under the 250 of a radio packet
const int DATA_HEAD = 22, ORDER_LEN = 48, ACK_HEAD = 22;
const int MAX_CARRIED = 6, MAX_APPOINTMENTS = 3, MAX_MET = 4, MAX_ORDERS = 3;
const uint32_t CALL_AFTER_WAKE_MS = 2000;   // a call starts this long after the cycle starts, so others can predict it
const uint32_t CALL_MS = 3000;              // how long a sensor keeps calling when nobody answers

struct Carried { uint8_t len; uint8_t data[BLOCK_MAX]; int64_t madeMs; };   // madeMs: when the block was made, on this sensor's clock
struct Appointment { bool on; bool repeating; uint8_t peer[6]; uint8_t ch; uint8_t missed; uint64_t atMs; uint32_t forMs; uint32_t everyMs; };
struct Met { bool on; uint8_t peer[6]; int8_t rssi; uint64_t atMs; uint32_t call; uint32_t nextInMs; };
struct Order { bool on; uint8_t data[ORDER_LEN]; };   // for another sensor, to hand over when it calls
struct Packet { int len; int8_t rssi; uint8_t data[250]; };   // one radio packet as received


// Kept through deep sleep (lost when power is removed).
RTC_DATA_ATTR Measure kept[MAX_KEPT];
RTC_DATA_ATTR int keptN = 0;
RTC_DATA_ATTR uint64_t clockBaseMs = 0;    // milliseconds counted before this wake-up
RTC_DATA_ATTR uint64_t nextCycleMs = 0;    // when the next measure is due
RTC_DATA_ATTR uint32_t intervalS = 600;    // measure every
RTC_DATA_ATTR uint32_t sendEveryS = 1800;  // send every
RTC_DATA_ATTR uint32_t lastTryAt = 0;      // last sending time, whether it worked or not
RTC_DATA_ATTR bool sentOnce = false;
// The ordinary intervals. The ones in use can be much shorter for a while (on the charger, or while
// calibrating): with no Wi-Fi the sensor goes back to these by itself, or the battery would not last.
RTC_DATA_ATTR uint32_t restIntervalS = 0, restSendS = 0;
// The clock that runs during deep sleep is off by about half a percent, differently on each board:
// minutes in a night, enough for sensors to miss each other's calls. Every answer of the server
// carries the exact time; from it the sensor learns how much longer or shorter it has to sleep.
RTC_DATA_ATTR float sleepScale = 1;                  // sleep this many times the wanted time
RTC_DATA_ATTR int32_t clockPpm = INT32_MIN;          // error left at the last check (parts per million, + = it wakes late)
RTC_DATA_ATTR uint64_t syncServerMs = 0, syncOwnMs = 0, sleptMs = 0;
RTC_DATA_ATTR uint64_t asleepUs = 0, asleepAtUs = 0;         // the last deep sleep: how long, and from when by the clock that runs in it
uint32_t bootMs = 0;                                         // what this waking took before millis() started
RTC_DATA_ATTR uint64_t heardServerMs = 0, heardOwnMs = 0;   // the last answer, by the server's clock and by this one
// The battery voltage with the Wi-Fi off, now and at the last sending. A jump up means that the
// charger was plugged in: worth telling the server at once instead of at the next sending time.
RTC_DATA_ATTR float restV = NAN, restVSent = NAN;
const float PLUGGED_IN_RISE_V = 0.05f;
// On the charger the sensor does not go into deep sleep but naps two seconds at a time, looking at
// the battery each time, so that pulling the cable out is known at once. Not for ever: if nobody
// ever notices the end of the charge, after six hours it sleeps as usual.
RTC_DATA_ATTR bool onCable = false, sayUnplugged = false;
RTC_DATA_ATTR bool napped = false;   // light naps since the clock was last compared: they say nothing about deep sleep
RTC_DATA_ATTR uint64_t cableSinceMs = 0;
const uint32_t CABLE_LOOK_MS = 2000, CABLE_MAX_MS = 6 * 3600 * 1000UL;
bool sayPlugged = false, sendNow = false;
CableWatch cable;
// What this sensor has done since its last message, to work out what empties the battery.
struct Diag { uint32_t awakeMs, wifiMs, listenMs, callMs, napMs; uint16_t wakes, measures, sends, failed, probeErrors; };
RTC_DATA_ATTR Diag diag = {};
RTC_DATA_ATTR bool diagOn = true;
uint32_t wifiOnAt = 0, nappedMs = 0, awakeNoted = 0, connectMs = 0; bool connectDirect = false;
RTC_DATA_ATTR uint16_t fails = 0;
RTC_DATA_ATTR uint32_t lastWakeMs = 0;
// Power saving (off unless asked from the site): the blue light stays off when sending. Without it the light tells
// how each sending went: one long light = sent, four quick ones = not sent, two = handed to
// another sensor. "Make me blink" works either way.
RTC_DATA_ATTR bool quietLed = false;
// The router last used and its channel: connecting straight to it skips the search over all channels.
RTC_DATA_ATTR bool knownAp = false;
RTC_DATA_ATTR uint8_t apChannel = 0;
RTC_DATA_ATTR uint8_t apBssid[6];
RTC_DATA_ATTR uint8_t directConnects = 0;

Preferences prefs;
void saveSettings();
String cfgSsid, cfgPass, cfgUrl, cfgKey, deviceId;
OneWire oneWire(PIN_PROBE);
DallasTemperature probe(&oneWire);
bool onUsb = false;      // powered from USB with no battery on the divider
bool blinkAsked = false;
uint64_t blinkUntilMs = 0;      // blinking asked by radio, with no Wi-Fi: until then, on this sensor's clock
RTC_DATA_ATTR uint8_t lastBlinkId = 255;   // the last such request obeyed: the same one can arrive twice
uint8_t myMac[6];
int lastRssi = 0;
float lastBattery = NAN;
// A firmware update offered by the server (see "firmware updates").
struct Offer { bool on; char version[16]; uint32_t size; char sha[65]; char sig[161]; };
Offer offer = {};
bool proving = false;    // this firmware was just installed and has not reached the server yet
void confirmFirmware();
// New Wi-Fi or server sent by the owner (see "settings by Wi-Fi").
struct Sealed { uint32_t serial; String box, sig; };
Sealed sealed = {};
String publicKey();
uint32_t settingsSerial();
String updateNote();
void putUpdateNote(uint8_t *to);

// After a power-on it tries every 20 s, but not for ever: far from the Wi-Fi that would empty the battery in hours.
bool justStarted() { return !sentOnce && fails < 15; }
uint64_t nowMs() { return clockBaseMs + millis(); }
uint32_t nowS() { return nowMs() / 1000; }
uint32_t serverS() { return (syncServerMs + nowMs() - syncOwnMs) / 1000; }   // the real time; only once syncServerMs is known
uint64_t cycleStartMs = 0;   // when this measuring cycle was meant to start
void led(bool on) { digitalWrite(BLUE_LED, on ? LOW : HIGH); }

const char *resetReason() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "poweron";
    case ESP_RST_DEEPSLEEP: return "deepsleep";
    case ESP_RST_SW: return "software";
    case ESP_RST_PANIC: return "panic";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_INT_WDT: case ESP_RST_TASK_WDT: case ESP_RST_WDT: return "watchdog";
    default: return "other";
  }
}

const char *RESETS[] = { "other", "poweron", "deepsleep", "software", "panic", "brownout", "watchdog" };   // same order in web/src/worker.js
// Why it last restarted, until someone has been told: the wake-ups from sleep would hide it.
RTC_DATA_ATTR uint8_t bootCode = 0;
RTC_DATA_ATTR bool bootTold = false;

// ---------- settings typed over USB ----------

// There is room for two Wi-Fi networks and two servers. One of each is in use; the other is tried
// when that one does not work, so a change of router or address cannot lock the sensor out by itself.
uint8_t netSlot = 0, srvSlot = 0;
uint8_t srvMain = 0;    // the server that counts; srvSlot is the one being spoken to right now
bool onSpare = false;   // speaking to the spare one, for this sending only
RTC_DATA_ATTR uint8_t mainMisses = 0;
const uint8_t MAIN_GONE = 50;   // sendings in a row that only the spare server answered: it becomes the main one
bool otherNet = false, otherSrv = false;   // the other place is filled in
void loadConfig() {
  prefs.begin("cfg", true);
  netSlot = prefs.getUChar("net", 0) & 1; srvSlot = srvMain = prefs.getUChar("srv", 0) & 1;
  if (onSpare) srvSlot = !srvMain;
  cfgSsid = prefs.getString(netSlot ? "ssid2" : "ssid", ""); cfgPass = prefs.getString(netSlot ? "pass2" : "pass", "");
  cfgUrl = prefs.getString(srvSlot ? "url2" : "url", ""); cfgKey = prefs.getString(srvSlot ? "key2" : "key", "");
  otherNet = prefs.getString(netSlot ? "ssid" : "ssid2", "").length(); otherSrv = prefs.getString(srvSlot ? "url" : "url2", "").length();
  prefs.end();
}
void useNet(uint8_t net) { prefs.begin("cfg", false); prefs.putUChar("net", net); prefs.end(); loadConfig(); }
void makeMain(uint8_t srv) { prefs.begin("cfg", false); prefs.putUChar("srv", srv); prefs.end(); onSpare = false; mainMisses = 0; loadConfig(); }
void speakTo(bool spare) { if (onSpare != spare) { onSpare = spare; loadConfig(); } }
// What the server last asked for is also written to flash, so a restart or a flat battery
// does not send the sensor back to its factory intervals.
void loadSettings() {
  prefs.begin("set", true);
  intervalS = prefs.getUInt("every", intervalS); sendEveryS = prefs.getUInt("send", sendEveryS);
  apChannel = prefs.getUChar("ch", apChannel);
  quietLed = prefs.getBool("quiet", quietLed);
  prefs.end();
}
void saveSettings() {
  prefs.begin("set", false);
  // The ordinary intervals, not the fast ones of a charge or a test: a restart must not begin with those.
  prefs.putUInt("every", restIntervalS ? restIntervalS : intervalS); prefs.putUInt("send", restSendS ? restSendS : sendEveryS);
  prefs.putUChar("ch", apChannel);
  prefs.putBool("quiet", quietLed);
  prefs.end();
}
bool configured() { return cfgSsid.length() && cfgUrl.length() && cfgKey.length(); }

// One command per line: "ssid <name>", "pass <password>", "url <http://...>", "key <device key>",
// "show", "clear". The password and the key are never printed back.
void serviceSerial() {
  static String line;
  while (Serial.available()) {
    char c = Serial.read();
    if (c != '\n' && c != '\r') { if (line.length() < 200) line += c; continue; }
    if (!line.length()) continue;
    int sp = line.indexOf(' ');
    String cmd = sp < 0 ? line : line.substring(0, sp), val = sp < 0 ? "" : line.substring(sp + 1);
    line = "";
    if (cmd == "ssid" || cmd == "pass" || cmd == "url" || cmd == "key") {
      prefs.begin("cfg", false); prefs.putString(cmd.c_str(), val);
      prefs.putUChar(cmd == "ssid" || cmd == "pass" ? "net" : "srv", 0); prefs.end();   // what is typed over USB is used at once
      loadConfig();
      Serial.printf("ok %s\n", cmd.c_str());
    } else if (cmd == "clear") {
      prefs.begin("cfg", false); prefs.clear(); prefs.end(); loadConfig();
      Serial.println("ok clear");
    } else if (cmd == "show") {
      Serial.printf("id %s fw %s ssid \"%s\" pass %s url %s key %s\n", deviceId.c_str(), FW_VERSION, cfgSsid.c_str(),
        cfgPass.length() ? "(set)" : "(empty)", cfgUrl.c_str(), cfgKey.length() ? "(set)" : "(empty)");
    } else Serial.println("unknown command");
  }
}
void waitMs(uint32_t ms) { uint32_t t0 = millis(); while (millis() - t0 < ms) { serviceSerial(); delay(10); } }

// ---------- measuring ----------

float readTemperature() {
  probe.begin();
  if (!probe.getDeviceCount()) return NAN;
  probe.setResolution(12);
  probe.requestTemperatures();            // waits for the 12-bit conversion, about 750 ms
  float t = probe.getTempCByIndex(0);
  return (t <= -100.0f || t == 85.0f) ? NAN : t;   // -127 = no answer, 85 = power-on value never converted
}
float readBattery() {
  uint32_t mv = 0;
  for (int i = 0; i < 8; i++) mv += analogReadMilliVolts(PIN_BATTERY);
  float v = mv / 8.0f / 1000.0f * DIVIDER;
  // Above any LiPo voltage: the board is on USB and what the divider sees is the 5 V line.
  onUsb = v > 4.4f;
  // Below any LiPo voltage (its protection cuts it off before): nothing is wired to the pin.
  if (v < 2.5f) return NAN;
  return onUsb ? NAN : v;
}

void measure() {
  restV = readBattery();
  float t = readTemperature();
  diag.measures++; if (isnan(t)) diag.probeErrors++;
  int16_t centi = isnan(t) ? NO_TEMP : (int16_t)lroundf(t * 100);
  // Straight to flash, so that neither a reset nor an empty battery loses it. Only with a known time:
  // after a restart, until the server is heard, nobody could say later when it was taken.
  if (!syncServerMs || !storeAdd(serverS(), centi)) {
    if (keptN == MAX_KEPT) { memmove(kept, kept + 1, sizeof(Measure) * (MAX_KEPT - 1)); keptN--; }
    kept[keptN++] = { nowS(), centi };
  }
  Serial.printf("[%lu s] measure %s, %lu in flash, %d in memory\n", (unsigned long)nowS(), isnan(t) ? "none" : String(t, 2).c_str(), (unsigned long)storeLeft, keptN);
}

// ---------- relay between sensors: what is kept ----------
//
// A "block" is a batch of measures, written and signed by the sensor that took them. It travels
// unchanged from sensor to sensor until one of them has Wi-Fi and gives it to the server, which
// checks the signature. Layout in web/src/worker.js (readBlock, makeOrder).

RTC_DATA_ATTR uint32_t bootNonce = 0;
RTC_DATA_ATTR uint16_t blockCounter = 0;
RTC_DATA_ATTR Carried pending = {};                 // this sensor's own block, kept until someone confirms it
RTC_DATA_ATTR uint32_t pendingFrom = 0, pendingTo = 0;   // the measures in it that are still in flash (0 = none)
RTC_DATA_ATTR Carried carried[MAX_CARRIED] = {};    // blocks of other sensors on their way to the server
RTC_DATA_ATTR Appointment appointments[MAX_APPOINTMENTS] = {};
RTC_DATA_ATTR Met met[MAX_MET] = {};
RTC_DATA_ATTR Order orders[MAX_ORDERS] = {};
RTC_DATA_ATTR uint32_t callNo = 0;                  // calls made since power-on
RTC_DATA_ATTR uint16_t unanswered = 0;              // calls in a row nobody answered
RTC_DATA_ATTR uint16_t handedCycles = 0;            // sending times in a row solved by radio
RTC_DATA_ATTR uint32_t lastOrderSerial = 0;
// An appointment that starts counting from one of this sensor's own calls (it came in an order).
RTC_DATA_ATTR Appointment laterAppointment = {};
RTC_DATA_ATTR uint32_t laterAfterCall = 0, laterDelayMs = 0;

void sign(const uint8_t *data, size_t len, uint8_t *out8) {
  uint8_t full[32];
  mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), (const uint8_t *)cfgKey.c_str(), cfgKey.length(), data, len, full);
  memcpy(out8, full, SIGN);
}
bool signedRight(const uint8_t *data, size_t len) {   // the last 8 bytes sign the rest
  if (len <= SIGN) return false;
  uint8_t want[SIGN]; sign(data, len - SIGN, want);
  uint8_t diff = 0; for (int i = 0; i < SIGN; i++) diff |= want[i] ^ data[len - SIGN + i];
  return diff == 0;
}
void put32(uint8_t *p, uint32_t v) { memcpy(p, &v, 4); }
void put16(uint8_t *p, uint16_t v) { memcpy(p, &v, 2); }
uint32_t get32(const uint8_t *p) { uint32_t v; memcpy(&v, p, 4); return v; }
uint16_t get16(const uint8_t *p) { uint16_t v; memcpy(&v, p, 2); return v; }
bool blockShape(const uint8_t *b, int len) {
  return len >= BLOCK_HEAD + SIGN && len <= BLOCK_MAX && b[0] == 'T' && b[1] == 'S' && b[2] == 2 && len == BLOCK_HEAD + 4 * b[31] + SIGN;
}
uint8_t resetCode() {   // the position in RESETS
  const char *now = resetReason();
  for (int i = 0; i < 7; i++) if (!strcmp(now, RESETS[i])) return i;
  return 0;
}
// This sensor's own block is in someone else's hands: its measures are done with.
void pendingDone() {
  if (pendingTo) storeSent(pendingFrom, pendingTo);
  pending.len = 0; pendingFrom = pendingTo = 0; bootTold = true;
}
// Puts the oldest unsent measures into this sensor's own block, if it has none waiting. Those in
// flash stay there until the block is handed over.
void makePending() {
  if (pending.len) return;
  // In a block an age has 16 bits, in steps of 2 s: older measures than 36 hours do not fit.
  int old = 0; while (old < keptN && nowS() - kept[old].at > 131000) old++;
  if (old) { keptN -= old; memmove(kept, kept + old, sizeof(Measure) * keptN); }
  Saved saved[BLOCK_MEASURES]; uint32_t where[BLOCK_MEASURES];
  int fromFlash = syncServerMs ? storeTake(serverS() - 131000, 0, 0, saved, where, BLOCK_MEASURES) : 0;
  int n = fromFlash ? fromFlash : min(keptN, BLOCK_MEASURES);
  if (!n) return;
  uint8_t *b = pending.data;
  memset(b, 0, BLOCK_MAX);
  b[0] = 'T'; b[1] = 'S'; b[2] = 2;
  float volts = readBattery();
  b[3] = (onUsb ? 1 : 0);
  memcpy(b + 4, myMac, 6);
  put32(b + 10, bootNonce); put16(b + 14, ++blockCounter);
  put16(b + 16, isnan(volts) ? 0 : (uint16_t)lroundf(volts * 1000));
  b[18] = (uint8_t)(int8_t)constrain(lastRssi, -127, 0); b[19] = min<uint16_t>(fails, 255);
  put32(b + 20, intervalS); put32(b + 24, sendEveryS);
  b[28] = FW_MAJOR; b[29] = FW_MINOR; b[30] = FW_PATCH; b[31] = n;
  // What a message over Wi-Fi says in its report and diagnostics.
  put16(b + 32, isnan(restV) ? 0 : (uint16_t)lroundf(restV * 1000));
  b[34] = bootTold ? resetCode() : bootCode;
  b[35] = (quietLed ? 1 : 0) | (diagOn ? 2 : 0) | (nowMs() < blinkUntilMs ? 4 : 0) | (sayPlugged ? 8 : 0) | (sayUnplugged ? 16 : 0);
  sayPlugged = sayUnplugged = false;
  put32(b + 36, lastOrderSerial);
  putUpdateNote(b + 55);
  if (diagOn) {
    noteAwake();
    const uint32_t spent[4] = { diag.awakeMs, diag.wifiMs, diag.listenMs, diag.callMs };
    for (int i = 0; i < 4; i++) put16(b + 40 + 2 * i, min<uint32_t>(spent[i] / 100, 65535));   // tenths of a second
    put16(b + 48, diag.wakes); put16(b + 50, diag.measures); put16(b + 52, diag.failed); b[54] = min<uint16_t>(diag.probeErrors, 255);
    diag = {};   // told: the block stays here until someone has it
  }
  uint32_t now = nowS();
  for (int i = 0; i < n; i++) {
    uint32_t age = fromFlash ? (uint32_t)max<int32_t>(0, serverS() - saved[i].at) : now - kept[i].at;
    put16(b + BLOCK_HEAD + 4 * i, min<uint32_t>(age / 2, 65535));
    put16(b + BLOCK_HEAD + 4 * i + 2, (uint16_t)(fromFlash ? saved[i].centi : kept[i].centi));
  }
  sign(b, BLOCK_HEAD + 4 * n, b + BLOCK_HEAD + 4 * n);
  pending.len = BLOCK_HEAD + 4 * n + SIGN;
  pending.madeMs = nowMs();
  if (fromFlash) { pendingFrom = where[0]; pendingTo = where[n - 1]; return; }
  keptN -= n;
  memmove(kept, kept + n, sizeof(Measure) * keptN);
}

// ---------- relay between sensors: the radio ----------

Packet inbox[4];
volatile int inboxN = 0;
portMUX_TYPE inboxLock = portMUX_INITIALIZER_UNLOCKED;
const uint8_t EVERYONE[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

void onRadio(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  if (len < 4 || len > 250 || data[0] != 'T') return;
  portENTER_CRITICAL(&inboxLock);
  if (inboxN < 4) { Packet &p = inbox[inboxN++]; p.len = len; p.rssi = info->rx_ctrl->rssi; memcpy(p.data, data, len); }
  portEXIT_CRITICAL(&inboxLock);
}
bool takePacket(Packet &out) {
  bool got = false;
  portENTER_CRITICAL(&inboxLock);
  if (inboxN) { out = inbox[0]; inboxN--; memmove(inbox, inbox + 1, sizeof(Packet) * inboxN); got = true; }
  portEXIT_CRITICAL(&inboxLock);
  return got;
}
// Between themselves the sensors talk in long range (LR), Espressif's own slow mode at 250 kbit/s: at the edge of
// what they hear more of it arrives than of the ordinary 1 Mbit/s (measured on 23/12: 77% against 45% on
// the weakest link). Only ESP32s understand it, so the ordinary modes stay on for the router.
void wifiOff() { if (wifiOnAt) { diag.wifiMs += millis() - wifiOnAt; wifiOnAt = 0; } WiFi.disconnect(true); WiFi.mode(WIFI_OFF); }
bool radioOn(uint8_t ch) {
  if (!wifiOnAt) wifiOnAt = millis();
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  if (esp_wifi_set_protocol(WIFI_IF_STA, WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N | WIFI_PROTOCOL_LR) != ESP_OK) return false;
  esp_wifi_set_channel(constrain(ch, 1, 13), WIFI_SECOND_CHAN_NONE);
  WiFi.setTxPower(WIFI_POWER_19_5dBm);
  if (esp_now_init() != ESP_OK) return false;
  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, EVERYONE, 6);
  esp_now_add_peer(&peer);
  esp_now_rate_config_t rate = {};
  rate.phymode = WIFI_PHY_MODE_LR; rate.rate = WIFI_PHY_RATE_LORA_250K;
  if (esp_now_set_peer_rate_config(EVERYONE, &rate) != ESP_OK) return false;
  inboxN = 0;
  esp_now_register_recv_cb(onRadio);
  return true;
}
void radioOff() { esp_now_unregister_recv_cb(); esp_now_deinit(); wifiOff(); }
// The channel the sensors meet on: the router's, which all of them know from their last connection.
uint8_t meetingChannel(uint8_t asked) { return asked ? asked : (apChannel ? apChannel : 1); }

// An order signed by the server for this sensor: new intervals and, maybe, when to listen for a
// sensor further away. Old or repeated orders are ignored.
void applyOrder(const uint8_t *o) {
  if (o[0] != 'T' || o[1] != 'O' || o[2] != 1 || memcmp(o + 4, myMac, 6) || !signedRight(o, ORDER_LEN)) return;
  uint32_t serial = get32(o + 10);
  if (serial <= lastOrderSerial) return;
  lastOrderSerial = serial;
  uint32_t wasEvery = intervalS, wasSend = sendEveryS;
  intervalS = constrain(get32(o + 14), 5u, 14400u);
  sendEveryS = constrain(get32(o + 18), intervalS, 86400u);
  restIntervalS = intervalS; restSendS = sendEveryS;
  bool wasQuiet = quietLed;
  if (o[3] & 2) {
    quietLed = o[3] & 4; diagOn = o[3] & 8;
    if (!(o[3] & 16)) blinkUntilMs = 0;
    else if (o[39] != lastBlinkId) { lastBlinkId = o[39]; blinkUntilMs = nowMs() + BLINK_MAX_S * 1000ULL; }
  }
  if (wasEvery != intervalS || wasSend != sendEveryS || wasQuiet != quietLed) saveSettings();
  if (wasEvery != intervalS || wasSend != sendEveryS) handedCycles = 5;   // new intervals: try the Wi-Fi at this very cycle
  if (o[3] & 1) {
    laterAppointment = {};
    laterAppointment.on = true; memcpy(laterAppointment.peer, o + 22, 6);
    laterAfterCall = get32(o + 28); laterDelayMs = get32(o + 32) * 1000UL;
    laterAppointment.forMs = get16(o + 36) * 1000UL; laterAppointment.ch = o[38];
  }
  Serial.printf("order %lu: measure every %lu s, send every %lu s\n", (unsigned long)serial, (unsigned long)intervalS, (unsigned long)sendEveryS);
}

// Sends one block again and again until a sensor answers "I have it" or the time is up.
bool handOver(const Carried &c, uint8_t hop, uint32_t untilMs, uint32_t nextInMs) {
  uint8_t pkt[DATA_HEAD + BLOCK_MAX];
  pkt[0] = 'T'; pkt[1] = 'D'; pkt[2] = hop; pkt[3] = 0;
  memcpy(pkt + 4, myMac, 6);
  put32(pkt + 10, callNo);
  uint32_t began = millis();
  memcpy(pkt + DATA_HEAD, c.data, c.len);
  uint32_t lastSent = 0;
  while ((int32_t)(untilMs - millis()) > 0) {
    if (millis() - lastSent >= 60) {
      lastSent = millis();
      put32(pkt + 14, nextInMs - min(nextInMs, millis() - began));                        // from this very packet, not from the first
      put32(pkt + 18, (uint32_t)max<int64_t>(0, ((int64_t)nowMs() - c.madeMs) / 1000));   // how long ago the block was made
      esp_now_send(EVERYONE, pkt, DATA_HEAD + c.len);
    }
    Packet p;
    while (takePacket(p)) {
      // "I have it": for this very block, signed with the key all our sensors share.
      if (p.data[1] != 'A' || (p.len != ACK_HEAD + SIGN && p.len != ACK_HEAD + ORDER_LEN + SIGN) || !signedRight(p.data, p.len)) continue;
      if (memcmp(p.data + 10, c.data + 4, 6) || memcmp(p.data + 16, c.data + 10, 6)) continue;
      if ((p.data[2] & 1) && p.len == ACK_HEAD + ORDER_LEN + SIGN) applyOrder(p.data + ACK_HEAD);
      return true;
    }
    delay(2);
  }
  return false;
}

// The call of a sensor without Wi-Fi: hand over its own block, then the ones it carries for
// others. True when its own measures are in someone else's hands.
bool call() {
  makePending();
  // First on the router's channel as last known. With no channel known, or after a few calls
  // nobody answered (the router may have moved), a quick round of all the other channels follows.
  uint8_t ch = meetingChannel(0);
  bool sweep = !apChannel || unanswered >= 3;
  // The next call comes one sending time after this one.
  uint32_t nextInMs = (justStarted() ? min(intervalS, (uint32_t)20) : sendEveryS) * 1000UL;
  callNo++;
  if (!radioOn(ch)) { radioOff(); return false; }
  uint32_t start = millis(), until = start + (sweep ? 1200 : CALL_MS);
  bool answered = false;
  bool first = pending.len && handOver(pending, 0, until, nextInMs - (millis() - start));
  for (uint8_t other = 1; other <= 13 && pending.len && !first && sweep; other++) {
    if (other == ch) continue;
    esp_wifi_set_channel(other, WIFI_SECOND_CHAN_NONE);
    first = handOver(pending, 0, millis() + 170, nextInMs - (millis() - start));
    if (first) { ch = apChannel = other; saveSettings(); }   // found them: this is the channel from now on
  }
  if (first) {
    pendingDone(); answered = true;
    // More than one block's worth can be waiting: a few per call, whoever listens has little room.
    for (int more = 0; more < 4; more++) {
      makePending();
      if (!pending.len || !handOver(pending, 0, millis() + 600, nextInMs - (millis() - start))) break;
      pendingDone();
    }
  }
  for (int i = 0; i < MAX_CARRIED; i++) {
    if (!carried[i].len) continue;
    if (!handOver(carried[i], 1, answered ? millis() + 600 : until, nextInMs - (millis() - start))) break;
    carried[i].len = 0; answered = true;
  }
  radioOff();
  diag.callMs += millis() - start;
  unanswered = answered ? 0 : unanswered + 1;
  // An appointment that was waiting for this call starts counting now.
  if (laterAppointment.on && callNo >= laterAfterCall) {
    if (callNo == laterAfterCall) {
      Appointment a = laterAppointment; a.atMs = nowMs() + laterDelayMs; a.repeating = false;
      setAppointment(a);
    }
    laterAppointment.on = false;
  }
  Serial.printf("call %lu on channel %d: %s\n", (unsigned long)callNo, ch, answered ? "handed over" : "nobody answered");
  return answered && !pending.len;
}

void setAppointment(const Appointment &a) {
  int slot = -1;
  for (int i = 0; i < MAX_APPOINTMENTS; i++) if (appointments[i].on && !memcmp(appointments[i].peer, a.peer, 6)) slot = i;
  for (int i = 0; i < MAX_APPOINTMENTS && slot < 0; i++) if (!appointments[i].on) slot = i;
  if (slot < 0) slot = 0;
  appointments[slot] = a;
  appointments[slot].on = true;
}
Appointment *dueAppointment() {
  for (int i = 0; i < MAX_APPOINTMENTS; i++) if (appointments[i].on && appointments[i].atMs <= nowMs() + 30) return &appointments[i];
  return nullptr;
}
uint64_t nextAppointmentMs() {
  uint64_t at = UINT64_MAX;
  for (int i = 0; i < MAX_APPOINTMENTS; i++) if (appointments[i].on) at = min(at, appointments[i].atMs);
  return at;
}

// Keeps a block received by radio. True when it is safely here (also when it already was).
bool keepBlock(const uint8_t *b, int len, uint32_t heldS) {
  int freeSlot = -1;
  for (int i = 0; i < MAX_CARRIED; i++) {
    if (carried[i].len && !memcmp(carried[i].data + 4, b + 4, 12)) return true;   // same origin, nonce and number
    if (!carried[i].len && freeSlot < 0) freeSlot = i;
  }
  if (freeSlot < 0) return false;
  carried[freeSlot].len = len;
  memcpy(carried[freeSlot].data, b, len);
  carried[freeSlot].madeMs = (int64_t)nowMs() - (int64_t)heldS * 1000;
  return true;
}

// Listens at an appointment: takes the blocks of whoever calls, answers "I have it" (with the
// order waiting for that sensor, if any) and notes when the caller said it will call again.
void listenFor(Appointment &a) {
  uint64_t end = a.atMs + a.forMs;
  uint8_t ch = meetingChannel(a.ch);
  bool heard = false;
  uint32_t lastHeard = 0, nextInMs = 0;
  uint64_t heardAt = 0;
  Serial.printf("listening on channel %d for %lu ms\n", ch, (unsigned long)a.forMs);
  uint32_t listenFrom = millis();
  if (radioOn(ch)) {
    while (nowMs() < end && !(heard && millis() - lastHeard > 700)) {
      Packet p;
      if (!takePacket(p)) { delay(2); continue; }
      if (p.data[1] != 'D' || p.len < DATA_HEAD + BLOCK_HEAD + SIGN) continue;
      const uint8_t *block = p.data + DATA_HEAD; int blockLen = p.len - DATA_HEAD;
      if (!blockShape(block, blockLen) || !signedRight(block, blockLen) || !memcmp(p.data + 4, myMac, 6)) continue;
      const uint8_t *sender = p.data + 4;
      if (!heard || memcmp(sender, a.peer, 6) == 0) { heardAt = nowMs(); nextInMs = get32(p.data + 14); }
      heard = true; lastHeard = millis();
      // Who was heard and how well: told to the server, which chooses the paths from it.
      int slot = 0;
      for (int i = 0; i < MAX_MET; i++) { if (met[i].on && !memcmp(met[i].peer, sender, 6)) { slot = i; break; } if (!met[i].on) slot = i; }
      met[slot].on = true; memcpy(met[slot].peer, sender, 6); met[slot].rssi = p.rssi; met[slot].atMs = nowMs();
      met[slot].call = get32(p.data + 10); met[slot].nextInMs = get32(p.data + 14);
      if (!keepBlock(block, blockLen, get32(p.data + 18))) continue;   // no room: no answer, it will try someone else
      uint8_t ack[ACK_HEAD + ORDER_LEN + SIGN]; int n = ACK_HEAD;
      ack[0] = 'T'; ack[1] = 'A'; ack[2] = 0; ack[3] = (uint8_t)p.rssi;
      memcpy(ack + 4, myMac, 6); memcpy(ack + 10, block + 4, 12);
      for (int i = 0; i < MAX_ORDERS; i++) if (orders[i].on && !memcmp(orders[i].data + 4, block + 4, 6)) {
        ack[2] = 1; memcpy(ack + n, orders[i].data, ORDER_LEN); n += ORDER_LEN; orders[i].on = false; break;
      }
      sign(ack, n, ack + n);
      for (int i = 0; i < 3; i++) { esp_now_send(EVERYONE, ack, n + SIGN); delay(8); }
    }
  }
  radioOff();
  diag.listenMs += millis() - listenFrom;
  if (heard && nextInMs) {
    // Next time the two clocks only have to agree over one interval, so a short window is enough.
    uint32_t margin = 1000 + nextInMs / 120;
    a.repeating = true; a.missed = 0; a.everyMs = nextInMs;
    a.atMs = heardAt + nextInMs - margin; a.forMs = 2 * margin + 1000;
  } else if (!heard) {
    // Told to the server as well: a sensor nobody hears any more is probably off, not just far from the router.
    int slot = 0;
    for (int i = 0; i < MAX_MET; i++) { if (met[i].on && !memcmp(met[i].peer, a.peer, 6)) { slot = i; break; } if (!met[i].on) slot = i; }
    met[slot] = {}; met[slot].on = true; memcpy(met[slot].peer, a.peer, 6); met[slot].rssi = 0; met[slot].atMs = nowMs();
  }
  if (heard && nextInMs) {
    // the next appointment is already set above
  } else if (a.repeating && ++a.missed < 3) {
    a.atMs += a.everyMs - 500; a.forMs += 1000;   // missed once: same time next round, a little wider
  } else a.on = false;                            // the server gives a new appointment if it is still needed
  Serial.printf("listening done: %s\n", heard ? "took a block" : "heard nobody");
}

// ---------- talking to the server ----------

bool joinWifi() {
  if (!wifiOnAt) wifiOnAt = millis();
  WiFi.mode(WIFI_STA);
  // Straight to the router and channel that worked last time. The full search is done when that
  // fails, when the signal was weak (a nearer router or repeater may exist now, e.g. after the box
  // was moved) and every twentieth time anyway.
  bool direct = knownAp && fails == 0 && lastRssi > -78 && directConnects < 20;
  if (direct) { WiFi.begin(cfgSsid.c_str(), cfgPass.c_str(), apChannel, apBssid, true); directConnects++; }
  else { WiFi.begin(cfgSsid.c_str(), cfgPass.c_str()); directConnects = 0; }
  connectDirect = direct;
  WiFi.setTxPower(WIFI_POWER_19_5dBm);   // always maximum: lower powers gave no gain in the tests
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < (direct ? 5000u : 12000u)) waitMs(50);
  if (WiFi.status() != WL_CONNECTED && direct) {
    // The remembered router did not answer (it changed channel, or it is gone): search again.
    knownAp = false;
    WiFi.disconnect(true);
    WiFi.begin(cfgSsid.c_str(), cfgPass.c_str());
    t0 = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - t0 < 12000) waitMs(50);
  }
  if (WiFi.status() != WL_CONNECTED) { knownAp = false; return false; }   // the channel stays remembered: the sensors meet on it
  lastRssi = WiFi.RSSI();
  connectMs = millis() - t0;
  // The channel is also written to flash: after a restart with no Wi-Fi the sensor still knows where to call.
  if (apChannel != WiFi.channel()) { apChannel = WiFi.channel(); saveSettings(); }
  memcpy(apBssid, WiFi.BSSID(), 6);
  knownAp = true;
  return true;
}

bool connectWifi() {
  if (WiFi.status() == WL_CONNECTED) return true;
  if (joinWifi()) return true;
  if (!otherNet) return false;
  Serial.println("wifi: trying the other network");
  uint8_t was = netSlot;
  WiFi.disconnect(true);
  useNet(!was);
  if (joinWifi()) return true;
  useNet(was);
  return false;
}

// One request to the server, plain at home and https (certificate checked) on the published site.
struct Request {
  NetworkClientSecure secure; NetworkClient plain; HTTPClient http;
  bool begin(const String &path, uint16_t timeoutMs) {
    http.setTimeout(timeoutMs);
    bool https = cfgUrl.startsWith("https://");
    if (https) secure.useBuiltinCACertBundle();
    if (!(https ? http.begin(secure, cfgUrl + path) : http.begin(plain, cfgUrl + path))) return false;
    http.addHeader("x-device-key", cfgKey);
    return true;
  }
  ~Request() { http.end(); }
};
// True only for a real answer of our server: a login page or a parked domain does not count.
bool ask(const String &body, JsonDocument &reply) {
  Request r;
  if (!r.begin("/api/ingest", 8000)) return false;
  r.http.addHeader("content-type", "application/json");
  int code = r.http.POST(body);
  Serial.printf("server %d: http %d\n", srvSlot, code);
  return code == 200 && !deserializeJson(reply, r.http.getString()) && reply["interval"].is<uint32_t>();
}
// The main server first, every time: one failed request only sends this batch to the spare one.
// A new address (always written in the spare place) is tried first for a number of sendings, and
// becomes the main one as soon as it answers.
bool askEither(const String &body, JsonDocument &reply) {
  speakTo(false);
  if (!otherSrv) return ask(body, reply);
  prefs.begin("cfg", false);
  uint8_t trials = prefs.getUChar("trials", 0);
  if (trials) prefs.putUChar("trials", trials - 1);
  prefs.end();
  if (trials) {
    speakTo(true);
    if (ask(body, reply)) {
      prefs.begin("cfg", false); prefs.putUChar("trials", 0); prefs.end();
      makeMain(srvSlot);
      return true;
    }
    speakTo(false);
    return ask(body, reply);
  }
  if (ask(body, reply)) { mainMisses = 0; return true; }
  speakTo(true);
  if (ask(body, reply)) { if (++mainMisses >= MAIN_GONE) makeMain(srvSlot); return true; }
  speakTo(false);
  return false;
}

String hexOf(const uint8_t *data, int len) {
  String s; s.reserve(len * 2);
  for (int i = 0; i < len; i++) { char two[3]; snprintf(two, sizeof(two), "%02x", data[i]); s += two; }
  return s;
}
bool unhex(const char *text, uint8_t *out, int len) {
  if (!text || (int)strlen(text) != len * 2) return false;
  for (int i = 0; i < len; i++) { unsigned v; if (sscanf(text + 2 * i, "%2x", &v) != 1) return false; out[i] = v; }
  return true;
}
bool macFromId(const char *id, uint8_t *out) { return unhex(id, out, 6); }

// Compares the time that passed here with the time that passed on the server since the last answer.
void setClock(uint64_t serverMs, uint64_t ownMs) {
  if (!serverMs) return;
  if (napped) { napped = false; syncServerMs = serverMs; syncOwnMs = ownMs; sleptMs = 0; return; }
  if (syncServerMs && serverMs > syncServerMs && ownMs > syncOwnMs && sleptMs >= 600000) {
    // Awake the clock is exact: all the difference comes from the time asleep.
    double late = (double)(serverMs - syncServerMs) - (double)(ownMs - syncOwnMs);
    double error = late / sleptMs;
    if (fabs(error) < 0.05) {
      float right = sleepScale / (1 + error);
      sleepScale = constrain(clockPpm == INT32_MIN ? right : sleepScale + 0.4f * (right - sleepScale), 0.95f, 1.05f);
      clockPpm = (int32_t)lround(error * 1e6);
      // In flash too, for after a restart, but only when it changed enough: flash wears out.
      prefs.begin("cfg", false);
      if (fabsf(prefs.getFloat("sleepx", 1) - sleepScale) > 0.001f) prefs.putFloat("sleepx", sleepScale);
      prefs.end();
    }
  } else if (syncServerMs && sleptMs < 600000) return;   // too short to tell: keep counting from the older time
  syncServerMs = serverMs; syncOwnMs = ownMs; sleptMs = 0;
}

// Sends the kept measures (or, with poll, only asks what to do). True when the server answered.
bool talk(bool poll, bool blinking) {
  if (!connectWifi()) { Serial.println("wifi: no connection"); return false; }

  JsonDocument doc;
  doc["id"] = deviceId; doc["fw"] = FW_VERSION; doc["rssi"] = lastRssi;
  if (poll) doc["poll"] = true;
  if (!sentOnce) doc["pub"] = publicKey();
  // First the ones in flash, which know their own time, then the ones in memory, which know their age.
  Saved saved[SEND_AT_ONCE]; uint32_t where[SEND_AT_ONCE];
  int fromFlash = poll ? 0 : storeTake(0, pendingFrom, pendingTo, saved, where, SEND_AT_ONCE);
  int portion = fromFlash < SEND_AT_ONCE ? min(keptN, SEND_AT_ONCE - fromFlash) : 0;
  if (!poll) {
    float b = lastBattery = readBattery();
    // The battery belongs to the newest measure, so it goes with the last portion.
    if (!isnan(b) && portion == keptN && fromFlash < SEND_AT_ONCE) doc["battery"] = roundf(b * 1000) / 1000;
    JsonArray list = doc["readings"].to<JsonArray>();
    for (int i = 0; i < fromFlash; i++) {
      JsonObject m = list.add<JsonObject>();
      m["at"] = saved[i].at;
      if (saved[i].centi != NO_TEMP) m["temp"] = saved[i].centi / 100.0f;
    }
    for (int i = 0; i < portion; i++) {
      JsonObject m = list.add<JsonObject>();
      m["age"] = nowS() - kept[i].at;
      if (kept[i].centi != NO_TEMP) m["temp"] = kept[i].centi / 100.0f;
    }
  }
  JsonObject rep = doc["report"].to<JsonObject>();
  rep["interval"] = intervalS; rep["send_every"] = sendEveryS; rep["quiet"] = quietLed;
  rep["blinking"] = blinking; rep["reset"] = bootTold ? resetReason() : RESETS[bootCode]; rep["wake_ms"] = lastWakeMs; rep["fails"] = fails; rep["usb"] = onUsb;
  rep["update"] = updateNote(); rep["settings"] = settingsSerial();
  if (sayPlugged) rep["plugged"] = true;
  if (sayUnplugged) rep["unplugged"] = true;
  if (diagOn && !poll) {
    noteAwake();
    JsonObject g = doc["diag"].to<JsonObject>();
    if (!isnan(restV)) g["rest_v"] = roundf(restV * 1000) / 1000;
    if (!isnan(lastBattery)) g["load_v"] = roundf(lastBattery * 1000) / 1000;
    g["awake_ms"] = diag.awakeMs; g["wifi_ms"] = diag.wifiMs; g["listen_ms"] = diag.listenMs; g["call_ms"] = diag.callMs; g["nap_ms"] = diag.napMs;
    g["wakes"] = diag.wakes; g["measures"] = diag.measures; g["sends"] = diag.sends; g["failed"] = diag.failed; g["probe_errors"] = diag.probeErrors;
    g["boot_ms"] = bootMs; g["connect_ms"] = connectMs; g["direct"] = connectDirect; g["min_heap"] = ESP.getMinFreeHeap();
    if (cable.looks) { g["looks"] = cable.looks; g["lows"] = cable.lows; g["worst_mv"] = roundf(cable.worst * 10000) / 10; }
  }
  if (clockPpm != INT32_MIN) rep["clock_ppm"] = clockPpm;
  rep["clock_fix_ppm"] = (int32_t)lroundf((sleepScale - 1) * 1e6f);
  // How long ago this cycle started, and the router's channel: the server works out from these
  // when this sensor would call by radio if it lost the Wi-Fi, and where.
  rep["up_ms"] = (uint32_t)(nowMs() - cycleStartMs); rep["ch"] = apChannel;
  // The same to the millisecond, for the server's forecast of the next waking: when this cycle started and this
  // message was written, by this sensor's clock, and the moment of the last answer by both clocks.
  rep["boot"] = bootNonce; rep["start_own"] = cycleStartMs; rep["sent_own"] = nowMs();
  if (heardServerMs) { rep["sync"][0] = heardOwnMs; rep["sync"][1] = heardServerMs; }
  // Blocks on their way to the server: the ones carried for others, and this sensor's own if it
  // was made while there was no Wi-Fi.
  JsonArray blocks = doc["carried"].to<JsonArray>();
  for (int i = -1; i < MAX_CARRIED; i++) {
    const Carried &c = i < 0 ? pending : carried[i];
    if (!c.len) continue;
    JsonObject o = blocks.add<JsonObject>();
    o["b"] = hexOf(c.data, c.len);
    o["held"] = (uint32_t)max<int64_t>(0, ((int64_t)nowMs() - c.madeMs) / 1000);
  }
  JsonArray heard = doc["mesh"]["met"].to<JsonArray>();
  for (int i = 0; i < MAX_MET; i++) if (met[i].on) {
    JsonObject o = heard.add<JsonObject>();
    o["id"] = hexOf(met[i].peer, 6); o["rssi"] = met[i].rssi; o["ago"] = (uint32_t)((nowMs() - met[i].atMs) / 1000);
    o["call"] = met[i].call; o["next_in"] = met[i].nextInMs / 1000;
    if (met[i].rssi && syncServerMs) o["next_at"] = syncServerMs + (met[i].atMs + met[i].nextInMs - syncOwnMs);   // by the server's clock
  }
  String body; serializeJson(doc, body);

  JsonDocument reply;
  bool answered = askEither(body, reply);
  uint64_t answeredAt = nowMs();
  Serial.printf("send: %d measures, rssi %d, %s\n", poll ? 0 : fromFlash + portion, lastRssi, answered ? "ok" : "no answer");
  if (!answered) return false;
  sayPlugged = sayUnplugged = false;
  bool cableNow = reply["charging"] | false;
  if (cableNow && !onCable) cableSinceMs = nowMs();
  onCable = cableNow;
  diagOn = reply["diag"] | true;
  if (!poll) { diag = {}; cable.looks = cable.lows = 0; cable.worst = 0; }
  uint64_t serverNowMs = reply["now_ms"] | (uint64_t)0;
  if (serverNowMs) { heardServerMs = serverNowMs; heardOwnMs = answeredAt; }
  setClock(serverNowMs, answeredAt);
  sealed.serial = reply["settings"]["serial"] | 0;
  sealed.box = reply["settings"]["box"] | ""; sealed.sig = reply["settings"]["sig"] | "";
  confirmFirmware();   // a new firmware has proved that it can talk to the server
  JsonObject u = reply["update"];
  offer.on = !u.isNull();
  if (offer.on) {
    strlcpy(offer.version, u["version"] | "", sizeof(offer.version)); offer.size = u["size"] | 0;
    strlcpy(offer.sha, u["sha256"] | "", sizeof(offer.sha)); strlcpy(offer.sig, u["sig"] | "", sizeof(offer.sig));
  }
  uint32_t wasEvery = intervalS, wasSend = sendEveryS; bool wasQuiet = quietLed;
  uint32_t every = reply["interval"] | intervalS, send = reply["send_every"] | sendEveryS;
  intervalS = constrain(every, 5u, 14400u);
  sendEveryS = constrain(send, intervalS, 86400u);
  blinkAsked = reply["blink"] | false; blinkUntilMs = 0;   // heard directly: the server's answer counts
  restIntervalS = reply["rest"]["interval"] | intervalS; restSendS = reply["rest"]["send_every"] | sendEveryS;
  if (reply["quiet"].is<bool>()) quietLed = reply["quiet"];
  // A shorter interval counts from this cycle already, not from the one after: otherwise a sensor
  // moved from 30 minutes to 1 would go on sleeping for the old 30 first.
  if (intervalS < wasEvery && nextCycleMs > cycleStartMs + intervalS * 1000ULL) nextCycleMs = cycleStartMs + intervalS * 1000ULL;
  // Flash is written only when something really changed: it wears out with every write.
  if (wasEvery != intervalS || wasSend != sendEveryS || wasQuiet != quietLed)
    saveSettings();
  if (!poll) {
    keptN -= portion; memmove(kept, kept + portion, sizeof(Measure) * keptN); sentOnce = true;
    for (int i = 0; i < fromFlash; i++) storeSent(where[i], where[i]);   // one by one: the block's own may lie between them
  }
  // The server has them now.
  pendingDone();
  for (int i = 0; i < MAX_CARRIED; i++) carried[i].len = 0;
  for (int i = 0; i < MAX_MET; i++) met[i].on = false;
  // When to listen for a sensor that lost the Wi-Fi, and orders to hand to the ones this sensor relays.
  for (JsonObject l : reply["mesh"]["listen"].as<JsonArray>()) {
    Appointment a = {};
    if (!macFromId(l["id"] | "", a.peer)) continue;
    uint64_t at = l["at_ms"] | (uint64_t)0;   // by the server's clock
    a.atMs = !at ? answeredAt + (uint32_t)(l["in"] | 0) * 1000UL : at > serverNowMs ? answeredAt + (at - serverNowMs) : answeredAt;
    a.forMs = constrain((uint32_t)(l["for"] | 8), 2u, 120u) * 1000UL;
    a.ch = l["ch"] | 0;
    setAppointment(a);
  }
  for (JsonObject o : reply["mesh"]["orders"].as<JsonArray>()) {
    uint8_t data[ORDER_LEN];
    if (!unhex(o["o"] | "", data, ORDER_LEN)) continue;
    int slot = 0;
    for (int i = 0; i < MAX_ORDERS; i++) { if (orders[i].on && !memcmp(orders[i].data + 4, data + 4, 6)) { slot = i; break; } if (!orders[i].on) slot = i; }
    orders[slot].on = true; memcpy(orders[slot].data, data, ORDER_LEN);
  }
  return true;
}

bool sendKept() {
  bool ok = talk(false, false);
  if (ok) diag.sends++; else diag.failed++;
  // The rest of a backlog. If one of these fails, what is left goes at the next sending time.
  for (int part = 1; ok && (keptN || storeLeft) && part < SEND_MAX_PARTS && talk(false, false); part++) {}
  if (ok) { fails = 0; handedCycles = 0; unanswered = 0; } else fails++;   // on failure the measures stay kept for next time
  // Seen on the box itself, unless it is saving power: one long light = sent, four quick ones = not sent.
  if (!quietLed) {
    if (ok) { led(true); waitMs(500); led(false); }
    else for (int i = 0; i < 4; i++) { led(true); waitMs(80); led(false); waitMs(120); }
  }
  return ok;
}

// ---------- firmware updates ----------
//
// The server only stores and offers the file. The sensor installs it only if it carries the
// signature of the owner's key, which lives on the owner's PC and never on the server, and only if
// its number is higher than the running one. The new firmware then has a few minutes to get an
// answer from the server: until it does it never sleeps, and any restart (crash, hang, time over)
// makes the bootloader go back to the previous firmware.

const uint32_t PROVE_MS = 4 * 60 * 1000UL;
const int MAX_DOWNLOADS = 5, MAX_INSTALLS = 2;   // per version, so a bad update cannot empty the battery
const float UPDATE_MIN_V = 3.7f;

// Arduino would otherwise declare every new firmware good as soon as it starts.
extern "C" bool verifyRollbackLater() { return true; }

void startProving() {
  esp_ota_img_states_t state;
  if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) != ESP_OK || state != ESP_OTA_IMG_PENDING_VERIFY) return;
  proving = true;
  Serial.println("new firmware: waiting for an answer from the server to confirm it");
  // A timer of its own, so it also ends a firmware that hangs.
  esp_timer_handle_t timer;
  esp_timer_create_args_t args = {}; args.callback = [](void *) { if (proving) esp_restart(); }; args.name = "prove";
  if (esp_timer_create(&args, &timer) != ESP_OK || esp_timer_start_once(timer, PROVE_MS * 1000ULL) != ESP_OK) esp_restart();
}
// Set only by an answer of the server. The timer is left running on purpose: it checks "proving".
void confirmFirmware() {
  if (!proving) return;
  if (esp_ota_mark_app_valid_cancel_rollback() != ESP_OK) return;
  proving = false;
  prefs.begin("upd", false); prefs.putString("note", "installed " FW_VERSION); prefs.end();
  Serial.println("new firmware confirmed");
}

String updateNote() { prefs.begin("upd", true); String s = prefs.getString("note", ""); prefs.end(); return s; }
// The same note in 4 bytes, for a message by radio: its position in UPDATE_NOTES (web/src/worker.js, same
// order; 0 = none) and the version it speaks of. Why a download failed is only told over Wi-Fi.
void putUpdateNote(uint8_t *to) {
  static const char *notes[] = { "", "installed *", "* installed, not confirmed", "* refused: not newer", "* refused: signature", "* waiting: battery low",
    "* given up: it could not reach the server", "* given up: too many failed downloads", "* failed", "settings refused: signature", "settings refused: cannot be opened",
    "new Wi-Fi and server stored", "new Wi-Fi stored", "new server stored", "settings empty" };
  String note = updateNote();
  int a, b, c, at = 0;
  while (at < (int)note.length() && !isdigit(note[at])) at++;
  if (sscanf(note.c_str() + at, "%d.%d.%d", &a, &b, &c) == 3) {
    to[1] = a; to[2] = b; to[3] = c;
    note.replace(String(a) + "." + b + "." + c, "*");
  }
  if (note.startsWith("* failed")) note = "* failed";
  for (int i = 1; i < (int)(sizeof(notes) / sizeof(notes[0])); i++) if (note == notes[i]) to[0] = i;
}
void noteUpdate(const String &text) {
  Serial.printf("update: %s\n", text.c_str());
  if (updateNote() == text) return;
  prefs.begin("upd", false); prefs.putString("note", text); prefs.end();
}
bool newerThanMe(const char *version) {
  int a, b, c;
  if (sscanf(version, "%d.%d.%d", &a, &b, &c) != 3) return false;
  return a != FW_MAJOR ? a > FW_MAJOR : b != FW_MINOR ? b > FW_MINOR : c > FW_PATCH;
}
bool signedByOwner(const String &text, const char *sigHex) {
  uint8_t hash[32], sig[80];
  int len = strlen(sigHex) / 2;
  if (len < 8 || len > (int)sizeof(sig) || !unhex(sigHex, sig, len)) return false;
  mbedtls_sha256((const uint8_t *)text.c_str(), text.length(), hash, 0);
  mbedtls_pk_context pk; mbedtls_pk_init(&pk);
  bool ok = mbedtls_pk_parse_public_key(&pk, UPDATE_KEY, sizeof(UPDATE_KEY)) == 0
         && mbedtls_pk_verify(&pk, MBEDTLS_MD_SHA256, hash, 32, sig, len) == 0;
  mbedtls_pk_free(&pk);
  return ok;
}

// Writes the file to the unused half of the flash. Empty text = written and correct.
String download(const Offer &o) {
  uint8_t want[32], got[32];
  if (!unhex(o.sha, want, 32)) return "bad offer";
  Request request;
  HTTPClient &http = request.http;
  if (!request.begin(String("/api/firmware/") + o.version, 15000)) return "no connection";
  int code = http.GET();
  if (code != 200) { return "http " + String(code); }
  if (http.getSize() != (int)o.size) { return "wrong size"; }
  if (!Update.begin(o.size, U_FLASH)) { return "no room"; }
  mbedtls_sha256_context sha; mbedtls_sha256_init(&sha); mbedtls_sha256_starts(&sha, 0);
  static uint8_t buf[2048];
  NetworkClient *in = http.getStreamPtr();
  uint32_t done = 0, t0 = millis(), lastByte = millis();
  String error = "";
  while (done < o.size && error == "") {
    int n = in->available() ? in->read(buf, min<uint32_t>(sizeof(buf), o.size - done)) : 0;
    if (n > 0) {
      mbedtls_sha256_update(&sha, buf, n);
      if (Update.write(buf, n) != (size_t)n) error = "write failed";
      done += n; lastByte = millis();
    } else if (millis() - lastByte > 15000 || !in->connected()) error = "connection lost";
    else delay(2);
    if (millis() - t0 > 5 * 60 * 1000UL) error = "too slow";
  }
  mbedtls_sha256_finish(&sha, got); mbedtls_sha256_free(&sha);
  if (error == "" && memcmp(got, want, 32)) error = "file altered";
  if (error != "") { Update.abort(); return error; }
  return Update.end() ? "" : "not a valid firmware";
}

// ---------- settings by Wi-Fi ----------
//
// A new Wi-Fi network or server address, written on the owner's PC (tools/settings.py), locked with
// this board's own public key and signed with the owner's key. The server passes it on but can
// neither read nor change it. It goes in the place not in use: what works now is never overwritten.

int randomBytes(void *, unsigned char *out, size_t len) { esp_fill_random(out, len); return 0; }

// Made by the board itself the first time (with the radio on, which feeds the random generator).
String publicKey() {
  uint8_t pub[65];
  prefs.begin("box", false);
  if (prefs.getBytes("pub", pub, 65) != 65) {
    uint8_t secret[32]; size_t len = 0;
    mbedtls_ecp_group g; mbedtls_mpi d; mbedtls_ecp_point Q;
    mbedtls_ecp_group_init(&g); mbedtls_mpi_init(&d); mbedtls_ecp_point_init(&Q);
    bool ok = !mbedtls_ecp_group_load(&g, MBEDTLS_ECP_DP_SECP256R1) && !mbedtls_ecp_gen_keypair(&g, &d, &Q, randomBytes, NULL)
           && !mbedtls_mpi_write_binary(&d, secret, 32) && !mbedtls_ecp_point_write_binary(&g, &Q, MBEDTLS_ECP_PF_UNCOMPRESSED, &len, pub, 65);
    if (ok) ok = prefs.putBytes("key", secret, 32) == 32 && prefs.putBytes("pub", pub, 65) == 65;
    mbedtls_ecp_point_free(&Q); mbedtls_mpi_free(&d); mbedtls_ecp_group_free(&g);
    memset(secret, 0, sizeof(secret));
    if (!ok) { prefs.end(); return ""; }
  }
  prefs.end();
  return hexOf(pub, 65);
}
uint32_t settingsSerial() { prefs.begin("box", true); uint32_t s = prefs.getUInt("serial", 0); prefs.end(); return s; }

// Box: the sender's one-time public key (65 bytes), nonce (12), the locked text, its check (16).
bool openBox(const String &hex, String &text) {
  int len = hex.length() / 2, n = len - 93;
  static uint8_t box[640], plain[560];
  if (n < 2 || len > (int)sizeof(box) || n >= (int)sizeof(plain) || !unhex(hex.c_str(), box, len)) return false;
  uint8_t secret[32], seed[47] = "sensor-settings", key[32];   // 15 letters, then the shared secret
  prefs.begin("box", true); bool ok = prefs.getBytes("key", secret, 32) == 32; prefs.end();
  mbedtls_ecp_group g; mbedtls_mpi d, z; mbedtls_ecp_point Q; mbedtls_gcm_context gcm;
  mbedtls_ecp_group_init(&g); mbedtls_mpi_init(&d); mbedtls_mpi_init(&z); mbedtls_ecp_point_init(&Q); mbedtls_gcm_init(&gcm);
  ok = ok && !mbedtls_ecp_group_load(&g, MBEDTLS_ECP_DP_SECP256R1) && !mbedtls_mpi_read_binary(&d, secret, 32)
    && !mbedtls_ecp_point_read_binary(&g, &Q, box, 65) && !mbedtls_ecp_check_pubkey(&g, &Q)
    && !mbedtls_ecdh_compute_shared(&g, &z, &Q, &d, randomBytes, NULL) && !mbedtls_mpi_write_binary(&z, seed + 15, 32)
    && !mbedtls_sha256(seed, 47, key, 0) && !mbedtls_gcm_setkey(&gcm, MBEDTLS_CIPHER_ID_AES, key, 256)
    && !mbedtls_gcm_auth_decrypt(&gcm, n, box + 65, 12, NULL, 0, box + 77 + n, 16, box + 77, plain);
  mbedtls_gcm_free(&gcm); mbedtls_ecp_point_free(&Q); mbedtls_mpi_free(&z); mbedtls_mpi_free(&d); mbedtls_ecp_group_free(&g);
  if (ok) { plain[n] = 0; text = (const char *)plain; }
  memset(plain, 0, sizeof(plain)); memset(secret, 0, 32); memset(key, 0, 32); memset(seed, 0, 47);
  return ok;
}

void applySettings() {
  if (!sealed.serial) return;
  Sealed s = sealed; sealed = {};
  if (s.serial <= settingsSerial()) return;   // already done, or an old one sent again
  if (!signedByOwner(String("sensor-settings\n") + deviceId + "\n" + s.serial + "\n" + s.box, s.sig.c_str())) return noteUpdate("settings refused: signature");
  String text; JsonDocument doc;
  if (!openBox(s.box, text) || deserializeJson(doc, text)) return noteUpdate("settings refused: cannot be opened");
  const char *ssid = doc["ssid"], *url = doc["url"], *key = doc["key"];
  // The spare place is overwritten. If the spare server is the one answering now, it is made the main one first.
  if (url && key && onSpare) makeMain(srvSlot);
  prefs.begin("cfg", false);
  if (ssid) { prefs.putString(netSlot ? "ssid" : "ssid2", ssid); prefs.putString(netSlot ? "pass" : "pass2", doc["pass"] | ""); }
  if (url && key) { prefs.putString(srvSlot ? "url" : "url2", url); prefs.putString(srvSlot ? "key" : "key2", key); prefs.putUChar("trials", 20); }
  prefs.end();
  prefs.begin("box", false); prefs.putUInt("serial", s.serial); prefs.end();
  loadConfig();
  noteUpdate(ssid && url ? "new Wi-Fi and server stored" : ssid ? "new Wi-Fi stored" : url && key ? "new server stored" : "settings empty");
}

// Called after a successful sending, so nothing measured is lost by the restart.
void updateIfOffered() {
  if (!offer.on || proving) return;
  offer.on = false;
  String v = offer.version;
  if (v == FW_VERSION) return;
  if (!newerThanMe(offer.version)) return noteUpdate(v + " refused: not newer");
  if (!signedByOwner(String("sensor-firmware\n") + v + "\n" + offer.size + "\n" + offer.sha, offer.sig)) return noteUpdate(v + " refused: signature");
  if (!isnan(lastBattery) && lastBattery < UPDATE_MIN_V) return noteUpdate(v + " waiting: battery low");
  prefs.begin("upd", false);
  if (prefs.getString("ver", "") != v) { prefs.putString("ver", v); prefs.putUChar("loads", 0); prefs.putUChar("runs", 0); }
  int loads = prefs.getUChar("loads", 0), runs = prefs.getUChar("runs", 0);
  bool go = loads < MAX_DOWNLOADS && runs < MAX_INSTALLS;
  if (go) prefs.putUChar("loads", loads + 1);
  prefs.end();
  // Installed already and yet this older firmware is running: it did not work, and was undone.
  if (runs >= MAX_INSTALLS) return noteUpdate(v + " given up: it could not reach the server");
  if (!go) return noteUpdate(v + " given up: too many failed downloads");
  Serial.printf("update: downloading %s, %lu bytes\n", v.c_str(), (unsigned long)offer.size);
  String error = download(offer);
  if (error != "") return noteUpdate(v + " failed: " + error);
  prefs.begin("upd", false); prefs.putUChar("runs", runs + 1); prefs.end();
  noteUpdate(v + " installed, not confirmed");
  Serial.flush();
  wifiOff();
  esp_restart();
}

// "Make me blink": stay awake with the blue light blinking and ask the server every 10 s
// whether to go on. Ends when the button is switched off, or by itself after a while.
void blinkUntilTold() {
  Serial.println("blinking");
  uint32_t t0 = millis(), lastAsk = millis();
  int missed = 0;
  while (blinkAsked && (millis() - t0) / 1000 < BLINK_MAX_S && missed < 6) {
    led(true); waitMs(150); led(false); waitMs(350);
    if (millis() - lastAsk >= 10000) { lastAsk = millis(); if (talk(true, true)) missed = 0; else missed++; }
  }
  blinkAsked = false;
  led(false);
  // Back to normal with a fresh measure, sent at once so the site sees the light is off.
  measure();
  sendKept();
}

// One measuring cycle: measure, and when it is time to send, send. A sensor that failed to send
// twice in a row also calls the other sensors by radio, at a fixed moment of the cycle.
void cycle() {
  // Until the server has been heard once since power-on, try again soon instead of waiting a whole interval.
  uint32_t everyMs = (justStarted() ? min(intervalS, (uint32_t)20) : intervalS) * 1000UL;
  uint64_t now = nowMs();
  // The cycles keep their rhythm even when one starts late (it was listening for another sensor).
  cycleStartMs = nextCycleMs && now - nextCycleMs < everyMs / 2 ? nextCycleMs : now;
  nextCycleMs = cycleStartMs + everyMs;
  measure();
  // Send when the sending interval has passed (a little slack for the time spent awake).
  bool pluggedIn = !isnan(restV) && !isnan(restVSent) && restV - restVSent >= PLUGGED_IN_RISE_V;
  if (pluggedIn) { Serial.println("charger plugged in: sending now"); sayPlugged = true; }
  bool due = justStarted() || pluggedIn || sendNow || nowS() - lastTryAt + intervalS / 2 >= sendEveryS;
  sendNow = false;
  if (due) {
    lastTryAt = cycleStartMs / 1000;
    restVSent = restV;   // also when the sending fails: one early try per jump
    bool handed = false;
    if (fails >= 2 && restSendS > sendEveryS) {
      intervalS = restIntervalS; sendEveryS = restSendS;
      nextCycleMs = cycleStartMs + intervalS * 1000ULL;
    }
    if (fails >= 2) {
      while (nowMs() < cycleStartMs + CALL_AFTER_WAKE_MS) waitMs(5);
      handed = call();
      if (handed) sentOnce = true;
      if (handed && !quietLed) for (int i = 0; i < 2; i++) { led(true); waitMs(250); led(false); waitMs(150); }   // two lights = handed to another sensor
    }
    // With the measures handed over, the Wi-Fi is tried again only once in six sending times:
    // a failed try keeps the radio on for many seconds.
    if ((!handed || ++handedCycles % 6 == 0) && sendKept()) { applySettings(); updateIfOffered(); }
  }
  lastWakeMs = nowMs() - cycleStartMs;
}

// Blinking asked by radio: nobody to ask every ten seconds, so it goes on for its time. The cycles go on too:
// the relay expects the next call at its moment, and the order to stop comes with it.
void blinkWithoutWifi() {
  Serial.println("blinking, no wifi");
  while (nowMs() < blinkUntilMs && !blinkAsked) {
    led(true); waitMs(150); led(false); waitMs(350);
    if (Appointment *a = dueAppointment()) listenFor(*a);
    if (nowMs() >= nextCycleMs) cycle();
  }
  blinkUntilMs = 0;
  led(false);
}

// ---------- sleeping ----------

void noteAwake() { uint32_t sofar = millis() - nappedMs; diag.awakeMs += sofar - awakeNoted; awakeNoted = sofar; }

// On the charger: short light naps, with a look at the battery after each one.
void napOnCable(uint64_t target) {
  Serial.println("on the charger: light naps");
  Serial.flush();
  cable.restart();
  while (nowMs() + 30 < target) {
    uint32_t before = millis(), ms = min<uint64_t>(target - nowMs(), CABLE_LOOK_MS);
    esp_sleep_enable_timer_wakeup((uint64_t)ms * 1000ULL);
    if (esp_light_sleep_start() != ESP_OK) { waitMs(ms); continue; }   // refused: wait awake, not in a tight loop
    napped = true;
    // The time asleep was counted by the imprecise clock: put it right like in deep sleep.
    uint32_t counted = millis() - before, real = lroundf(counted / sleepScale);
    clockBaseMs += (int64_t)real - counted;
    sleptMs += real; nappedMs += counted; diag.napMs += counted;
    float v = 0; int n = 0;
    for (int i = 0; i < 4; i++) { float one = readBattery(); if (!isnan(one)) { v += one; n++; } }
    if (n && cable.pulledOut(v / n)) {
      Serial.println("cable pulled out: sending now");
      onCable = false; sayUnplugged = sendNow = true;
      nextCycleMs = nowMs();
      return;
    }
  }
}

// Sleeps until the next thing to do: the next measure or an appointment to listen.
void nap() {
  wifiOff();
  uint64_t target = min(nextCycleMs, nextAppointmentMs()), now = nowMs();
  uint32_t sleepMs = target > now ? (uint32_t)min<uint64_t>(target - now, 86400000ULL) : 0;
  if (sleepMs < 20) return;
  if (proving || sleepMs < 1500) { waitMs(sleepMs); return; }   // too short to be worth a deep sleep
  if (onCable && nowMs() - cableSinceMs < CABLE_MAX_MS) return napOnCable(target);
  Serial.printf("deep sleep %lu ms\n\n", (unsigned long)sleepMs);
  Serial.flush();
  noteAwake();
  clockBaseMs += millis() + sleepMs;
  sleptMs += sleepMs;
  asleepUs = (uint64_t)((double)sleepMs * 1000.0 * sleepScale);
  esp_sleep_enable_timer_wakeup(asleepUs);
  asleepAtUs = esp_rtc_get_time_us();
  esp_deep_sleep_start();
}

void setup() {
  pinMode(BLUE_LED, OUTPUT);
  led(false);
  Serial.begin(115200);
  // The factory MAC address, readable before the Wi-Fi is switched on.
  uint64_t raw = ESP.getEfuseMac();
  for (int i = 0; i < 6; i++) myMac[i] = (raw >> (8 * i)) & 0xff;
  char id[13]; snprintf(id, sizeof(id), "%02X%02X%02X%02X%02X%02X", myMac[0], myMac[1], myMac[2], myMac[3], myMac[4], myMac[5]);
  deviceId = id;
  loadConfig();
  diag.wakes++;
  if (esp_reset_reason() == ESP_RST_DEEPSLEEP && asleepAtUs) {
    // Falling asleep and starting up take time too, a fixed amount at every waking whatever the interval, and millis()
    // starts after it. The clock that runs during the sleep saw it: added here, so that it is not taken for a slow clock.
    int64_t unseen = (int64_t)(esp_rtc_get_time_us() - asleepAtUs - asleepUs) - micros();
    if (unseen > 0 && unseen < 2000000) { bootMs = unseen / 1000; clockBaseMs += bootMs; }
  }
  if (esp_reset_reason() != ESP_RST_DEEPSLEEP) {
    onCable = sayUnplugged = napped = false; diag = {}; diag.wakes = 1;
    startProving();
    loadSettings();
    // A restart that is not a wake-up from sleep (power-on, crash, new firmware): the clock starts
    // from zero again, so everything that was timed on the old clock is dropped.
    clockBaseMs = 0; nextCycleMs = 0; keptN = 0; lastTryAt = 0; sentOnce = false; fails = 0;
    restV = restVSent = NAN;
    restIntervalS = restSendS = 0;
    heardServerMs = heardOwnMs = syncServerMs = syncOwnMs = sleptMs = 0; clockPpm = INT32_MIN;
    prefs.begin("cfg", true); sleepScale = constrain(prefs.getFloat("sleepx", 1), 0.95f, 1.05f); prefs.end();
    pending.len = 0; pendingFrom = pendingTo = 0; storeOpen(); bootCode = resetCode(); bootTold = false; laterAppointment.on = false; callNo = 0; unanswered = 0; handedCycles = 0;
    for (int i = 0; i < MAX_CARRIED; i++) carried[i].len = 0;
    for (int i = 0; i < MAX_APPOINTMENTS; i++) appointments[i].on = false;
    for (int i = 0; i < MAX_MET; i++) met[i].on = false;
    bootNonce = esp_random();   // tells the server that the block numbering started again
    // Just plugged in: a few seconds to receive settings over USB.
    waitMs(1500);
    Serial.printf("sensor %s, %s %s\n", id, FW_MARK, configured() ? "configured" : "NOT configured: run tools/provision.py");
  }
  // Without Wi-Fi name, server and key there is nothing to do: wait for them, blinking slowly.
  while (!configured()) { led(true); waitMs(100); led(false); waitMs(1900); }
}

void loop() {
  Appointment *a = dueAppointment();
  if (a) listenFor(*a);
  if (nowMs() >= nextCycleMs) {
    // Listening comes first: an appointment that falls within this cycle would be missed, and with two sensors
    // waking at about the same moment every one of them would. The cycle takes as long as the last one, at most
    // 15 s; its measure waits. Not when this sensor has lost the Wi-Fi itself: then others count on the moment of its call.
    for (int i = 0; i < MAX_APPOINTMENTS && fails < 2; i++) {
      uint64_t at = nextAppointmentMs();
      if (at > nowMs() + constrain(lastWakeMs, 5000u, 15000u)) break;
      while (nowMs() < at) waitMs(5);
      if (Appointment *b = dueAppointment()) listenFor(*b);
    }
    cycle();
  }
  if (nowMs() < blinkUntilMs) blinkWithoutWifi();
  if (blinkAsked) blinkUntilTold();
  nap();
}
