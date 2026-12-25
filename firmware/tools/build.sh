#!/bin/sh
# Compiles the sensor firmware into firmware/build/ (production by default).
#   firmware/tools/build.sh                    production, version written in sensor.ino
#   firmware/tools/build.sh OUTDIR "-DDEV_BUILD=1"   another folder, extra compiler options
# min_spiffs: two firmware halves of 1.9 MB each. The division of the flash can only be changed
# over USB, so every build must use the same one.
set -e
here=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$here/build}
cli=${ARDUINO_CLI:-arduino-cli}
"$cli" compile --fqbn esp32:esp32:esp32c3:CDCOnBoot=cdc,PartitionScheme=min_spiffs \
  --build-property "compiler.cpp.extra_flags=$2" --output-dir "$out" "$here/sensor"
