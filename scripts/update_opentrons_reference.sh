#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REF_DIR="${ROOT_DIR}/references/opentrons-edge"

mkdir -p "${REF_DIR}"

curl -fsSL \
  "https://raw.githubusercontent.com/Opentrons/opentrons/edge/api/src/opentrons/drivers/thermocycler/driver.py" \
  -o "${REF_DIR}/thermocycler_driver.py"

curl -fsSL \
  "https://raw.githubusercontent.com/Opentrons/opentrons/edge/api/src/opentrons/drivers/temp_deck/driver.py" \
  -o "${REF_DIR}/temp_deck_driver.py"

curl -fsSL \
  "https://raw.githubusercontent.com/Opentrons/opentrons/edge/api/src/opentrons/drivers/utils.py" \
  -o "${REF_DIR}/driver_utils.py"

echo "Updated references in ${REF_DIR}"
