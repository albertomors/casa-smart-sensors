// From volts to the percentage shown. Pure functions: worker.js gives them the readings.

// LiPo voltage at rest to percent. A general table: the discharges recorded on 23-24/12 disagree with each other
// by more than they do with it. Only the top is ours: full batteries settle between 4.06 and 4.10 V.
const CURVE = [
  [4.06, 100], [4.0, 85], [3.9, 65], [3.8, 50], [3.75, 40],
  [3.7, 30], [3.65, 20], [3.6, 12], [3.5, 5], [3.3, 0],
];
export function percentAtRest(v) {
  if (v == null) return null;
  if (v >= CURVE[0][0]) return 100;
  for (let i = 1; i < CURVE.length; i++) {
    const [v1, p1] = CURVE[i - 1], [v2, p2] = CURVE[i];
    if (v >= v2) return Math.round(p2 + ((v - v2) / (v1 - v2)) * (p1 - p2));
  }
  return 0;
}
export const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

// On the cable the voltage is higher than the battery's own: 0.30 V as soon as it is plugged in, 0.165 V towards the
// end (Torre, 24/12: 4.188 V, then 4.02 once settled). Without the second one the level at the end is right; before, it
// would be too high, so it also climbs no faster than a real charge: 2 % a minute on Torre, 3.6 on Cavallo.
const CABLE_V = 0.165, CLIMB_PER_MIN = 2.5;
// Never below where it started, never 100 before the charge is known to be over.
export const percentCharging = (volts, startPercent, minutes) =>
  Math.min(99, Math.max(startPercent, Math.min(percentAtRest(volts - CABLE_V), Math.round(startPercent + CLIMB_PER_MIN * minutes))));

// Just unplugged the voltage takes half an hour to come down: until then not more than the last level shown on the cable.
export const SETTLING_S = 30 * 60;
export const percentSettling = (volts, lastPercent) => Math.min(percentAtRest(volts), lastPercent);
