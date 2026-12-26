-- A sensor is a box with a number on it. It knows nothing about rooms.
CREATE TABLE IF NOT EXISTS devices (
  id            TEXT PRIMARY KEY,           -- MAC address, the only thing the sensor knows
  name          TEXT NOT NULL,              -- "Sensore 1": the same label is written on the box
  interval_min  INTEGER NOT NULL DEFAULT 10, -- how often it measures
  send_min      INTEGER NOT NULL DEFAULT 30, -- how often it switches the Wi-Fi on and sends: a multiple of interval_min
  offset_c      REAL NOT NULL DEFAULT 0,    -- calibration, added to every reading shown
  led_quiet     INTEGER NOT NULL DEFAULT 0, -- power saving: 1 = the light stays off when sending, 0 = it tells how each sending went
  battery_cal   REAL NOT NULL DEFAULT 1,    -- per-sensor battery divider correction
  fw_version    TEXT,
  blink_until   INTEGER,                    -- "make me blink" is on until this moment (unix seconds)
  report        TEXT,                       -- JSON: what the sensor said about itself at its last contact (intervals in use, reset reason...)
  test_s        INTEGER,                    -- admin test mode: measure every this many seconds instead of interval_min
  relay         TEXT,                       -- JSON: how this sensor was last reached through another sensor (see "relay between sensors" in worker.js)
  charging      INTEGER NOT NULL DEFAULT 0, -- 0 normal, 1 on the charger (seen from the battery voltage), 2 charged and waiting to be put back in a room
  diag          INTEGER NOT NULL DEFAULT 1, -- "send diagnostics": what empties the battery, stored in the table below
  before_charge TEXT,                       -- JSON {room, map_x, map_y}: where it was before the charger, to put it back
  full_since    INTEGER,                    -- when that charge was complete: half an hour later the box is cool again
  odd           TEXT,                       -- {ts,temp}: the last measure no room can have, left out of the readings
  charging_since INTEGER,                   -- when the charge going on now was noticed (unix seconds)
  unplugged     TEXT,                       -- JSON {ts, percent}: when it last came off the charger, and the level shown then
  update_to     TEXT,                       -- firmware version offered to this sensor (NULL = none)
  pubkey        TEXT,                       -- the sensor's own public key: new Wi-Fi settings are locked with it on the owner's PC
  settings      TEXT,                       -- JSON {serial, box, sig}: locked settings waiting for the sensor; unreadable here
  clock         TEXT,                       -- JSON: the forecast of when it wakes (see clock.js)
  last_seen     INTEGER,                    -- unix seconds
  created_at    INTEGER NOT NULL
);

-- Where each sensor was, and when. A reading belongs to the room its sensor was
-- placed in at that moment, so sensors can be moved around freely and every
-- room keeps its own history (with gaps while no sensor was there).
CREATE TABLE IF NOT EXISTS placements (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id  TEXT NOT NULL,
  room       TEXT NOT NULL,                 -- room id from public/house.js
  map_x      REAL NOT NULL,                 -- position on the map, metres
  map_y      REAL NOT NULL,
  from_ts    INTEGER NOT NULL,
  to_ts      INTEGER                        -- NULL while the sensor is still there
);
CREATE INDEX IF NOT EXISTS placements_device ON placements (device_id, from_ts);
CREATE INDEX IF NOT EXISTS placements_room ON placements (room, from_ts);

CREATE TABLE IF NOT EXISTS rooms (
  id          TEXT PRIMARY KEY,
  min_temp_c  REAL NOT NULL DEFAULT 17      -- "too cold" warning threshold
);

CREATE TABLE IF NOT EXISTS readings (
  device_id  TEXT NOT NULL,
  ts         INTEGER NOT NULL,              -- unix seconds
  temp_c     REAL,                          -- raw, without offset
  battery_v  REAL,
  rssi       INTEGER,
  PRIMARY KEY (device_id, ts)
) WITHOUT ROWID;

-- Site-wide settings as JSON, one row per group ("heating", "charging").
CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- Outside weather hour by hour, from Open-Meteo (town-level position in wrangler.toml).
CREATE TABLE IF NOT EXISTS outside (
  ts            INTEGER PRIMARY KEY,        -- unix seconds, start of the hour
  temp_c        REAL NOT NULL,
  weather_code  INTEGER
) WITHOUT ROWID;

-- Blocks of measures that came through another sensor, each stored once (the same block can arrive twice).
CREATE TABLE IF NOT EXISTS mesh_blocks (
  origin   TEXT NOT NULL,                   -- the sensor that measured
  nonce    INTEGER NOT NULL,                -- chosen by the sensor at every power-on
  counter  INTEGER NOT NULL,
  at       INTEGER NOT NULL,                -- when it reached the server
  via      TEXT NOT NULL,                   -- the sensor that brought it
  PRIMARY KEY (origin, nonce, counter)
) WITHOUT ROWID;

-- How well two sensors hear each other by radio, as last measured.
CREATE TABLE IF NOT EXISTS links (
  a     TEXT NOT NULL,                      -- the two sensors, a < b
  b     TEXT NOT NULL,
  rssi  INTEGER NOT NULL,                   -- dBm
  at    INTEGER NOT NULL,
  PRIMARY KEY (a, b)
) WITHOUT ROWID;

-- Firmware files for updates over Wi-Fi, signed on the owner's PC (firmware/tools/release.py). The
-- sensors check the signature themselves: the server cannot make them install anything else.
CREATE TABLE IF NOT EXISTS firmware (
  version     TEXT PRIMARY KEY,
  size        INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  sig         TEXT NOT NULL,                -- hex, ECDSA P-256
  created_at  INTEGER NOT NULL
);
-- In pieces, because one database value cannot hold a whole file.
CREATE TABLE IF NOT EXISTS firmware_parts (
  version  TEXT NOT NULL,
  n        INTEGER NOT NULL,
  data     BLOB NOT NULL,
  PRIMARY KEY (version, n)
);

-- What each sensor did between one message and the next, to work out how long a charge really lasts.
CREATE TABLE IF NOT EXISTS diagnostics (
  device_id  TEXT NOT NULL,
  ts         INTEGER NOT NULL,              -- unix seconds
  data       TEXT NOT NULL,                 -- JSON: voltages, times awake and on Wi-Fi, counts, settings in use
  PRIMARY KEY (device_id, ts)
) WITHOUT ROWID;

-- The latest news each person has confirmed reading (public/news.js).
CREATE TABLE IF NOT EXISTS news_seen (
  person  TEXT PRIMARY KEY,                 -- Cloudflare Access's own code for them, not the email address
  news    INTEGER NOT NULL
);
