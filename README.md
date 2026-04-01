# Opentrons GUI

Web GUI package for controlling an Opentrons Thermocycler and Temperature Module from a browser.

## Contents

- [Status](#status)
- [Quick Start](#quick-start)
- [Device Access Mode](#device-access-mode)
- [CLI](#cli)
  - [opentrons-web-gui](#opentrons-web-gui)
  - [opentrons-tc-probe](#opentrons-tc-probe)
  - [opentrons-temp-probe](#opentrons-temp-probe)
- [Project Structure](#project-structure)
- [Log Directory Rules](#log-directory-rules)
- [Protocol Format (Thermocycler)](#protocol-format-thermocycler)
- [Thermocycler Communications](#thermocycler-communications)
  - [Commands We Send](#commands-we-send)
  - [Responses We Parse](#responses-we-parse)
- [Temperature Module Communications](#temperature-module-communications)
  - [Commands We Send](#commands-we-send-1)
  - [Responses We Parse](#responses-we-parse-1)
  - [Status Mapping in GUI](#status-mapping-in-gui)
- [Fixed Output Files](#fixed-output-files)
- [Upstream Reference Refresh](#upstream-reference-refresh)
- [Why Legacy Needed Hyperlinks (and Why We Do Not)](#why-legacy-needed-hyperlinks-and-why-we-do-not)

## Status

All items under **"Improve the GUI with thermocycler module"** are implemented, and the temperature module is now included in the same dashboard.

## Quick Start

1. Start the web server:

   ```bash
   uv run opentrons-web-gui
   ```

2. Open:

   ```text
   http://127.0.0.1:8000
   ```

3. In the GUI:
   - Thermocycler: connect, manual control, protocol run, live chart.
   - Temperature module: connect, start/update hold, stop session, live chart.
   - Log folder can be typed directly or selected with OS folder picker.

## Device Access Mode

The dashboard now assumes **browser-local USB access**:

- Device I/O is done by the browser (Web Serial), not by the server process.
- The user selects local USB devices with browser permission prompts.
- Device type inference still uses Opentrons-like identity patterns (`thermocycler`/`TCV...`, `temp_deck`/`TDV...`) and USB IDs.

Practical implications:

- Windows/macOS/Linux desktop browser: devices should be attached to that machine.
- If you run browser + app inside WSL: you must attach USB devices to WSL yourself.
- Browsers without Web Serial cannot control hardware in this mode.
- Connect buttons first auto-select from already granted serial devices (by USB ID/type hint), and only open the chooser if no suitable granted device exists.

## CLI

### opentrons-web-gui

```text
usage: opentrons-web-gui [-h] [--host HOST] [--port PORT] [--reload]
```

- `--host`: bind host address (default `0.0.0.0`)
- `--port`: bind TCP port (default `8000`)
- `--reload`: enable development auto-reload

### opentrons-tc-probe

```text
usage: opentrons-tc-probe [-h] [--port PORT] [--samples SAMPLES]
                         [--interval-seconds INTERVAL_SECONDS] [--test-cycle]
```

- `--port`: serial port path (default `/dev/ttyACM0`)
- `--samples`: number of telemetry samples
- `--interval-seconds`: sampling interval
- `--test-cycle`: run a short thermocycler cycle before telemetry sampling

### opentrons-temp-probe

```text
usage: opentrons-temp-probe [-h] [--port PORT] [--target TARGET]
                           [--samples SAMPLES]
                           [--interval-seconds INTERVAL_SECONDS]
```

- `--port`: serial port path (default `/dev/ttyACM1`)
- `--target`: target temperature in Celsius
- `--samples`: number of telemetry samples
- `--interval-seconds`: sampling interval

## Project Structure

```text
src/opentrons_gui/
  server.py                           # FastAPI app + API routes
  logging_dirs.py                     # log folder validation + reuse tracking
  plots.py                            # matplotlib/seaborn PNG chart helper
  probe.py                            # thermocycler hardware probe CLI
  temp_probe.py                       # temperature-module hardware probe CLI
  thermocycler/
    io.py                             # thermocycler serial transport
    protocol.py                       # YAML parser + schedule flattening
    service.py                        # thermocycler orchestration + logging
  temperature_module/
    io.py                             # temperature-module serial transport
    service.py                        # session control + status + logging
  web/
    index.html                        # dashboard UI
    app.js                            # frontend behavior + polling + charts
    styles.css                        # dashboard styles
scripts/
  update_opentrons_reference.sh       # refresh subset reference files from upstream
references/opentrons-edge/            # local snapshots from Opentrons repo
examples/default_protocol.yaml        # example thermocycler protocol
data/protocols/                       # saved protocol files
```

## Log Directory Rules

Applies to thermocycler program logs and temperature-module session logs.

- If path is an existing directory (empty or non-empty): use it directly.
- If path does not exist: create directory and use it.
- If path is a file: reject.
- No overwrite-precheck of output filenames is done.
- Recent paths are tracked in `~/.opentrons_gui_recent_log_dirs.json`.
- If the requested path overlaps a tracked path (same path, parent, or child), user confirmation is required.

Scope mapping:

- Thermocycler: one protocol run -> one log folder.
- Temperature module: first `Start` until `Stop` -> one log folder (can update target multiple times in this session).

## Protocol Format (Thermocycler)

```yaml
metadata:
  name: "Standard 3-Step PCR"
  description: "Generic amplification protocol"
  author: "opentrons-gui"
  version: "v1.0.0"

settings:
  lid_temperature: 105
  volume: 20

schedule:
  - type: step
    label: "Initial Denaturation"
    temperature: 95
    duration: 180
    ramp_rate: "max"        # "max" or positive number (C/s)
  - type: cycle
    repetitions: 30
    steps:
      - { type: step, label: "Denature", temperature: 95, duration: 30, ramp_rate: 1.2 }
      - { type: step, label: "Anneal", temperature: 55, duration: 30, ramp_rate: "max" }
      - { type: step, label: "Extend", temperature: 72, duration: 60, ramp_rate: "max" }
  - type: step
    label: "Final Extension"
    temperature: 72
    duration: 300
    ramp_rate: "max"
  - type: step
    label: "Hold"
    temperature: 4
    duration: -1
    ramp_rate: "max"
```

## Thermocycler Communications

Serial communication is direct G-code over USB.

### Commands We Send

- `M115`: device info
- `M119`: lid status
- `M126`: open lid
- `M127`: close lid
- `M140 S<temp>`: set lid temperature
- `M141`: read lid temperature
- `M104 S<temp> [H<hold>] [V<volume>]`: set block temperature
- `M105`: read block temperature
- `M566 S<ramp>`: set explicit ramp rate
- `M566`: set max ramp behavior
- `M18`: deactivate all
- `M108`: deactivate lid
- `M14`: deactivate block

### Responses We Parse

- Device info examples:
  - `model:v02 version:v1.1.0 serial:TC...`
  - `HW:A FW:21.2.1 SerialNo:TCA...`
- Temperature examples:
  - block: `T:30.0 C:27.4 H:120`
  - lid: `T:40.0 C:33.1`
- Lid status example: `Lid:closed`
- Ack markers: `ok` and trailing ` OK`

## Temperature Module Communications

Serial communication is direct G-code over USB.

### Commands We Send

- `M115`: device info
- `M105`: read current/target temperature
- `M104 S<temp>`: set target temperature
- `M18`: deactivate module (stop hold and return to idle behavior)

### Responses We Parse

- Device info example:
  - `serial:TDV21P20210315B01 model:temp_deck_v21 version:v2.1.0`
- Temperature example:
  - `T:none C:25.139`
  - `T:30.0 C:27.2`
- Ack markers:
  - `ok` (module commonly emits two ack lines)

### Status Mapping in GUI

- `idle`: no target and temperature is at idle reference.
- `holding`: current temperature is close to target.
- `marching towards the set temp`: target exists and current is not yet close.
- `returning to idle temp`: no target and current not yet back at idle reference.

## Fixed Output Files

Thermocycler run folder:

- `thermocycler_protocol.yaml`
- `thermocycler_log.csv` (`block_ramp_c_per_s` column is measured ramp speed)
- `thermocycler_temperature_plot.png`

Temperature-module session folder:

- `temperature_module_log.csv`
- `temperature_module_temperature_plot.png`

## Upstream Reference Refresh

Script: `./scripts/update_opentrons_reference.sh`

What it does:

- Downloads selected driver source files from Opentrons `edge` branch.
- Current snapshot set:
  - `api/src/opentrons/drivers/thermocycler/driver.py`
  - `api/src/opentrons/drivers/temp_deck/driver.py`
  - `api/src/opentrons/drivers/utils.py`
- Saves them under `references/opentrons-edge/`.
- Used for comparison and maintenance only.
- Runtime does not import these files.


## Connect to USB devices on WSL

1. Install `usbipd-win` on Windows by running in PowerShell (admin needed)

   ```powershell
   winget install --interactive --exact dorssel.usbipd-win
   ```

2. Restart PowerShell.
3. Plug in the USB device. In PowerShell, run
   ```powershell
   usbipd list
   ```

   As an example, when I ran it on my Surface Laptop Studio 2 connected to a OT Thermocycler 2, the output was
   ```
   Connected:
   BUSID  VID:PID    DEVICE                                                        STATE
   3-2    046d:c52f  USB Input Device                                              Not shared
   3-9    045e:0c53  Surface Camera Front, Surface IR Camera Front, Camera DFU...  Not shared
   3-10   8087:0032  Intel(R) Wireless Bluetooth(R)                                Not shared
   4-2    343c:0000  Љ                                                             Not shared
   4-3    04d8:ed8c  USB Serial Device (COM5)                                      Not shared
   4-4    2717:5019  USB Input Device                                              Not shared
   ```

   The item that we are looking for is `4-3    04d8:ed8c  USB Serial Device (COM5)`.

4. Share the device with Windows USB/IP by running in an admin PowerShell

   ```powe
   usbipd bind --busid <BUSID>
   ```
   where `<BUSID>` can be found from the above `usbipd list` output. In the example above, it is `4-3`.
5. Attach the device to an WSL distribution

   ```powershell
   usbipd attach --wsl --busid <BUSID>
   ```
   You will see something like
   ```
   usbipd: info: Using WSL distribution 'Ubuntu' to attach; the device will be available in all WSL 2 distributions.
   usbipd: info: Loading vhci_hcd module.
   usbipd: info: Detected networking mode 'nat'.
   usbipd: info: Using IP address 172.19.176.1 to reach the host.
   ```

   While attached, the device is unavailable to Windows and becomes available to your WSL 2 distros.

6. In WSL, verify it appeared
   ```bash
   lsusb
   ```

   with example output being

   ```
   Bus 002 Device 001: ID 1d6b:0003 Linux Foundation 3.0 root hub
   Bus 001 Device 002: ID 04d8:ed8c Microchip Technology, Inc. Opentrons Thermocycler
   Bus 001 Device 001: ID 1d6b:0002 Linux Foundation 2.0 root hub
   ```

   Another command you can run is

   ```bash
   dmesg | tail
   ```
   with example output being

   ```
   [821872.263652] vhci_hcd vhci_hcd.0: pdev(0) rhport(0) sockfd(3)
   [821872.263668] vhci_hcd vhci_hcd.0: devid(262147) speed(2) speed_str(full-speed)
   [821872.263886] vhci_hcd vhci_hcd.0: Device attached
   [821872.438350] vhci_hcd: vhci_device speed not set
   [821872.501920] usb 1-1: new full-speed USB device number 2 using vhci_hcd
   [821872.574019] vhci_hcd: vhci_device speed not set
   [821872.638110] usb 1-1: SetAddress Request (2) to port 0
   [821872.761503] cdc_acm 1-1:1.0: ttyACM0: USB ACM device
   [821872.761623] usbcore: registered new interface driver cdc_acm
   [821872.761627] cdc_acm: USB Abstract Control Model driver for USB modems and ISDN adapters
   ```

   Opentrons devices are serial device, so you can also check

   ```bash
   ls /dev/ttyUSB* /dev/ttyACM*
   ```

   In my example, I had no `/dev/ttyUSB*`, and `/dev/ttyACM0`, indicating that it is an CDC ACM serial device.

7. To detach. run in PowerShell

   ```powershell
   usbipd detach --busid <BUSID>
   ```

### What happens at start/unplug

That's completely fine. `usbipd attach` is non-persistent while `usbipd` is just the sharing step and should be persistent (if not, just run it again). So if computer restarts or the USB cord is unplugged and replunged, very likely you just need to rerun `usbipd attach`.

## Hardware
**Opentrons Thermocycler**

Gen 1

100-240V

630W

TCV0220210301A01 (thermocycler)

TCPSV0320210218A01 (power adapter)

**Temperature Module GEN2**

TDV21P20210315B01

**Magnetic Module GEN2**

MDV20P20210306A04

## External references

- `opentrons`: A fresh clone from Opentrons's official GitHub repo (at commit `a72780`. Default branch is `edge`). The latest stable release at this commit is `v8.8.1`, and the latest unstable release is `v9.0.0-alpha.19`.

- `opentrons-fork`: A fork of Opentrons's official GitHub repo under my GitHub account (`whatever60`). Modifications are made on a new branch `gui-fix` on top of `v4.1.1` to make code compatible with the GUI repo.

- `ot_thermocycler_standalone`: A fork of `mtoutai/ot_thermocycler_standalone` under my GitHub account, with the following updates:

  - Renamed `master` to `main` and made `main` the default remote branch.
  - Added `.gitignore`.
  - Built in hyperlinks for `opentrons` packages. The original `mtoutai/ot_thermocycler_standalone` does not have these hyperlinks in place but assumes their existence to work properly.
  - Other code fixes to be able to run it.

  This repo was last updated in 2020. So it must be using a old `opentrons` version, which is not documented. I selected `v4.1.1` based on the tag time and variable names used in this repo after some trial and errors. But obviously, the `opentrons` repo has been evolving fast since then with significant refactoring. So the data IO implementation of this repo is horribly out of date. 


## Why Legacy Needed Hyperlinks (and Why We Do Not)

Legacy standalone pattern:

- Imported Opentrons internal modules directly.
- Needed local hyperlink/symlink paths into a full Opentrons checkout.

Current pattern:

- Implements module serial protocol locally in this package (`thermocycler/io.py`, `temperature_module/io.py`).
- Uses direct G-code command/response transport at runtime.
- Keeps Opentrons source only as optional local reference snapshots.
- No runtime Opentrons repository checkout, no symlink/hyperlink import, and no Opentrons package dependency.
