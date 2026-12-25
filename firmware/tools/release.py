#!/usr/bin/env python3
"""Firmware updates over Wi-Fi. The file is signed on this PC; the sensors refuse anything else.

  python3 firmware/tools/release.py keygen                 once: makes the signing key
  python3 firmware/tools/release.py publish FILE.bin       signs a compiled firmware and stores it on the server
  python3 firmware/tools/release.py offer NAME|MAC|all VERSION   the sensor installs it at its next sending
  python3 firmware/tools/release.py offer NAME|MAC|all none      takes the offer back
  python3 firmware/tools/dev.py status                     shows how it went

Try a new version on one sensor first. The private key is in .env (not in git): keep a copy somewhere safe.
Without it no sensor can ever be updated over Wi-Fi again; whoever has it can install anything.
It works on the published site; SENSOR_SITE=pc in front of the command uses the one on this PC.
"""
import base64
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import urllib.error
import urllib.request

import dev

ENV = pathlib.Path(__file__).resolve().parents[2] / ".env"   # not in git
NAME = "SENSOR_SIGNING_KEY_B64"
HEADER = pathlib.Path(__file__).resolve().parent.parent / "sensor" / "update_key.h"


def signing_key():
    """The private key (PEM bytes) from .env, or None. Never printed."""
    for line in ENV.read_text().splitlines() if ENV.exists() else []:
        if line.startswith(NAME + "="):
            return base64.b64decode(line.split("=", 1)[1])
    return None


def sign(text):
    key = signing_key() or sys.exit(f"no {NAME} in {ENV}")
    # Handed to openssl through memory, not through a file on disk.
    fd = os.memfd_create("key")
    os.write(fd, key)
    try:
        return subprocess.run(["openssl", "dgst", "-sha256", "-sign", f"/proc/self/fd/{fd}"], input=text, pass_fds=[fd], check=True, capture_output=True).stdout
    finally:
        os.close(fd)


def keygen():
    if signing_key():
        sys.exit(f"{ENV} already has a key: sensors in use trust it, so it is not replaced.")
    key = subprocess.run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout"], check=True, capture_output=True).stdout
    with os.fdopen(os.open(ENV, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a") as f:
        f.write(f"{NAME}={base64.b64encode(key).decode()}\n")
    ENV.chmod(0o600)
    public = subprocess.run(["openssl", "ec", "-pubout", "-outform", "DER"], input=key, check=True, capture_output=True).stdout
    rows = [", ".join(f"0x{b:02x}" for b in public[i:i + 13]) for i in range(0, len(public), 13)]
    HEADER.write_text("// Written by tools/release.py keygen. Public key: safe to publish, but every sensor must carry this one.\n"
                      "#pragma once\n#include <stdint.h>\nconst uint8_t UPDATE_KEY[] = {\n  " + ",\n  ".join(rows) + "\n};\n")
    HEADER.chmod(0o664)
    print(f"private key: {ENV} (make a copy)\npublic key:  {HEADER}")


def publish(path):
    data = pathlib.Path(path).read_bytes()
    found = set(re.findall(rb"sensor-firmware=(\d+\.\d+\.\d+(?:-dev)?);", data))
    if len(found) != 1:
        sys.exit("this file does not say which firmware version it is")
    version, sha = found.pop().decode(), hashlib.sha256(data).hexdigest()
    text = f"sensor-firmware\n{version}\n{len(data)}\n{sha}".encode()
    sig = sign(text).hex()
    req = urllib.request.Request(f"{dev.SERVER}/api/admin/firmware/{version}", method="PUT", data=data, headers={
        "x-admin-key": dev.KEY, "x-size": str(len(data)), "x-sha256": sha, "x-signature": sig, "content-type": "application/octet-stream", "user-agent": "sensor-tools"})
    try:
        urllib.request.urlopen(req, timeout=60).read()
    except urllib.error.HTTPError as e:
        sys.exit(f"server: {json.load(e).get('error')}")
    print(f"stored {version}, {len(data)} bytes")


def offer(who, version):
    chosen = [d for d in dev.call("/api/admin/devices")["devices"] if who == "all" or who.lower() in (d["name"].lower(), d["id"].lower())]
    if not chosen:
        sys.exit(f"no sensor called {who!r}")
    for d in chosen:
        dev.call(f"/api/admin/update/{d['id']}", "PUT", {"version": None if version == "none" else version})
        print(f"{d['name']}: {'offer taken back' if version == 'none' else 'offered ' + version}")


if __name__ == "__main__":
    a = sys.argv[1:]
    if a == ["keygen"]: keygen()
    elif len(a) == 2 and a[0] == "publish": publish(a[1])
    elif len(a) == 3 and a[0] == "offer": offer(a[1], a[2])
    else: print(__doc__)
