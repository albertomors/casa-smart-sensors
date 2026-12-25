#!/usr/bin/env python3
"""Draws docs/wiring-diagram.png (what is soldered to what) and docs/wiring-case.png (where each
part lies in the box, to scale). Needs Google Chrome:   python3 docs/wiring.py"""
import pathlib
import subprocess
import tempfile

DOCS = pathlib.Path(__file__).resolve().parent
INK, PAPER, MUTED = "#22201a", "#f4f1ea", "#6d675a"
POWER, GROUND, V3, DATA, SENSE = "#d5392e", "#22201a", "#e8862e", "#2f6fc4", "#8a4fc0"


def text(x, y, s, size=20, weight=400, fill=INK, anchor="start"):
    return f'<text x="{x}" y="{y}" font-size="{size}" font-weight="{weight}" fill="{fill}" text-anchor="{anchor}">{s}</text>'


def box(x0, y0, x1, y1, fill, r=10, extra=""):
    return f'<rect x="{x0}" y="{y0}" width="{x1 - x0}" height="{y1 - y0}" rx="{r}" fill="{fill}" {extra}/>'


def wire(points, color, r=14):
    """A line with rounded corners, on a pale outline that keeps crossings readable."""
    d = f"M{points[0][0]} {points[0][1]}"
    for (ax, ay), (bx, by), (cx, cy) in zip(points, points[1:], points[2:]):
        def near(px, py):
            n = abs(px - bx) + abs(py - by)
            k = min(r, n / 2) / n
            return bx + (px - bx) * k, by + (py - by) * k
        (x1, y1), (x2, y2) = near(ax, ay), near(cx, cy)
        d += f"L{x1} {y1}Q{bx} {by} {x2} {y2}"
    d += f"L{points[-1][0]} {points[-1][1]}"
    return (f'<path d="{d}" fill="none" stroke="{PAPER}" stroke-width="16"/>'
            f'<path d="{d}" fill="none" stroke="{color}" stroke-width="6" stroke-linecap="round"/>')


def dot(x, y, color):
    return f'<circle cx="{x}" cy="{y}" r="9" fill="{color}" stroke="{PAPER}" stroke-width="3"/>'


def pad(x, y, label="", side="left", used=True):
    out = f'<circle cx="{x}" cy="{y}" r="11" fill="{"#d9b13b" if used else "#7d7a70"}"/><circle cx="{x}" cy="{y}" r="4.5" fill="{INK}"/>'
    dx, anchor = (-22, "end") if side == "left" else (22, "start")
    return out + text(x + dx, y + 7, label, 20, 700 if used else 400, "#fff" if used else "#a9a598", anchor)


def resistor(x, y, name, value, h=76, side=1):
    out = box(x - 17, y - h / 2, x + 17, y + h / 2, "#e9c891", 9, f'stroke="{INK}" stroke-width="2"')
    a = "start" if side > 0 else "end"
    if h < 60:
        return out + text(x + 28 * side, y + 6, f'<tspan font-weight="700">{name}</tspan> {value}', 18, anchor=a)
    return out + text(x + 30 * side, y - 3, name, 20, 700, anchor=a) + text(x + 30 * side, y + 21, value, 19, 400, MUTED, a)


def diagram():
    s = []
    # wires first, parts on top of their ends
    s += [wire([(300, 320), (1290, 320)], GROUND),                                     # ESP32 GND - charger O-
          wire([(800, 320), (800, 570), (560, 570), (560, 500), (640, 500)], GROUND),   # to the probe and the divider
          wire([(300, 380), (640, 380)], V3), wire([(300, 440), (640, 440)], DATA),
          wire([(490, 380), (490, 440)], V3),
          wire([(300, 260), (350, 260), (350, 120), (1290, 120)], POWER),
          wire([(880, 120), (880, 600)], POWER),
          wire([(300, 620), (400, 620), (400, 760), (880, 760), (880, 600)], SENSE),
          wire([(620, 570), (620, 665)], GROUND), wire([(620, 665), (620, 760)], SENSE),
          wire([(730, 570), (730, 655)], GROUND), wire([(730, 675), (730, 760)], SENSE),
          wire([(1150, 195), (1210, 195), (1210, 120)], POWER), wire([(1150, 220), (1290, 220)], GROUND)]
    s += [dot(800, 320, GROUND), dot(620, 570, GROUND), dot(730, 570, GROUND), dot(490, 380, V3), dot(490, 440, DATA),
          dot(620, 760, SENSE), dot(730, 760, SENSE), dot(880, 120, POWER), dot(1210, 120, POWER)]
    # ESP32
    s += [box(80, 200, 322, 740, "#2b2a26", 14), box(104, 172, 226, 262, "#c9c7c0", 10), text(165, 226, "USB", 18, 700, INK, "middle"),
          text(108, 470, "ESP32-C3", 24, 700, "#fff"), text(108, 498, "Super Mini", 18, 400, "#c9c5b8"),
          box(150, 700, 252, 726, "#b5493a", 5), text(201, 719, "antenna", 15, 400, "#fff", "middle")]
    for i, n in enumerate(["5V", "GND", "3V3", "4", "3", "2", "1", "0"]):
        s.append(pad(300, 260 + 60 * i, n, used=n in ("5V", "GND", "3V3", "4", "1")))
    # charger
    s += [box(1268, 70, 1520, 370, "#27478f", 14), box(1440, 160, 1550, 280, "#c9c7c0", 12), text(1495, 227, "USB-C", 18, 700, INK, "middle"),
          text(1385, 335, "Charger", 24, 700, "#fff")]
    s += [pad(1290, 120, "+", "right"), pad(1290, 220, "B−", "right"), pad(1290, 320, "O−", "right")]
    # battery
    s += [box(930, 160, 1150, 262, "#d6d9df", 12, f'stroke="{INK}" stroke-width="2"'), text(1030, 206, "LiPo battery", 22, 700, INK, "middle"), text(1030, 233, "3.7 V, 250 mAh", 18, 400, MUTED, "middle")]
    # probe: legs towards the board, round back to the right
    s += [f'<path d="M640 352H680A88 88 0 0 1 680 528H640Z" fill="#2b2a26"/>']
    s += [text(654, y + 6, n, 17, 700, "#fff") for y, n in ((380, "VDD"), (440, "DQ"), (500, "GND"))]
    s += [text(672, 344, "DS18B20", 20, 700, INK, "middle")]
    # small parts
    s += [resistor(490, 410, "Rp", "4.7k", 36), resistor(620, 665, "R2", "300k", side=-1), resistor(880, 600, "R1", "220k")]
    s += [f'<path d="M704 655H756M704 675H756" stroke="{INK}" stroke-width="6" stroke-linecap="round"/>', text(768, 662, "C1", 20, 700), text(768, 686, "100 nF", 19, 400, MUTED)]
    # what each colour is, and what must not go wrong
    s.append(box(1010, 430, 1550, 800, "#fff", 22))
    for i, (c, a, b) in enumerate([(POWER, "Battery +", "3.0 to 4.2 V"), (GROUND, "Ground", "and battery −, up to the charger"), (V3, "3.3 V", "only for the probe"), (DATA, "Temperature", "pin 4"), (SENSE, "Battery level", "pin 1")]):
        y = 474 + 32 * i
        s.append(f'<path d="M1040 {y - 6}H1080" stroke="{c}" stroke-width="6" stroke-linecap="round"/>' + text(1096, y, f'<tspan font-weight="700">{a}</tspan>  <tspan fill="{MUTED}">{b}</tspan>', 19))
    s.append(f'<path d="M1040 632H1520" stroke="#e0dbcd" stroke-width="2"/>')
    for i, t in enumerate(["Never use the ESP32's USB with the battery in.", "Check the battery's polarity: it is often reversed.", "Ground goes to O−, never to B−.", "The battery never goes to 3V3."]):
        y = 670 + 32 * i
        s.append(f'<circle cx="1048" cy="{y - 6}" r="5" fill="{POWER}"/>' + text(1066, y, t, 19))
    return 1600, 860, "".join(s)


def case():
    line = 'stroke="#22201a" stroke-width="2"'
    s = ['<g transform="translate(60 -40)">',
         box(42, 97, 1437, 1095, "#dcd7ca", 40, line), box(86, 141, 1394, 1052, "#fbfaf6", 6),
         box(302, 141, 341, 1052, "#dcd7ca", 0), box(296, 560, 347, 632, "#fbfaf6", 0),
         box(873, 141, 914, 474, "#dcd7ca", 0), box(868, 474, 1394, 502, "#dcd7ca", 0), box(436, 477, 815, 505, "#dcd7ca", 0),
         box(342, 512, 1205, 1051, "#d6d9df", 10, line), box(596, 516, 1216, 997, "#2b2a26", 12), box(561, 659, 757, 874, "#c9c7c0", 12, line),
         box(1128, 689, 1202, 863, "#b5493a", 8), box(914, 146, 1392, 469, "#27478f", 10), box(1241, 189, 1444, 426, "#c9c7c0", 16, line),
         box(599, 286, 779, 415, "#fff", 10, line), box(360, 690, 548, 985, "#f3dfb9", 12, line)]
    for x, y in ((490, 323), (1313, 931)):
        s.append(f'<circle cx="{x}" cy="{y}" r="87" fill="#dcd7ca" {line}/><circle cx="{x}" cy="{y}" r="44" fill="#d9b13b" {line}/>' + text(x, y + 9, "screw", 24, 700, INK, "middle"))
    s += [f'<path d="M244 580H345M244 596H345M244 612H345" stroke="{MUTED}" stroke-width="5"/>', box(123, 536, 244, 657, "#2b2a26", 10)]
    for x in range(8):
        s.append(box(42, 200 + 105 * x, 86, 262 + 105 * x, "#fbfaf6", 4))
    for y, n in ((740, "R1"), (838, "C1"), (936, "R2")):
        s.append(text(454, y + 9, n, 28, 700, INK, "middle"))
    t = lambda x, y, a, b="", c=INK, m=MUTED: s.append(text(x, y, a, 32, 700, c, "middle") + text(x, y + 34, b, 24, 400, m, "middle"))
    t(194, 712, "Probe", "in the air")
    t(940, 760, "ESP32-C3", "on top of the battery", "#fff", "#c9c5b8")
    t(1076, 312, "Charger", "", "#fff"); t(1342, 318, "USB-C")
    t(689, 346, "Plug", "battery"); t(659, 768, "USB", "not used"); s.append(text(880, 1033, "LiPo battery, on the floor", 28, 700, INK, "middle"))
    s.append(f'<g transform="rotate(-90 1165 776)">{text(1165, 785, "antenna", 24, 700, "#fff", "middle")}</g></g>')
    notes = [("Vents", "Only around the probe, away from the", "heat of the board."), ("Wall", "The probe's legs pass through a small", "hole, sealed with hot glue."),
             ("Antenna", "Past the end of the battery's cell:", "the foil would block the Wi-Fi."), ("Size", "51.7 × 37 × 14 mm outside.", "This drawing is to scale.")]
    for i, (a, b, c) in enumerate(notes):
        y = 170 + 225 * i
        s.append(text(1560, y, a, 32, 700) + text(1560, y + 40, b, 26, 400, MUTED) + text(1560, y + 74, c, 26, 400, MUTED))
    return 2060, 1110, "".join(s)


def render(name, drawing):
    w, h, body = drawing
    html = f'''<style>@font-face{{font-family:DM;src:url("file://{DOCS.parent}/web/public/fonts/dm-sans-latin.woff2");font-weight:100 1000}}
      body{{margin:0;background:{PAPER}}}svg{{display:block;font-family:DM,sans-serif}}</style><svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}">{body}</svg>'''
    with tempfile.TemporaryDirectory() as tmp:
        page = pathlib.Path(tmp) / "page.html"
        page.write_text(html)
        subprocess.run(["google-chrome", "--headless=new", "--no-sandbox", "--hide-scrollbars", "--allow-file-access-from-files", f"--user-data-dir={tmp}/chrome",
                        f"--window-size={w},{h}", f"--screenshot={DOCS / name}", page.as_uri()], check=True, stderr=subprocess.DEVNULL, timeout=60)


if __name__ == "__main__":
    render("wiring-diagram.png", diagram())
    render("wiring-case.png", case())
