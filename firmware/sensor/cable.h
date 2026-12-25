#pragma once
#include <math.h>
// Notices the moment the charger's cable is pulled out, from the battery voltage read every couple
// of seconds. While charging the voltage rises or stays; without the cable it drops at once, by
// 0.08 V half way and hardly 0.01 V once the charger has finished (measured; with the cable in, the
// readings move by less than 0.002 V). One low reading proves nothing,
// three in a row do. A slow fall (the charger ending its work) moves the reference along with it.
struct CableWatch {
  static constexpr float DROP_V = 0.006f;
  float ref = NAN; int skip = 2, low = 0;
  uint16_t looks = 0, lows = 0; float worst = 0;   // for the diagnostics: how steady the readings really are
  void restart() { ref = NAN; skip = 2; low = 0; }   // after a sending: the battery recovers for a few seconds
  bool pulledOut(float v) {
    if (isnan(v)) return false;
    if (skip) { skip--; return false; }
    if (isnan(ref)) { ref = v; return false; }
    looks++;
    if (v - ref < worst) worst = v - ref;
    if (v <= ref - DROP_V) { lows++; return ++low >= 3; }
    low = 0; ref += 0.1f * (v - ref);
    return false;
  }
};
