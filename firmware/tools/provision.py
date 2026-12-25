#!/usr/bin/env python3
"""Types the Wi-Fi name and password, which it asks for, and the address and device key of the
published site, which it takes from .env, into the sensors connected by USB. They are stored in each board's own flash and nowhere else: not in this
repository, not in the firmware file, not on the server.

Run it in a terminal of your own:   python3 firmware/tools/provision.py
"""
import getpass
import glob
import sys
import time

import serial

import dev


def send(port, line, wait=1.0):
    port.write((line + "\n").encode())
    port.flush()
    end = time.time() + wait
    out = b""
    while time.time() < end:
        out += port.read(200)
        if b"ok " in out or b"id " in out:
            break
    return out.decode(errors="replace").strip().splitlines()


def main():
    ports = sys.argv[1:] or sorted(glob.glob("/dev/ttyACM*"))
    if not ports:
        sys.exit("No board found on /dev/ttyACM*.")
    print("Boards:", ", ".join(ports))
    ssid = input("Wi-Fi name (2.4 GHz network): ").strip()
    password = getpass.getpass("Wi-Fi password (not shown): ")
    url, key = dev.from_env_file("SENSOR_PUBLIC_URL"), dev.from_env_file("SENSOR_PUBLIC_INGEST_KEY")
    for name in ports:
        try:
            with serial.Serial(name, 115200, timeout=0.2) as port:
                time.sleep(0.3)
                port.reset_input_buffer()
                ok = all(any(l.startswith("ok " + k) for l in send(port, f"{k} {v}"))
                         for k, v in (("ssid", ssid), ("pass", password), ("url", url.rstrip("/")), ("key", key)))
                shown = [l for l in send(port, "show") if l.startswith("id ")]
                print(f"{name}: {'saved' if ok else 'NO ANSWER (is the sensor firmware on it, and awake?)'}", shown[0] if shown else "")
        except serial.SerialException as e:
            print(f"{name}: {e}")


if __name__ == "__main__":
    main()
