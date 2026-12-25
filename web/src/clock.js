// When will a sensor call next, and how sure is that? One Kalman filter per sensor.
//
// State: the server's time (ms) at a moment of the sensor's own clock, and by how much that clock really
// runs slow or fast (parts per one, before the sensor's own correction "fix"). Every contact is a measurement.
// Without contacts nothing is corrected: the uncertainty grows, and so does the window to listen in.
// Kept as {key, own, at, e, fix, p00, p01, p11}; the p are the covariance (ms^2, ms, 1).

const RATE_FIRST = 0.003;             // uncertainty of a clock never measured: 0.3 % (measured on ours: 0.3-0.5 %)
const RATE_MOST = 0.004;              // and it never grows beyond this
const RATE_WANDER = 3e-4, WANDER_MS = 6 * 3600e3;   // a guess: temperature moves the clock by 0.03 % in about six hours
const STEP_MS2 = 30 ** 2 / 60e3;      // small irregularities at each waking: 30 ms a minute, a guess
const Q = 2 * RATE_WANDER ** 2 / WANDER_MS;

// The state moved to a later moment of the sensor's own clock.
export function predict(c, own) {
  const dt = own - c.own, a = Math.abs(dt);
  return { ...c, own, at: c.at + dt * (1 + c.e - c.fix),
    p00: c.p00 + 2 * dt * c.p01 + dt * dt * c.p11 + Q * a ** 3 / 3 + STEP_MS2 * a,
    p01: c.p01 + dt * c.p11 + Q * a * a / 2, p11: Math.min(RATE_MOST ** 2, c.p11 + Q * a) };
}
export const sigma = (c) => Math.sqrt(c.p00);

// A new measurement: at its own time "own" it was "at" for the server, give or take "r" ms. The key names the
// clock that "own" is read on (a restart begins a new one): with a new key only what is known of the speed stays.
// Gives {c, err, sd}: the new state, how wrong the forecast was and how wrong it expected to be (null if there was none).
export function learn(c, { key, own, at, r, fix = 0 }) {
  const fresh = () => ({ key, own, at, fix, e: c ? c.e : fix, p00: r * r, p01: 0, p11: c ? Math.min(RATE_MOST ** 2, c.p11 + 1e-7) : RATE_FIRST ** 2 });
  if (!c || c.key !== key) return { c: fresh(), err: null, sd: null };
  if (own < c.own) return { c, err: null, sd: null };   // told again after a lost answer: already known
  const p = predict({ ...c, fix }, own), err = at - p.at, s = p.p00 + r * r, sd = Math.sqrt(s);
  if (Math.abs(err) > 6 * sd + 2000) return { c: fresh(), err, sd };   // no clock error explains this: the rhythm was broken
  const k0 = p.p00 / s, k1 = p.p01 / s;
  return { err, sd, c: { ...p, at: p.at + k0 * err, e: p.e + k1 * err, p00: p.p00 * (1 - k0), p01: p.p01 * (1 - k0), p11: p.p11 - k1 * p.p01 } };
}
