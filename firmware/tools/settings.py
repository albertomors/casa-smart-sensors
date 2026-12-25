#!/usr/bin/env python3
"""Gives the sensors a new Wi-Fi network or a new server address over the Wi-Fi they use now.
Run it in a terminal of your own: passwords are typed there, never shown and never stored.

  python3 firmware/tools/settings.py wifi NAME|MAC|all      asks for the new network and password
  python3 firmware/tools/settings.py server NAME|MAC|all    asks for the new address and device key
  python3 firmware/tools/dev.py status                      shows when each sensor has stored it

Do this BEFORE changing the router: the sensor keeps the old network too, and moves to the new one
by itself when the old one stops working. What is sent is locked with each board's own key and
signed with yours, so the server can neither read nor change it.

If the router was changed first: give the new router (or a phone hotspot) the old network name and
password for a while; the sensors come back, and then this works.
"""
import getpass
import json
import os
import pathlib
import sys
import time

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

import dev
import release

# The boards' public keys as first seen from this PC, so that a server taken over later cannot
# swap in a key of its own and read the password.
KNOWN = pathlib.Path(__file__).resolve().parent.parent / "boards.json"


def board_key(d):
    known = json.loads(KNOWN.read_text()) if KNOWN.exists() else {}
    if not d.get("pubkey"):
        return None
    if d["id"] not in known:
        known[d["id"]] = d["pubkey"]
        KNOWN.write_text(json.dumps(known, indent=2, sort_keys=True) + "\n")
    if known[d["id"]] != d["pubkey"]:
        sys.exit(f"{d['name']}: its key is not the one in {KNOWN}. Unless its memory was erased over USB, do not go on: the server may be lying.")
    return bytes.fromhex(known[d["id"]])


def seal(public, mac, values):
    mine = ec.generate_private_key(ec.SECP256R1())
    shared = mine.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), public))
    h = hashes.Hash(hashes.SHA256()); h.update(b"sensor-settings" + shared)
    nonce = os.urandom(12)
    box = (mine.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
           + nonce + AESGCM(h.finalize()).encrypt(nonce, json.dumps(values).encode(), None)).hex()
    serial = int(time.time())
    return {"serial": serial, "box": box, "sig": release.sign(f"sensor-settings\n{mac}\n{serial}\n{box}".encode()).hex()}


def send(who, values):
    chosen = [d for d in dev.call("/api/admin/devices")["devices"] if who == "all" or who.lower() in (d["name"].lower(), d["id"].lower())]
    if not chosen:
        sys.exit(f"no sensor called {who!r}")
    for d in chosen:
        key = board_key(d)
        if not key:
            print(f"{d['name']}: skipped, it has not sent its key yet (needs firmware 0.5.0)")
            continue
        dev.call(f"/api/admin/settings/{d['id']}", "PUT", seal(key, d["id"], values))
        print(f"{d['name']}: waiting for its next sending")


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in ("wifi", "server"):
        sys.exit(__doc__)
    if sys.argv[1] == "wifi":
        values = {"ssid": input("New Wi-Fi name (2.4 GHz): ").strip(), "pass": getpass.getpass("Password (not shown): ")}
        if not values["ssid"] or getpass.getpass("Password again: ") != values["pass"]:
            sys.exit("the two passwords differ, or the name is empty: nothing sent")
    else:
        values = {"url": input("New server address (https://...): ").strip().rstrip("/"), "key": getpass.getpass("Device key (not shown): ")}
        if not values["url"].startswith(("https://", "http://")) or not values["key"]:
            sys.exit("bad address or empty key: nothing sent")
    send(sys.argv[2], values)


if __name__ == "__main__":
    main()
