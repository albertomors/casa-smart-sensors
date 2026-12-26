// Small SVG line chart: time on x, one value axis, hover read-out.
const NS = "http://www.w3.org/2000/svg";
const el = (name, attrs = {}, text) => {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
};

function niceStep(span, target) {
  const raw = span / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  for (const f of [1, 2, 5, 10]) if (f * pow >= raw) return f * pow;
  return 10 * pow;
}

const MARGIN = 1;       // °C
const LEAST_SPAN = 3;   // °C: closer than this, the sensor's own steps of 0.06 °C would look like real changes

const two = (n) => String(n).padStart(2, "0");

function timeTicks(from, to) {
  const hours = (to - from) / 3600;
  const ticks = [];
  if (hours <= 48) {
    const step = hours <= 8 ? 1 : hours <= 26 ? 3 : 6;
    const d = new Date(from * 1000);
    d.setMinutes(0, 0, 0);
    d.setHours(Math.ceil((d.getHours() + (d.getTime() / 1000 < from ? 1 : 0)) / step) * step);
    for (; d.getTime() / 1000 <= to; d.setHours(d.getHours() + step))
      ticks.push([d.getTime() / 1000, `${two(d.getHours())}:00`]);
  } else {
    const step = hours <= 24 * 8 ? 1 : hours <= 24 * 32 ? 5 : 30;
    const d = new Date(from * 1000);
    d.setHours(24, 0, 0, 0);
    for (; d.getTime() / 1000 <= to; d.setDate(d.getDate() + step))
      ticks.push([d.getTime() / 1000, `${d.getDate()}/${d.getMonth() + 1}`]);
  }
  return ticks;
}

// series: [{ label, color, points: [[ts, value]], dashed?, unit }]
// options: { from, to, limit?: { value, label } }
export function drawChart(host, series, options) {
  host.textContent = "";
  const W = host.clientWidth || 800;
  const H = Math.max(host.clientHeight, 220);
  const pad = { l: 44, r: 16, t: 14, b: 28 };
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img" });
  host.append(svg);

  const all = series.flatMap((s) => s.points.filter((p) => p[1] != null && p[0] >= options.from).map((p) => p[1]));
  if (!all.length || options.empty) {
    svg.append(el("text", { x: W / 2, y: H / 2, "text-anchor": "middle", class: "chart-empty" }, "Nessuna misura in questa stanza nel periodo scelto"));
    return;
  }
  let lo = Math.min(...all), hi = Math.max(...all);
  // One degree of room above and below, and never less than LEAST_SPAN in all.
  const more = Math.max(MARGIN, (LEAST_SPAN - (hi - lo)) / 2);
  lo -= more; hi += more;
  const step = niceStep(hi - lo, 6);

  const x = (t) => pad.l + ((t - options.from) / (options.to - options.from)) * (W - pad.l - pad.r);
  const y = (v) => H - pad.b - ((v - lo) / (hi - lo)) * (H - pad.t - pad.b);

  // Shaded periods (for example "heating on"), drawn under everything else.
  for (const [a, b] of options.bands || []) {
    const x0 = Math.max(a, options.from), x1 = Math.min(b, options.to);
    if (x1 > x0) svg.append(el("rect", { x: x(x0), y: pad.t, width: Math.max(x(x1) - x(x0), 1), height: H - pad.t - pad.b, class: "chart-band" }));
  }
  svg.append(el("line", { x1: pad.l, x2: W - pad.r, y1: H - pad.b, y2: H - pad.b, class: "chart-axis" }));
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + 1e-9; v += step) {
    svg.append(el("line", { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: "chart-grid" }));
    svg.append(el("text", { x: pad.l - 8, y: y(v) + 4, "text-anchor": "end", class: "chart-tick" }, `${String(Math.round(v * 10) / 10).replace(".", ",")}°`));
  }
  for (const [t, label] of timeTicks(options.from, options.to)) {
    svg.append(el("line", { x1: x(t), x2: x(t), y1: H - pad.b, y2: H - pad.b + 4, class: "chart-axis" }));
    svg.append(el("text", { x: x(t), y: H - 8, "text-anchor": "middle", class: "chart-tick" }, label));
  }
  // The limit never stretches the chart: it is drawn when it falls inside.
  if (options.limit && options.limit.value > lo && options.limit.value < hi) {
    svg.append(el("line", { x1: pad.l, x2: W - pad.r, y1: y(options.limit.value), y2: y(options.limit.value), class: "chart-limit" }));
    svg.append(el("text", { x: pad.l + 6, y: y(options.limit.value) + 13, "text-anchor": "start", class: "chart-limit-label" }, options.limit.label));
  }

  for (const s of series) {
    let d = "";
    let prev = null;
    for (const [t, v] of s.points) {
      if (v == null || t < options.from || t > options.to) { prev = null; continue; }
      // A long silence breaks the line instead of drawing a false straight segment.
      const gap = prev != null && t - prev > (s.maxGap || Infinity);
      // A stepped series holds its value until the next point (a threshold that changes at set hours).
      d += prev == null || gap ? `M${x(t).toFixed(1)},${y(v).toFixed(1)}` : s.step ? `H${x(t).toFixed(1)}V${y(v).toFixed(1)}` : `L${x(t).toFixed(1)},${y(v).toFixed(1)}`;
      prev = t;
    }
    svg.append(el("path", { d, fill: "none", style: `stroke:${s.color}`, "stroke-width": s.dashed ? 1.5 : 2.2, "stroke-dasharray": s.dashed ? "5 4" : "", "stroke-linejoin": "round" }));
  }

  // Hover read-out: the line stays exactly under the pointer and every series shows its
  // value at that moment, read between its two nearest points.
  const shown = series.filter((q) => !q.step && q.label);
  const cursor = el("line", { y1: pad.t, y2: H - pad.b, class: "chart-cursor", visibility: "hidden" });
  svg.append(cursor);
  const dots = shown.map((q) => { const c = el("circle", { r: 4, class: "chart-dot", visibility: "hidden" }); c.style.fill = q.color; svg.append(c); return c; });
  const tip = document.createElement("div");
  tip.className = "chart-tip";
  tip.hidden = true;
  host.append(tip);

  const valueAt = (q, t) => {
    const pts = q.points;
    let i = pts.findIndex((p) => p[0] >= t);
    if (i < 0) { const last = pts.at(-1); return last && last[1] != null && t - last[0] <= 1800 ? last[1] : null; }
    const b = pts[i], a = pts[i - 1];
    if (b[1] == null) return null;
    if (!a) return b[0] - t <= 1800 ? b[1] : null;
    // Inside a break of the line there is nothing to read.
    if (a[1] == null || b[0] - a[0] > (q.maxGap || 6 * 3600)) return Math.min(t - a[0], b[0] - t) <= 900 ? (t - a[0] < b[0] - t ? a[1] : b[1]) : null;
    return a[1] + ((b[1] - a[1]) * (t - a[0])) / (b[0] - a[0]);
  };
  const hide = () => { cursor.setAttribute("visibility", "hidden"); dots.forEach((c) => c.setAttribute("visibility", "hidden")); tip.hidden = true; };
  svg.addEventListener("pointermove", (ev) => {
    // Through the drawing's own transform: the chart may be shown at a different size than it was drawn.
    const m = svg.getScreenCTM();
    const box = host.getBoundingClientRect();
    const px = new DOMPoint(ev.clientX, ev.clientY).matrixTransform(m.inverse()).x;
    if (px < pad.l || px > W - pad.r) return hide();
    const t = options.from + ((px - pad.l) / (W - pad.l - pad.r)) * (options.to - options.from);
    cursor.setAttribute("x1", px); cursor.setAttribute("x2", px);
    cursor.setAttribute("visibility", "visible");
    const d = new Date(t * 1000);
    const long = options.to - options.from > 8 * 86400;
    let html = `<strong>${d.getDate()}/${d.getMonth() + 1}, ${two(d.getHours())}:${long ? "00" : two(d.getMinutes())}</strong>`;
    shown.forEach((q, i) => {
      const v = valueAt(q, t);
      dots[i].setAttribute("visibility", v == null ? "hidden" : "visible");
      if (v == null) return;
      dots[i].setAttribute("cx", px); dots[i].setAttribute("cy", y(v));
      html += `<span><i style="background:${q.color}"></i>${q.label} <b>${v.toFixed(1).replace(".", ",")} °C</b></span>`;
    });
    tip.innerHTML = html;
    tip.hidden = false;
    // Beside the line, on the side with more room.
    const at = new DOMPoint(px, pad.t).matrixTransform(m);
    const left = at.x - box.left, onRight = left < box.width / 2;
    tip.style.left = `${left + (onRight ? 14 : -14)}px`;
    tip.style.top = `${at.y - box.top + 6}px`;
    tip.style.transform = onRight ? "none" : "translateX(-100%)";
  });
  svg.addEventListener("pointerleave", hide);
}
