import { HOUSE, ROOMS, labelPoint, roomAt, roomBox, roomById, roomCenter } from "/house.js";
import { NEWS } from "/news.js";
import { drawChart, smooth } from "/chart.js";

const view = document.getElementById("view");
const NS = "http://www.w3.org/2000/svg";
let state = null;      // last /api/state
let outside = null;    // last /api/outside
let trends = null;     // last 24 hours by room, from /api/history
let dragging = false;  // pauses redraws while a sensor is being dragged

// ---------- helpers ----------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (v, digits = 1) => (v == null ? "–" : v.toFixed(digits).replace(".", ","));
const two = (n) => String(n).padStart(2, "0");

function band(temp) {
  if (temp == null) return "";
  if (temp < 16) return "t-cold";
  if (temp < 18.5) return "t-cool";
  if (temp < 22.5) return "t-ok";
  return "t-warm";
}

// Durations are written in full words everywhere: "1 minuto", "5 minuti", "1 ora", "2 ore".
const inMinutes = (n) => (n === 1 ? "1 minuto" : `${n} minuti`);
const inHours = (n) => (n === 1 ? "1 ora" : `${n} ore`);

function ago(ts, nowTs) {
  if (!ts) return "mai";
  const s = Math.max(0, nowTs - ts);
  if (s < 90) return "adesso";
  if (s < 3570) return `${inMinutes(Math.round(s / 60))} fa`;
  if (s < 86400) return `${inHours(Math.round(s / 3600))} fa`;
  const d = Math.round(s / 86400);
  return d === 1 ? "1 giorno fa" : `${d} giorni fa`;
}

const clock = (ts) => { const d = new Date(ts * 1000); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
// The server's time right now: the one of the last answer plus what has passed since.
let answeredAt = 0;
const serverNow = () => state.now + (performance.now() - answeredAt) / 1000;
// When the sensor is expected to be heard next: it only receives new settings at that moment.
// To the second under an hour; a timer keeps it running between one answer of the server and the next.
function countdown(ts) {
  const s = Math.round(ts - serverNow()), n = Math.abs(s);
  const seconds = (k) => (k === 1 ? "1 secondo" : `${k} secondi`);
  const text = n >= 3600 ? inHours(Math.floor(n / 3600)) + (Math.floor(n / 60) % 60 ? ` e ${inMinutes(Math.floor(n / 60) % 60)}` : "")
    : n >= 60 ? inMinutes(Math.floor(n / 60)) + (n % 60 ? ` e ${seconds(n % 60)}` : "") : seconds(n);
  return s >= 0 ? `tra ${text}` : text;
}
// The next sending still to come and, when some did not arrive, the last one that was expected.
function sendTimes(next, every) {
  const gone = serverNow() - next;
  if (gone <= 0 || !every) return { next, late: gone > 0 ? next : null };
  const late = next + Math.floor(gone / every) * every;
  return { next: late + every, late };
}
function nextContact(d) {
  if (!d.next_send || d.offline) return null;
  return `<span class="num" data-next="${d.next_send}" data-every="${d.send_s}">${countdown(sendTimes(d.next_send, d.send_s).next)}</span>`;
}
const nextLine = (next, every) => { const s = sendTimes(next, every); return `${countdown(s.next)} (${clock(s.next)})`; };
const lateLine = (next, every) => { const s = sendTimes(next, every); return s.late ? `di ${countdown(s.late)}, atteso alle ${clock(s.late)}` : ""; };
function contactRows(d) {
  if (!d.next_send) return `<dt>Prossimo invio</dt><dd>–</dd>`;
  const at = `data-next="${d.next_send}" data-every="${d.send_s}"`, late = lateLine(d.next_send, d.send_s);
  return `<dt data-late ${at} ${late ? "" : "hidden"}>In ritardo</dt><dd class="num low" data-late="text" ${at} ${late ? "" : "hidden"}>${late}</dd>
          <dt>Prossimo invio</dt><dd class="num" data-line ${at}>${nextLine(d.next_send, d.send_s)}</dd>`;
}
setInterval(() => document.querySelectorAll("[data-next]").forEach((e) => {
  const next = +e.dataset.next, every = +e.dataset.every;
  if (e.dataset.late != null) { const text = lateLine(next, every); e.hidden = !text; if (e.dataset.late) e.textContent = text; }
  else e.textContent = e.dataset.line != null ? nextLine(next, every) : countdown(sendTimes(next, every).next);
}), 1000);

const dateOf = (ts) => { const d = new Date(ts * 1000); return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`; };

// Small line of the last 24 hours, drawn to its own range so the shape is readable.
function spark(points, from, to) {
  const pts = smooth((points || []).filter((p) => p[0] >= from && p[1] != null), 3 * 3600);
  if (pts.length < 2) return `<svg class="spark" viewBox="0 0 120 38" aria-hidden="true"></svg>`;
  const lo = Math.min(...pts.map((p) => p[1])), hi = Math.max(...pts.map((p) => p[1]));
  const span = Math.max(hi - lo, 1);
  const line = pts.map(([t, v]) => `${(((t - from) / (to - from)) * 120).toFixed(1)},${(33 - ((v - lo) / span) * 28).toFixed(1)}`).join(" ");
  const [ex, ey] = line.split(" ").at(-1).split(",");
  return `<svg class="spark" viewBox="0 0 124 38" aria-hidden="true"><polygon points="${line.split(" ")[0].split(",")[0]},38 ${line} ${ex},38"></polygon><polyline points="${line}"></polyline><circle cx="${ex}" cy="${ey}" r="3"></circle></svg>`;
}

// Everything shown about a room comes from the room's own readings, whichever sensor took them.
function roomNow(id) {
  const here = state.devices.filter((d) => d.room === id);
  const live = here.filter((d) => !d.offline && d.temp != null);
  const pts = trends?.rooms?.[id] || [];
  const last = pts.at(-1);
  const before = last && [...pts].reverse().find((p) => p[0] <= last[0] - 3300);
  const change = last && before ? last[1] - before[1] : null;
  return {
    here, live, points: pts,
    temp: live.length ? live.reduce((s, d) => s + d.temp, 0) / live.length : null,
    trend: change == null ? "" : change > 0.25 ? "↑ in salita" : change < -0.25 ? "↓ in discesa" : "→ stabile",
    lo: pts.length ? Math.min(...pts.map((p) => p[1])) : null,
    hi: pts.length ? Math.max(...pts.map((p) => p[1])) : null,
  };
}

function signal(rssi) {
  if (rssi == null) return "–";
  if (rssi > -65) return "ottimo";
  if (rssi > -75) return "buono";
  if (rssi > -85) return "debole";
  return "molto debole";
}

const dev = (id) => state.devices.find((d) => d.id === id);
const roomName = (id) => roomById(id)?.label ?? id;
const where = (d) => (d.room ? `in ${roomName(d.room)}` : "non in uso");
const minTemp = (room) => state.rooms[room]?.min_temp_c ?? 17;
const shortDate = (ts) => { const d = new Date(ts * 1000); return `${d.getDate()}/${d.getMonth() + 1}`; };
// On the charger the voltage is pushed up, so a percentage worked out from it would be wrong.
const batteryBar = (d, tag) => `<${tag} class="bar ${d.charging && !d.full ? "charging" : d.battery != null && d.battery <= 20 ? "low" : ""}"><i style="width:${d.battery ?? 0}%"></i></${tag}>`;
const chargeState = (d) => (d.full ? "carico" : "in carica");
const battery = (d) => d.full ? "100% (carico)" : d.charging ? `${d.battery ?? "–"}%, in carica` : `<span class="${d.battery != null && d.battery <= 20 ? "low" : ""}">${d.battery ?? "–"}%</span>`;

// The sign-in lasts a month. When it ends with the page open, loading the page again shows the
// sign-in; at most once a minute, so that a refusal of another kind cannot make it reload forever.
function signInAgain() {
  const last = Number(sessionStorage.getItem("signInAgain") || 0);
  if (Date.now() - last < 60000) return;
  sessionStorage.setItem("signInAgain", Date.now());
  location.reload();
}

async function api(path, options) {
  if (options?.body) options = { ...options, headers: { "content-type": "application/json" }, body: JSON.stringify(options.body) };
  const r = await fetch(path, { ...options, redirect: "manual" });
  if (r.type === "opaqueredirect" || r.status === 403) signInAgain();
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Errore ${r.status}`);
  return j;
}

let howOpen = false;   // "Come calibrarlo?" stays open when the page updates by itself
let toastTimer;
function toast(html, action) {
  const t = document.getElementById("toast");
  t.innerHTML = html + (action ? ` <button id="toast-act">${action.label}</button>` : "");
  t.hidden = false;
  if (action) document.getElementById("toast-act").addEventListener("click", () => { t.hidden = true; action.run(); });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 12000);
}

// ---------- weather ----------

// Open-Meteo weather codes (WMO) grouped into a few pictures.
function weatherKind(code) {
  if (code == null) return null;
  if (code === 0) return ["clear", "Sereno"];
  if (code <= 2) return ["partly", "Poco nuvoloso"];
  if (code === 3) return ["cloud", "Nuvoloso"];
  if (code === 45 || code === 48) return ["fog", "Nebbia"];
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return ["snow", "Neve"];
  if (code >= 95) return ["storm", "Temporale"];
  if (code >= 51 && code <= 57) return ["rain", "Pioviggine"];
  return ["rain", "Pioggia"];
}

// A small drawn sky for the outside cell: it fills the cell, the numbers sit on top.
function skyHtml(kind, night) {
  const cloud = (x, y, k, fill) => `<g transform="translate(${x} ${y}) scale(${k})" fill="${fill}"><circle cx="0" cy="0" r="16"/><circle cx="20" cy="-10" r="20"/><circle cx="44" cy="-2" r="16"/><rect x="-16" y="-2" width="76" height="18" rx="9"/></g>`;
  const sky = {
    clear: ["#bfe0f7", "#eaf5fc"], partly: ["#c3dff3", "#edf5fa"], cloud: ["#cfd6dc", "#e9ecee"], fog: ["#d6d8d6", "#eceae4"],
    rain: ["#aab9c6", "#d3dbe1"], snow: ["#cdd9e4", "#f1f4f7"], storm: ["#8b96a6", "#bcc3cd"],
  }[kind];
  const [top, bottom] = night ? ["#1c2740", "#3b4a6b"] : sky;
  const white = night ? "#5a6887" : "#ffffff", grey = night ? "#46536f" : "#b9c3cc";
  let art = "";
  const light = night
    ? `<circle cx="252" cy="36" r="17" fill="#f3ecd2"/><circle cx="260" cy="30" r="15" fill="${top}"/>`
    : `<circle cx="250" cy="36" r="20" fill="#ffd66b"/><circle cx="250" cy="36" r="30" fill="#ffd66b" opacity=".3"/>`;
  const stars = night ? [[40, 22], [95, 40], [150, 18], [205, 52], [180, 90], [270, 84]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.4" fill="#fff" opacity=".8"/>`).join("") : "";
  if (kind === "clear") art = stars + light;
  if (kind === "partly") art = stars + light + cloud(190, 62, 1, white);
  if (kind === "cloud") art = cloud(150, 44, 1.1, grey) + cloud(205, 64, 1.2, white);
  if (kind === "fog") art = cloud(200, 40, 1.1, white) + [58, 76, 94, 112].map((y, i) => `<rect x="${i % 2 ? 60 : 110}" y="${y}" width="230" height="7" rx="3.5" fill="${white}" opacity="${0.85 - i * 0.12}"/>`).join("");
  if (kind === "rain" || kind === "storm") art = cloud(170, 40, 1.2, grey) + cloud(215, 50, 1, white)
    + Array.from({ length: 9 }, (_, i) => `<line x1="${166 + i * 14}" y1="${74 + (i % 3) * 7}" x2="${160 + i * 14}" y2="${90 + (i % 3) * 7}" stroke="${night ? "#9fb4d6" : "#5f7f9c"}" stroke-width="2.4" stroke-linecap="round"/>`).join("")
    + (kind === "storm" ? `<path d="M226 66l-12 20h10l-7 18 20-25h-11l7-13z" fill="#ffd66b"/>` : "");
  if (kind === "snow") art = cloud(170, 40, 1.2, grey) + cloud(215, 50, 1, white)
    + Array.from({ length: 12 }, (_, i) => `<circle cx="${160 + (i * 37) % 120}" cy="${76 + (i * 23) % 44}" r="3" fill="#fff" stroke="${night ? "none" : "#b9c8d6"}" stroke-width=".8"/>`).join("");
  return `<svg class="sky" viewBox="0 0 300 130" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
    <defs><linearGradient id="sky-g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient></defs>
    <rect width="300" height="130" fill="url(#sky-g)"/>${art}</svg>`;
}
function outsideCell(from) {
  const kind = weatherKind(outside?.weather_code);
  const night = outside?.is_day === 0;
  return `
      <div class="cell out ${kind ? "has-sky" : ""} ${kind && night ? "night" : ""}">
        ${kind ? skyHtml(kind[0], night) : ""}
        <span class="who"><b>Fuori</b>${kind ? kind[1].toLowerCase() : "esterno"}</span>
        <span class="temp num">${fmt(outside?.current)}<small>°</small>${spark(outside?.points, from, state.now)}</span>
        <span class="meta">${outside?.place ? `${esc(outside.place)}, ` : ""}ultime 24 ore</span>
      </div>`;
}

// ---------- heating (an estimate) ----------

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
// The thermostat's threshold at a given moment: one for the day, one for the night.
function thresholdAt(ts) {
  const h = state.heating;
  const d = new Date(ts * 1000);
  const m = d.getHours() * 60 + d.getMinutes();
  const a = minutes(h.day_start), b = minutes(h.night_start);
  const day = a < b ? m >= a && m < b : m >= a || m < b;
  return day ? h.day_temp : h.night_temp;
}

// When the heating was on, from the thermostat room's readings: the thermostat starts it when
// the room is `hysteresis` (0.3 °C) below the threshold, or lower, and stops it at the threshold.
// The points are single measures (`heat` of /api/history), compared to 0.1 °C as the page shows them.
// Nothing measures the boiler itself: the rule is the thermostat's, the readings are our sensor's.
function heatingBands(points, maxGap = 3 * 3600) {
  const bands = [];
  let on = null, prev = null;
  for (const [t, exact] of points) {
    const v = Math.round(exact * 10) / 10;
    if (on != null && prev != null && t - prev > maxGap) { bands.push([on, prev]); on = null; }
    const thr = thresholdAt(t);
    if (on == null && v <= thr - state.heating.hysteresis + 1e-9) on = t;
    else if (on != null && v >= thr) { bands.push([on, t]); on = null; }
    prev = t;
  }
  if (on != null && prev != null) bands.push([on, prev]);
  return bands;
}

// The threshold as a stepped line over a time range.
function thresholdSeries(from, to) {
  const pts = [[from, thresholdAt(from)]];
  const d = new Date(from * 1000);
  d.setSeconds(0, 0);
  for (d.setMinutes(d.getMinutes() + 1); d.getTime() / 1000 < to; d.setMinutes(d.getMinutes() + 1)) {
    const m = d.getHours() * 60 + d.getMinutes();
    if (m === minutes(state.heating.day_start) || m === minutes(state.heating.night_start)) pts.push([d.getTime() / 1000, thresholdAt(d.getTime() / 1000)]);
  }
  pts.push([to, thresholdAt(to)]);
  return { label: "Soglia del termostato", color: "var(--warm)", points: pts, dashed: true, step: true };
}

function heatingNow() {
  const room = state.heating.room;
  if (!room) return null;
  const pts = trends?.heat || [];
  const last = pts.at(-1);
  // The last measure counts as long as the sensor is in that room on the map, and no longer: once
  // it has been moved out (or is on the charger, which warms it) nobody knows what the thermostat sees.
  const there = state.devices.filter((d) => d.room === room && !d.charging);
  if (!last || !there.length) return { room, known: false };
  // Just arrived there: until its first measure that counts, the last one is some other sensor's, or from another time.
  if (last[0] <= Math.min(...there.map((d) => d.placed_since))) return { room, known: false, soon: true };
  const bands = heatingBands(pts);
  return { room, known: true, on: bands.length > 0 && bands.at(-1)[1] === last[0], old: there.every((d) => d.offline) ? last[0] : null, threshold: thresholdAt(state.now) };
}

// ---------- map ----------

// "Not in use" area: the empty patch of the plan between the bedrooms and the kitchen.
// The box for sensors not in use: a column in the garden, at the bottom right of the house.
const TRAY = { x0: 17.95, x1: 20.45, y0: 7.25, y1: 13.75 };

function svgEl(name, attrs = {}, text) {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
}

// ---------- garden around the house ----------
//
// The map has two views. "in": the rooms, as large as they fit. "out": the garden around the
// house under the weather of the moment, with the house folded into one dark block.
const GARDEN = 3.2;   // metres of garden drawn around the house
const MAP_VIEW = {
  in: [-0.9, -0.5, HOUSE.width + 4.3, HOUSE.height + 1.4],   // a rim of garden stays in sight, and the box for unused sensors on the right
  out: [-GARDEN, -GARDEN, HOUSE.width + 2 * GARDEN, HOUSE.height + 2 * GARDEN],
};
// The ground that is drawn: wider and taller than the view from outside, so that it reaches the
// edges of the map's tile whatever shape the window gives it.
const GROUND = [MAP_VIEW.out[0] - 14, MAP_VIEW.out[1] - 4, MAP_VIEW.out[2] + 28, MAP_VIEW.out[3] + 8];
let mapView = "in";
let mapMotion = 0;

function setMapView(svg, to) {
  mapView = to;
  svg.classList.remove("in", "out");
  svg.classList.add(to);
  const hint = document.getElementById("map-hint");
  if (hint) hint.textContent = MAP_HINT[to];
  // The zoom enlarges the picture as a whole, which the graphics card does by itself. Changing the
  // viewBox at every frame would redraw the garden, the fog and the shadows sixty times a second.
  const run = ++mapMotion, still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const box = svg.parentNode.getBoundingClientRect();
  const fit = ([x, y, w, h]) => { const s = Math.min(box.width / w, box.height / h); return [s, (box.width - s * w) / 2 - s * x, (box.height - s * h) / 2 - s * y]; };
  const [si, xi, yi] = fit(MAP_VIEW.in), [so, xo, yo] = fit(MAP_VIEW.out), k = si / so;
  const near = `translate(${xi - k * xo}px, ${yi - k * yo}px) scale(${k})`, far = "translate(0px, 0px) scale(1)";
  svg.getAnimations().forEach((a) => a.cancel());
  const end = () => { if (run !== mapMotion) return; svg.setAttribute("viewBox", MAP_VIEW[to].join(" ")); svg.classList.remove("moving"); };
  if (still) return end();
  // Both ways it is the wide view that is drawn: seen from close it always covers the whole tile.
  svg.setAttribute("viewBox", MAP_VIEW.out.join(" "));
  svg.classList.add("moving");
  const motion = svg.animate({ transform: to === "out" ? [near, far] : [far, near] }, { duration: 700, easing: "cubic-bezier(.45, .05, .25, 1)", fill: "forwards" });
  motion.finished.then(() => { end(); motion.cancel(); }, () => {});
}
const MAP_HINT = {
  in: "Trascina un sensore in un'altra stanza per spostarlo. Clicca una stanza per vedere il suo storico, o fuori dalla casa per vedere il giardino e il tempo che fa.",
  out: "Clicca la casa per rientrare e vedere le stanze.",
};

// A fixed scatter, the same at every redraw: n numbers between 0 and 1.
const scatter = (n, seed) => Array.from({ length: n }, (_, i) => { const v = Math.sin((i + 1) * 12.9898 + seed * 78.233) * 43758.5453; return v - Math.floor(v); });

// Outside temperatures at which the garden changes look, whatever the weather.
const FROZEN_BELOW = 0, BURNT_ABOVE = 35;

function gardenLayer(kind, night, temp) {
  const [x, y, w, h] = GROUND;
  const snow = kind === "snow", wet = kind === "rain" || kind === "storm";
  const frozen = temp != null && temp < FROZEN_BELOW, burnt = temp != null && temp > BURNT_ABOVE;
  const g = svgEl("g", { class: `garden ${kind ? `w-${kind}` : ""} ${night ? "night" : ""} ${frozen ? "frozen" : ""} ${burnt ? "burnt" : ""}` });
  const clip = svgEl("clipPath", { id: "garden-clip" });
  clip.append(svgEl("rect", { x, y, width: w, height: h }));
  g.append(clip, svgEl("rect", { x, y, width: w, height: h, class: "lawn" }));
  // Trees and bushes seen from above, in the strip of garden around the house.
  const W = HOUSE.width, H = HOUSE.height;
  const trees = [[-1.7, 1.9, 1.05], [-1.8, 5.2, 0.9], [-1.6, 14.9, 1.2], [5.6, -1.75, 1.0], [19.3, 0.9, 1.2], [19.4, 7.6, 0.9], [17.2, 15.0, 1.05], [9.6, 15.2, 1.15], [3.4, 15.4, 0.8]];
  const bushes = [[3.9, -1.6], [8.3, -1.9], [12.5, -1.7], [19.5, 4.4], [19.2, 11.6], [13.4, 15.3], [-1.9, 9.6], [-1.5, 10.5]];
  // More of them farther out, where a wide window shows more garden.
  const [ox, oy, ow, oh] = MAP_VIEW.out, far = scatter(60, 7), size = scatter(60, 9);
  for (let i = 0; i + 1 < far.length; i += 2) {
    const fx = x + 0.8 + far[i] * (w - 1.6), fy = y + 0.8 + far[i + 1] * (h - 1.6);
    if (fx > ox - 1.2 && fx < ox + ow + 1.2 && fy > oy - 1.2 && fy < oy + oh + 1.2) continue;
    if (i % 3 === 0) bushes.push([fx, fy]); else trees.push([fx, fy, 0.8 + size[i] * 0.5]);
  }
  for (const [bx, by] of bushes) g.append(svgEl("circle", { cx: bx, cy: by, r: 0.48, class: "bush" }));
  trees.forEach(([tx, ty, tr], i) => {
    const t = svgEl("g", { class: "tree", transform: `translate(${tx},${ty})` });
    t.append(svgEl("ellipse", { cx: 0.28, cy: 0.34, rx: tr, ry: tr * 0.94, class: "shade" }));
    const crown = svgEl("g", { class: "crown", style: `animation-delay:${-i * 0.7}s` });
    crown.append(svgEl("circle", { r: tr, class: "leaf" }), svgEl("circle", { cx: -tr * 0.22, cy: -tr * 0.24, r: tr * 0.62, class: "leaf top" }));
    t.append(crown);
    g.append(t);
  });
  // Frost: patches of ice on the lawn and a glint here and there.
  if (frozen) scatter(22, 11).forEach((v, i, all) => {
    const fx = x + 1 + v * (w - 2), fy = y + 1 + all[(i + 7) % all.length] * (h - 2);
    if (i % 2) g.append(svgEl("ellipse", { cx: fx, cy: fy, rx: 0.9 + v * 1.2, ry: 0.4 + v * 0.5, class: "ice" }));
    else g.append(svgEl("path", { d: `M${fx - 0.16},${fy}H${fx + 0.16}M${fx},${fy - 0.16}V${fy + 0.16}`, class: "glint", style: `animation-delay:${-v * 4}s` }));
  });
  // Heat: the bushes are on fire, each with a flame that flickers.
  // (Drawn last, above the dark of the night: fire glows.)
  const fire = svgEl("g", {});
  if (burnt) bushes.forEach(([bx, by], i) => {
    const f = svgEl("g", { class: "flame", transform: `translate(${bx},${by})` });
    const lick = svgEl("g", { style: `animation-delay:${-i * 0.23}s;animation-duration:${0.5 + (i % 4) * 0.09}s` });
    lick.append(svgEl("path", { d: "M0,-1.05C0.5,-0.45 0.62,-0.05 0.5,0.3A0.52,0.52 0 0 1 -0.5,0.3C-0.62,-0.1 -0.28,-0.35 0,-1.05Z", class: "outer" }),
      svgEl("path", { d: "M0,-0.5C0.26,-0.15 0.3,0.1 0.24,0.3A0.26,0.26 0 0 1 -0.24,0.3C-0.3,0.08 -0.12,-0.1 0,-0.5Z", class: "inner" }));
    f.append(lick);
    fire.append(f);
  });
  if (!kind) { g.append(fire); return g; }
  // What the weather does to the ground.
  // Light and shadows stay on the lawn: without the cut they would drift past its edge.
  const sky = svgEl("g", { "clip-path": "url(#garden-clip)" });
  g.append(sky);
  if (kind === "clear" && !night) sky.append(svgEl("ellipse", { cx: W * 0.78, cy: -0.6, rx: 7, ry: 4.5, class: "sunlight", fill: "url(#soft-sun)" }));
  if (kind === "partly" || kind === "cloud")
    scatter(kind === "cloud" ? 5 : 3, 3).forEach((v, i) => sky.append(svgEl("ellipse", { cx: x + v * w, cy: y + 2 + ((i * 4.3) % (h - 3)), rx: 4 + v * 2.5, ry: 2 + v, class: "cloud-shade", fill: "url(#soft-shade)", style: `animation-duration:${46 + i * 11}s;animation-delay:${-i * 13}s` })));
  if (wet) scatter(7, 5).forEach((v, i) => {
    const px = i % 2 ? -GARDEN + 0.9 + v * 1.6 : W + 0.5 + v * 1.9, py = -GARDEN + 1 + ((i * 3.7 + v * 2) % (H + 2 * GARDEN - 2));
    g.append(svgEl("ellipse", { cx: px, cy: py, rx: 0.5 + v * 0.35, ry: 0.26 + v * 0.14, class: "puddle" }));
    g.append(svgEl("ellipse", { cx: px, cy: py, rx: 0.3, ry: 0.15, class: "ripple", style: `animation-delay:${-v * 2.4}s` }));
  });
  // A storm: a black cloud over the whole garden, and the lightning as white blinks of everything outside.
  if (kind === "storm") {
    g.append(svgEl("rect", { x, y, width: w, height: h, class: "dark storm" }));
    g.append(svgEl("rect", { x, y, width: w, height: h, class: "flash" }));
  } else if (night) g.append(svgEl("rect", { x, y, width: w, height: h, class: "dark" }));
  g.append(fire);
  return g;
}

// Fills that fade out towards their edge: they look blurred and cost nothing to move.
function softFills() {
  const defs = svgEl("defs");
  for (const [id, color, line] of [["soft-fog", "#8b9399"], ["soft-dark", "#1b1e21"], ["soft-shade", "#1f2a1a"], ["soft-sun", "#fff3b8"], ["soft-mist", "#f2f3f1", true]]) {
    const f = line ? svgEl("linearGradient", { id, x1: 0, x2: 0, y1: 0, y2: 1 }) : svgEl("radialGradient", { id });
    for (const [at, opacity] of line ? [[0, 0], [0.35, 1], [0.65, 1], [1, 0]] : [[0, 1], [0.45, 0.85], [0.75, 0.35], [1, 0]]) f.append(svgEl("stop", { offset: at, "stop-color": color, "stop-opacity": opacity }));
    defs.append(f);
  }
  return defs;
}

// The house from outside: all its rooms as one dark piece, with fog drifting over it.
function blockLayer(devices) {
  const g = svgEl("g", { class: "block" });
  const points = (room) => room.pts.map((p) => p.map((v) => v.toFixed(3)).join(",")).join(" ");
  const defs = svgEl("defs");
  // The fog is cut to the house with a mask drawn like the house itself: every room with a
  // border, blurred as one. A plain clip of the rooms side by side would leave a hairline
  // wherever two rooms meet, and a hard edge against the soft one of the house.
  const [vx, vy, vw, vh] = MAP_VIEW.out;
  const clip = svgEl("mask", { id: "house-mask", maskUnits: "userSpaceOnUse", x: vx, y: vy, width: vw, height: vh });
  for (const room of ROOMS) clip.append(svgEl("polygon", { points: points(room), fill: "#fff", stroke: "#fff", "stroke-width": 0.3, "stroke-linejoin": "round" }));
  defs.append(clip);
  g.append(defs);
  // The soft edge is a few outlines, each a little narrower and darker than the one before. No blur
  // filter: a browser draws those again at every movement, and the map became slow.
  for (const [width, opacity] of [[1.0, 0.07], [0.91, 0.1], [0.82, 0.14], [0.73, 0.19], [0.64, 0.25], [0.55, 0.34], [0.46, 0.5], [0.35, 1]]) {
    const mass = svgEl("g", { opacity });
    for (const room of ROOMS) mass.append(svgEl("polygon", { points: points(room), class: "mass", "stroke-width": width }));
    g.append(mass);
  }
  const fog = svgEl("g", { mask: "url(#house-mask)" });
  // Lighter and darker banks of fog drifting across it.
  [[3, 3, 5.5, 2.2, 19], [12, 6.5, 6, 2.2, 28, 1], [11, 9, 6.5, 2.6, 26], [5, 6.5, 4, 1.6, 33, 1], [6, 11.5, 5, 2, 23], [15, 2.5, 4.5, 1.8, 31], [13.5, 12, 3.5, 1.5, 21, 1]].forEach(([cx, cy, rx, ry, secs, deep], i) =>
    fog.append(svgEl("ellipse", { cx, cy, rx: rx * 1.25, ry: ry * 1.35, class: `fog ${deep ? "deep" : ""}`, fill: `url(#${deep ? "soft-dark" : "soft-fog"})`, style: `animation-duration:${secs}s;animation-delay:${-i * 6}s` })));
  g.append(fog);
  // What matters from out here: how warm it is inside, against the outside.
  const inside = devices.filter((d) => d.room && !roomById(d.room)?.balcony && !d.offline && d.temp != null);
  const mean = inside.length ? inside.reduce((sum, d) => sum + d.temp, 0) / inside.length : null;
  // The two numbers one above the other in the middle of the house, a thin line between them.
  // On the middle line of the house: one number above the gap in its right side, one below it.
  const both = outside?.current != null, x = HOUSE.width / 2, iy = both ? 5.6 : 9.4, oy = 9.75;
  g.append(svgEl("text", { x, y: iy, class: "inside-temp" }, mean == null ? "–" : `${fmt(mean)}°`));
  g.append(svgEl("text", { x, y: iy + 0.95, class: "inside-note" }, mean == null ? "nessuna misura in casa" : "in casa"));
  if (both) {
    g.append(svgEl("line", { x1: x - 0.8, y1: (iy + 0.95 + oy - 1.4) / 2, x2: x + 0.8, y2: (iy + 0.95 + oy - 1.4) / 2, class: "between" }));
    g.append(svgEl("text", { x, y: oy, class: "outside-temp" }, `${fmt(outside.current)}°`));
    g.append(svgEl("text", { x, y: oy + 0.95, class: "outside-note" }, `fuori, ${(weatherKind(outside.weather_code)?.[1] ?? "").toLowerCase()}`));
  }
  const title = svgEl("title", {}, "La casa. Clicca per vedere le stanze.");
  g.append(title);
  return g;
}

// What falls from the sky, over garden and house alike.
function weatherLayer(kind) {
  const [x, y, w, h] = GROUND;
  const g = svgEl("g", { class: `weather ${kind ? `w-${kind}` : ""}`, "clip-path": "url(#garden-clip)" });
  if (kind === "rain" || kind === "storm")
    scatter(kind === "storm" ? 210 : 140, 1).forEach((v, i) => g.append(svgEl("line", { x1: x + v * (w + 3), y1: y - 1, x2: x + v * (w + 3) - 0.14, y2: y - 0.45, class: "drop",
      style: `animation-duration:${0.75 + (i % 5) * 0.09}s;animation-delay:${-((i * 0.137) % 1.2)}s` })));
  if (kind === "snow")
    scatter(170, 2).forEach((v, i) => g.append(svgEl("circle", { cx: x + v * w, cy: y - 0.5, r: 0.07 + (i % 3) * 0.025, class: "flake",
      style: `animation-duration:${7 + (i % 6)}s;animation-delay:${-((i * 0.61) % 12)}s` })));
  if (kind === "fog")
    [0, 1, 2, 3, 4, 5, 6].forEach((i) => g.append(svgEl("rect", { x: x - 4, y: y + 1.5 + i * 3.9, width: w + 8, height: 3.2, class: "mist", fill: "url(#soft-mist)",
      style: `animation-duration:${22 + i * 5}s;animation-delay:${-i * 7}s` })));
  return g;
}

function buildMap(devices) {
  const kind = weatherKind(outside?.weather_code)?.[0] ?? null, night = outside?.is_day === 0;
  const root = svgEl("svg", { viewBox: MAP_VIEW[mapView].join(" "), class: `plan ${mapView}` });
  root.append(softFills());
  root.append(gardenLayer(kind, night, outside?.current ?? null));
  // Everything of the house seen from inside goes in one group, so it can fold away as a whole.
  const svg = svgEl("g", { class: "rooms" });
  root.append(svg, blockLayer(devices), weatherLayer(kind));
  // A click on the house's block goes in; a click anywhere that is not a room, a sensor or the
  // tray goes out to the garden.
  root.addEventListener("click", (e) => {
    if (dragging) return;
    if (mapView === "out" ? e.target.closest(".block") : !e.target.closest(".space, .marker"))
      setMapView(root, mapView === "out" ? "in" : "out");
  });

  // Balconies first so room walls are drawn on top of them.
  const points = (room) => room.pts.map((p) => p.map((v) => v.toFixed(3)).join(",")).join(" ");
  const ordered = [...ROOMS].sort((a, b) => (b.balcony ? 1 : 0) - (a.balcony ? 1 : 0));
  for (const room of ordered) {
    // After the balconies, a dark copy of every indoor room: the indoor tiles drawn on top
    // hide all of it except a thin rim around the house, which becomes its outline.
    if (room === ordered.find((r) => !r.balcony))
      for (const inside of ROOMS.filter((r) => !r.balcony)) svg.append(svgEl("polygon", { points: points(inside), class: "wall" }));
    const here = devices.filter((d) => d.room === room.id && !d.offline && d.temp != null);
    const temp = here.length ? here.reduce((s, d) => s + d.temp, 0) / here.length : null;
    const poly = svgEl("polygon", {
      points: points(room),
      class: `space ${room.balcony ? "balcony" : ""} ${band(temp)}`,
      "data-room": room.id,
    });
    poly.append(svgEl("title", {}, room.label));
    poly.addEventListener("click", () => (location.hash = `#/stanza/${room.id}`));
    svg.append(poly);
  }
  for (const room of ROOMS) {
    const [cx, cy] = labelPoint(room);
    const b = roomBox(room);
    const narrow = b.x1 - b.x0 < 2.2;
    const words = room.label.split(" ");
    const lines = (narrow || room.twoLines) && words.length > 1 ? words : [room.label];
    const on = devices.some((d) => d.room === room.id && !d.offline && d.temp != null);
    lines.forEach((line, i) => svg.append(svgEl("text", { x: cx, y: cy + i * 0.4, class: `label ${room.balcony || narrow ? "small" : ""} ${room.twoLines ? "tiny" : ""} ${on ? "on" : ""}` }, line)));
  }

  // Rooms without a sensor keep showing, in grey, the last temperature measured there.
  for (const room of ROOMS) {
    const info = state.rooms[room.id];
    if (devices.some((d) => d.room === room.id) || info?.last_temp == null) continue;
    const b = roomBox(room);
    const small = b.x1 - b.x0 < 2.2 || b.y1 - b.y0 < 2.6 || room.thin;
    // In the middle of the room; in a low room a little lower, clear of the room's name.
    const [cx, my] = roomCenter(room);
    const cy = room.middle ? my : Math.max(my, labelPoint(room)[1] + (small ? 0.5 : 0.75));
    svg.append(svgEl("text", { x: cx, y: cy, class: `past ${small ? "small" : ""}` }, `${fmt(info.last_temp)}°`));
    if (!small) svg.append(svgEl("text", { x: cx, y: cy + 0.62, class: "past-date" }, `il ${shortDate(info.last_temp_ts)}`));
  }

  svg.append(svgEl("rect", { x: TRAY.x0, y: TRAY.y0, width: TRAY.x1 - TRAY.x0, height: TRAY.y1 - TRAY.y0, rx: 0.3, class: "tray" }));
  svg.append(svgEl("text", { x: (TRAY.x0 + TRAY.x1) / 2, y: TRAY.y0 + 0.45, class: "tray-label" }, "Non in uso"));
  if (!devices.some((d) => !d.room)) svg.append(svgEl("text", { x: (TRAY.x0 + TRAY.x1) / 2, y: (TRAY.y0 + TRAY.y1) / 2, class: "tray-label hint" }, "trascina qui un sensore"));

  // A sensor sits in the middle of its room wherever it was dropped. Several in one room form a
  // grid around the middle (two by two for four), and shrink when the room is too small for them.
  const CELL = [1.95, 1.6];   // room one marker takes, with its name underneath
  const spot = new Map();
  for (const room of ROOMS) {
    const here = devices.filter((d) => d.room === room.id).sort((a, b) => a.name.localeCompare(b.name));
    if (!here.length) continue;
    const [cx, cy] = roomCenter(room), b = roomBox(room), n = here.length;
    const top = room.thin ? b.y0 : b.y0 + (b.y1 - b.y0 > 2 ? 0.6 : 0.3);   // below the room's name, or beside it
    const availW = b.x1 - b.x0 - 0.3, availH = b.y1 - top - 0.1;
    // The number of columns that lets the markers stay largest; on a tie, the squarest grid.
    let best = null;
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols), k = Math.min(1, availW / (cols * CELL[0]), availH / (rows * CELL[1]));
      const square = -Math.abs(cols - rows);
      if (!best || k > best.k + 0.01 || (Math.abs(k - best.k) <= 0.01 && square > best.square)) best = { cols, rows, k, square };
    }
    const fit = (c, half, lo, hi) => (hi - lo < 2 * half ? (lo + hi) / 2 : Math.min(hi - half, Math.max(lo + half, c)));
    // In a room that is not a rectangle the box says too much: look for the place nearest to the
    // middle where every marker is inside the walls, and shrink only if there is none.
    const layout = (gx, gy, k, cols, rows) => here.map((d, i) => {
      const row = Math.floor(i / cols), inRow = row === rows - 1 ? n - row * cols : cols;   // a short last row is centred
      return [gx + ((i % cols) - (inRow - 1) / 2) * CELL[0] * k, gy + (row - (rows - 1) / 2) * CELL[1] * k - 0.2 * k, k];
    });
    const side = room.middle && !room.thin ? 1.12 : 0.95, foot = room.thin ? 1.35 : room.middle ? 1.25 : 1.05;   // the walls are drawn thick: keep off them
    const inside = (list, k) => list.every(([mx, my]) => [[-side, -0.55], [side, -0.55], [-side, foot], [side, foot]].every(([dx, dy]) => roomAt(mx + dx * k, my + dy * k) === room));
    let places = null;
    for (let k = Math.max(0.45, best.k); !places; k *= 0.9) {
      const w = CELL[0] * k, h = CELL[1] * k;
      let near = Infinity;
      // In an L-shaped balcony the box says nothing about the best grid: every one is tried.
      for (const cols of room.middle ? here.map((_, i) => i + 1) : [best.cols]) {
      const rows = Math.ceil(n / cols);
      // Kept below the room's name whenever the room is tall enough for that.
      const from = top + (rows * h) / 2 <= b.y1 - (rows * h) / 2 ? top + (rows * h) / 2 + 0.2 * k : top;
      for (let gx = b.x0; gx <= b.x1; gx += 0.2) for (let gy = from; gy <= b.y1; gy += 0.1) {
        const far = Math.hypot(gx - cx, gy - cy);
        if (far >= near || (room.thin && far > 1.5)) continue;   // a thin one keeps them beside its name
        const list = layout(gx, gy, k, cols, rows);
        if (inside(list, k)) { near = far; places = list; }
      }
      }
      // Too small a room even for the smallest size: in its box, as well as it goes.
      if (!places && k <= 0.45) places = layout(fit(cx, (best.cols * w) / 2, b.x0 + 0.15, b.x1 - 0.15), fit(cy, (best.rows * h) / 2, top, b.y1 - 0.1), k, best.cols, best.rows);
    }
    here.forEach((d, i) => spot.set(d.id, places[i]));
  }
  let spare = 0;
  for (const d of devices) {
    const placed = d.room != null;
    const x = placed ? spot.get(d.id)?.[0] ?? d.map_x : (TRAY.x0 + TRAY.x1) / 2;
    const y = placed ? spot.get(d.id)?.[1] ?? d.map_y : TRAY.y0 + 1.2 + spare++ * 1.45;
    const k = placed ? spot.get(d.id)?.[2] || 1 : 0.85;   // in the tray all four fit, names included
    const g = svgEl("g", { class: `marker ${d.offline ? "offline" : band(d.temp)}`, transform: `translate(${x},${y}) scale(${k})` });
    g.append(svgEl("rect", { x: -0.92, y: -0.55, width: 1.84, height: 1.1, rx: 0.55 }));
    // Three dots: it works and its measure is on the way. A question mark: it does not answer.
    if (!d.offline && d.temp == null) [-0.34, 0, 0.34].forEach((cx, i) => g.append(svgEl("circle", { cx, cy: 0, r: 0.1, class: "dot", style: `animation-delay:${i * 0.25}s` })));
    else g.append(svgEl("text", { class: "value" }, d.offline ? "?" : `${fmt(d.temp)}°`));
    g.append(svgEl("text", { class: "who", y: 0.98 }, d.name));
    g.append(svgEl("title", {}, `${d.name}, ${where(d)}${d.offline ? ", non risponde" : d.temp == null ? ", in attesa della misura" : ""}. Trascina per spostarlo.`));
    makeDraggable(root, g, d, [x, y]);
    svg.append(g);
  }
  return root;
}

function toMap(svg, ev) {
  const pt = svg.createSVGPoint();
  pt.x = ev.clientX; pt.y = ev.clientY;
  return pt.matrixTransform(svg.getScreenCTM().inverse());
}

function makeDraggable(svg, g, d, home) {
  g.addEventListener("pointerdown", (down) => {
    if (down.button !== 0) return;
    down.preventDefault();
    let moved = false;
    const move = (e) => {
      // A small wobble while clicking is not a drag.
      if (!moved && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 6) return;
      if (!moved) { moved = dragging = true; g.classList.add("dragging"); g.parentNode.append(g); }
      const p = toMap(svg, e);
      g.setAttribute("transform", `translate(${p.x},${p.y})`);
    };
    const up = async (e) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!moved) return (location.hash = d.room ? `#/stanza/${d.room}` : `#/sensore/${d.id}`);
      dragging = false;
      const p = toMap(svg, e);
      const room = roomAt(p.x, p.y);
      const toTray = p.x >= TRAY.x0 && p.x <= TRAY.x1 && p.y >= TRAY.y0 && p.y <= TRAY.y1;
      if (e.type === "pointercancel" || (!room && !toTray)) return render(); // dropped outside: back where it was
      if (toTray && !d.room) return render();
      await moveSensor(d, room ? { room: room.id, map_x: Math.round(p.x * 100) / 100, map_y: Math.round(p.y * 100) / 100 } : { room: null });
    };
    // Listen on the window so the drop is never missed, even outside the map.
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
}

async function moveSensor(d, target) {
  // The page shows the move at once; the server is told meanwhile.
  moves++;
  Object.assign(state.devices.find((x) => x.id === d.id) ?? d, { map_x: null, map_y: null, charging: false, full: false, ...target });
  render();
  try {
    const res = await api(`/api/devices/${d.id}/place`, { method: "POST", body: target });
    moves++;
    refresh();
    if (!res.moved) return;
    const text = target.room
      ? `<strong>${esc(d.name)}</strong> spostato in <strong>${esc(roomName(target.room))}</strong>. Da adesso le sue misure vanno in questa stanza.`
      : `<strong>${esc(d.name)}</strong> tolto dalla casa. Le sue misure non vengono assegnate a nessuna stanza.`;
    toast(text, {
      label: "Annulla",
      run: async () => {
        await api(`/api/devices/${d.id}/undo-place`, { method: "POST", body: { closed: res.closed, opened: res.opened } });
        await refresh();
      },
    });
  } catch (e) {
    toast(`<span class="error">Spostamento non riuscito: ${esc(e.message)}</span>`);
    moves++;
    refresh();
  }
}

// ---------- the search by radio (ESP-NOW) for a sensor that lost the Wi-Fi ----------

const clockS = (ts) => `${clock(ts)}:${two(new Date(ts * 1000).getSeconds())}`;
// One sentence per sensor told to listen: the server gives it the moment, the attempt and the window.
function searcherLine(lost, p) {
  const who = `<b>${esc(dev(p.id)?.name ?? "Un sensore")}</b>`, whom = `<b>${esc(lost.name)}</b>`, t = serverNow();
  const what = t < p.from ? `${who} al prossimo risveglio, alle ${clockS(p.from)}, cercherà ${whom} con ESP-NOW`
    : t <= p.until ? `${who} sta cercando ${whom} con ESP-NOW`
    : `${who} ha cercato ${whom} con ESP-NOW alle ${clockS(p.from)}: l'esito arriva al suo prossimo invio`;
  return `${what}. Tentativo ${p.tries}, ${p.restart ? `ascolto di ${p.until - p.from} secondi nel caso si sia riavviato` : `finestra ±${Math.round((p.until - p.from) / 2)} secondi`}.`;
}
// What the lost sensor is probably doing: worked out from its last contact, it cannot be asked.
function lostLine(d) {
  const s = d.search, t = serverNow(), next = s.next < t ? s.next + s.every : s.next;
  return t < s.first ? `Se non ritrova il Wi-Fi, <b>${esc(d.name)}</b> comincerà a chiamare con ESP-NOW verso le ${clockS(s.first)}.`
    : `<b>${esc(d.name)}</b> probabilmente sta chiamando con ESP-NOW ogni ${seconds(s.every)}. Prossima chiamata stimata: ${clockS(next)} (±${s.doubt} secondi), se è acceso e non si è riavviato.`;
}
const searchLines = (d) => [lostLine(d), ...(d.search.listeners.length ? d.search.listeners.map((p) => searcherLine(d, p))
  : ["Nessun altro sensore lo sta ancora cercando: riceve l'incarico al suo prossimo invio."])];
// On a sensor's page: the search for it, and the ones it makes for others.
function searchPanel(d) {
  const lines = [...(d.search ? searchLines(d) : []), ...state.devices.flatMap((x) => (x.search?.listeners ?? []).filter((p) => p.id === d.id).map((p) => searcherLine(x, p)))];
  return lines.map((l) => `<p>${l}</p>`).join("");
}
// The texts change with the clock ("cercherà", "sta cercando", "ha cercato"): written again every second.
setInterval(() => document.querySelectorAll("[data-radio]").forEach((e) => {
  const d = dev(e.dataset.radio), text = d ? (e.dataset.notice != null ? (d.search ? searchLines(d).join("<br>") : "") : searchPanel(d)) : "";
  if (text && text !== e.written) e.innerHTML = e.written = text;
}), 1000);

// ---------- screens ----------

function alertText(a) {
  if (a.kind === "network")
    return `Nessun sensore risponde da ${ago(a.since, state.now).replace(" fa", "")}. Quando tacciono tutti insieme il problema non sono i sensori: controlla che il router sia acceso e che internet funzioni.`;
  const d = dev(a.device);
  const n = `<strong>${esc(d.name)}</strong> <span class="muted">(${esc(where(d))})</span>`;
  if (a.kind === "relay")
    return `${n} non arriva al Wi-Fi da dove si trova: le sue misure passano da <strong>${esc(dev(a.via)?.name ?? "un altro sensore")}</strong>. Funziona, ma consuma più batteria a tutti e due. Se puoi, avvicinalo al router.`;
  if (a.kind === "search") return `<span data-radio="${d.id}" data-notice>${searchLines(d).join("<br>")}</span>`;
  if (a.kind === "offline" && d.last_seen && a.why !== "unknown") {
    const since = `${n} non risponde da ${ago(d.last_seen, state.now).replace(" fa", "")}.`;
    return since + " " + {
      battery: `L'ultima volta la batteria era al ${a.battery ?? "–"}%: quasi certamente è scarico. Va ricaricato con il cavo USB-C.`,
      dead: `Nemmeno gli altri sensori lo sentono più, mentre prima da lì lo sentivano bene: è spento o guasto, oppure è stato spostato lontano senza aggiornare la mappa. Prova a ricaricarlo.`,
      range: `Prima di sparire aveva il Wi-Fi debole${a.signal != null ? ` (${a.signal} dBm)` : ""} o era appena stato spostato: probabilmente è troppo lontano dal router. Avvicinalo.`,
      silent: `Gli altri sensori hanno provato ad ascoltarlo e non lo sentono. Può essere scarico o troppo lontano da tutto: ricaricalo e avvicinalo.`,
    }[a.why];
  }
  if (a.kind === "offline")
    return d.last_seen ? `${n} non risponde da ${ago(d.last_seen, state.now).replace(" fa", "")}. Controlla che sia carico e vicino al Wi-Fi.`
                       : `${n} non ha ancora inviato dati.`;
  if (a.kind === "cold") return `<strong>${esc(roomName(a.room))}</strong> è a ${fmt(a.temp)} °C, sotto la soglia di ${fmt(a.limit)} °C.`;
  if (a.kind === "battery") return `${n} ha la batteria al ${a.battery}%. Va ricaricato con il cavo USB-C.`;
  if (a.kind === "charging") return `<strong>${esc(d.name)}</strong> è in carica. ${d.room ? `Intanto le sue misure finiscono in <strong>${esc(roomName(d.room))}</strong>.` : "Le sue misure non contano per nessuna stanza."}`;
  if (a.kind === "full") return `<strong>${esc(d.name)}</strong> è carico al 100%. ${state.charge.after === "return" ? "Stacca il cavo, riportalo al suo posto e premi il pulsante: sulla mappa torna nella stanza di prima." : "Stacca il cavo e premi il pulsante, poi trascinalo sulla mappa nella stanza dove lo metti."}`;
  if (a.kind === "calibrate") return `<strong>${esc(d.name)}</strong> segna in media ${fmt(a.temp)} °C, mentre gli altri ${a.count} sensori in ${esc(roomName(a.room))} segnano ${fmt(a.others)} °C. Puoi impostare la sua correzione a <strong>${signed(a.offset)} °C</strong>.`;
  if (a.kind === "odd") return `${n} ha misurato ${fmt(a.temp)} °C, una temperatura anomala: la misura è stata scartata. ${a.temp > 0 ? "Controlla che non sia vicino a una fonte di calore e allontanalo: il troppo caldo rovina la batteria." : "Se è in un posto normale, la sonda potrebbe avere un problema."}`;
  if (a.kind === "probe") return `${n} risponde ma non riesce a leggere la temperatura: la sonda è rotta o scollegata.`;
  if (a.kind === "blink") return `${n} ${a.on ? "sta lampeggiando" : "lampeggerà dal prossimo invio"} e consuma molta batteria. Quando l'hai trovato, fermalo dalla sua pagina; altrimenti smette da solo entro le ${clock(a.until)}.`;
  if (a.kind === "idle") return `<strong>${esc(d.name)}</strong> ha finito la carica ${d.room ? `ed è ancora in ${esc(roomName(d.room))}` : "e non è in nessuna stanza"}. Trascinalo sulla mappa dove lo hai messo.`;
  return "";
}
const signed = (v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${fmt(Math.abs(v))}`;
// Notices by weight: errors (red) are things that do not work, the warning (yellow) works but is
// worth knowing, a cold room (blue) is about the house, and the rest (green) is ordinary upkeep.
const NOTICE_LEVEL = { offline: "fault", network: "fault", battery: "fault", probe: "fault", odd: "fault", relay: "warning", search: "cold", cold: "cold", blink: "cold", charging: "care", full: "care", idle: "care", calibrate: "care" };
const LEVEL_ORDER = ["fault", "warning", "cold", "care"];
const allNotices = () => [...state.alerts]
  .map((a, i) => ({ ...a, level: NOTICE_LEVEL[a.kind] ?? "fault", i }))
  .sort((a, b) => LEVEL_ORDER.indexOf(a.level) - LEVEL_ORDER.indexOf(b.level) || a.i - b.i);
// A full battery reads the same with and without the cable: only the person who pulls it out knows.
const unpluggedButton = (id) => `<button type="button" class="btn" data-unplugged="${id}">L'ho staccato</button>`;
document.addEventListener("click", async (ev) => {
  const button = ev.target.closest("[data-unplugged]");
  if (!button) return;
  button.disabled = true;
  try { await api(`/api/devices/${button.dataset.unplugged}/unplugged`, { method: "POST", body: {} }); await refresh(); }
  catch (e) { button.disabled = false; button.textContent = "Riprova"; }
});
const alertLink = (a) => (a.kind === "network" ? `<a class="btn" href="#/sensori">Apri i sensori</a>` : a.kind === "cold" ? `<a class="btn" href="#/stanza/${a.room}">Apri la stanza</a>` : a.kind === "full" ? unpluggedButton(a.device) : a.kind === "idle" ? `<a class="btn" href="#/">Apri la mappa</a>` : `<a class="btn" href="#/sensore/${a.device}">Apri il sensore</a>`);
// One line per notice on the main page; the full explanation is on the Avvisi page.
function shortNotice(a) {
  if (a.kind === "network") return `<a class="notice network fault" href="#/avvisi"><i></i><span><strong>Nessun sensore raggiungibile</strong>: controlla router e internet</span></a>`;
  const name = `<strong>${esc(a.kind === "cold" ? roomName(a.room) : dev(a.device).name)}</strong>`;
  const text = {
    offline: `${name} non risponde${{ battery: ": scarico", dead: ": spento, guasto o spostato", range: ": troppo lontano dal Wi-Fi" }[a.why] ?? ""}`,
    relay: `${name} senza Wi-Fi, arriva tramite ${esc(dev(a.via)?.name ?? "un altro sensore")}`,
    search: `${name} cercato via radio`,
    cold: `${name} a ${fmt(a.temp)} °C, sotto la soglia`,
    battery: `${name} batteria al ${a.battery}%, da ricaricare`,
    charging: `${name} in carica`,
    blink: `${name} ${a.on ? "sta lampeggiando" : "lampeggerà dal prossimo invio"}`,
    full: `${name} è carico`,
    idle: `${name} da rimettere in una stanza`,
    probe: `${name} non legge la temperatura`,
    odd: `${name} a ${fmt(a.temp)} °C: temperatura anomala`,
    calibrate: `${name} taratura suggerita`,
  }[a.kind];
  if (a.kind === "full") return `<div class="notice full care"><i></i><span>${text}</span>${unpluggedButton(a.device)}</div>`;
  const href = a.kind === "cold" ? `#/stanza/${a.room}` : ["calibrate", "relay", "search", "offline", "network"].includes(a.kind) ? "#/avvisi" : `#/sensore/${a.device}`;
  return `<a class="notice ${a.kind} ${a.level ?? NOTICE_LEVEL[a.kind]}" href="${href}"><i></i><span>${text}</span></a>`;
}
const ALL_GOOD = `<p class="muted" style="margin:0">Tutto a posto: tutti i sensori rispondono e nessuna stanza è fredda.</p>`;

function heatingPanel() {
  const h = heatingNow();
  if (!h) return `<a class="panel heat" href="#/impostazioni"><b>Riscaldamento</b><span class="muted">Indica la stanza del termostato nelle impostazioni per vedere quando è acceso.</span></a>`;
  if (!h.known) return `<a class="panel heat" href="#/impostazioni"><b>Riscaldamento</b><span class="muted">${h.soon ? `Non si sa ancora: il sensore è appena arrivato in ${esc(roomName(h.room))}.` : `Non si sa: nessun sensore in ${esc(roomName(h.room))}, la stanza del termostato.`}</span></a>`;
  return `<a class="panel heat ${h.on ? "on" : ""}" href="#/stanza/${h.room}"><b><i></i>Riscaldamento ${h.on ? "acceso" : "spento"}</b>
    <span class="muted">Stima: termostato in ${esc(roomName(h.room))}, soglia adesso ${fmt(h.threshold)} °C.${h.old ? ` Il sensore non risponde: ultima misura alle ${clock(h.old)}.` : ""}</span></a>`;
}

function renderHome() {
  const { devices, alerts } = state;
  const from = state.now - 86400;
  // One cell per room that has a sensor now: two sensors in one room share a cell.
  const cells = ROOMS.filter((r) => devices.some((d) => d.room === r.id)).map((r) => {
    const n = roomNow(r.id);
    return `
    <a class="cell" href="#/stanza/${r.id}">
      <span class="who"><b>${esc(r.label)}</b>${n.here.map((d) => esc(d.name)).join(", ")}</span>
      <span class="temp num ${band(n.temp).replace("t-", "c-")}">${fmt(n.temp)}<small>°</small>${spark(n.points, from, state.now)}</span>
      <span class="meta">${[n.live.length ? n.trend : n.here.some((d) => d.offline) ? `<span class="low">non risponde</span>` : "in attesa della misura", `batteria ${n.here.map(battery).join(" e ")}`].filter(Boolean).join(", ")}</span>
    </a>`;
  }).join("");

  view.innerHTML = `
    <div class="top">
      ${outsideCell(from)}
      <div class="band">${cells || `<div class="cell muted">Nessun sensore è in una stanza. Trascinane uno sulla mappa.</div>`}</div>
    </div>
    <div class="home">
      <section class="map" id="map"></section>
      <section class="home-side">
        <div class="panel notices">
          <h2>Avvisi</h2>
          ${allNotices().length ? allNotices().map(shortNotice).join("") : ALL_GOOD}
        </div>
        ${heatingPanel()}
        <div class="legend">
          <span><i class="t-cold"></i>freddo, sotto 16°</span>
          <span><i class="t-cool"></i>fresco, 16–18,5°</span>
          <span><i class="t-ok"></i>confortevole, 18,5–22,5°</span>
          <span><i class="t-warm"></i>caldo, sopra 22,5°</span>
          <span><i class="t-past"></i>in grigio: ultima misura, senza sensore adesso</span>
        </div>
        <p class="hint" id="map-hint">${MAP_HINT[mapView]}</p>
      </section>
    </div>`;
  const map = document.getElementById("map");
  map.append(buildMap(devices));
}

const RANGES = [[6, "6 ore"], [24, "24 ore"], [168, "7 giorni"], [720, "1 mese"]];
// Seasons by the calendar of the weather: three whole months each, from this first month.
const SEASONS = [["primavera", "Primavera", 2], ["estate", "Estate", 5], ["autunno", "Autunno", 8], ["inverno", "Inverno", 11]];
let range = 24;         // hours back from now, or the name of a season
let hideOutside = false;   // leave the outside line out, so that the rooms fill the chart
let lastYear = false;   // also draw the same period of a year earlier
const YEAR = 365 * 86400;
// A season is its latest one that has begun: the one going on now, or the last that ended.
function seasonSpan(name) {
  const month = SEASONS.find((q) => q[0] === name)[2], today = new Date(state?.now ? state.now * 1000 : Date.now());
  let year = today.getFullYear();
  if (new Date(year, month, 1) > today) year--;
  return [new Date(year, month, 1).getTime() / 1000, new Date(year, month + 3, 1).getTime() / 1000];
}
const rangeQuery = () => (typeof range === "number" ? `hours=${range}` : `from=${seasonSpan(range)[0]}&to=${seasonSpan(range)[1]}`);
const rangeButtons = () => `<div class="ranges">${RANGES.map(([h, t]) => `<button data-h="${h}" class="${h === range ? "on" : ""}">${t}</button>`).join("")}
  <span class="gap"></span>${SEASONS.map(([id, t]) => `<button data-h="${id}" class="season ${id} ${id === range ? "on" : ""}"><i></i>${t}</button>`).join("")}
  <span class="gap"></span><button data-h="8760" class="${range === 8760 ? "on" : ""}">1 anno</button>
  <button data-year class="year ${lastYear ? "on" : ""}" aria-pressed="${lastYear}">Con l'anno scorso</button></div>`;
const onRange = (again) => view.querySelectorAll(".ranges button").forEach((b) => b.addEventListener("click", () => {
  if ("year" in b.dataset) lastYear = !lastYear; else range = Number(b.dataset.h) || b.dataset.h;
  again();
}));
// The same period of a year earlier, moved forward a year so that it lies under this year's lines.
async function yearBefore(roomId) {
  if (!lastYear) return null;
  const h = await api(`/api/history?${roomId ? `room=${roomId}&` : ""}${rangeQuery()}&back_days=365`).catch(() => null);
  if (!h) return null;
  return Object.fromEntries(Object.entries(h.rooms).map(([id, pts]) => [id, pts.map(([t, v]) => [t + YEAR, v])]));
}
// The box under a chart that takes the outside line away.
const outsideBox = () => `<label class="check"><input type="checkbox" id="no-outside" ${hideOutside ? "checked" : ""}>Nascondi temperatura esterna</label>`;
const onOutsideBox = (again) => document.getElementById("no-outside").addEventListener("change", (ev) => { hideOutside = ev.target.checked; again(); });
const faded = (color) => `color-mix(in srgb, ${color} 38%, transparent)`;
const YEAR_NOTE = { some: `<span><i style="border-color:${faded("var(--ink)")}"></i>Linee chiare: lo stesso periodo un anno fa</span>`, none: `<span class="muted">Un anno fa non c'erano ancora misure per questo periodo.</span>` };

function outsideSeries(bucket) {
  if (hideOutside || !outside?.points?.length) return null;
  let out = outside.points;
  // Over long ranges the outside line is averaged like the rooms', so it stays readable.
  if (bucket > 3600) {
    const sums = new Map();
    for (const [t, v] of out) {
      const k = Math.floor(t / bucket) * bucket;
      const e = sums.get(k) || [0, 0];
      sums.set(k, [e[0] + v, e[1] + 1]);
    }
    out = [...sums].map(([t, [sum, n]]) => [t, sum / n]);
  }
  return { label: "Esterno", color: "var(--muted)", points: out, dashed: true };
}

async function renderRoom(id) {
  const room = roomById(id);
  if (!room) return (view.innerHTML = `<p>Stanza sconosciuta.</p>`);
  const n = roomNow(id);
  const info = state.rooms[id];
  view.innerHTML = `
    <div class="room-head">
      <div><a class="back" href="#/">← Mappa</a><h1>${esc(room.label)}</h1></div>
      ${n.temp != null ? `<div class="big num ${band(n.temp).replace("t-", "c-")}">${fmt(n.temp)}<small>°</small></div>
        <div class="side-note">${n.trend}${n.live.length > 1 ? `, media di ${n.live.length} sensori` : ""}<br>
          ${n.lo != null ? `Nelle ultime 24 ore tra ${fmt(n.lo)}° e ${fmt(n.hi)}°.` : ""}</div>`
        : `<div class="side-note">${info?.last_temp != null ? `${n.here.length ? "In attesa della prossima misura del sensore." : "Nessun sensore adesso."} Ultima misura: <strong>${fmt(info.last_temp)} °C</strong> il ${dateOf(info.last_temp_ts)}.` : "Questa stanza non è mai stata misurata."}</div>`}
    </div>
    ${roomTabs(id)}
    <div class="room-grid ${room.balcony && !n.here.length ? "alone" : ""}">
      <section class="panel chart-panel">
        ${rangeButtons()}
        <div class="chart" id="chart"></div>
        <div class="chart-key" id="key"></div>
      </section>
      <section class="side-col">
        ${n.here.map((d) => `
          <a class="panel mini" href="#/sensore/${d.id}">
            <img src="/img/sensor-closed.webp" alt="">
            <span><b>${esc(d.name)}</b><span class="muted">qui dal ${dateOf(d.placed_since)}</span>
              <span class="muted">${d.offline ? `<span class="low">non risponde</span>` : `${fmt(d.temp)} °C`}, batteria ${battery(d)}</span></span>
          </a>`).join("")}
        ${room.balcony ? "" : `<div class="panel">
          <h2>Avviso freddo della stanza</h2>
          <form id="limit" class="limit">
            <label for="min">Avvisa quando ${esc(room.label)} scende sotto</label>
            <span class="row"><input id="min" name="min" type="number" min="0" max="30" step="0.1" value="${minTemp(id)}"> °C
              <button type="submit">Salva</button> <span id="limit-msg"></span></span>
          </form>
          <p class="hint">La soglia è della stanza: vale per qualunque sensore ci sia dentro.</p>
        </div>`}
      </section>
    </div>`;
  onRange(() => renderRoom(id));
  document.getElementById("limit")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const msg = document.getElementById("limit-msg");
    try {
      await api(`/api/rooms/${id}`, { method: "PUT", body: { min_temp_c: Number(ev.target.min.value) } });
      await refresh();
    } catch (e) { msg.className = "error"; msg.textContent = e.message; }
  });

  const host = document.getElementById("chart");
  try {
    const h = await api(`/api/history?room=${id}&${rangeQuery()}`);
    if (!host.isConnected) return;
    const points = h.rooms[id] || [];
    // A long silence breaks the line: that is a period with no sensor in the room.
    const series = [{ label: room.label, color: "var(--ink)", points, smooth: h.bucket <= 1800, maxGap: Math.max(h.bucket * 3, 3 * 3600) }];
    const key = [`<span><i style="border-color:var(--ink)"></i>${esc(room.label)}</span>`];
    const before = await yearBefore(id);
    if (before) {
      if (before[id]?.length) series.unshift({ label: `${room.label}, un anno fa`, color: faded("var(--ink)"), points: before[id], smooth: h.bucket <= 1800, maxGap: Math.max(h.bucket * 3, 3 * 3600) });
      key.push(before[id]?.length ? YEAR_NOTE.some : YEAR_NOTE.none);
    }
    const out = outsideSeries(h.bucket);
    if (out) { series.push(out); key.push(`<span><i class="dash" style="border-color:var(--muted)"></i>Esterno</span>`); }
    const bands = heatingBands(h.heat);
    if (state.heating.room === id && h.bucket <= 3600) { series.push(thresholdSeries(h.from, h.to)); key.push(`<span><i class="dash" style="border-color:var(--warm)"></i>Soglia del termostato</span>`); }
    if (bands.length) key.push(`<span><i class="heat-key"></i>Riscaldamento acceso (stima)</span>`);
    if (!host.isConnected) return;
    drawChart(host, series, { from: h.from, to: h.to, bands, limit: room.balcony ? null : { value: minTemp(id), label: "avviso freddo" }, empty: !points.length });
    document.getElementById("key").innerHTML = key.join("") + outsideBox();
    onOutsideBox(() => renderRoom(id));
  } catch (e) {
    host.innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
}

// Distinct line colours for the comparison of rooms.
const ROOM_COLORS = ["#22201a", "#2f6fc4", "#c4741f", "#2a8a5c", "#a23b72", "#6b5fc7", "#8a7a18", "#1f8a99", "#b3321f", "#6d675a", "#3f7d20", "#93531e", "#4a5a9a"];
const hidden = new Set();

// One button per room that has been measured, on the page of all rooms and on each room's own.
function roomTabs(now) {
  const rooms = ROOMS.filter((r) => state.rooms[r.id]?.last_temp_ts != null || r.id === now || state.devices.some((d) => d.room === r.id));
  const tab = (href, text, on) => `<a href="#/${href}" class="${on ? "on" : ""}" ${on ? 'aria-current="page"' : ""}>${esc(text)}</a>`;
  return `<nav class="room-tabs" aria-label="Grafici per stanza">${tab("grafici", "Tutte le stanze", !now)}${rooms.map((r) => tab(`stanza/${r.id}`, r.label, r.id === now)).join("")}</nav>`;
}

async function renderCompare() {
  view.innerHTML = `
    <div class="room-head"><div><h1>Grafici delle stanze</h1>
      <div class="muted">Ogni linea è una stanza, con le misure prese da qualunque sensore ci sia stato dentro.</div></div></div>
    ${roomTabs(null)}
    <section class="panel chart-panel fill">
      ${rangeButtons()}
      <div class="chart" id="chart"></div>
      <div class="chart-key" id="key"></div>
    </section>`;
  onRange(renderCompare);
  const host = document.getElementById("chart");
  try {
    const h = await api(`/api/history?${rangeQuery()}`);
    if (!host.isConnected) return;
    const rooms = ROOMS.filter((r) => h.rooms[r.id]?.length);
    const color = (r) => ROOM_COLORS[ROOMS.indexOf(r) % ROOM_COLORS.length];
    const series = rooms.filter((r) => !hidden.has(r.id)).map((r) => ({ label: r.label, color: color(r), points: h.rooms[r.id], smooth: h.bucket <= 1800, maxGap: Math.max(h.bucket * 3, 3 * 3600) }));
    const before = await yearBefore(null);
    const old = before ? rooms.filter((r) => !hidden.has(r.id) && before[r.id]?.length) : [];
    series.unshift(...old.map((r) => ({ label: `${r.label}, un anno fa`, color: faded(color(r)), points: before[r.id], smooth: h.bucket <= 1800, maxGap: Math.max(h.bucket * 3, 3 * 3600) })));
    const out = outsideSeries(h.bucket);
    if (out) series.push(out);
    if (!series.some((s) => !s.dashed)) series.unshift({ label: "", color: "transparent", points: [] });
    const bands = heatingBands(h.heat);
    drawChart(host, series, { from: h.from, to: h.to, bands, empty: !rooms.length });
    const key = rooms.map((r) => `<button class="key ${hidden.has(r.id) ? "off" : ""}" data-id="${r.id}"><i style="border-color:${color(r)}"></i>${esc(r.label)}</button>`);
    if (out) key.push(`<span><i class="dash" style="border-color:var(--muted)"></i>Esterno</span>`);
    const keyHost = document.getElementById("key");
    if (bands.length) key.push(`<span><i class="heat-key"></i>Riscaldamento acceso (stima)</span>`);
    if (before) key.push(Object.values(before).some((p) => p.length) ? YEAR_NOTE.some : YEAR_NOTE.none);
    keyHost.innerHTML = key.join("") + `<span class="muted">Clicca una stanza per nascondere o mostrare la sua linea.</span>` + outsideBox();
    onOutsideBox(renderCompare);
    keyHost.querySelectorAll("button.key").forEach((b) => b.addEventListener("click", () => {
      hidden.has(b.dataset.id) ? hidden.delete(b.dataset.id) : hidden.add(b.dataset.id);
      renderCompare();
    }));
  } catch (e) {
    host.innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
}

// Sensors: the four boxes in a column on the left. Clicking one keeps the column in place and
// narrows it; the clicked row grows and its own picture comes apart, while that sensor's
// details come in from the right of the same page.
function sensorInfo(d) {
  const now = d.offline ? `<span class="wait low">non risponde</span>`
    : d.temp == null ? `<span class="wait muted">in attesa della misura</span>`
    : `<span class="temp num ${band(d.temp).replace("t-", "c-")}">${fmt(d.temp)}<small>°</small></span>`;
  return `
      <span class="name"><b>${esc(d.name)}</b><span class="muted">${d.charging ? chargeState(d) : esc(where(d))}</span></span>
      ${now}
      <span class="power">${batteryBar(d, "span")}
        <span class="muted">batteria ${battery(d)}, sentito ${ago(d.last_seen, state.now)}</span></span>`;
}

// The case drawn in layers from the CAD model: each part really moves, so the opening is smooth.
const CASE = `
  <span class="pic"><i class="led"></i><span class="case" aria-hidden="true">
    <img class="layer" src="/img/case-bottom.webp" alt="">
    <span class="clip ins-l"><img class="layer ins" src="/img/case-inserts.webp" alt=""></span>
    <span class="clip ins-r"><img class="layer ins" src="/img/case-inserts.webp" alt=""></span>
    <img class="layer lid" src="/img/case-lid.webp" alt="">
    <span class="clip scr-l"><img class="layer scr" src="/img/case-screws.webp" alt=""></span>
    <span class="clip scr-r"><img class="layer scr" src="/img/case-screws.webp" alt=""></span>
  </span></span>`;

const EASE = "cubic-bezier(.3, .1, .2, 1)";

function renderSensors(id) {
  const d = id ? dev(id) : null;
  let layout = view.querySelector(".sensors-layout");
  const first = !layout;
  if (first) {
    view.innerHTML = `
      <div class="room-head"><div><h1>Sensori</h1></div></div>
      <div class="sensors-layout still"><div class="sensor-list"></div><div class="sensor-detail"></div></div>`;
    layout = view.querySelector(".sensors-layout");
  }
  const list = layout.querySelector(".sensor-list");
  // The rows stay the same elements from one refresh to the next, so nothing restarts or jumps.
  const ids = state.devices.map((x) => x.id).join();
  if (list.dataset.ids !== ids) {
    list.dataset.ids = ids;
    list.innerHTML = state.devices.map((x) => `<a class="tile sensor" href="#/sensore/${x.id}" data-id="${x.id}">${CASE}<span class="info"></span></a>`).join("")
      || `<div class="panel muted">Nessun sensore ha ancora inviato dati.</div>`;
  }
  const tiles = [...list.querySelectorAll(".tile.sensor")];
  const changes = layout.classList.contains("has-detail") !== !!d || tiles.some((t) => t.classList.contains("on") !== (t.dataset.id === id));
  const move = !first && changes && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  const before = move && tiles.map((t) => t.querySelector(".pic").getBoundingClientRect());

  layout.classList.toggle("has-detail", !!d);
  for (const t of tiles) {
    const on = t.dataset.id === id;
    t.classList.toggle("on", on);
    // The blue light of the box, drawn on its picture: lit while waiting to start, flashing while it blinks.
    const dv = dev(t.dataset.id);
    t.classList.toggle("blink-wait", dv.blink && !dv.blinking);
    t.classList.toggle("blinking", dv.blinking);
    t.querySelector(".led").title = dv.blinking ? "Sta lampeggiando" : dv.blink ? "Lampeggia dal prossimo invio" : "";
    on ? t.setAttribute("aria-current", "true") : t.removeAttribute("aria-current");
    t.querySelector(".case").classList.toggle("open", on);
    t.querySelector(".info").innerHTML = sensorInfo(dev(t.dataset.id));
  }
  // A row that changes shape rearranges at once: its picture glides from where it was,
  // and the text comes back once it has arrived.
  if (before) tiles.forEach((t, i) => {
    const pic = t.querySelector(".pic"), a = before[i], b = pic.getBoundingClientRect();
    if (!b.width || Math.abs(a.left - b.left) + Math.abs(a.top - b.top) + Math.abs(a.width - b.width) < 2) return;
    pic.animate([{ transformOrigin: "0 0", transform: `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width})` },
      { transformOrigin: "0 0", transform: "none" }], { duration: 500, easing: EASE });
    t.querySelector(".info").animate([{ opacity: 0 }, { opacity: 0, offset: 0.45 }, { opacity: 1 }], { duration: 500 });
  });
  if (first) requestAnimationFrame(() => requestAnimationFrame(() => layout.classList.remove("still")));

  const detail = layout.querySelector(".sensor-detail");
  if (!d) { detail.innerHTML = ""; openedSensor = null; return; }
  const play = openedSensor !== id && !first;
  openedSensor = id;
  renderSensorDetail(detail, d, play);
}

const duration = (min) => (min === 1 ? "1 minuto" : min < 60 ? `${min} minuti` : min === 60 ? "1 ora" : min % 60 ? `${fmt(min / 60)} ore` : `${min / 60} ore`);

// How long a full charge lasts, roughly. From the first 18 hours of diagnostics of three sensors (24/12):
// a sending keeps the board awake about 7.2 s, a measure half a second. Set against the fall of the battery
// voltage, a second with the radio on costs about 0.025 mAh (between 0.021 and 0.029).
// Assumed, not measured: 200 mAh usable out of 250, 1.3 mAh a day asleep, 0.005 mAh for a measure.
function chargeLife(everyMin, sendMin) {
  const measures = 1440 / everyMin, sends = 1440 / sendMin;
  const days = 200 / (1.3 + sends * 0.18 + measures * 0.005);
  if (days < 1.5) return "1 giorno";
  if (days < 14) return `${Math.round(days)} giorni`;
  if (days < 63) return `${Math.round(days / 7)} settimane`;
  return `${Math.round(days / 30)} mesi`;
}

// What the sensor is really doing now, next to what has been asked of it: it only hears
// about new settings when it sends.
function inUse(d) {
  const p = d.in_use, want = d.want;
  if (!p) return "Quando cambi le impostazioni, il sensore le riceve al suo prossimo invio.";
  const now = `misura ogni ${seconds(p.interval)} e invia ogni ${seconds(p.send_every)}`;
  if (!d.pending && d.charging && !d.full) return `Adesso il sensore è in carica e invia ogni ${seconds(p.send_every)}. Finita la carica torna da solo agli intervalli scelti qui sopra.`;
  if (!d.pending) return `Adesso il sensore ${now}. Quando cambi le impostazioni, le riceve al suo prossimo invio.`;
  return `Adesso il sensore ${now}. <span class="low">Richiesti: misura ogni ${seconds(want.interval)}, invia ogni ${seconds(want.send_every)}.</span> Li riceve al prossimo invio${nextContact(d) ? `, ${nextContact(d)}` : ""}.`;
}

let openedSensor = null; // the details slide in once per sensor opened, not at every refresh
async function renderSensorDetail(host, d, play) {
  host.innerHTML = `
    <div class="detail-head ${play ? "enter" : ""}">
      <h2>${esc(d.name)}</h2>
      <span class="muted">${d.room ? `<a href="#/stanza/${d.room}">${esc(where(d))}</a> dal ${dateOf(d.placed_since)}` : d.charging ? chargeState(d) : "non in uso"}</span>
      <a class="close" href="#/sensori">Chiudi</a>
    </div>
    <div class="sensor-page ${play ? "enter" : ""}">
      <section class="panel">
        <h2>Stato</h2>
        <dl class="facts">
          <dt>Batteria</dt><dd>${battery(d)} <span class="muted">(${fmt(d.battery_v, 2)} V)</span>
            ${batteryBar(d, "div")}</dd>
          <dt>Ultimo contatto</dt><dd>${d.offline ? `<span class="low">${ago(d.last_seen, state.now)}</span>` : ago(d.last_seen, state.now)}</dd>
          ${contactRows(d)}
          <dt>Segnale Wi-Fi</dt><dd>${signal(d.rssi)}${d.rssi != null ? ` <span class="muted">(${d.rssi} dBm)</span>` : ""}</dd>
          <dt>Versione</dt><dd>${esc(d.fw_version ?? "–")}</dd>
          <dt>Indirizzo MAC (ID)</dt><dd class="code num">${d.id}</dd>
        </dl>
      </section>
      <section class="panel places-panel">
        <h2>Dove è stato</h2>
        <div id="places" class="muted">Carico…</div>
      </section>
      <div class="col">
      ${searchPanel(d) ? `<section class="panel radio-search"><h2>Ricerca via radio</h2><div data-radio="${d.id}">${searchPanel(d)}</div></section>` : ""}
      <section class="panel">
        <h2>Impostazioni</h2>
        <form class="fields" id="form">
          <div class="pair">
            <label class="field">Nome<input name="name" maxlength="40" required value="${esc(d.name)}"></label>
            <label class="field">Correzione (°C)<input name="offset_c" type="number" min="-5" max="5" step="0.1" value="${d.offset_c}"></label>
            <details class="how" ${howOpen ? "open" : ""}><summary>Come calibrarlo?</summary>
              <div><p><b>Con un termometro.</b> Metti il sensore accanto a un termometro affidabile, lontano da sole e termosifoni, e confrontali dopo 4 ore. Se il sensore segna 0,6 °C in più, abbassa la correzione di 0,6; se segna di meno, alzala.</p>
              <p><b>Con altri sensori.</b> Mettilo nella stessa stanza con almeno altri 2 sensori già calibrati, non sul balcone, e spostali tutti in quella stanza anche sulla mappa. Dopo circa 4 ore, se si scosta di almeno 0,3 °C, negli Avvisi compare da sola la correzione giusta.</p></div></details>
          </div>
          <div class="pair">
            <label class="field">Misura ogni<select name="interval_min">${[...new Set([1, 5, 10, 15, 30, d.interval_min])].sort((a, b) => a - b).map((m) => `<option value="${m}" ${m === d.interval_min ? "selected" : ""}>${duration(m)}</option>`).join("")}</select></label>
            <label class="field">Invia ogni<select name="send_min"></select></label>
          </div>
          <p class="hint" id="life"></p>
          <label class="check"><input name="led_quiet" type="checkbox" ${d.led_quiet ? "checked" : ""}><span><b>Risparmio energetico</b>
            <small>Attivo: la luce blu resta spenta, si accende solo con "Fai lampeggiare". Disattivato: la luce fa un lampo a ogni invio riuscito e quattro lampi rapidi quando l'invio fallisce, e consuma un po' di batteria.${d.led_quiet_in_use != null && d.led_quiet_in_use !== d.led_quiet ? ` <span class="low">Il sensore lo riceve al prossimo invio.</span>` : ""}</small></span></label>
          <label class="check"><input name="diag" type="checkbox" ${d.diag ? "checked" : ""}><span><b>Invia diagnostica</b>
            <small>A ogni invio il sensore aggiunge i dati su batteria, consumi, Wi-Fi e riavvii. Servono a stimare meglio quanto dura una carica.</small></span></label>
          <p class="hint">${inUse(d)}</p>
          <div class="form-actions"><button class="primary" type="submit">Salva</button><span id="msg"></span></div>
        </form>
      </section>
      <section class="panel find">
        <div class="find-row">
          <button type="button" id="blink" class="${d.blink ? "on" : ""}">${d.blink ? "Ferma il lampeggio" : "Fai lampeggiare"}</button>
          <p class="hint">${d.blinking ? `Sta lampeggiando con la luce blu. Si ferma da solo alle ${clock(d.blink_until)}.`
            : d.blink ? `Comincia a lampeggiare al prossimo invio${nextContact(d) ? `, ${nextContact(d)}` : ""}.`
            : "Per trovarlo: la luce blu lampeggia dal prossimo invio finché non la fermi, al massimo 15 minuti (consuma molta batteria)."}</p>
        </div>
      </section>
      </div>
    </div>`;

  const form = host.querySelector("#form");
  const how = form.querySelector(".how");
  how.addEventListener("toggle", () => { howOpen = how.open; });
  // The sensor sends after a whole number of measures, so the choices follow the measuring interval.
  const sendChoices = (keep) => {
    // Never more often than it measures, and only after a whole number of measures.
    const every = Number(form.interval_min.value) || 30;
    const choices = [...new Set([every, 1, 5, 10, 15, 30, 60, 120])].filter((m) => m >= every && m % every === 0).sort((a, b) => a - b);
    const chosen = choices.reduce((best, m) => (Math.abs(m - keep) < Math.abs(best - keep) ? m : best), choices[0]);
    form.send_min.innerHTML = choices.map((m, i) => `<option value="${m}" ${m === chosen ? "selected" : ""}>${duration(m)}${i ? "" : " (a ogni misura)"}</option>`).join("");
  };
  const showLife = () => {
    const every = Number(form.interval_min.value), send = Number(form.send_min.value);
    document.getElementById("life").innerHTML = every >= 1 && send >= every
      ? `Con queste impostazioni una carica completa dura <strong>circa ${chargeLife(every, send)}</strong>. È una stima: dove il Wi-Fi è debole può durare la metà.${send > every ? ` Il sito riceve le misure ogni ${duration(send)}.` : ""}`
      : "";
  };
  host.querySelector("#blink").addEventListener("click", async () => {
    try { await api(`/api/devices/${d.id}/blink`, { method: "POST", body: { on: !d.blink } }); await refresh(); }
    catch (e) { toast(`<span class="error">${esc(e.message)}</span>`); }
  });
  sendChoices(d.send_min);
  showLife();
  form.interval_min.addEventListener("change", () => { sendChoices(Number(form.send_min.value)); showLife(); });
  form.send_min.addEventListener("change", showLife);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const msg = document.getElementById("msg");
    msg.className = ""; msg.textContent = "Salvataggio…";
    try {
      await api(`/api/devices/${d.id}`, { method: "PUT", body: {
        name: form.name.value, interval_min: Number(form.interval_min.value), send_min: Number(form.send_min.value), offset_c: Number(form.offset_c.value), led_quiet: form.led_quiet.checked, diag: form.diag.checked } });
      await refresh();
      const done = document.getElementById("msg");
      if (done) { done.className = "saved"; done.textContent = "Salvato"; }
    } catch (e) { msg.className = "error"; msg.textContent = e.message; }
  });

  try {
    const { placements } = await api(`/api/devices/${d.id}`);
    const host = document.getElementById("places");
    if (!host) return;
    host.className = "";
    const shown = placements.slice(0, 5);
    host.innerHTML = placements.length
      ? `<ul class="places">${shown.map((p) => `<li><a href="#/stanza/${p.room}">${esc(roomName(p.room))}</a>
          <span class="muted">${shortDate(p.from_ts)} – ${p.to_ts ? shortDate(p.to_ts) : "oggi"}</span></li>`).join("")}</ul>
          ${placements.length > shown.length ? `<p class="hint">e altri ${placements.length - shown.length} spostamenti prima.</p>` : ""}`
      : `<span class="muted">Non è ancora stato messo in una stanza.</span>`;
  } catch {}
}

function renderSettings() {
  const h = state.heating, c = state.charge;
  view.innerHTML = `
    <div class="room-head"><div><h1>Impostazioni</h1></div></div>
    <div class="settings-grid">
      <section class="panel">
        <h2>Riscaldamento</h2>
        <form class="fields heating" id="heating">
          <label class="field span">Stanza del termostato
            <select name="room"><option value="">Non indicata</option>
              ${ROOMS.filter((r) => !r.balcony).map((r) => `<option value="${r.id}" ${r.id === h.room ? "selected" : ""}>${esc(r.label)}</option>`).join("")}</select>
            <small>Il termostato è in questa stanza. Serve un sensore lì dentro.</small></label>
          <label class="field">Soglia di giorno (°C)<input name="day_temp" type="number" min="5" max="30" step="0.1" value="${h.day_temp}"></label>
          <label class="field">Soglia di notte (°C)<input name="night_temp" type="number" min="5" max="30" step="0.1" value="${h.night_temp}"></label>
          <label class="field">Il giorno comincia alle<input name="day_start" type="time" value="${h.day_start}"></label>
          <label class="field">La notte comincia alle<input name="night_start" type="time" value="${h.night_start}"></label>
          <label class="field span">Si accende quando scende sotto la soglia di (°C)<input name="hysteresis" type="number" min="0.1" max="3" step="0.1" value="${h.hysteresis}">
            <small>Il termostato accende a 0,3 °C sotto la soglia e spegne quando la soglia è raggiunta.</small></label>
          <div class="form-actions span"><button class="primary" type="submit">Salva</button><span id="msg"></span></div>
        </form>
        <p class="hint" style="margin-top:14px">Serve a dire nella pagina principale se il riscaldamento è acceso, e a colorare di arancione nei grafici le ore in cui lo era. È una stima dalla temperatura della stanza del termostato: nessun sensore misura la caldaia.</p>
      </section>
      <section class="panel">
        <h2>Durante la carica</h2>
        <form class="fields charge" id="charge">
          <fieldset class="span"><legend>Le misure di un sensore in carica</legend>
            <label class="check"><input type="radio" name="where" value="" ${c.room ? "" : "checked"}><span><b>Scartale</b>
              <small>Se li carichi ogni volta in un posto diverso. Sulla mappa il sensore si sposta in "Non in uso".</small></span></label>
            <label class="check"><input type="radio" name="where" value="room" ${c.room ? "checked" : ""}><span><b>Mettile in una stanza</b>
              <small>Se li carichi sempre nella stessa stanza. Anche il segnalino si sposta lì. Il caricatore scalda il sensore, che segna 1 o 2 gradi in più: evita la stanza del termostato.</small>
              <select name="room" aria-label="Stanza dove li carichi">${ROOMS.filter((r) => !r.balcony).map((r) => `<option value="${r.id}" ${r.id === (c.room ?? "studio") ? "selected" : ""}>${esc(r.label)}</option>`).join("")}</select></span></label></fieldset>
          <fieldset class="span"><legend>A fine carica</legend>
            <label class="check"><input type="radio" name="after" value="return" ${c.after === "return" ? "checked" : ""}><span><b>Rimettilo nella stanza di prima</b>
              <small>Se dopo la carica lo riporti sempre al suo posto. Quando è pieno conferma con il pulsante "L'ho staccato".</small></span></label>
            <label class="check"><input type="radio" name="after" value="ask" ${c.after === "return" ? "" : "checked"}><span><b>Scelgo io</b>
              <small id="stays"></small></span></label></fieldset>
          <div class="form-actions span"><button class="primary" type="submit">Salva</button><span class="msg"></span></div>
        </form>
      </section>
    </div>`;
  const charge = document.getElementById("charge");
  const pick = () => {
    const inRoom = charge.where.value === "room";
    charge.room.disabled = !inRoom;
    document.getElementById("stays").textContent = `Rimane in ${inRoom ? roomName(charge.room.value) : '"Non in uso"'} finché non lo sposti tu sulla mappa. Un avviso te lo ricorda.`;
  };
  charge.addEventListener("change", pick);
  pick();
  charge.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const msg = charge.querySelector(".msg"), room = charge.where.value === "room" ? charge.room.value : null;
    const [map_x, map_y] = room ? roomCenter(roomById(room)) : [null, null];
    msg.className = "msg"; msg.textContent = "Salvataggio…";
    try {
      await api("/api/settings/charging", { method: "PUT", body: { room, map_x, map_y, after: charge.after.value } });
      await refresh(false);
      msg.className = "msg saved"; msg.textContent = "Salvato";
    } catch (e) { msg.className = "msg error"; msg.textContent = e.message; }
  });
  const form = document.getElementById("heating");
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const msg = document.getElementById("msg");
    msg.className = ""; msg.textContent = "Salvataggio…";
    try {
      await api("/api/settings/heating", { method: "PUT", body: {
        room: form.room.value || null, day_temp: Number(form.day_temp.value), night_temp: Number(form.night_temp.value),
        day_start: form.day_start.value, night_start: form.night_start.value, hysteresis: Number(form.hysteresis.value) } });
      await refresh(false);
      msg.className = "saved"; msg.textContent = "Salvato";
    } catch (e) { msg.className = "error"; msg.textContent = e.message; }
  });
}

// The rules the site follows, in plain words: what the owner can see happen and wonder about.
function renderHelp() {
  const back = state.charge.after === "return";
  const card = (title, body) => `<section class="panel"><h2>${title}</h2>${body}</section>`;
  const row = (mark, text) => `<li>${mark}<span>${text}</span></li>`;
  const led = (c) => `<i class="led ${c}"></i>`;
  view.innerHTML = `
    <div class="room-head"><div><h1>Guida</h1></div></div>
    <div class="help">
     <div>
      ${card("Ricarica dei sensori", `<ul>
        ${row(led("red"), "<b>Luce rossa</b>: sta caricando.")}
        ${row(led("blue"), "<b>Luce blu</b>: è carico, puoi staccare il cavo.")}</ul>
        <p>Se lasci il cavo attaccato, ogni tanto torna rossa per qualche minuto: è normale.</p>
        <p>Al 20% di batteria compare un avviso. Collega il cavo USB-C: il sito se ne accorge alla misura successiva.</p>
        <p>${state.charge.room ? `Intanto le misure finiscono in ${esc(roomName(state.charge.room))}.` : "Intanto le sue misure non contano, perché il caricatore lo scalda."} ${back ? "Quando è carico stacca il cavo, riportalo al suo posto e premi <b>L'ho staccato</b> nell'avviso: sulla mappa torna nella stanza di prima." : "Quando è carico stacca il cavo, premi <b>L'ho staccato</b> nell'avviso e trascinalo sulla mappa nella sua stanza."}</p>`)}
      ${card("Spostare un sensore", `
        <p>Portalo dove vuoi, poi trascinalo nella stessa stanza anche sulla mappa: le misure seguono la stanza, non il sensore.</p>
        <p>Nei primi 15 minuti si adatta alla nuova temperatura: la vedi sulla mappa, ma non entra nei grafici.</p>
        <p><b>Mai sui termosifoni</b>: la plastica (PLA) si ammorbidisce già verso i 55 °C, e il caldo rovina la batteria.</p>`)}
     </div>
     <div>
      ${card("Se il sensore non riesce a connettersi al Wi-Fi", `
        <p><b>Tiene in memoria le misure.</b> Continua a misurare e le conserva per mesi, anche se si scarica o viene riavviato. Appena si ricollega le manda tutte.</p>
        <p><b>Chiede aiuto agli altri sensori.</b> Si parlano anche tra loro, via radio e senza router (si chiama ESP-NOW). Dopo due invii falliti, un altro sensore prende le sue misure e le manda al posto suo. Compare l'avviso "Lontano dal Wi-Fi": funziona, ma consuma più batteria.</p>
        <p><b>Per una stanza lontana</b>, metti un altro sensore a metà strada verso il router: farà da ponte.</p>
        <p><b>Se nemmeno così arriva niente</b>, dopo più di due invii mancati compare "Non risponde". Controlla che sia carico e avvicinalo al router.</p>
        <p><b>Nessun sensore raggiungibile</b>: tacciono tutti insieme, quindi di solito è il router o internet.</p>`)}
     </div>
     <div>
      ${card("Riscaldamento acceso o spento", `
        <p>Nessun sensore è collegato al termostato. Riusciamo però a <b>stimarlo</b> se uno dei sensori è ${state.heating.room ? `in <b>${esc(roomName(state.heating.room))}</b>, la stessa stanza del termostato` : `nella stessa stanza del termostato (da indicare nelle <a href="#/impostazioni">Impostazioni</a>)`}.</p>
        <p>Il sito confronta la sua temperatura con le soglie e gli orari scritti nelle <a href="#/impostazioni">Impostazioni</a>, che devono essere gli stessi del termostato.</p>
        <p>Acceso: da ${fmt(state.heating.hysteresis)} °C sotto la soglia finché non la raggiunge. Nei grafici fino a 7 giorni sono le <b>bande arancioni</b>.</p>
        <p>Se in quella stanza non c'è un sensore non possiamo saperlo: la pagina dice "Non si sa" e per quelle ore le bande non ci sono.</p>`)}
      ${card("Non trovo un sensore", `
        <p>Aprilo nella pagina <a href="#/sensori">Sensori</a> e premi <b>Fai lampeggiare</b>: dal prossimo invio la luce blu lampeggia, al massimo per 15 minuti. Spegni le luci nella stanza per vederla meglio.</p>`)}
      ${card("Se cambi router o password del Wi-Fi", `<p>Basta dirmelo: aggiorno il firmware da remoto.</p>`)}
     </div>
    </div>`;
}

function renderAlerts() {
  const icon = { cold: "Stanza fredda", blink: "Lampeggio", battery: "Batteria scarica", offline: "Non risponde", network: "Nessun sensore raggiungibile", relay: "Lontano dal Wi-Fi", search: "Ricerca via radio", charging: "In carica", full: "Carico", idle: "Da rimettere a posto", probe: "Sonda rotta", odd: "Temperatura anomala", calibrate: "Taratura suggerita" };
  const active = allNotices().map((a) => `
    <div class="tile alert ${a.kind} ${a.level}"><span class="tag">${icon[a.kind]}</span><p>${alertText(a)}</p>${alertLink(a)}</div>`).join("");
  const limits = ROOMS.filter((r) => !r.balcony && state.rooms[r.id]).map((r) =>
    `<a class="chip" href="#/stanza/${r.id}"><b>${esc(r.label)}</b><span>sotto ${fmt(minTemp(r.id))} °C</span></a>`).join("");
  view.innerHTML = `
    <div class="room-head"><div><h1>Avvisi</h1></div></div>
    <div class="tiles alerts">${active || `<div class="tile alert good"><span class="tag">Tutto a posto</span><p>Tutti i sensori rispondono e nessuna stanza è fredda.</p></div>`}</div>
    <section class="rules">
      <div class="fault"><b><i></i>Errori</b><p>Qualcosa non funziona: un sensore non risponde, ha la batteria al 20% o meno, non legge la temperatura o ne misura una anomala (sopra 50 °C o sotto −30 °C), oppure nessun sensore è raggiungibile.</p></div>
      <div class="warning"><b><i></i>Da fare attenzione</b><p>Un sensore lontano dal Wi-Fi manda le misure tramite un altro sensore. Funziona, ma consuma più batteria.</p></div>
      <div class="cold"><b><i></i>Indicazioni</b><p>La temperatura di una stanza è scesa sotto la sua soglia, un sensore sta lampeggiando per farsi trovare, oppure gli altri stanno cercando via radio un sensore che non risponde.</p></div>
      <div class="care"><b><i></i>Cose da fare</b><p>Un sensore in carica esce da solo dalla sua stanza e poi va rimesso sulla mappa. Con almeno tre sensori nella stessa stanza il sito può suggerire una taratura.</p></div>
    </section>
    <section class="panel">
      <h2>Soglia del freddo, stanza per stanza</h2>
      ${limits ? `<div class="chips">${limits}</div>` : `<p class="muted" style="margin:0">Nessuna stanza misurata finora.</p>`}
    </section>`;
}

// What the sensor reports in seconds, written like the settings: whole minutes as minutes,
// and seconds only for the short intervals of a test.
const seconds = (s) => (s == null ? "–" : s % 60 === 0 || s >= 600 ? duration(Math.round(s / 60)) : s === 1 ? "1 secondo" : `${s} secondi`);

// ---------- routing and refresh ----------

function render() {
  if (!state) return;
  const [, page, id] = location.hash.split("/");
  if (page !== "sensore" && page !== "sensori") openedSensor = null;
  if (page === "stanza") renderRoom(id);
  else if (page === "sensore") renderSensors(id);
  else if (page === "grafici" || page === "confronto") renderCompare();
  else if (page === "sensori") renderSensors(null);
  else if (page === "avvisi") renderAlerts();
  else if (page === "impostazioni") renderSettings();
  else if (page === "guida") renderHelp();
  else renderHome();
  header();
}

function header() {
  const d = new Date(state.now * 1000);
  document.getElementById("updated").textContent = `Aggiornato alle ${two(d.getHours())}:${two(d.getMinutes())}`;
  const page = location.hash.split("/")[1] || "";
  const items = [["", "Mappa", [""]], ["grafici", "Grafici", ["grafici", "confronto", "stanza"]], ["sensori", "Sensori", ["sensori", "sensore"]],
    ["avvisi", state.alerts.length ? `Avvisi (${state.alerts.length})` : "Avvisi", ["avvisi"]],
    ["impostazioni", "Impostazioni", ["impostazioni"]], ["guida", "Guida", ["guida"]]];
  document.getElementById("nav").innerHTML = items.map(([href, text, pages]) =>
    `<a href="#/${href}" class="${pages.includes(page) ? "on" : ""}">${text}</a>`).join("");
}

let trendsAt = 0;   // the last day is read again once a minute at most: the database has a daily limit
let moves = 0;   // sensors moved by hand: an answer asked for before the last move is out of date
async function refresh(draw = true) {
  if (dragging) return;
  try {
    const asked = moves, got = await Promise.all([api("/api/state"), draw === "auto" && Date.now() - trendsAt < 55000 ? trends : api("/api/history?hours=24").then((h) => { trendsAt = Date.now(); return h; }).catch(() => trends)]);
    if (asked !== moves) return;
    [state, trends] = got;
    answeredAt = performance.now();
    header();
    // Never redraw under someone who is typing in a form.
    const typing = document.activeElement && ["INPUT", "SELECT"].includes(document.activeElement.tagName);
    if (draw && !dragging && !(typing && draw === "auto")) render();
  } catch (e) {
    if (!state) view.innerHTML = `<p class="error">Il sito non riesce a leggere i dati: ${esc(e.message)}</p>`;
  }
}

let lastOutside = 0;
async function refreshOutside() {
  lastOutside = Date.now();
  try { outside = await api("/api/outside"); if (state && !location.hash.split("/")[1] && !dragging) render(); } catch {}
}

window.addEventListener("hashchange", render);
await Promise.all([refresh(false), refreshOutside()]);
render();
// Every minute; every 10 seconds while a sensor is in test mode, on the charger, asked to blink, or up to
// 90 seconds late: to follow it live.
// Not while the tab is out of sight (the free plan counts every row read); it catches up when seen again.
let lastRefresh = Date.now();
function refreshIfDue() {
  if (document.hidden) return;
  if (Date.now() - lastOutside > 15 * 60000) refreshOutside();
  const live = state?.devices.some((d) => d.live || d.blink || (d.charging && !d.full)
    || (d.next_send && !d.offline && serverNow() > d.next_send && serverNow() < d.next_send + 90));
  if (Date.now() - lastRefresh < (live ? 10000 : 60000) - 500) return;
  lastRefresh = Date.now();
  refresh("auto");
}
setInterval(refreshIfDue, 5000);
document.addEventListener("visibilitychange", refreshIfDue);

// What changed since this person's last confirmation, once: the server remembers it, whatever device they use.
// Someone new gets only the latest entry. Only the button confirms: closed with Esc, it comes back next time.
async function showNews() {
  const { seen } = await api("/api/news");
  const fresh = seen == null ? NEWS.slice(0, 1) : NEWS.filter((n) => n.id > seen);
  if (!fresh.length) return;
  const box = document.createElement("dialog");
  box.className = "news";
  box.setAttribute("aria-labelledby", "news-title");
  box.innerHTML = `<h1 id="news-title">Novità</h1><div class="news-list">${fresh.map((n) => `<p class="muted">${esc(n.date)}</p>
    <ul>${n.items.map(([title, text]) => `<li><b>${esc(title)}</b>${esc(text)}</li>`).join("")}</ul>`).join("")}</div>
    <button class="primary">Ho capito</button>`;
  box.querySelector("button").addEventListener("click", () => { box.close(); api("/api/news", { method: "POST", body: { news: fresh[0].id } }).catch(() => {}); });
  box.addEventListener("close", () => box.remove());
  document.body.append(box);
  box.showModal();
}
showNews().catch(() => {});
