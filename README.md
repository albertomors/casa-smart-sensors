<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/logo-dark.svg"><img src="web/public/img/logo-heat.svg" width="72" alt="Radiator logo"></picture></p>

# Casa Smart

Battery-powered temperature sensors and a website that shows them on a map of the house. Everything can be looked after remotely.

![The main page: outside weather, rooms, map of the house, notices](docs/readme/map.png)

*The screenshots use made-up readings. The site is in Italian.*

## What it does

- **Move a sensor, drag it on the map.** Readings belong to the room, not to the sensor.
- **Charts** by day, season and year, with the outside temperature.
- **Heating on or off**, estimated from the sensor in the thermostat's room and shown as orange bands.
- **Notices** for a cold room, a low battery or a silent sensor.
- **Memory and relay.** A sensor out of Wi-Fi reach keeps its readings in flash (about 100 days at one every ten minutes; they survive a reset and an empty battery) and asks another sensor to deliver them by radio (ESP-NOW). The relay passed all six combinations of missing Wi-Fi with three real sensors close together; long silences and real distances are still to be tested.
- **Remote care.** Signed firmware updates and Wi-Fi changes over the air, with automatic rollback if a new firmware does not reach the server.

![Charts of all the rooms](docs/readme/charts.png)

Each sensor has its own page: battery, Wi-Fi signal, where it has been, and how often it measures and sends.

![The Sensors page, with one sensor open](docs/readme/sensors.png)

## The sensors

| Part | Choice |
|---|---|
| Board | ESP32-C3 Super Mini, red power LED removed |
| Probe | DS18B20 (TO-92) |
| Battery | LiPo 250 mAh, 502030 |
| Charger | 1S USB-C module |
| Battery reading | 220k / 300k divider and 100 nF on GPIO1 |
| Case | 51.7 × 37 × 14 mm, printed in PLA, 2 × M2.5 × 6 screws |

PLA softens at about 55 °C: never put a sensor on a radiator.

### Wiring

![Wiring diagram](docs/wiring-diagram.png)

![Where each part goes in the case](docs/wiring-case.png)

A real one with the lid off, the same way round as the drawing. Here the resistors and the capacitor sit next to the charger, and the battery is soldered on without a plug:

![Photo of a real sensor with the lid off](docs/sensor-inside.jpg)

> [!WARNING]
> - Never plug in the ESP32's own USB while the LiPo is connected.
> - Check the LiPo's polarity before connecting it: it is often reversed.
> - The battery never goes to the 3V3 pin.
> - The ESP32's GND goes to the charger's **O−**, never to **B−**.

## How it works

```mermaid
flowchart LR
  A[Sensor] -- "HTTPS over Wi-Fi" --> W[Cloudflare Worker]
  B[Sensor out of reach] -- "ESP-NOW" --> A
  W <--> D[(D1 database)]
  M[Open-Meteo] --> W
  W -- "behind a login" --> S[Website]
  P[Scripts on my PC] -- "signed updates" --> W
```

A sensor sleeps, wakes to measure, and turns the Wi-Fi on only when it is time to send. The server's answer carries its settings and any update.

## Folders

| Folder | Contents |
|---|---|
| `cad/` | Case, in SolidCraft (`.sc`) |
| `print/` | Print files for the case (`.3mf`) and the labels |
| `firmware/sensor/` | Firmware (Arduino, ESP32 core) |
| `firmware/tools/` | Scripts to build, set up, update and check the sensors |
| `web/` | Website and server: plain JavaScript, no build step |
| `docs/` | Wiring and pictures |

## Make it yours

The map, the town and the names here are invented. Before using it:

1. Draw your house in `web/public/house.js`: every room is a list of corners, in metres.
2. Put your town in `web/wrangler.toml` and `web/wrangler.pages.toml`.
3. Create a Cloudflare Pages project, a D1 database (load `web/schema.sql` into it) and a Cloudflare Access application, and write their names in `web/wrangler.pages.toml`. Without the Access values the published site refuses everybody.
4. Choose two long random keys and store them as the secrets `INGEST_KEY` and `ADMIN_KEY` of the Pages project. Put the same ones in `.env` as `SENSOR_PUBLIC_INGEST_KEY` and `SENSOR_PUBLIC_ADMIN_KEY`, with the site's address as `SENSOR_PUBLIC_URL`.
5. Run `python3 firmware/tools/release.py keygen` once: it makes your signing key. The firmware does not compile without it.

## Using it

**Website on this PC**, with an empty database:

```sh
cd web
npm install
cp .dev.vars.example .dev.vars
npm run db:init
npm run dev          # http://localhost:8787
```

**Publish the website** to Cloudflare Pages:

```sh
web/deploy.sh
```

**Sensors:**

```sh
python3 firmware/tools/dev.py status              # how every sensor is doing
python3 firmware/tools/dev.py diag Torre          # battery and radio details
python3 firmware/tools/provision.py               # first setup, over USB
python3 firmware/tools/settings.py wifi all       # new Wi-Fi, sent BEFORE changing the router
```

**New firmware**, tried on one sensor first. Raise the version in `sensor.ino`: each number is used only once.

```sh
firmware/tools/build.sh
python3 firmware/tools/release.py publish firmware/build/sensor.ino.bin
python3 firmware/tools/release.py offer Torre VERSION
```

## Secrets

Nothing secret is in this repository. The Wi-Fi password lives only in each board's flash. The keys are in `.env`, which git ignores.

**Keep a copy of `.env` somewhere safe**: without the signing key, no sensor can be updated over Wi-Fi again.

## License

[MIT](LICENSE). The DM Sans font in `web/public/fonts/` has its own license, the [SIL Open Font License](https://openfontlicense.org).

## Changelog

Changes to the sensor firmware. The format is based on [Keep a Changelog](https://keepachangelog.com/en/2.0.0/),
and version numbers look like [Semantic Versioning](https://semver.org/spec/v2.0.0.html), but the
sensors only accept a number higher than their own: going back to older code means publishing it
again under a new number, and some numbers were used only for that or for tests.

### 0.5.27 - 2026-12-24

The relay works also between sensors that wake at the same moment.

#### Added

- Every message carries exact times by the sensor's clock and by the server's. The server uses them to
  forecast each sensor's next waking with a Kalman filter, and tells the others when to listen for a
  sensor that lost the Wi-Fi.

#### Changed

- Appointments to listen arrive as an exact time instead of whole seconds.
- The time a sensor takes to start up at each waking (about 40 ms) is counted by its clock.
- A call by radio says to the millisecond when the next one comes, whichever of its packets is heard.

#### Fixed

- Two sensors that send at about the same moment could never hear each other by radio: the one asked to
  listen was busy sending each time. Listening now comes first, and its own sending waits.

<details>
<summary>Older versions</summary>

### 0.5.18 - 2026-12-24

Readings survive a reset and an empty battery.

#### Added

- Every reading is written to flash as soon as it is taken, in an area separate from the Wi-Fi
  settings, and marked as sent only when the server or another sensor has it. There is room for
  about 16,000: over 100 days at one every ten minutes.
- The reason of the last restart is kept until someone has been told.

#### Changed

- Readings are sent with the time they were taken, instead of how many seconds ago.
- After a long time without Wi-Fi at most 960 readings go out per sending; the rest follows at the next.

### 0.5.16 - 2026-12-24

Everything the site can ask or show now also travels by radio, through another sensor.

#### Added

- Blinking, power saving and diagnostics on/off reach a sensor without Wi-Fi inside the relay's answer.
- A sensor without Wi-Fi reports by radio its settings in use, diagnostics, restart reason, charger
  plugged in or out, and how its last update went.
- Blinking asked by radio stops by itself after 16 minutes at most.

#### Changed

- **Breaking:** sensors talk to each other only in ESP-NOW long range, with a new message format.
  They cannot exchange anything by radio with 0.5.13 or older, so all of them have to be updated.
- A radio message carries up to 32 readings instead of 40, to make room for the rest.

### 0.5.14 - 2026-12-24 [YANKED]

First build of what became 0.5.16. Replaced before use: its radio messages did not say how the last
update went, and their format is not compatible with 0.5.16.

### 0.5.9 - 2026-12-23

#### Changed

- Pulling the charger's cable out is recognised from a drop of 6 mV instead of 10, three looks in a
  row, so it also works with a full battery.

### 0.5.8 - 2026-12-23

#### Added

- With the charger's cable in, the sensor naps two seconds at a time and tells the server at once
  when the cable is pulled out. After six hours it goes back to normal sleep.
- Diagnostics, on or off from the site: voltages, time awake, Wi-Fi and radio time, failures, restart reason.

#### Changed

- Plugging the charger in is recognised from a rise of 0.05 V instead of 0.08.

### 0.5.7 - 2026-12-23

#### Changed

- The last 288 readings are kept while there is no Wi-Fi: two days at one every ten minutes.

#### Fixed

- The clock used in deep sleep was wrong by up to 0.5%, so after some hours the sensors missed each
  other's calls. It now corrects itself with the time given by the server.

### 0.5.6 - 2026-12-22

#### Added

- Plugging the charger in is noticed at the next measure, from the jump in voltage, and sent at once.

### 0.5.5 - 2026-12-22

#### Fixed

- The first message after a power-on had no temperature and no battery voltage.

### 0.5.3 - 2026-12-22

#### Removed

- Invented readings, "stay awake" and the other test commands.

### 0.5.2 - 2026-12-22

#### Added

- Spare server: the main one is always tried first, and the spare one takes its place only after 50
  sendings in a row that only the spare answered.

### 0.5.0 - 2026-12-22

#### Added

- The Wi-Fi network and the server address can be changed remotely. The new ones never overwrite the
  ones that work, and the sensor goes back by itself if they fail.

#### Security

- These settings are encrypted for a single board and signed with the owner's key: the server passes
  them on without being able to read or change them.

### 0.4.0 - 2026-12-22

#### Added

- Firmware updates over Wi-Fi. If the new version cannot reach the server within 4 minutes, the
  previous one comes back by itself. No update below 3.70 V.

#### Security

- Only firmware signed with the owner's key, and newer than the one in use, is installed.

### 0.3.0 - 2026-12-21

First version for daily use.

#### Added

- Temperature from the DS18B20 probe, battery voltage, and deep sleep between one measure and the next.
- Measuring and sending intervals chosen on the site.
- A sensor without Wi-Fi hands its readings to another one by radio (ESP-NOW).
- Power saving: the blue light stays off when sending.

</details>
