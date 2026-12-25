#!/usr/bin/env python3
"""Administration of the sensors from this PC. The site has no admin page: these commands
go to the server with the admin key, and reach each sensor at its next contact.

  python3 firmware/tools/dev.py status            what every sensor says about itself
  python3 firmware/tools/dev.py watch             the same, refreshed every 5 seconds
  python3 firmware/tools/dev.py set Torre test=5       fast readings, to calibrate (5 to 600 seconds)
  python3 firmware/tools/dev.py diag Torre        its diagnostics, one line per message (what empties the battery)
  python3 firmware/tools/dev.py set all test=off       back to the intervals chosen on the site

It works on the published site, with the address and the key in .env; so do release.py and settings.py.
SENSOR_SITE=pc uses a site running on this PC instead.
"""
import json
import os
import pathlib
import sys
import time
import urllib.request

def from_env_file(name):
    path = pathlib.Path(__file__).resolve().parents[2] / ".env"   # not in git
    for line in path.read_text().splitlines() if path.exists() else []:
        if line.startswith(name + "="):
            return line.split("=", 1)[1].strip()
    sys.exit(f"{name} is missing in {path}")


PUBLIC = os.environ.get("SENSOR_SITE") != "pc"
SERVER = (from_env_file("SENSOR_PUBLIC_URL") if PUBLIC else os.environ.get("SENSOR_SERVER", "http://localhost:8787")).rstrip("/")
KEY = from_env_file("SENSOR_PUBLIC_ADMIN_KEY") if PUBLIC else os.environ.get("SENSOR_ADMIN_KEY", "dev-admin")


def call(path, method="GET", body=None):
    req = urllib.request.Request(SERVER + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"x-admin-key": KEY, "content-type": "application/json", "user-agent": "sensor-tools"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.load(r)


def status():
    s = call("/api/admin/devices")
    rows = [("sensor", "firmware", "heard", "signal", "sent/2min", "in use", "asked", "notes")]
    names = {d["id"]: d["name"] for d in s["devices"]}
    for d in s["devices"]:
        p = d["report"]
        if d.get("relayed"):   # what it said by radio is newer than its last report over Wi-Fi
            p = {**p, "fails": d["relay"].get("fails"), **{k: v for k, v in (d["relay"].get("more") or {}).items() if v is not None}}
        sec = lambda v: "-" if v is None else f"{v}s"
        heard = "never" if not d["last_seen"] else f"{s['now'] - d['last_seen']}s ago"
        pace = f"{d['recent']}" + (f" (every {d['recent_span'] / (d['recent'] - 1):.1f}s)" if d["recent_span"] else "")
        notes = [n for n in (p.get("usb") and "usb",
                             p.get("fails") and f"{p['fails']} fails", p.get("update") and f"update: {p['update']}", p.get("blinking") and "blinking", p.get("reset"),
                             d.get("relayed") and f"VIA {names.get(d['relay'].get('via'), '?')} ({d['relay'].get('link_rssi', '?')} dBm between them)", d["offline"] and "OFFLINE") if n]
        rows.append((d["name"], d["fw"] or "-", heard, f"{p['rssi']} dBm" if p.get("rssi") is not None else "-", pace,
                     f"{sec(p.get('interval'))}/{sec(p.get('send_every'))}", f"{sec(d['want']['interval'])}/{sec(d['want']['send_every'])}", ", ".join(notes)))
    widths = [max(len(str(r[i])) for r in rows) for i in range(len(rows[0]))]
    for r in rows:
        print("  ".join(str(v).ljust(w) for v, w in zip(r, widths)))
    return s


def change(who, pairs):
    body = {}
    for pair in pairs:
        k, _, v = pair.partition("=")
        if k == "test": body["test_s"] = None if v in ("off", "") else int(v)
        else: sys.exit(f"unknown setting: {k}")
    devices = call("/api/admin/devices")["devices"]
    chosen = [d for d in devices if who == "all" or who.lower() in (d["name"].lower(), d["id"].lower())]
    if not chosen:
        sys.exit(f"no sensor called {who!r}. Known: " + ", ".join(d["name"] for d in devices))
    for d in chosen:
        call(f"/api/devices/{d['id']}/admin", "PUT", body)
        print(f"{d['name']}: asked {body}; it hears about it at its next contact")


def diagnostics(who):
    d = next((d for d in call("/api/admin/devices")["devices"] if who.lower() in (d["name"].lower(), d["id"].lower())), None)
    if not d: sys.exit(f"no sensor called {who!r}")
    rows = call(f"/api/admin/diagnostics/{d['id']}?from={int(time.time()) - 7 * 86400}")
    for r in rows: print(time.strftime("%d/%m %H:%M", time.localtime(r.pop("ts"))), " ".join(f"{k}={v}" for k, v in r.items()))
    print(len(rows), "messages in the last 7 days")


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args or args[0] == "status": status()
    elif args[0] == "watch":
        while True:
            print("\033[2J\033[H" + time.strftime("%H:%M:%S")); status(); time.sleep(5)
    elif args[0] == "diag" and len(args) == 2: diagnostics(args[1])
    elif args[0] == "set" and len(args) >= 3: change(args[1], args[2:])
    else: print(__doc__)
