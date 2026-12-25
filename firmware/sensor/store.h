#pragma once
// The measures not yet sent, in flash: they survive a reset and an empty battery.
//
// They go one after the other in a 128 KB area of their own ("spiffs" in the partition table), far
// from the Wi-Fi settings. The area is used in turns: a sector (4 KB) is erased only when the writing
// comes round to it again, so it does not wear out. 32 sectors of 511 measures: at one every ten
// minutes, more than a hundred days. When it is full the oldest sector is dropped.
//
// Sector: magic u32, sequence number u32 (sector = number % sectors), then 511 measures of 8 bytes:
// server time in seconds u32, hundredths of a degree i16, check u8, state u8 (LIVE, then 0 = sent;
// flash can turn ones into zeros without erasing). A write cut short by a power loss fails the check.
#include <esp_partition.h>

struct Saved { uint32_t at; int16_t centi; uint8_t check, state; };
static_assert(sizeof(Saved) == 8, "a measure in flash takes 8 bytes");
const uint32_t STORE_MAGIC = 0x314D5354, STORE_SECTOR = 4096, STORE_SLOTS = STORE_SECTOR / 8 - 1;
const uint8_t STORE_LIVE = 0x5A;

// A position is sequence number * STORE_SLOTS + slot: it only grows. Kept during deep sleep.
RTC_DATA_ATTR uint32_t storeHead = 0, storeTail = 0;   // where the next one goes; the first that may still be unsent
RTC_DATA_ATTR uint32_t storeLeft = 0;                  // how many are unsent
RTC_DATA_ATTR uint32_t storeValid = 0;                 // sectors with a good header, one bit each
RTC_DATA_ATTR bool storeReady = false;

const esp_partition_t *storeArea() {
  static const esp_partition_t *p = nullptr;
  if (!p) p = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, nullptr);
  return p;
}
uint32_t storeSectors() { uint32_t n = storeArea()->size / STORE_SECTOR; return n < 32 ? n : 32; }
uint32_t storeSector(uint32_t pos) { return pos / STORE_SLOTS % storeSectors(); }
uint32_t storeAddress(uint32_t pos) { return storeSector(pos) * STORE_SECTOR + 8 + pos % STORE_SLOTS * 8; }
uint8_t storeCheck(const Saved &s) {   // CRC-8
  uint8_t in[6], c = 0xA7; memcpy(in, &s.at, 4); memcpy(in + 4, &s.centi, 2);
  for (uint8_t b : in) { c ^= b; for (int i = 0; i < 8; i++) c = c & 0x80 ? c << 1 ^ 0x07 : c << 1; }
  return c;
}
bool storeLive(const Saved &s) { return s.state == STORE_LIVE && s.check == storeCheck(s); }
bool storeEmpty(const Saved &s) { const uint8_t *b = (const uint8_t *)&s; for (int i = 0; i < 8; i++) if (b[i] != 0xFF) return false; return true; }

// Calls each(position, measure) from one position up to another; it stops when each says false.
template <typename F> void storeWalk(uint32_t from, uint32_t to, F each) {
  Saved some[32];
  while (from < to) {
    uint32_t n = STORE_SLOTS - from % STORE_SLOTS;   // to the end of this sector
    if (n > to - from) n = to - from;
    if (!(storeValid >> storeSector(from) & 1)) { from += n; continue; }
    if (n > 32) n = 32;
    if (esp_partition_read(storeArea(), storeAddress(from), some, n * 8) != ESP_OK) return;
    for (uint32_t i = 0; i < n; i++) if (!each(from + i, some[i])) return;
    from += n;
  }
}
void storeTrim() {   // the tail moves up to the first unsent one
  uint32_t first = storeHead;
  storeWalk(storeTail, storeHead, [&](uint32_t pos, const Saved &s) { if (!storeLive(s)) return true; first = pos; return false; });
  storeTail = first;
}

// Starts the sector of this sequence number, dropping what the oldest one held.
bool storeStart(uint32_t seq) {
  uint32_t n = storeSectors(), at = seq % n;
  if (seq >= n && storeTail < (seq - n + 1) * STORE_SLOTS) {
    storeWalk(storeTail, (seq - n + 1) * STORE_SLOTS, [&](uint32_t, const Saved &s) { if (storeLive(s) && storeLeft) storeLeft--; return true; });
    storeTail = (seq - n + 1) * STORE_SLOTS;
  }
  storeValid &= ~(1UL << at);
  uint32_t head[2] = { STORE_MAGIC, seq };
  if (esp_partition_erase_range(storeArea(), at * STORE_SECTOR, STORE_SECTOR) != ESP_OK) return false;
  if (esp_partition_write(storeArea(), at * STORE_SECTOR, head, 8) != ESP_OK) return false;
  storeValid |= 1UL << at;
  storeHead = seq * STORE_SLOTS;
  return true;
}

// After a restart: finds again what was unsent. After deep sleep there is nothing to do.
void storeOpen() {
  storeReady = false; storeHead = storeTail = storeLeft = storeValid = 0;
  if (!storeArea() || storeSectors() < 2) return;
  uint32_t n = storeSectors(), last = 0, seqs[32];
  for (uint32_t i = 0; i < n; i++) {
    uint32_t head[2];
    seqs[i] = 0;
    if (esp_partition_read(storeArea(), i * STORE_SECTOR, head, 8) != ESP_OK) return;
    if (head[0] == STORE_MAGIC && head[1] && head[1] % n == i && head[1] < UINT32_MAX / STORE_SLOTS - 1) { seqs[i] = head[1]; if (head[1] > last) last = head[1]; }
  }
  for (uint32_t i = 0; i < n; i++) if (seqs[i] && seqs[i] + n > last) storeValid |= 1UL << i;
  if (!last) { storeReady = storeStart(1); storeTail = storeHead; return; }
  uint32_t end = (last + 1) * STORE_SLOTS;
  storeHead = last * STORE_SLOTS;
  storeWalk(storeHead, end, [&](uint32_t pos, const Saved &s) { if (!storeEmpty(s)) storeHead = pos + 1; return true; });
  storeTail = last >= n ? (last - n + 1) * STORE_SLOTS : 0;
  storeWalk(storeTail, storeHead, [&](uint32_t, const Saved &s) { if (storeLive(s)) storeLeft++; return true; });
  storeTrim();
  storeReady = true;
}

bool storeBegun(uint32_t seq) {
  uint32_t head[2];
  return storeValid >> seq % storeSectors() & 1 && esp_partition_read(storeArea(), seq % storeSectors() * STORE_SECTOR, head, 8) == ESP_OK && head[0] == STORE_MAGIC && head[1] == seq;
}
bool storeAdd(uint32_t at, int16_t centi) {
  if (!storeReady) return false;
  // The head at the very start of a sector means that the one before is full and this one is not begun.
  if (storeHead % STORE_SLOTS == 0 && !storeBegun(storeHead / STORE_SLOTS) && !storeStart(storeHead / STORE_SLOTS)) return false;
  Saved s = { at, centi, 0, STORE_LIVE }, back;
  s.check = storeCheck(s);
  uint32_t where = storeAddress(storeHead);
  storeHead++;   // also when it fails: that place is no longer clean
  if (esp_partition_write(storeArea(), where, &s, 8) != ESP_OK) return false;
  if (esp_partition_read(storeArea(), where, &back, 8) != ESP_OK || memcmp(&s, &back, 8)) return false;
  storeLeft++;
  return true;
}

// The oldest unsent ones, not older than minAt, leaving out the positions from..to. Returns how many.
int storeTake(uint32_t minAt, uint32_t outFrom, uint32_t outTo, Saved *list, uint32_t *where, int most) {
  int n = 0;
  if (storeReady && storeLeft && most > 0) storeWalk(storeTail, storeHead, [&](uint32_t pos, const Saved &s) {
    if (!storeLive(s) || s.at < minAt || (outTo && pos >= outFrom && pos <= outTo)) return true;
    list[n] = s; where[n++] = pos;
    return n < most;
  });
  return n;
}
void storeSent(uint32_t from, uint32_t to) {   // the unsent ones from..to, both included, have arrived
  if (!storeReady) return;
  if (from < storeTail) from = storeTail;   // dropped meanwhile
  storeWalk(from, to + 1 < storeHead ? to + 1 : storeHead, [&](uint32_t pos, const Saved &s) {
    if (!storeLive(s)) return true;
    Saved done = s; done.state = 0;
    esp_partition_write(storeArea(), storeAddress(pos), &done, 8);
    if (storeLeft) storeLeft--;
    return true;
  });
  storeTrim();
}
