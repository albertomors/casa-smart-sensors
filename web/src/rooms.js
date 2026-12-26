// The temperature of a room from the single measures of the sensors in it, with no fixed step:
// every point is one round of measures, at the pace the sensors really measure.

const median = (a) => a.sort((x, y) => x - y)[a.length >> 1];

// A sensor's value at a moment: between its two nearest measures, or its last one until the next is due.
function valueAt(list, t, pace) {
  let lo = 0, hi = list.length;   // first measure after t
  while (lo < hi) { const m = (lo + hi) >> 1; if (list[m][0] > t) hi = m; else lo = m + 1; }
  const a = list[lo - 1], b = list[lo];
  if (a && a[0] === t) return a[1];
  if (a && b && b[0] - a[0] <= 3 * pace) return a[1] + ((b[1] - a[1]) * (t - a[0])) / (b[0] - a[0]);
  if (a && t - a[0] <= 1.5 * pace) return a[1];
  return null;
}

// readings: [{ device, ts, temp }] of one room, oldest first. Returns [[ts, temp]].
export function roomLine(readings) {
  const sensors = new Map();
  for (const r of readings) {
    if (!sensors.has(r.device)) sensors.set(r.device, { list: [] });
    sensors.get(r.device).list.push([r.ts, r.temp]);
  }
  if (sensors.size <= 1) return readings.map((r) => [r.ts, r.temp]);
  for (const s of sensors.values()) s.pace = s.list.length > 1 ? median(s.list.slice(1).map((p, i) => p[0] - s.list[i][0])) : 0;
  // A round: every sensor at most once, and over when its first sensor should have measured again.
  const rounds = [];
  let round = null;
  for (const r of readings) {
    if (!round || round.has.has(r.device) || r.ts - round.times[0] >= round.pace) rounds.push(round = { has: new Set(), times: [], pace: sensors.get(r.device).pace });
    round.has.add(r.device); round.times.push(r.ts);
  }
  return rounds.map(({ times, has }) => {
    const t = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
    const values = [];
    for (const [device, s] of sensors) {
      let v = valueAt(s.list, t, s.pace);
      // Its own round always counts, also just before its first measure.
      if (v == null && has.has(device)) v = s.list.reduce((a, b) => (Math.abs(b[0] - t) < Math.abs(a[0] - t) ? b : a))[1];
      if (v != null) values.push(v);
    }
    return [t, values.reduce((a, b) => a + b, 0) / values.length];
  });
}
