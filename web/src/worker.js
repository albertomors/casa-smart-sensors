// API for the temperature sensors and the dashboard.
// Static files in ./public are served by the platform; only /api/* reaches this code.

import { roomLine } from "./rooms.js";
import { median, percentAtRest, percentCharging, percentSettling, SETTLING_S } from "./battery.js";
import { learn, predict, sigma } from "./clock.js";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const now = () => Math.floor(Date.now() / 1000);
const DEFAULT_MIN_TEMP = 17;
const LOW_BATTERY_PERCENT = 20;
// A LiPo's voltage jumps up when the charger is plugged in and sags when it is removed.
// Measured on 22/12: a full tenstar went from 4.152 V to 4.130 V a minute after unplugging; scotch,
// unplugged half way, from 4.126 V to 4.046 V. The starting step is still a guess.
const CHARGE_START_RISE_V = 0.05;
const CHARGE_END_DROP_V = 0.01;
// On the charger the voltage gets near its top long before the battery is full, so one high
// reading is not enough: it must still be there after this many seconds.
const FULL_V = 4.12, FULL_HOLD_S = 20 * 60, FULL_OVER_V = 4.0;   // full, cable still in: 4.11 V at rest and 4.08 while sending (pc, 23/12)
// Since 0.5.8 the sensor feels the charger ending its work: for those the time is only a last resort.
const FULL_HOLD_WATCHING_S = 3 * 3600;
// A box moved to another room needs time to take its temperature. Measured on 23/12, from the balcony (9 °C)
// to the living room (19 °C): the difference halves every 5 minutes, so after 15 a tenth of it is left.
// Those first measures show on the map, but do not enter the room's history.
const SETTLE_S = 15 * 60;
const watchesCable = (fw) => { const [a, b, c] = String(fw).split(".").map(Number); return a > 0 || b > 5 || (b === 5 && c >= 8); };
// A probe just soldered really reads 73 °C (pc, 23/12), but no room or balcony does: kept as "no temperature".
const roomTemp = (v) => (Number.isFinite(v) && v >= -30 && v <= 50 ? v : null);
// The value itself is kept aside, for the notice.
const keepOdd = (env, id, ts, temp) => (Number.isFinite(temp) && roomTemp(temp) == null
  ? [env.DB.prepare(`UPDATE devices SET odd = ? WHERE id = ?`).bind(JSON.stringify({ ts, temp }), id)] : []);
// devices.charging: 0 = normal, 1 = on the charger, 2 = taken off the charger, waiting to be put
// back in a room, 3 = full (on the cable or just taken off), waiting to be put back in a room.
const HEATING_DEFAULTS = { room: null, day_temp: 20, night_temp: 17, day_start: "06:00", night_start: "22:00", hysteresis: 0.3 };   // hysteresis: it starts this far below the threshold and stops at the threshold

// What the server asks of a sensor, in seconds. In test mode (admin) the measuring interval
// is replaced by a short one and the sending interval keeps the same proportion to it.
// On the charger the cable gives the power, so it sends often: the page soon shows that it is full
// or unplugged. Not when it only gets here through another sensor, which would have to wake as often.
const CHARGING_SEND_S = 120;
// The intervals chosen on the site. A sensor in a faster mode goes back to them when it loses the Wi-Fi.
const ordinary = (device) => ({ interval: device.interval_min * 60, send_every: device.interval_min * 60 * Math.max(1, Math.round(device.send_min / device.interval_min)) });
// Watching the cable costs battery if the end of the charge goes unnoticed: six hours at most.
const CABLE_MAX_S = 6 * 3600;
const onCable = (device) => device.charging === 1 && now() - (device.charging_since || 0) < CABLE_MAX_S;
function wanted(device) {
  if (device.charging === 1 && onCable(device) && !device.test_s && !relayOf(device).via)
    return { interval: Math.min(CHARGING_SEND_S, device.interval_min * 60), send_every: CHARGING_SEND_S };
  const interval = device.test_s || device.interval_min * 60;
  return { interval, send_every: interval * Math.max(1, Math.round(device.send_min / device.interval_min)) };
}
// What the sensor said about itself at its last contact (see ingest).
const reportOf = (device) => { try { return JSON.parse(device.report || "{}"); } catch { return {}; } };
// The intervals a sensor is using: the ones in the last answer it got ("told"), because it applies them
// at once. Changed on the site after that, they wait for its next contact.
// Reached through another sensor since: what it said in its last block.
const newerRelay = (device) => { const r = relayOf(device); return r.via && r.at > (reportOf(device).at || 0) ? r : null; };
const using = (device) => { const rep = reportOf(device), r = newerRelay(device); if (r) return { interval: r.interval, send_every: r.send_every }; return rep.told || (rep.interval != null ? { interval: rep.interval, send_every: rep.send_every } : null); };
const appliedSend = (device) => using(device)?.send_every || wanted(device).send_every;
// Seconds from the last message to the next one. Right after the intervals change it is not simply the
// new one: the next waking was already set with the old interval, and only from there the new ones count.
function nextSendIn(device) {
  const rep = reportOf(device), told = rep.told;
  if (newerRelay(device) || !told || !rep.interval || (told.interval === rep.interval && told.send_every === rep.send_every)) return appliedSend(device);
  let at = rep.interval;
  while (at + told.interval / 2 < told.send_every) at += told.interval;
  return at;
}

function isOffline(device, t) {
  if (!device.last_seen) return true;
  // Two missed check-ins plus a margin.
  // Never less than a minute: a single connection can take several seconds.
  // If the last answer was lost on the way, it still goes by what it reported.
  const every = Math.max(appliedSend(device), reportOf(device).send_every || 0);
  return t - device.last_seen > Math.max(60, every * 2 + Math.min(600, every));
}

const BLINK_MAX_S = 15 * 60; // a forgotten "blink" switches itself off: it keeps the Wi-Fi on and empties the battery in hours
// The order matters: the sensors name a simulation by its position in this list when they talk by radio.

// A balcony is outdoors: no "too cold" limit and no warning there (ids as in public/house.js).
const isBalcony = (room) => room.startsWith("balcone-");
const isRoomId = (v) => typeof v === "string" && /^[a-z0-9-]{1,40}$/.test(v);

// ---------- sensors ----------

async function ensureDevice(env, id, t) {
  // A new sensor gets the next free number as its name.
  await env.DB.prepare(
    // A new sensor starts with: a measure every 10 minutes, sent every 30, power saving off.
    `INSERT OR IGNORE INTO devices (id, name, created_at, interval_min, send_min, led_quiet)
     VALUES (?1, 'Sensore ' || (SELECT COUNT(*) + 1 FROM devices), ?2, 10, 30, 0)`
  ).bind(id, t).run();
}

// Many measures of one sensor in two statements, whatever their number: a request may only do so many.
function storeMany(env, id, rows, fw) {
  const num = (v) => (Number.isFinite(v) ? v : null);
  const list = rows.map((r) => [Math.floor(r.ts), roomTemp(r.temp), num(r.battery), Number.isFinite(r.rssi) ? Math.round(r.rssi) : null]);
  const newest = rows.reduce((a, b) => (b.ts > a.ts ? b : a));
  return env.DB.batch([
    ...keepOdd(env, id, Math.floor(newest.ts), newest.temp),
    env.DB.prepare(`UPDATE devices SET last_seen = MAX(COALESCE(last_seen, 0), ?2), fw_version = COALESCE(?3, fw_version) WHERE id = ?1`)
      .bind(id, Math.max(...list.map((r) => r[0])), fw ?? null),
    env.DB.prepare(
      `INSERT OR REPLACE INTO readings (device_id, ts, temp_c, battery_v, rssi)
       SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?2)`
    ).bind(id, JSON.stringify(list)),
  ]);
}
function readingStatements(env, r, t) {
  const ts = Number.isFinite(r.ts) ? Math.floor(r.ts) : t;
  const num = (v) => (Number.isFinite(v) ? v : null);
  return [
    ...keepOdd(env, r.id, ts, r.temp),
    env.DB.prepare(
      `UPDATE devices SET last_seen = MAX(COALESCE(last_seen, 0), ?2), fw_version = COALESCE(?3, fw_version) WHERE id = ?1`
    ).bind(r.id, ts, r.fw ?? null),
    env.DB.prepare(
      `INSERT OR REPLACE INTO readings (device_id, ts, temp_c, battery_v, rssi) VALUES (?1, ?2, ?3, ?4, ?5)`
    ).bind(r.id, ts, roomTemp(r.temp), num(r.battery), Number.isFinite(r.rssi) ? Math.round(r.rssi) : null),
  ];
}

const deviceId = (v) => {
  const id = String(v || "").toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(id)) throw new Error("bad device id");
  return id;
};

// The sensor has no pin that says "the charger is plugged in", so the server reads it
// from the battery voltage. A sensor on the charger is taken out of its room at once
// (the charger warms the box, and it has usually been carried elsewhere): its readings
// count for no room until someone drags it back onto the map.
// Since firmware 0.5.8 the sensor also says when it felt the cable go in or out (hint): it compares
// voltages taken with the Wi-Fi off, which are steadier than the ones it sends.
async function detectCharging(env, r, ts, hint = {}) {
  if (!Number.isFinite(r.battery)) return;
  const d = await env.DB.prepare(`SELECT id, charging, charging_since, full_since, battery_cal, before_charge FROM devices WHERE id = ?`).bind(r.id).first();
  const { results: [prev, older] } = await env.DB.prepare(
    `SELECT ts, battery_v FROM readings WHERE device_id = ? AND ts < ? AND battery_v IS NOT NULL ORDER BY ts DESC LIMIT 2`
  ).bind(r.id, ts).all();
  if (!prev) return;
  // Against the higher of the last two: a single low reading made the next one look like a cable (Torre, 24/12: 4.02, 3.96, 4.02 V).
  const change = r.battery - Math.max(prev.battery_v, older?.battery_v ?? 0);
  const volts = r.battery * d.battery_cal;
  if (d.charging !== 1 && d.charging !== 3 && !hint.unplugged && (change >= CHARGE_START_RISE_V || (hint.plugged && change >= CHARGE_START_RISE_V / 2))) {
    const at = await openPlace(env, r.id), { room, map_x, map_y } = await getCharging(env);
    // Plugged in again before anybody had put it back: where it was before the first time still counts.
    const before = d.charging === 2 ? d.before_charge : at && JSON.stringify({ room: at.room, map_x: at.map_x, map_y: at.map_y });
    const steps = [env.DB.prepare(`UPDATE devices SET charging = 1, charging_since = ?2, before_charge = ?3 WHERE id = ?1`).bind(r.id, ts, before ?? null)];
    // Moved just after the previous reading, so this one already counts for the charging room, or for none.
    if (at && at.room !== room) steps.push(env.DB.prepare(`UPDATE placements SET to_ts = ? WHERE id = ?`).bind(prev.ts + 1, at.id));
    if (room && at?.room !== room) steps.push(newPlace(env, r.id, { room, map_x, map_y }, prev.ts + 1));
    await env.DB.batch(steps);
  } else if (d.charging === 1) {
    // Against the highest voltage of this charge in the last hour, not just the last message:
    // sending often, a slow fall would be too small from one message to the next.
    const since = d.charging_since || 0;
    const top = await env.DB.prepare(
      `SELECT MAX(battery_v) AS v FROM readings WHERE device_id = ? AND ts >= ? AND ts < ?`
    ).bind(r.id, Math.max(since, ts - 3600), ts).first();
    const dropped = !!hint.unplugged || r.battery - (top.v ?? prev.battery_v) <= -CHARGE_END_DROP_V;
    const before = await env.DB.prepare(
      `SELECT battery_v FROM readings WHERE device_id = ? AND ts >= ? AND ts <= ? AND battery_v IS NOT NULL ORDER BY ts DESC LIMIT 1`
    ).bind(r.id, since, ts - (watchesCable(r.fw) ? FULL_HOLD_WATCHING_S : FULL_HOLD_S)).first();
    // Full counts first: when the charger ends its work (blue light) the voltage falls by 0.04 V and
    // the sensor takes it for the cable. Seen on tenstar on 23/12: 4.21 V, then 4.17.
    if (volts >= FULL_V && (dropped || (before && before.battery_v * d.battery_cal >= FULL_V)))
      await env.DB.prepare(`UPDATE devices SET charging = 3, full_since = ? WHERE id = ?`).bind(ts, r.id).run();
    else if (dropped) await offCharger(env, d, ts);
    // Once full nothing tells whether the cable is still in: the voltage settles to the same 4.10 V, and
    // pulling the cable leaves no mark (tenstar and pc, 23/12). So it stays "full" until somebody says it
    // is unplugged (see unplugged) or moves it, or until the battery has clearly been used.
  } else if (d.charging === 3) {
    if (volts < FULL_OVER_V) await offCharger(env, d, ts);
  }
}

async function getHeating(env) {
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'heating'`).first();
  return { ...HEATING_DEFAULTS, ...(row ? JSON.parse(row.value) : {}) };
}

// Middle of the last three voltages between two moments: a single reading can be 0.02 V off.
async function voltsBetween(env, d, from, until) {
  const { results } = await env.DB.prepare(`SELECT battery_v AS v FROM readings WHERE device_id = ? AND ts >= ? AND ts < ? AND battery_v IS NOT NULL ORDER BY ts DESC LIMIT 3`)
    .bind(d.id, from, until).all();
  return results.length ? median(results.map((r) => r.v)) * d.battery_cal : null;
}
// The level to show, without the jumps the cable makes (see battery.js).
async function batteryLevel(env, d, last) {
  if (last?.battery_v == null) return null;
  const volts = last.battery_v * d.battery_cal, since = d.charging_since || 0;
  if (d.charging === 3) return 100;
  if (d.charging === 1) return percentCharging(volts, percentAtRest(await voltsBetween(env, d, 0, since)) ?? 0, Math.max(0, last.ts - since) / 60);
  const off = d.unplugged ? JSON.parse(d.unplugged) : { ts: 0 };
  const rest = (await voltsBetween(env, d, off.ts, last.ts + 1)) ?? volts;
  return last.ts < off.ts + SETTLING_S ? percentSettling(rest, off.percent) : percentAtRest(rest);
}

// What to do with a sensor on the charger. room: where its measures go meanwhile (null = nowhere).
// after: "return" puts it back where it was, "ask" waits for somebody to choose.
async function getCharging(env) {
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'charging'`).first();
  return { room: null, map_x: null, map_y: null, after: "ask", ...(row ? JSON.parse(row.value) : {}) };
}
async function updateCharging(request, env) {
  const b = await request.json();
  if (!(b.room === null || (isRoomId(b.room) && Number.isFinite(b.map_x) && Number.isFinite(b.map_y)))) return json({ error: "bad value for room" }, 400);
  if (b.after !== "ask" && b.after !== "return") return json({ error: "bad value for after" }, 400);
  const value = { room: b.room, map_x: b.room && b.map_x, map_y: b.room && b.map_y, after: b.after };
  const steps = [env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('charging', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1`).bind(JSON.stringify(value))];
  // The sensors on the charger right now go there at once.
  if (b.room) {
    const { results } = await env.DB.prepare(`SELECT id FROM devices d WHERE charging IN (1, 3) AND NOT EXISTS (SELECT 1 FROM placements p WHERE p.device_id = d.id AND p.to_ts IS NULL)`).all();
    for (const d of results) steps.push(newPlace(env, d.id, value, now()));
  } else {
    // Discard: also what this charge has already put in a room. The measures themselves are kept.
    steps.push(env.DB.prepare(`DELETE FROM placements WHERE to_ts IS NULL AND EXISTS (SELECT 1 FROM devices d WHERE d.id = device_id AND d.charging IN (1, 3) AND from_ts >= d.charging_since - 1)`),
      env.DB.prepare(`UPDATE placements SET to_ts = (SELECT charging_since FROM devices WHERE id = device_id) WHERE to_ts IS NULL AND EXISTS (SELECT 1 FROM devices d WHERE d.id = device_id AND d.charging IN (1, 3))`));
  }
  await env.DB.batch(steps);
  return json({ ok: true });
}
const openPlace = (env, id) => env.DB.prepare(`SELECT id, room, map_x, map_y FROM placements WHERE device_id = ? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1`).bind(id).first();
const newPlace = (env, id, p, ts) => env.DB.prepare(`INSERT INTO placements (device_id, room, map_x, map_y, from_ts) VALUES (?, ?, ?, ?, ?)`).bind(id, p.room, p.map_x, p.map_y, ts);
// The charge is over: back to its room by itself, or waiting for somebody to say where.
async function offCharger(env, d, ts) {
  const last = await env.DB.prepare(`SELECT ts, battery_v FROM readings WHERE device_id = ? AND ts < ? AND battery_v IS NOT NULL ORDER BY ts DESC LIMIT 1`).bind(d.id, ts).first();
  const percent = await batteryLevel(env, d, last);
  if (percent != null) await env.DB.prepare(`UPDATE devices SET unplugged = ? WHERE id = ?`).bind(JSON.stringify({ ts, percent }), d.id).run();
  const at = await openPlace(env, d.id), before = d.before_charge ? JSON.parse(d.before_charge) : null;
  const state = (n) => env.DB.prepare(`UPDATE devices SET charging = ? WHERE id = ?`).bind(n, d.id);
  if (before && at?.room === before.room) return state(0).run();   // it was charged in its own room
  if (!before || (await getCharging(env)).after !== "return") return state(2).run();
  // From just after this reading: the box is still warm, it does not count for the room.
  const steps = [state(0), newPlace(env, d.id, before, ts + 1)];
  if (at) steps.unshift(env.DB.prepare(`UPDATE placements SET to_ts = ? WHERE id = ?`).bind(ts + 1, at.id));
  await env.DB.batch(steps);
}

async function updateHeating(request, env) {
  const b = await request.json();
  const time = (v) => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  const temp = (v) => Number.isFinite(v) && v >= 5 && v <= 30;
  if (!(b.room === null || isRoomId(b.room))) return json({ error: "bad value for room" }, 400);
  if (!temp(b.day_temp) || !temp(b.night_temp)) return json({ error: "bad temperature" }, 400);
  if (!time(b.day_start) || !time(b.night_start) || b.day_start === b.night_start) return json({ error: "bad time" }, 400);
  if (!Number.isFinite(b.hysteresis) || b.hysteresis < 0.1 || b.hysteresis > 3) return json({ error: "bad value for hysteresis" }, 400);
  const value = JSON.stringify({ room: b.room, day_temp: b.day_temp, night_temp: b.night_temp, day_start: b.day_start, night_start: b.night_start, hysteresis: b.hysteresis });
  await env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('heating', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1`).bind(value).run();
  return json({ ok: true });
}

const KEPT_MAX_S = 200 * 86400;   // a sensor's own memory holds about a hundred days at one measure every ten minutes
const ageOf = (m, t) => (Number.isFinite(m.at) ? Math.min(KEPT_MAX_S, Math.max(0, t - Math.floor(m.at)))
  : Number.isFinite(m.age) ? Math.min(7 * 86400, Math.max(0, Math.floor(m.age))) : 0);
async function ingest(request, env) {
  if (!env.INGEST_KEY || request.headers.get("x-device-key") !== env.INGEST_KEY)
    return json({ error: "unauthorized" }, 401);
  const body = await request.json();
  const arrivedMs = Date.now(), t = now();
  let clockNote = {};

  body.id = deviceId(body.id);
  delete body.ts; // a real sensor never chooses its own timestamp
  await ensureDevice(env, body.id, t);
  // What the sensor says about itself: the intervals it is really using, why it restarted, and so on.
  if (body.report && typeof body.report === "object") {
    const row = await env.DB.prepare(`SELECT * FROM devices WHERE id = ?`).bind(body.id).first(), told = wanted(row);
    const p = body.report, n = (v) => (Number.isFinite(v) ? v : null);
    const report = { interval: n(p.interval), send_every: n(p.send_every), told,
      blinking: !!p.blinking, reset: typeof p.reset === "string" ? p.reset.slice(0, 24) : null,
      wake_ms: n(p.wake_ms), fails: n(p.fails), usb: !!p.usb, rssi: n(body.rssi), at: t,
      up_ms: n(p.up_ms), ch: n(p.ch), update: typeof p.update === "string" ? p.update.slice(0, 80) : null, settings: n(p.settings),
      clock_ppm: n(p.clock_ppm), clock_fix_ppm: n(p.clock_fix_ppm), rest_send: ordinary(row).send_every, start_own: n(p.start_own), boot: n(p.boot) };
    clockNote = learnDirect(row, p, arrivedMs);
    if (clockNote.c) await env.DB.prepare(`UPDATE devices SET clock = ?2 WHERE id = ?1`).bind(body.id, JSON.stringify(clockNote.c)).run();
    await env.DB.prepare(`UPDATE devices SET report = ?2, last_seen = MAX(COALESCE(last_seen, 0), ?3), fw_version = COALESCE(?4, fw_version) WHERE id = ?1`)
      .bind(body.id, JSON.stringify(report), t, typeof body.fw === "string" ? body.fw.slice(0, 24) : null).run();
  }
  // Heard directly: whatever was guessed while it was silent no longer counts.
  const mine = await env.DB.prepare(`SELECT relay FROM devices WHERE id = ?`).bind(body.id).first();
  if (relayOf(mine).missed || relayOf(mine).via || Object.keys(relayOf(mine).plans || {}).length) await env.DB.prepare(`UPDATE devices SET relay = ? WHERE id = ?`).bind(JSON.stringify({ ...relayOf(mine), missed: 0, tries: {}, plans: {}, via: null }), body.id).run();
  if (body.poll) {
    // A blinking sensor asking "still blinking?": nothing measured, nothing stored.
  } else if (Array.isArray(body.readings) && body.readings.length) {
    // A sensor that measures more often than it sends: several measures in one message.
    // Each one says when it was taken (at, from the memory that survives a restart) or how many seconds ago.
    const rows = body.readings.slice(0, 300)
      .map((m) => ({ age: ageOf(m, t), temp: m.temp }))
      .sort((a, b) => b.age - a.age);
    const newest = rows.at(-1);
    // Battery and signal are read once, when sending: they belong to the newest measure.
    await detectCharging(env, body, t - newest.age, body.report || {});
    await storeMany(env, body.id, rows.map((m) => ({ ts: t - m.age, temp: m.temp,
      battery: m === newest ? body.battery : undefined, rssi: m === newest ? body.rssi : undefined })), body.fw);
  } else {
    await detectCharging(env, body, t);
    await env.DB.batch(readingStatements(env, body, t));
  }
  const device = await env.DB.prepare(`SELECT * FROM devices WHERE id = ?`).bind(body.id).first();
  // This message may just have shown that the charger was plugged in or out, which changes the
  // intervals: what is stored as told must be what the reply says.
  if (body.report && typeof body.report === "object") {
    const rep = reportOf(device), told = wanted(device);
    if (rep.told?.interval !== told.interval || rep.told?.send_every !== told.send_every)
      await env.DB.prepare(`UPDATE devices SET report = ? WHERE id = ?`).bind(JSON.stringify({ ...rep, told }), body.id).run();
  }
  // The reply carries what the sensor applies before sleeping again: how often to measure and
  // how often to switch the Wi-Fi on and send (seconds), and whether to stay awake blinking.
  // quiet: power saving, the light stays off when sending (firmware 0.3.0 and later).
  // now_ms, written last: the sensor sets its own clock by it. rest: what to go back to without Wi-Fi.
  const reply = { ...wanted(device), rest: ordinary(device), blink: (device.blink_until || 0) > t, quiet: device.led_quiet !== 0,
    charging: onCable(device), diag: device.diag !== 0 };
  await storeDiagnostics(env, body, device, t, clockNote);
  const mesh = await meshExchange(env, body, t);
  if (mesh) reply.mesh = mesh;
  if (typeof body.pub === "string" && /^04[0-9a-f]{128}$/.test(body.pub) && body.pub !== device.pubkey)
    await env.DB.prepare(`UPDATE devices SET pubkey = ? WHERE id = ?`).bind(body.pub, body.id).run();
  if (device.settings && !body.poll) {
    const s = JSON.parse(device.settings);
    if (body.report?.settings >= s.serial) await env.DB.prepare(`UPDATE devices SET settings = NULL WHERE id = ?`).bind(body.id).run();
    else reply.settings = s;
  }
  if (device.update_to && device.update_to === body.fw) await env.DB.prepare(`UPDATE devices SET update_to = NULL WHERE id = ?`).bind(body.id).run();
  else if (device.update_to && !body.poll) {
    const f = await env.DB.prepare(`SELECT version, size, sha256, sig FROM firmware WHERE version = ?`).bind(device.update_to).first();
    if (f) reply.update = f;
  }
  // Everything above took a while: the times in the answer are counted from now, not from when the message arrived.
  reply.now_ms = Date.now();
  for (const l of reply.mesh?.listen || []) l.in = Math.max(0, Math.round((l.at_ms - reply.now_ms) / 1000));   // firmware before 0.5.24
  return json(reply);
}

// ---------- firmware updates ----------
// The file is signed on the owner's PC and checked by each sensor; here it is only stored and handed out.

const PART = 512 * 1024;
const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}(-dev)?$/;

async function storeFirmware(version, request, env) {
  const size = Number(request.headers.get("x-size")), sha = request.headers.get("x-sha256") || "", sig = request.headers.get("x-signature") || "";
  const data = new Uint8Array(await request.arrayBuffer());
  const real = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
  if (!VERSION.test(version) || data.length !== size || data.length > 1966080 || real !== sha || !/^[0-9a-f]{16,160}$/.test(sig)) return json({ error: "bad file" }, 400);
  // A number is used once: sensors that already have it would never notice a different file.
  if (await env.DB.prepare(`SELECT 1 FROM firmware WHERE version = ?`).bind(version).first()) return json({ error: "version already stored" }, 409);
  await env.DB.prepare(`DELETE FROM firmware_parts WHERE version = ?`).bind(version).run();
  for (let n = 0; n * PART < data.length; n++)
    await env.DB.prepare(`INSERT INTO firmware_parts (version, n, data) VALUES (?, ?, ?)`).bind(version, n, data.slice(n * PART, (n + 1) * PART)).run();
  await env.DB.prepare(`INSERT INTO firmware (version, size, sha256, sig, created_at) VALUES (?, ?, ?, ?, ?)`).bind(version, size, sha, sig, now()).run();
  return json({ ok: true });
}

async function sendFirmware(version, request, env) {
  if (!env.INGEST_KEY || request.headers.get("x-device-key") !== env.INGEST_KEY) return json({ error: "unauthorized" }, 401);
  const f = await env.DB.prepare(`SELECT size FROM firmware WHERE version = ?`).bind(version).first();
  if (!f) return json({ error: "not found" }, 404);
  const { results } = await env.DB.prepare(`SELECT data FROM firmware_parts WHERE version = ? ORDER BY n`).bind(version).all();
  const whole = new Uint8Array(f.size);
  let at = 0;
  for (const p of results) { whole.set(new Uint8Array(p.data), at); at += p.data.byteLength ?? p.data.length; }
  return new Response(whole, { headers: { "content-type": "application/octet-stream", "content-length": String(f.size), "cache-control": "no-store" } });
}

// Settings locked and signed on the owner's PC (firmware/tools/settings.py), waiting for the sensor.
async function storeSettings(id, request, env) {
  const b = await request.json();
  if (!Number.isInteger(b.serial) || b.serial < 1 || !/^[0-9a-f]{180,1280}$/.test(b.box || "") || !/^[0-9a-f]{16,160}$/.test(b.sig || "")) return json({ error: "bad settings" }, 400);
  const r = await env.DB.prepare(`UPDATE devices SET settings = ? WHERE id = ?`).bind(JSON.stringify({ serial: b.serial, box: b.box, sig: b.sig }), id).run();
  return r.meta.changes ? json({ ok: true }) : json({ error: "not found" }, 404);
}

// Which version a sensor is offered from its next contact on (null = none).
async function offerFirmware(id, request, env) {
  const { version } = await request.json();
  if (version !== null && !(await env.DB.prepare(`SELECT 1 FROM firmware WHERE version = ?`).bind(String(version)).first())) return json({ error: "no such version" }, 400);
  const r = await env.DB.prepare(`UPDATE devices SET update_to = ? WHERE id = ?`).bind(version, id).run();
  return r.meta.changes ? json({ ok: true }) : json({ error: "not found" }, 404);
}

// One row per message, only from sensors whose "send diagnostics" is on. Numbers only.
async function storeDiagnostics(env, body, device, t, clockNote) {
  if (!body.diag || typeof body.diag !== "object" || !device.diag || body.poll) return;
  const data = {};
  for (const [k, v] of Object.entries(body.diag).slice(0, 30)) if (/^[a-z_]{1,16}$/.test(k) && (Number.isFinite(v) || typeof v === "boolean")) data[k] = v;
  const rep = reportOf(device), newest = Array.isArray(body.readings) ? body.readings.at(-1) : null;
  Object.assign(data, { interval: rep.interval, send_every: rep.send_every, quiet: device.led_quiet !== 0, charging: device.charging, rssi: rep.rssi, reset: rep.reset, fails: rep.fails,
    clock_ppm: rep.clock_ppm, fw: device.fw_version, temp: Number.isFinite(newest?.temp) ? newest.temp : null, ...clockNote.told });
  await env.DB.prepare(`INSERT OR IGNORE INTO diagnostics (device_id, ts, data) VALUES (?, ?, ?)`).bind(body.id, t, JSON.stringify(data)).run();
}
async function readDiagnostics(id, url, env) {
  const { results } = await env.DB.prepare(`SELECT ts, data FROM diagnostics WHERE device_id = ? AND ts >= ? ORDER BY ts LIMIT 5000`).bind(id, Number(url.searchParams.get("from")) || 0).all();
  return json(results.map((r) => ({ ts: r.ts, ...JSON.parse(r.data) })));
}

// ---------- relay between sensors ----------
//
// A sensor that cannot reach the Wi-Fi hands its measures by radio (ESP-NOW) to another sensor,
// which keeps them and passes them on: to the server if it has Wi-Fi, to a third sensor if not.
// What travels is a "block": binary, written and signed by the sensor that measured.
// The server's part: store the blocks, remember who heard whom, tell the sensors with Wi-Fi when
// to listen for a lost one, and send orders (new intervals) back down through the relay.

const BURST_AFTER_WAKE_S = 2;   // a sensor starts calling by radio this long after it wakes up
const RELAY_GIVE_UP_S = 3 * 86400;

const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (s) => (typeof s === "string" && s.length % 2 === 0 && s.length <= 600 && /^[0-9a-f]+$/i.test(s)
  ? Uint8Array.from(s.match(/../g), (h) => parseInt(h, 16)) : null);
const relayOf = (device) => { try { return JSON.parse(device.relay || "{}"); } catch { return {}; } };
// Measures of this sensor arrived through another one recently enough to count on it.
const relayed = (device, t) => { const r = relayOf(device); return !!r.via && r.at > t - 2 * (r.send_every || 1800) - 60; };

// All sensors share one key for now, so a signature proves "one of our sensors", not which one.
async function signature(env, bytes) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.INGEST_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes)).slice(0, 8);
}

// Block layout (little endian): "TS", version 1, flags (1 = on USB), origin MAC[6], nonce u32 (new at every power-on), counter u16, battery mV u16,
// last Wi-Fi signal i8, failed sends u8, measuring interval u32, sending interval u32, firmware
// version[3], number of measures u8. Version 2 (firmware 0.5.14) goes on with what the report says over
// Wi-Fi: battery at rest mV u16, restart reason u8, flags (1 power saving, 2 diagnostics, 4 blinking,
// 8 just plugged in, 16 just unplugged), last order obeyed u32, then the diagnostics since the last
// message: awake, Wi-Fi, listening, calling in tenths of a second u16, wake-ups, measures, failed
// sends u16, probe errors u8, then how the last update went: position in UPDATE_NOTES u8, version[3]
// and one unused byte. Then, in both, per measure: age before the block was made in units of
// 2 s (u16) and hundredths of a degree (i16, -32768 = no probe). Last 8 bytes: signature of the rest.
const RESETS = ["other", "poweron", "deepsleep", "software", "panic", "brownout", "watchdog"];
// The notes of the firmware (putUpdateNote), in the same order; * is the version.
const UPDATE_NOTES = ["", "installed *", "* installed, not confirmed", "* refused: not newer", "* refused: signature", "* waiting: battery low",
  "* given up: it could not reach the server", "* given up: too many failed downloads", "* failed", "settings refused: signature", "settings refused: cannot be opened",
  "new Wi-Fi and server stored", "new Wi-Fi stored", "new server stored", "settings empty"];
async function readBlock(env, bytes) {
  if (!bytes || bytes.length < 40 || bytes[0] !== 0x54 || bytes[1] !== 0x53 || (bytes[2] !== 1 && bytes[2] !== 2)) return null;
  const count = bytes[31], head = bytes[2] === 2 ? 60 : 32;
  if (bytes.length !== head + 4 * count + 8) return null;
  const sig = await signature(env, bytes.slice(0, -8));
  if (!sig.every((b, i) => b === bytes[bytes.length - 8 + i])) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const measures = [];
  for (let i = 0; i < count; i++) {
    const centi = v.getInt16(head + 2 + 4 * i, true);
    measures.push({ age: v.getUint16(head + 4 * i, true) * 2, temp: centi === -32768 ? null : centi / 100 });
  }
  const u16 = (at) => v.getUint16(at, true), flag = (bit) => !!(bytes[35] & bit);
  const more = head === 60 ? { rest_v: u16(32) / 1000 || null, reset: RESETS[bytes[34]] || "other", quiet: flag(1), diag: flag(2), blinking: flag(4), plugged: flag(8), unplugged: flag(16),
    order: v.getUint32(36, true), update: (UPDATE_NOTES[bytes[55]] || "").replace("*", bytes.slice(56, 59).join(".")) || null, spent: u16(48) ? { awake_ms: u16(40) * 100, wifi_ms: u16(42) * 100, listen_ms: u16(44) * 100, call_ms: u16(46) * 100, wakes: u16(48), measures: u16(50), failed: u16(52), probe_errors: bytes[54] } : null } : null;
  return { more, origin: toHex(bytes.slice(4, 10)).toUpperCase(), nonce: v.getUint32(10, true), counter: v.getUint16(14, true),
    battery: v.getUint16(16, true) / 1000 || null, wifi_rssi: v.getInt8(18), fails: bytes[19], interval: v.getUint32(20, true),
    send_every: v.getUint32(24, true), fw: `${bytes[28]}.${bytes[29]}.${bytes[30]}`,
    usb: !!(bytes[3] & 1), measures };
}

// Stores a block once: the same block can arrive twice when an "I got it" was lost on the way.
async function storeBlock(env, blk, made, via, t) {
  const first = await env.DB.prepare(`INSERT OR IGNORE INTO mesh_blocks (origin, nonce, counter, at, via) VALUES (?, ?, ?, ?, ?)`)
    .bind(blk.origin, blk.nonce, blk.counter, t, via).run();
  if (!first.meta.changes) return false;
  await ensureDevice(env, blk.origin, t);
  const rows = blk.measures.map((m) => ({ ts: made - m.age, temp: m.temp })).sort((a, b) => a.ts - b.ts);
  const newest = rows.at(-1);
  if (newest && blk.battery) await detectCharging(env, { id: blk.origin, battery: blk.battery, fw: blk.fw }, newest.ts, blk.more ? { plugged: blk.more.plugged, unplugged: blk.more.unplugged } : {});
  if (rows.length) await storeMany(env, blk.origin, rows.map((m) => ({ ts: m.ts, temp: m.temp,
    battery: m === newest && blk.battery ? blk.battery : undefined })), blk.fw);
  const d = await env.DB.prepare(`SELECT relay, blink_until, diag FROM devices WHERE id = ?`).bind(blk.origin).first(), m = blk.more;
  if (m?.spent && d.diag) await env.DB.prepare(`INSERT OR IGNORE INTO diagnostics (device_id, ts, data) VALUES (?, ?, ?)`).bind(blk.origin, made,
    JSON.stringify({ rest_v: m.rest_v, load_v: blk.battery, ...m.spent, interval: blk.interval, send_every: blk.send_every, quiet: m.quiet, reset: m.reset, fails: blk.fails, fw: blk.fw, by_radio: true })).run();
  if (via === blk.origin) return true;   // its own block, brought over Wi-Fi after all: no relay involved
  // The request to blink has reached it: from now it blinks for its time and no more.
  const had = relayOf(d);
  if (m && had.blink_from && m.order >= had.blink_from && !had.blink_heard && d.blink_until > t) {
    had.blink_heard = true;
    await env.DB.prepare(`UPDATE devices SET blink_until = MIN(blink_until, ?2) WHERE id = ?1`).bind(blk.origin, made + BLINK_MAX_S).run();
  }
  const relay = { ...had, more: m && { quiet: m.quiet, diag: m.diag, blinking: m.blinking, order: m.order, reset: m.reset, update: m.update }, via, at: t, made, nonce: blk.nonce, interval: blk.interval, send_every: blk.send_every, fails: blk.fails,
    wifi_rssi: blk.wifi_rssi, usb: blk.usb, missed: 0, tries: {}, plans: {} };
  await env.DB.prepare(`UPDATE devices SET relay = ?2, last_seen = MAX(COALESCE(last_seen, 0), ?3), fw_version = ?4 WHERE id = ?1`)
    .bind(blk.origin, JSON.stringify(relay), made, blk.fw).run();
  return true;
}

// An order for a sensor without Wi-Fi, carried to it by its relay. Signed here, so the relay cannot
// change it, and numbered with the time, so an old one cannot be played again.
// Layout: "TO", version 1, flags (1 = with an appointment, 2 = with settings: 4 power saving, 8 diagnostics, 16 blink), target MAC[6], serial u32, measuring
// interval u32, sending interval u32, then the appointment: whom to listen for MAC[6], after which
// of its own calls u32, how long after it u32, for how long u16, channel u8; the number of the blink request u8 (255 = none);
// signature[8].
async function makeOrder(env, device, appointment, t) {
  const id = device.id, want = wanted(device), blink = blinkWanted(device, t);
  const b = new Uint8Array(48), v = new DataView(b.buffer);
  b.set([0x54, 0x4f, 1, (appointment ? 1 : 0) | 2 | (device.led_quiet !== 0 ? 4 : 0) | (device.diag !== 0 ? 8 : 0) | (blink ? 16 : 0)]);
  b.set(fromHex(id), 4);
  v.setUint32(10, t, true); v.setUint32(14, want.interval, true); v.setUint32(18, want.send_every, true);
  if (appointment) {
    b.set(fromHex(appointment.peer), 22);
    v.setUint32(28, appointment.after_call, true); v.setUint32(32, appointment.delay, true);
    v.setUint16(36, appointment.for, true); b[38] = appointment.ch;
  }
  b[39] = blink ? (relayOf(device).blink_from || 0) % 251 : 255;
  b.set(await signature(env, b.slice(0, 40)), 40);
  return toHex(b);
}

const blinkWanted = (device, t) => (device.blink_until || 0) > t;
// Whether a sensor reached through another one still has to be told something.
function orderNeeded(device, t) {
  const relay = relayOf(device), want = wanted(device), has = relay.more;
  if (relay.interval !== want.interval || relay.send_every !== want.send_every) return true;
  if (!has) return false;   // older firmware: it only understands the intervals
  if (has.quiet !== (device.led_quiet !== 0) || has.diag !== (device.diag !== 0)) return true;
  return blinkWanted(device, t) ? has.order < (relay.blink_from || 0) : has.blinking;
}

// ---------- when a lost sensor calls ----------

const clockOf = (device) => { try { return JSON.parse(device.clock || "null"); } catch { return null; } };
const relayClock = (relay) => `calls of ${relay.send_every} since ${relay.nonce}`;
const SAY_MS = 80, SAY_R = 120;          // an answer's journey to the sensor: 0.08 s, give or take 0.12 (guesses, to be measured)
const ARRIVE_MS = 2900, ARRIVE_R = 700;  // a message's journey here, with the secure connection to set up (2.9 s measured on 24/12, the spread is a guess)
// What a message over Wi-Fi says of the sensor's clock (firmware 0.5.24): "sync", the exact moment it got the previous
// answer on both clocks, and "sent_own", when it wrote this message.
function learnDirect(device, p, arrivedMs) {
  if (![p.sent_own, p.boot].every(Number.isFinite)) return {};
  const key = `boot ${p.boot}`, fix = (Number.isFinite(p.clock_fix_ppm) ? p.clock_fix_ppm : 0) / 1e6;
  let c = clockOf(device); const told = {};
  if (Array.isArray(p.sync) && p.sync.length === 2 && p.sync.every((v) => Number.isFinite(v) && v > 0)) {
    const l = learn(c, { key, own: p.sync[0], at: p.sync[1] + SAY_MS, r: SAY_R, fix });
    c = l.c;
    if (l.err != null) Object.assign(told, { fc_err_ms: Math.round(l.err), fc_sd_ms: Math.round(l.sd) });   // how good the forecast was
  }
  // Its journey here is a rougher measurement, and now and then ten seconds late: good only for the first contact.
  if (c?.key === key) told.trip_ms = Math.round(arrivedMs - predict({ ...c, fix }, p.sent_own).at);
  else c = learn(c, { key, own: p.sent_own, at: arrivedMs - ARRIVE_MS, r: ARRIVE_R, fix }).c;
  return { c, told: { ...told, clock_e_ppm: Math.round(c.e * 1e6) } };
}
// Heard by radio: its calls are "every" seconds apart on its own clock, so their number is its time.
const learnRelayed = (device, call, nextMs) => learn(clockOf(device), { key: relayClock(relayOf(device)), own: (call + 1) * relayOf(device).send_every * 1000, at: nextMs, r: 300, fix: clockOf(device)?.fix ?? 0 }).c;

// When a sensor that lost the Wi-Fi calls by radio, as far as the server can tell: call number n happens at at(n).
// Null when it is not lost, or lost for so long that listening for it would only waste battery.
function callTimes(device, t) {
  const rep = reportOf(device), relay = relayOf(device), known = clockOf(device);
  if (relayed(device, t)) return null;
  let base, every, c, own;
  if (relay.next_call && relay.at > (rep.at || 0)) {
    // It was last reached through a relay, which said when it would call again.
    base = relay.heard_at; every = relay.send_every || 1800;
    c = known?.key === relayClock(relay) && Math.abs(known.at / 1000 - relay.next_call) < 5 ? known
      : learn(known, { key: "", own: 0, at: relay.next_call * 1000, r: 1000, fix: known?.fix ?? 0 }).c;
    own = c.own;
  } else {
    if (rep.up_ms == null || !rep.send_every || !rep.at) return null;   // never seen with a firmware that can do this
    // It calls from the third sending time after the last one that worked: two failures first.
    base = rep.at - rep.up_ms / 1000; const fast = appliedSend(device);
    every = Math.max(fast, rep.rest_send || 0);                         // from the first call on it is back to its ordinary intervals
    if (t < base + 2 * fast + 15) return null;                          // not two missed yet
    const exact = rep.start_own != null && known?.key === `boot ${rep.boot}`;
    c = exact ? known : learn(null, { key: "", own: 0, at: base * 1000, r: 1500 }).c;   // older firmware: only the time of arrival
    if (!exact && rep.clock_ppm == null) c.p11 = 0.006 ** 2;            // and one that does not correct its clock can be half a percent off
    own = (exact ? rep.start_own : 0) + (3 * fast + BURST_AFTER_WAKE_S) * 1000;
  }
  if (t - base > RELAY_GIVE_UP_S) return null;
  const at = (n) => { const p = predict(c, own + n * every * 1000); return { s: p.at / 1000, sd: sigma(p) / 1000 }; };
  return { every, at, after: (when) => Math.max(0, Math.ceil((when - at(0).s) / every)) };
}

const WINDOW_LEAST_S = 10;               // the forecasts say less is enough: to be lowered when they have proved right on the real sensors
const WINDOW_MOST_S = 120, REACH_MOST_S = 600;
const TRIES_FULL = 10, THEN_ONE_IN = 6;  // after ten calls not heard, a listener tries only one in six: listening costs battery
const RESTART_TRY = 3, RESTART_S = 25;   // after three: a sensor that restarted calls every 20 s for its first minutes

// When a listener should listen: the forecast, three standard deviations on each side, wider after each call not heard.
function nextCall(device, t, listener) {
  const times = callTimes(device, t);
  if (!times) return null;
  const tries = relayOf(device).tries?.[listener] || 0, ch = reportOf(device).ch || 0;
  if (tries === RESTART_TRY) return { from: t + 3, window: RESTART_S, ch, tries: tries + 1, restart: true };
  const stride = tries >= TRIES_FULL ? THEN_ONE_IN : 1;
  // A window that has partly gone by is still used for what is left of it: putting it off to the
  // next call would put it off for ever when the two sensors send at about the same moment.
  for (let n = times.after(t - REACH_MOST_S); ; n++) {
    const { s, sd } = times.at(n), half = Math.min(REACH_MOST_S, 3 * sd * 1.5 ** Math.min(tries, 20));
    let window = Math.max(WINDOW_LEAST_S, 2 * half + 1.5), offset = 0;
    if (window > WINDOW_MOST_S) {
      // Too long for one time: a piece at each call, 0, -1, +1, -2, +2... until all of it is covered.
      window = WINDOW_MOST_S;
      const step = WINDOW_MOST_S - 6, sides = Math.ceil((half - WINDOW_MOST_S / 2) / step), k = tries % (2 * sides + 1);   // overlapping: a call lasts 3 s
      offset = step * Math.ceil(k / 2) * (k % 2 ? -1 : 1);
    }
    const middle = s + offset + 0.75;
    if (middle < t + 3) continue;
    const skip = stride > 1 ? (stride - 1) * times.every : 0;
    return { from: middle + skip - window / 2, window, ch, tries: tries + 1, sd };
  }
}

// What the page tells about a sensor that lost the Wi-Fi: when it is probably calling, and which
// sensors were told to listen for it (written by meshExchange). Null when it is not lost.
function searchOf(device, t) {
  const times = callTimes(device, t);
  if (!times) return null;
  const { s, sd } = times.at(times.after(t));
  const plans = Object.entries(relayOf(device).plans || {}).filter(([, p]) => p.until > t - 2 * 3600).map(([id, p]) => ({ id, ...p }));
  return { first: Math.round(times.at(0).s), next: Math.round(s), every: times.every, doubt: Math.max(1, Math.ceil(3 * sd)), listeners: plans };
}

const listenAt = (call, t) => { const from = Math.max(t, call.from); return { at_ms: Math.round(from * 1000), for: Math.max(4, Math.ceil(call.from + call.window - from)), ch: call.ch }; };
const planOf = (call) => ({ from: Math.round(call.from), until: Math.round(call.from + call.window), tries: call.tries, ...(call.restart ? { restart: true } : {}) });

async function meshExchange(env, body, t) {
  const me = body.id;
  // 1. Blocks this sensor carried for others (or its own, kept from when it had no Wi-Fi).
  for (const c of Array.isArray(body.carried) ? body.carried.slice(0, 16) : []) {
    const blk = await readBlock(env, fromHex(c?.b));
    if (!blk) continue;
    const held = Number.isFinite(c.held) ? Math.min(7 * 86400, Math.max(0, Math.floor(c.held))) : 0;
    await storeBlock(env, blk, t - held, me, t);
  }
  // 2. Whom it heard by radio, and how well: the measured links the paths are chosen from.
  for (const m of Array.isArray(body.mesh?.met) ? body.mesh.met.slice(0, 8) : []) {
    let id; try { id = deviceId(m.id); } catch { continue; }
    if (id === me || !Number.isFinite(m.rssi)) continue;
    if (m.rssi === 0) {
      // It listened when that sensor should have called, and heard nothing.
      const d = await env.DB.prepare(`SELECT relay FROM devices WHERE id = ?`).bind(id).first();
      const r = d && relayOf(d);
      if (d) await env.DB.prepare(`UPDATE devices SET relay = ? WHERE id = ?`)
        .bind(JSON.stringify({ ...r, missed: (r.missed || 0) + 1, tries: { ...r.tries, [me]: (r.tries?.[me] || 0) + 1 } }), id).run();
      continue;
    }
    const ago = Number.isFinite(m.ago) ? Math.min(7 * 86400, Math.max(0, Math.floor(m.ago))) : 0;
    const [a, b] = [me, id].sort();
    await env.DB.prepare(`INSERT INTO links (a, b, rssi, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(a, b) DO UPDATE SET rssi = ?3, at = ?4`)
      .bind(a, b, Math.round(m.rssi), t - ago).run();
    const d = await env.DB.prepare(`SELECT relay, clock FROM devices WHERE id = ?`).bind(id).first();
    const relay = d && relayOf(d);
    if (relay?.via === me) {
      Object.assign(relay, { link_rssi: Math.round(m.rssi), heard_at: t - ago, call: Number.isFinite(m.call) ? m.call : null,
        next_call: Number.isFinite(m.next_in) ? t - ago + m.next_in : null });
      // The same to the millisecond (firmware 0.5.24): one more measurement for its clock.
      const clock = Number.isFinite(m.next_at) && Number.isFinite(m.call) && relay.send_every ? JSON.stringify(learnRelayed(d, m.call, m.next_at)) : null;
      await env.DB.prepare(`UPDATE devices SET relay = ?1, clock = COALESCE(?3, clock) WHERE id = ?2`).bind(JSON.stringify(relay), id, clock).run();
    }
  }
  const out = {};
  const { results: everyone } = await env.DB.prepare(`SELECT * FROM devices`).all();
  const mine = everyone.find((d) => d.id === me), others = everyone.filter((d) => d.id !== me);
  const { results: places } = await env.DB.prepare(`SELECT device_id, map_x, map_y, from_ts FROM placements WHERE to_ts IS NULL`).all();
  const { results: links } = await env.DB.prepare(`SELECT a, b, rssi, at FROM links`).all();
  // How hard it is for two sensors to hear each other: the measured signal when there is one taken
  // where they are now, otherwise a guess from their distance on the map.
  const cost = (x, y) => {
    const px = places.find((p) => p.device_id === x), py = places.find((p) => p.device_id === y);
    const link = links.find((l) => l.a === [x, y].sort()[0] && l.b === [x, y].sort()[1]);
    if (link && link.at >= Math.max(px?.from_ts || 0, py?.from_ts || 0)) return -link.rssi;
    return px && py ? 45 + 6 * Math.hypot(px.map_x - py.map_x, px.map_y - py.map_y) : 150;
  };
  const orders = new Map();   // target sensor -> what to tell it
  for (const d of others) {
    const relay = relayOf(d);
    if (relayed(d, t) && relay.via === me) {
      // 3. Orders for the sensors that reach the server through this one.
      if (orderNeeded(d, t)) orders.set(d.id, { device: d });
      continue;
    }
    // 4. Lost sensors to listen for. The two sensors best placed to hear it listen; when that has
    // failed a few times, all of them do. A listener can be this sensor, or one that itself reaches
    // the server through this sensor: then the appointment travels to it inside an order.
    const plans = { ...relay.plans }, before = JSON.stringify(plans);
    delete plans[me];
    const note = async () => { if (JSON.stringify(plans) !== before)
      await env.DB.prepare(`UPDATE devices SET relay = json_set(COALESCE(relay, '{}'), '$.plans', json(?2)) WHERE id = ?1`).bind(d.id, JSON.stringify(plans)).run(); };
    if (!nextCall(d, t, me)) { await note(); continue; }
    const able = everyone.filter((x) => x.id !== d.id && !isOffline(x, t)).sort((x, y) => cost(x.id, d.id) - cost(y.id, d.id));
    const chosen = (relay.missed || 0) >= 4 ? able : able.slice(0, 2);
    for (const x of chosen) {
      if (x.id === me) { const call = nextCall(d, t, me); plans[me] = planOf(call); (out.listen ||= []).push({ id: d.id, ...listenAt(call, t) }); continue; }
      const rx = relayOf(x);
      if (!relayed(x, t) || rx.via !== me || rx.call == null || !rx.heard_at || !rx.send_every) continue;
      // The far sensor counts its own calls, so the appointment is given as "so long after your call number n".
      const timeOf = (n) => rx.heard_at + (n - rx.call) * rx.send_every;
      const delivered = rx.call + Math.max(1, Math.ceil((t + 2 - rx.heard_at) / rx.send_every));   // the call at which it gets the order
      const far = nextCall(d, timeOf(delivered) + 3, x.id);
      if (!far) continue;
      const start = far.from;
      plans[x.id] = planOf(far);
      const n = delivered + Math.max(0, Math.floor((start - 1 - timeOf(delivered)) / rx.send_every));
      orders.set(x.id, { device: x, appointment: { peer: d.id, after_call: n, delay: Math.max(0, Math.round(start - timeOf(n))), for: Math.ceil(far.window), ch: far.ch } });
    }
    await note();
  }
  for (const [id, o] of orders)
    (out.orders ||= []).push({ to: id, o: await makeOrder(env, o.device, o.appointment || null, t) });
  return Object.keys(out).length ? out : null;
}

// Why a sensor is silent, as far as the evidence goes:
//   battery  the last battery level was low
//   dead     the other sensors heard it well by radio where it is now, and no longer do: switched off or broken
//   range    its Wi-Fi was weak or failing before it went silent, or it had just been moved
//   silent   the other sensors listened and never heard it, but it is not known whether they could
//   unknown  nothing to go on
function whyOffline(d, t, { battery, place, links }) {
  const rep = reportOf(d), relay = relayOf(d);
  if (battery != null && battery <= LOW_BATTERY_PERCENT) return "battery";
  if (rep.reset === "brownout") return "battery";
  const missed = relay.missed || 0;
  // Only a link that was clearly good counts as proof: a weak one loses calls even when all is well.
  const couldHear = links.some((l) => (l.a === d.id || l.b === d.id) && l.rssi >= -78 && (!place || l.at >= place.from_ts));
  if (missed >= 14 && couldHear) return "dead";
  const moved = place && d.last_seen && place.from_ts > d.last_seen - 2 * appliedSend(d);
  if ((rep.rssi != null && rep.rssi <= -80) || (relay.wifi_rssi != null && relay.wifi_rssi <= -80) || rep.fails > 0 || moved) return "range";
  return missed >= 3 ? "silent" : "unknown";
}

// ---------- dashboard ----------

function isBlinking(d, t) {
  const r = newerRelay(d);
  return (d.blink_until || 0) > (r ? t : t - 120) && !!(r ? r.blink_heard : reportOf(d).blinking);
}

async function state(env) {
  const t = now();
  const { results: devices } = await env.DB.prepare(`SELECT * FROM devices ORDER BY name, id`).all();
  const { results: roomRows } = await env.DB.prepare(
    `SELECT p.room AS id, COALESCE(r.min_temp_c, ${DEFAULT_MIN_TEMP}) AS min_temp_c
     FROM (SELECT DISTINCT room FROM placements) p LEFT JOIN rooms r ON r.id = p.room
     UNION SELECT id, min_temp_c FROM rooms`
  ).all();
  const { results: spans } = await env.DB.prepare(
    `SELECT room, MIN(from_ts) AS first_ts, MAX(COALESCE(to_ts, ?1)) AS last_ts FROM placements GROUP BY room`
  ).bind(t).all();
  const rooms = Object.fromEntries(roomRows.map((r) => [r.id, { min_temp_c: r.min_temp_c }]));
  for (const s of spans) Object.assign((rooms[s.room] ||= { min_temp_c: DEFAULT_MIN_TEMP }), { first_ts: s.first_ts, last_ts: s.last_ts });
  // The last temperature measured in each room, by whichever sensor was there.
  const { results: lasts } = await env.DB.prepare(
    // One look at the end of each stay, never a walk through all the readings: this runs at every refresh.
    `SELECT s.room AS room, MAX(s.ts) AS ts, r.temp_c + d.offset_c AS temp
     FROM (SELECT p.room, p.device_id, (SELECT x.ts FROM readings x WHERE x.device_id = p.device_id AND x.ts >= p.from_ts + ${SETTLE_S}
             AND x.ts < COALESCE(p.to_ts, 1e12) AND x.temp_c IS NOT NULL ORDER BY x.ts DESC LIMIT 1) AS ts FROM placements p) s
     JOIN readings r ON r.device_id = s.device_id AND r.ts = s.ts
     JOIN devices d ON d.id = s.device_id GROUP BY s.room`
  ).all();
  for (const l of lasts) Object.assign((rooms[l.room] ||= { min_temp_c: DEFAULT_MIN_TEMP }), { last_temp: l.temp, last_temp_ts: l.ts });
  const out = [];
  const alerts = [];
  const { results: links } = await env.DB.prepare(`SELECT a, b, rssi, at FROM links`).all();
  let placed = 0, silent = 0, silentSince = 0;

  for (const d of devices) {
    const place = await env.DB.prepare(
      `SELECT id, room, map_x, map_y, from_ts FROM placements WHERE device_id = ? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1`
    ).bind(d.id).first();
    const last = await env.DB.prepare(
      `SELECT ts, temp_c, battery_v, rssi FROM readings WHERE device_id = ? ORDER BY ts DESC LIMIT 1`
    ).bind(d.id).first();
    // Trend and today's range only count readings taken in the current room,
    // otherwise moving a sensor would look like a jump in temperature.
    const since = place ? place.from_ts + SETTLE_S : t;
    const before = last && await env.DB.prepare(
      `SELECT temp_c FROM readings WHERE device_id = ? AND ts <= ? AND ts >= ? AND temp_c IS NOT NULL ORDER BY ts DESC LIMIT 1`
    ).bind(d.id, last.ts - 3300, since).first();
    const day = await env.DB.prepare(
      `SELECT MIN(temp_c) AS lo, MAX(temp_c) AS hi FROM readings WHERE device_id = ? AND ts >= ?`
    ).bind(d.id, Math.max(t - 86400, since)).first();

    // A reading taken before the sensor was put where it is now says nothing about this room.
    const fresh = last && (!place || last.ts >= place.from_ts);
    const temp = fresh && last.temp_c != null ? last.temp_c + d.offset_c : null;
    const batteryV = last?.battery_v != null ? last.battery_v * d.battery_cal : null;
    const full = d.charging === 3;
    const battery = await batteryLevel(env, d, last);
    const offline = isOffline(d, t);
    const rep = reportOf(d), want = wanted(d), used = using(d);
    // A sensor that answers but has no temperature to give: the probe is broken or unplugged.
    // Unless it did measure, something no room can be: then it is the place (or the box) that is odd, not the probe.
    const odd = d.odd ? JSON.parse(d.odd) : null;
    if (!offline && fresh && last.temp_c == null && odd?.ts === last.ts) alerts.push({ device: d.id, kind: "odd", temp: odd.temp });
    else if (!offline && fresh && last.temp_c == null && d.charging !== 1 && d.charging !== 3) alerts.push({ device: d.id, kind: "probe" });
    out.push({
      // When it is expected to be heard next, and whether it already uses the intervals asked for.
      next_send: d.last_seen ? d.last_seen + nextSendIn(d) : null,
      send_s: appliedSend(d), search: searchOf(d, t),
      pending: !!used && (used.interval !== want.interval || used.send_every !== want.send_every),
      blink: (d.blink_until || 0) > t, blink_until: d.blink_until || null, blinking: isBlinking(d, t),
      // The intervals the sensor is really using now, next to the ones asked for.
      in_use: used, want,
      via: relayed(d, t) ? relayOf(d).via : null,   // its measures arrive through this other sensor
      live: !!d.test_s, // in test mode the page follows the sensor every few seconds
      id: d.id, name: d.name,
      room: place?.room ?? null, map_x: place?.map_x ?? null, map_y: place?.map_y ?? null, placed_since: place?.from_ts ?? null,
      interval_min: d.interval_min, send_min: d.send_min, offset_c: d.offset_c, led_quiet: d.led_quiet !== 0, diag: d.diag !== 0, led_quiet_in_use: (newerRelay(d)?.more ?? rep).quiet ?? null, fw_version: d.fw_version, last_seen: d.last_seen,
      temp, trend: temp != null && before ? temp - (before.temp_c + d.offset_c) : null,
      day_min: day?.lo != null ? day.lo + d.offset_c : null,
      day_max: day?.hi != null ? day.hi + d.offset_c : null,
      battery_v: batteryV, battery, rssi: last?.rssi ?? null, offline, charging: d.charging === 1 || full, full,
    });

    // A sensor that is not in use (not on the map) is allowed to be silent.
    if (place) placed++;
    if (offline && place) {
      silent++; silentSince = Math.max(silentSince, d.last_seen || 0);
      alerts.push({ device: d.id, kind: "offline", since: d.last_seen, why: whyOffline(d, t, { battery, place, links }), signal: rep.rssi ?? null, battery });
    }
    if (place && searchOf(d, t)) alerts.push({ device: d.id, kind: "search" });
    // It works, but only through another sensor: too far from the router where it is.
    // Easy to forget, and it keeps the Wi-Fi on. "on": it is really doing it, not only asked to.
    if ((d.blink_until || 0) > t) alerts.push({ device: d.id, kind: "blink", on: isBlinking(d, t), until: d.blink_until });
    if (!offline && place && relayed(d, t)) alerts.push({ device: d.id, kind: "relay", via: relayOf(d).via });
    if (!offline) {
      const limit = place ? rooms[place.room]?.min_temp_c ?? DEFAULT_MIN_TEMP : null;
      if (place && !isBalcony(place.room) && temp != null && temp < limit) alerts.push({ device: d.id, room: place.room, kind: "cold", temp, limit });
      if (full) alerts.push({ device: d.id, kind: "full", battery });
      else if (d.charging === 1) alerts.push({ device: d.id, kind: "charging", battery });
      else if (battery != null && battery <= LOW_BATTERY_PERCENT) alerts.push({ device: d.id, kind: "battery", battery });
      // Charged and still in no room: waiting to be put back.
      else if (d.charging === 2) alerts.push({ device: d.id, kind: "idle", battery });
    }
  }
  // Every sensor silent at once is not four broken sensors: it is the Wi-Fi, the internet or the power at home.
  if (placed >= 2 && silent === placed)
    alerts.splice(0, alerts.length, ...alerts.filter((a) => a.kind !== "offline" && a.kind !== "search"), { kind: "network", since: silentSince });
  alerts.push(...await calibrationAlerts(out, env, t));
  return json({ now: t, devices: out, rooms, alerts, heating: await getHeating(env), charge: await getCharging(env) });
}

// Sensors kept together in one indoor room check each other: with three or more, the one furthest from
// the average of the others is the one to correct. Only half hours in which all of them measured count,
// and not the first hour after the last one arrived, while its box settles to the room.
const CALIBRATE = { sensors: 3, halfHours: 6, gap: 0.3 };
async function calibrationAlerts(devices, env, t) {
  const byRoom = {};
  for (const d of devices)
    if (d.room && !isBalcony(d.room) && !d.offline && !d.charging && d.temp != null) (byRoom[d.room] ||= []).push(d);
  const alerts = [];
  for (const [room, group] of Object.entries(byRoom)) {
    if (group.length < CALIBRATE.sensors) continue;
    const from = Math.max(t - 86400, Math.max(...group.map((d) => d.placed_since)) + 3600);
    const { results } = await env.DB.prepare(
      `SELECT device_id AS id, CAST(ts / 1800 AS INTEGER) AS slot, AVG(temp_c) AS temp FROM readings
       WHERE device_id IN (${group.map(() => "?").join(",")}) AND ts >= ? AND temp_c IS NOT NULL GROUP BY device_id, slot`
    ).bind(...group.map((d) => d.id), from).all();
    const slots = {};
    for (const x of results) (slots[x.slot] ||= {})[x.id] = x.temp;
    const shared = Object.values(slots).filter((x) => group.every((d) => x[d.id] != null));
    if (shared.length < CALIBRATE.halfHours) continue;
    const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
    const temps = group.map((d) => mean(shared.map((x) => x[d.id])) + d.offset_c);
    const worst = group.map((d, i) => {
      const others = mean(temps.filter((_, j) => j !== i));
      return { d, temp: temps[i], others, gap: temps[i] - others };
    }).sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap))[0];
    if (Math.abs(worst.gap) < CALIBRATE.gap - 1e-6) continue;
    alerts.push({ device: worst.d.id, room, kind: "calibrate", temp: worst.temp, others: worst.others, count: group.length - 1,
      hours: shared.length / 2, offset: Math.round((worst.d.offset_c - worst.gap) * 10) / 10 });
  }
  return alerts;
}

// How far before a chart's beginning the heating is worked out: it may have been on already.
const HEAT_LEAD_S = 12 * 3600;

// How many seconds one point of a chart covers. 0 = the measures themselves, the same ones the heating is worked out from.
function bucketFor(hours) {
  if (hours <= 48) return 0;
  // Longer ranges are averaged, to keep a chart to a few hundred points.
  if (hours <= 24 * 8) return 3600;
  if (hours <= 24 * 32) return 3 * 3600;
  return 24 * 3600; // whole days, so day and night do not zigzag
}

// History by room: every reading counts for the room its sensor was placed in at
// that moment, whichever sensor it was. Sensors sharing a room are averaged.
// With ?room= only that room, otherwise every room that has data in the range.
async function history(url, env) {
  const room = url.searchParams.get("room");
  if (room !== null && !isRoomId(room)) return json({ error: "bad room" }, 400);
  // Either the last so many hours, or a set period (a season) between two moments.
  const from = Number(url.searchParams.get("from")), to = Number(url.searchParams.get("to"));
  const set = Number.isFinite(from) && Number.isFinite(to) && from > 0 && to > from;
  const hours = Math.min(Math.max(set ? (to - from) / 3600 : Number(url.searchParams.get("hours")) || 24, 1), 24 * 400);
  const bucket = bucketFor(hours);
  // The same window some days back, to set a period against the same one a year earlier.
  const back = Math.min(Math.max(Math.round(Number(url.searchParams.get("back_days")) || 0), 0), 3660) * 86400;
  const t = (set ? to : now()) - back, start = t - hours * 3600;
  const measures = `FROM placements p
     CROSS JOIN readings r ON r.device_id = p.device_id AND r.ts >= MAX(p.from_ts + ${SETTLE_S}, ?1) AND r.ts <= MIN(COALESCE(p.to_ts - 1, ?2), ?2)
     JOIN devices d ON d.id = r.device_id
     WHERE r.temp_c IS NOT NULL AND (?3 IS NULL OR p.room = ?3)`;
  const single = async (since, which) => {
    const { results } = await env.DB.prepare(`SELECT p.room AS room, r.device_id AS device, r.ts AS ts, r.temp_c + d.offset_c AS temp ${measures} ORDER BY r.ts`).bind(since, t, which).all();
    const by = {};
    for (const r of results) (by[r.room] ||= []).push(r);
    return Object.fromEntries(Object.entries(by).map(([id, list]) => [id, roomLine(list).map(round)]));
  };
  // Each averaged point stands at the mean moment of its readings.
  const averaged = async () => {
    const { results } = await env.DB.prepare(`SELECT p.room AS room, CAST(r.ts / ?4 AS INTEGER) AS k, CAST(AVG(r.ts) AS INTEGER) AS t, AVG(r.temp_c + d.offset_c) AS temp ${measures} GROUP BY p.room, k ORDER BY k`).bind(start, t, room, bucket).all();
    const by = {};
    for (const r of results) (by[r.room] ||= []).push(round([r.t, r.temp]));
    return by;
  };
  const round = ([at, v]) => [at, Math.round(v * 100) / 100];
  // The thermostat acts on single measures: averages hide the moments it starts at. So its room also
  // comes measure by measure, for ranges fine enough to see the heating go on and off.
  const thermo = bucket <= 3600 && !back ? (await getHeating(env)).room : null;
  const [rooms, heat] = await Promise.all([bucket ? averaged() : single(start, room), thermo ? single(start - HEAT_LEAD_S, thermo) : {}]);
  return json({ bucket, from: start, to: t, rooms, heat: heat[thermo] || [] });
}

async function deviceDetail(id, env) {
  const { results } = await env.DB.prepare(
    `SELECT room, from_ts, to_ts FROM placements WHERE device_id = ? ORDER BY from_ts DESC LIMIT 50`
  ).bind(id).all();
  return json({ placements: results });
}

async function updateDevice(id, request, env) {
  const body = await request.json();
  const checks = {
    name: (v) => (typeof v === "string" && v.trim() && v.length <= 40 ? v.trim() : undefined),
    interval_min: (v) => (Number.isInteger(v) && v >= 1 && v <= 240 ? v : undefined),
    send_min: (v) => (Number.isInteger(v) && v >= 1 && v <= 240 ? v : undefined),
    offset_c: (v) => (Number.isFinite(v) && Math.abs(v) <= 5 ? v : undefined),
    led_quiet: (v) => (typeof v === "boolean" ? (v ? 1 : 0) : undefined),
    diag: (v) => (typeof v === "boolean" ? (v ? 1 : 0) : undefined),
  };
  const sets = [];
  const values = [];
  for (const [key, check] of Object.entries(checks)) {
    if (!(key in body)) continue;
    const v = check(body[key]);
    if (v === undefined) return json({ error: `bad value for ${key}` }, 400);
    sets.push(`${key} = ?`);
    values.push(v);
  }
  if (!sets.length) return json({ error: "nothing to change" }, 400);
  const res = await env.DB.prepare(`UPDATE devices SET ${sets.join(", ")} WHERE id = ?`).bind(...values, id).run();
  if (!res.meta.changes) return json({ error: "unknown device" }, 404);
  // The sensor sends after a whole number of measures: never more often than it measures.
  await env.DB.prepare(
    `UPDATE devices SET send_min = MIN(240, MAX(interval_min, ((send_min + interval_min - 1) / interval_min) * interval_min)) WHERE id = ?`
  ).bind(id).run();
  await env.DB.prepare(`UPDATE devices SET send_min = interval_min WHERE id = ? AND send_min % interval_min != 0`).bind(id).run();
  return json({ ok: true });
}

// "I have unplugged it": the owner says what the voltage of a full battery cannot.
async function unplugged(id, env) {
  const d = await env.DB.prepare(`SELECT id, charging, before_charge FROM devices WHERE id = ?`).bind(id).first();
  if (!d) return json({ error: "unknown device" }, 404);
  if (d.charging === 3) await offCharger(env, d, now());
  return json({ ok: true });
}

// "Make me blink": from its next contact the sensor stays awake blinking its blue light, so it can be found.
async function blink(id, request, env) {
  const { on } = await request.json();
  const t = now(), device = await env.DB.prepare(`SELECT * FROM devices WHERE id = ?`).bind(id).first();
  if (!device) return json({ error: "unknown device" }, 404);
  // The blinking time starts counting from when the sensor can first hear about it. Through another
  // sensor the request takes two steps: that one's next message, then the next call of this one.
  const by = relayed(device, t) && await env.DB.prepare(`SELECT * FROM devices WHERE id = ?`).bind(relayOf(device).via).first();
  const until = on ? t + BLINK_MAX_S + appliedSend(device) + (by ? appliedSend(by) : 0) : null;
  await env.DB.prepare(`UPDATE devices SET blink_until = ?2, relay = CASE WHEN ?3 THEN json_set(COALESCE(relay, '{}'), '$.blink_from', ?4, '$.blink_heard', json('false')) ELSE relay END WHERE id = ?1`).bind(id, until, on ? 1 : 0, t).run();
  return json({ ok: true });
}

// ---------- administration: scripts on the owner's PC only (firmware/tools), never the site ----------

// Every administration command needs the admin key; the site has no page for them.
// Who may see the site. Published, it sits behind Cloudflare Access (one-time code by email); the
// Worker checks Access's signature itself, so a mistake in the Access settings closes the site
// instead of opening it. OPEN_SITE=1 exists only in .dev.vars, on the PC.
// These addresses check a key of their own, because sensors and scripts cannot sign in.
const hasOwnKey = (path, method) => (path === "/api/ingest" && method === "POST") || (path.startsWith("/api/firmware/") && method === "GET")
  || path.startsWith("/api/admin/") || /^\/api\/devices\/[0-9A-F]{12}\/admin$/.test(path);

// The answer is a code for the person signed in, or false.
let accessKeys = { at: 0, keys: [] };
const fromBase64Url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
async function signedIn(request, env) {
  if (env.OPEN_SITE === "1") return "local";
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token || !env.ACCESS_TEAM || !env.ACCESS_AUD) return false;
  try {
    const [head, body, sig] = token.split(".");
    const text = (s) => JSON.parse(new TextDecoder().decode(fromBase64Url(s)));
    const { kid, alg } = text(head), claims = text(body), issuer = `https://${env.ACCESS_TEAM}.cloudflareaccess.com`;
    if (alg !== "RS256" || claims.iss !== issuer || ![].concat(claims.aud).includes(env.ACCESS_AUD) || !(claims.exp > now())) return false;
    // Access changes its keys now and then: read again when old, or when an unknown one appears.
    if (now() - accessKeys.at > 3600 || (!accessKeys.keys.some((k) => k.kid === kid) && now() - accessKeys.at > 60))
      accessKeys = { at: now(), keys: (await (await fetch(`${issuer}/cdn-cgi/access/certs`)).json()).keys };
    const jwk = accessKeys.keys.find((k) => k.kid === kid);
    if (!jwk) return false;
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
    return await crypto.subtle.verify(algorithm, key, fromBase64Url(sig), new TextEncoder().encode(`${head}.${body}`)) && (claims.sub || "unknown");
  } catch { return false; }
}

// The site's news: the latest one this person has confirmed (null = none yet), and confirming one.
async function newsSeen(person, env) {
  const row = await env.DB.prepare(`SELECT news FROM news_seen WHERE person = ?`).bind(person).first();
  return json({ seen: row?.news ?? null });
}
async function confirmNews(person, request, env) {
  const { news } = await request.json();
  if (!Number.isInteger(news) || news < 1 || news > 1e6) return json({ error: "bad value for news" }, 400);
  await env.DB.prepare(`INSERT INTO news_seen (person, news) VALUES (?1, ?2) ON CONFLICT(person) DO UPDATE SET news = MAX(news, ?2)`).bind(person, news).run();
  return json({ ok: true });
}

const isAdmin = (request, env) => !!env.ADMIN_KEY && request.headers.get("x-admin-key") === env.ADMIN_KEY;

// Everything each sensor said about itself at its last contact, and what is asked of it.
async function adminStatus(env) {
  const t = now();
  const { results } = await env.DB.prepare(`SELECT * FROM devices ORDER BY name, id`).all();
  const out = [];
  for (const d of results) {
    const recent = await env.DB.prepare(
      `SELECT COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last FROM readings WHERE device_id = ? AND ts > ? AND rssi IS NOT NULL`
    ).bind(d.id, t - 120).first();
    out.push({ id: d.id, name: d.name, fw: d.fw_version, last_seen: d.last_seen, offline: isOffline(d, t), next_send: d.last_seen ? d.last_seen + nextSendIn(d) : null,
      want: wanted(d), test_s: d.test_s, pubkey: d.pubkey, waiting: !!d.settings,
      relay: relayOf(d), relayed: relayed(d, t), report: reportOf(d), recent: recent.n, recent_span: recent.n > 1 ? recent.last - recent.first : null });
  }
  return json({ now: t, devices: out });
}

// Fast readings for calibration: measure every so many seconds (null = the normal intervals).
async function adminDevice(id, request, env) {
  const b = await request.json();
  const sets = [], values = [];
  if ("test_s" in b) { if (!(b.test_s === null || (Number.isInteger(b.test_s) && b.test_s >= 5 && b.test_s <= 600))) return json({ error: "bad value for test_s" }, 400); sets.push("test_s = ?"); values.push(b.test_s); }
  if (!sets.length) return json({ error: "nothing to change" }, 400);
  const res = await env.DB.prepare(`UPDATE devices SET ${sets.join(", ")} WHERE id = ?`).bind(...values, id).run();
  if (!res.meta.changes) return json({ error: "unknown device" }, 404);
  return json({ ok: true });
}

// Put a sensor in a room (or take it out of use with room: null).
// Moving inside the same room only changes where the marker sits.
async function place(id, request, env) {
  const body = await request.json();
  const t = now();
  if (!(await env.DB.prepare(`SELECT 1 FROM devices WHERE id = ?`).bind(id).first())) return json({ error: "unknown device" }, 404);
  const open = await env.DB.prepare(
    `SELECT id, room FROM placements WHERE device_id = ? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1`
  ).bind(id).first();
  // Whoever moves a sensor by hand knows where it is: that overrides the charging guess.
  await env.DB.prepare(`UPDATE devices SET charging = 0 WHERE id = ?`).bind(id).run();

  if (body.room === null) {
    if (open) await env.DB.prepare(`UPDATE placements SET to_ts = ? WHERE id = ?`).bind(t, open.id).run();
    return json({ ok: true, moved: !!open, closed: open?.id ?? null, opened: null });
  }
  if (!isRoomId(body.room) || !Number.isFinite(body.map_x) || !Number.isFinite(body.map_y))
    return json({ error: "bad placement" }, 400);
  if (open && open.room === body.room) {
    await env.DB.prepare(`UPDATE placements SET map_x = ?, map_y = ? WHERE id = ?`).bind(body.map_x, body.map_y, open.id).run();
    return json({ ok: true, moved: false });
  }
  const statements = [];
  if (open) statements.push(env.DB.prepare(`UPDATE placements SET to_ts = ? WHERE id = ?`).bind(t, open.id));
  statements.push(env.DB.prepare(
    `INSERT INTO placements (device_id, room, map_x, map_y, from_ts) VALUES (?, ?, ?, ?, ?) RETURNING id`
  ).bind(id, body.room, body.map_x, body.map_y, t));
  const res = await env.DB.batch(statements);
  return json({ ok: true, moved: true, closed: open?.id ?? null, opened: res.at(-1).results[0].id });
}

// Undo of the last move: forget the new placement and reopen the one before it.
async function undoPlace(id, request, env) {
  const { closed, opened } = await request.json();
  const statements = [];
  if (opened != null) statements.push(env.DB.prepare(`DELETE FROM placements WHERE id = ? AND device_id = ? AND to_ts IS NULL`).bind(opened, id));
  if (closed != null) statements.push(env.DB.prepare(`UPDATE placements SET to_ts = NULL WHERE id = ? AND device_id = ?`).bind(closed, id));
  if (statements.length) await env.DB.batch(statements);
  return json({ ok: true });
}

async function updateRoom(room, request, env) {
  if (isBalcony(room)) return json({ error: "a balcony has no limit" }, 400);
  const { min_temp_c } = await request.json();
  if (!Number.isFinite(min_temp_c) || min_temp_c < 0 || min_temp_c > 30) return json({ error: "bad value for min_temp_c" }, 400);
  await env.DB.prepare(
    `INSERT INTO rooms (id, min_temp_c) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET min_temp_c = ?2`
  ).bind(room, min_temp_c).run();
  return json({ ok: true });
}

// Outside temperature from Open-Meteo, cached so the page can poll freely.
let outsideCache = { at: 0, data: null };
// The outside weather, hour by hour, is kept in the database: Open-Meteo only gives the last
// three months, the database keeps everything since the first visit.
async function outside(env) {
  if (Date.now() - outsideCache.at < 15 * 60 * 1000 && outsideCache.data) return json(outsideCache.data);
  const t = now();
  const stored = async () => (await env.DB.prepare(`SELECT ts, temp_c FROM outside WHERE ts >= ? ORDER BY ts`).bind(t - 200 * 86400).all()).results.map((p) => [p.ts, p.temp_c]);
  try {
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${env.OUTSIDE_LAT}&longitude=${env.OUTSIDE_LON}` +
      `&current=temperature_2m,weather_code,is_day&hourly=temperature_2m,weather_code&past_days=92&forecast_days=1&timeformat=unixtime`;
    const r = await fetch(u);
    if (!r.ok) throw new Error(`open-meteo ${r.status}`);
    const j = await r.json();
    // Only the hours not stored yet, plus the last two days again (the service corrects them).
    const have = (await env.DB.prepare(`SELECT MAX(ts) AS ts FROM outside`).first())?.ts || 0;
    const rows = j.hourly.time.map((ts, i) => [ts, j.hourly.temperature_2m[i], j.hourly.weather_code[i]]).filter((p) => p[0] <= t && p[1] != null && p[0] > have - 2 * 86400);
    const put = env.DB.prepare(`INSERT OR REPLACE INTO outside (ts, temp_c, weather_code) VALUES (?, ?, ?)`);
    for (let i = 0; i < rows.length; i += 80) await env.DB.batch(rows.slice(i, i + 80).map((p) => put.bind(p[0], p[1], p[2] ?? null)));
    outsideCache = { at: Date.now(), data: { place: env.OUTSIDE_NAME, current: j.current.temperature_2m, weather_code: j.current.weather_code, is_day: j.current.is_day, points: await stored() } };
    return json(outsideCache.data);
  } catch (e) {
    // The weather service does not answer: the stored hours are still there.
    return json({ current: null, points: await stored().catch(() => []), error: String(e.message || e) });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    try {
      const person = hasOwnKey(path, method) ? null : await signedIn(request, env);
      if (person === false) return new Response("Accesso non consentito.", { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
      // A page of another site cannot make a signed-in browser change something here.
      const origin = request.headers.get("origin");
      if (method !== "GET" && origin && origin !== url.origin) return json({ error: "wrong origin" }, 403);
      if (!path.startsWith("/api/")) return await env.ASSETS.fetch(request);
      if (path === "/api/ingest" && method === "POST") return await ingest(request, env);
      if (path === "/api/state" && method === "GET") return await state(env);
      if (path === "/api/history" && method === "GET") return await history(url, env);
      if (path === "/api/news" && method === "GET") return await newsSeen(person, env);
      if (path === "/api/news" && method === "POST") return await confirmNews(person, request, env);
      if (path === "/api/outside" && method === "GET") return await outside(env);
      let m = path.match(/^\/api\/devices\/([0-9A-F]{12})(\/place|\/undo-place|\/blink|\/unplugged|\/admin)?$/);
      if (m && m[2] === "/unplugged" && method === "POST") return await unplugged(m[1], env);
      if (m && m[2] === "/blink" && method === "POST") return await blink(m[1], request, env);
      if (m && m[2] === "/admin" && method === "PUT") return isAdmin(request, env) ? await adminDevice(m[1], request, env) : json({ error: "unauthorized" }, 401);
      const file = path.match(/^\/api\/(admin\/)?firmware\/([\w.-]{1,20})$/);
      if (file && !file[1] && method === "GET") return await sendFirmware(file[2], request, env);
      if (file && file[1] && method === "PUT") return isAdmin(request, env) ? await storeFirmware(file[2], request, env) : json({ error: "unauthorized" }, 401);
      const target = path.match(/^\/api\/admin\/(update|settings)\/([0-9A-F]{12})$/);
      if (target && method === "PUT") return isAdmin(request, env) ? await (target[1] === "update" ? offerFirmware : storeSettings)(target[2], request, env) : json({ error: "unauthorized" }, 401);
      const diagOf = path.match(/^\/api\/admin\/diagnostics\/([0-9A-F]{12})$/);
      if (diagOf && method === "GET") return isAdmin(request, env) ? await readDiagnostics(diagOf[1], url, env) : json({ error: "unauthorized" }, 401);
      if (path === "/api/admin/devices" && method === "GET") return isAdmin(request, env) ? await adminStatus(env) : json({ error: "unauthorized" }, 401);
      if (m && !m[2] && method === "GET") return await deviceDetail(m[1], env);
      if (m && !m[2] && method === "PUT") return await updateDevice(m[1], request, env);
      if (m && m[2] === "/place" && method === "POST") return await place(m[1], request, env);
      if (m && m[2] === "/undo-place" && method === "POST") return await undoPlace(m[1], request, env);
      if (path === "/api/settings/charging" && method === "PUT") return await updateCharging(request, env);
      if (path === "/api/settings/heating" && method === "PUT") return await updateHeating(request, env);
      m = path.match(/^\/api\/rooms\/([a-z0-9-]{1,40})$/);
      if (m && method === "PUT") return await updateRoom(m[1], request, env);
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },
};
