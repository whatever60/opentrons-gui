const USE_LOCAL_SERIAL = typeof navigator !== "undefined" && "serial" in navigator;
const LOCAL_SERIAL_BAUDRATE = 115200;
const MAX_TELEMETRY_POINTS = 3600;
const TM_STATUS_DELTA = 0.7;
const TC_LID_MOTION_POLL_PAUSE_MS = 12000;
const OPENTRONS_USB_VENDOR_ID = 0x04d8;
const THERMOCYCLER_USB_PRODUCT_ID = 0xed8c;
const TEMPERATURE_MODULE_USB_PRODUCT_ID = 0xee93;

const appState = {
  thermocyclerState: null,
  temperatureModuleState: null,
  thermocyclerTelemetry: [],
  temperatureModuleTelemetry: [],
  tcBrowserDirectoryHandle: null,
  tmBrowserDirectoryHandle: null,
  tcBrowserLogSession: null,
  tmBrowserLogSession: null,
  tcProtocolCurrentFile: "",
  tcProtocolFileHandle: null,
  tcProtocolCanSave: false,
  tcProtocolSteps: [],
  tcCycleGroupCounter: 0,
  tcLocalIo: null,
  tmLocalIo: null,
  tcPollTimer: null,
  tmPollTimer: null,
  tcStopRequested: false,
  tcRunPromise: null,
  tcLastSampleTimestamp: null,
  tcLastBlockCurrent: null,
  tcPollPauseUntilMs: 0,
  tmIdleReference: null,
};

let lastRefreshErrorMessage = "";

function appendLog(message) {
  const logElement = document.getElementById("eventLog");
  const timestamp = new Date().toISOString();
  logElement.textContent = `${timestamp} ${message}\n${logElement.textContent}`;
}

function parseOptionalNumber(valueText) {
  if (valueText.trim() === "") {
    return null;
  }
  const parsed = Number(valueText);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return parsed;
}

function parseThermocyclerRampRate(valueText) {
  const trimmed = valueText.trim();
  if (trimmed === "") {
    return "max";
  }
  if (trimmed.toLowerCase() === "max") {
    return "max";
  }
  const parsed = Number(trimmed);
  if (Number.isNaN(parsed)) {
    return trimmed;
  }
  return parsed;
}

function thermocyclerRampRateInputText(value) {
  if (value === null || value === undefined || value === "") {
    return "max";
  }
  return String(value);
}

function displayValue(value) {
  if (value === null || value === undefined || value === "") {
    return "-";
  }
  return String(value);
}

function parseKeyValues(payload) {
  const values = {};
  const regex = /([A-Za-z]+):([^ \t\r\n]+)/g;
  let match = regex.exec(payload);
  while (match !== null) {
    values[match[1]] = match[2];
    match = regex.exec(payload);
  }
  return values;
}

function parseOptionalNumberToken(valueText) {
  if (valueText === undefined || valueText === null) {
    return null;
  }
  if (String(valueText).toLowerCase() === "none") {
    return null;
  }
  const parsed = Number(valueText);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return parsed;
}

function parseRepeatCount(valueText) {
  const parsed = Number(valueText);
  if (Number.isNaN(parsed)) {
    return 1;
  }
  return Math.max(1, Math.floor(parsed));
}

function inferDeviceTypeFromText(identityText) {
  const text = identityText.toLowerCase();
  if (
    text.includes("temp_deck") ||
    text.includes("tempdeck") ||
    text.includes("temp deck") ||
    text.includes("temperature module") ||
    text.includes("temperature deck") ||
    text.includes("tdv") ||
    text.includes("ee93")
  ) {
    return { device_type: "temperature-module", hint: "temperature module" };
  }
  if (
    text.includes("thermocycler") ||
    text.includes("serial:tc") ||
    text.includes("serialno:tc") ||
    text.includes("tcv") ||
    text.includes("ed8c")
  ) {
    return { device_type: "thermocycler", hint: "thermocycler" };
  }
  return { device_type: "unknown", hint: "unknown" };
}

function formatUsbId(value) {
  if (value === undefined) {
    return "????";
  }
  return value.toString(16).padStart(4, "0");
}

function localPortDescriptor(serialPort) {
  const info = serialPort.getInfo();
  return `usb:${formatUsbId(info.usbVendorId)}:${formatUsbId(info.usbProductId)}`;
}

function localPortLabel(serialPort, hint) {
  return `${localPortDescriptor(serialPort)} (${hint})`;
}

function localPortMatchesUsb(serialPort, vendorId, productId) {
  const info = serialPort.getInfo();
  return info.usbVendorId === vendorId && info.usbProductId === productId;
}

function expectedProductIdForDeviceType(deviceType) {
  if (deviceType === "thermocycler") {
    return THERMOCYCLER_USB_PRODUCT_ID;
  }
  if (deviceType === "temperature-module") {
    return TEMPERATURE_MODULE_USB_PRODUCT_ID;
  }
  return null;
}

async function findGrantedLocalPort(deviceType, preferredDescriptor) {
  const grantedPorts = await navigator.serial.getPorts();
  if (preferredDescriptor !== "") {
    const preferred = grantedPorts.find(
      (port) => localPortDescriptor(port) === preferredDescriptor
    );
    if (preferred !== undefined) {
      return preferred;
    }
  }
  const expectedProductId = expectedProductIdForDeviceType(deviceType);
  if (expectedProductId !== null) {
    const usbMatch = grantedPorts.find((port) =>
      localPortMatchesUsb(port, OPENTRONS_USB_VENDOR_ID, expectedProductId)
    );
    if (usbMatch !== undefined) {
      return usbMatch;
    }
  }
  const inferredMatch = grantedPorts.find(
    (port) => inferDeviceTypeFromText(localPortDescriptor(port)).device_type === deviceType
  );
  if (inferredMatch !== undefined) {
    return inferredMatch;
  }
  return null;
}

async function chooseLocalPortForConnection(deviceType, preferredDescriptor, requestFilters) {
  const grantedPort = await findGrantedLocalPort(deviceType, preferredDescriptor);
  if (grantedPort !== null) {
    return { port: grantedPort, source: "granted" };
  }
  const selectedPort = await navigator.serial.requestPort({ filters: requestFilters });
  return { port: selectedPort, source: "chooser" };
}

async function sleepMs(durationMs) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, durationMs);
  });
}

async function apiGet(path) {
  return requestJson(path, { method: "GET" });
}

async function apiPost(path, payload = null) {
  const request = { method: "POST", headers: { "Content-Type": "application/json" } };
  if (payload !== null) {
    request.body = JSON.stringify(payload);
  }
  return requestJson(path, request);
}

async function apiPut(path, payload) {
  return requestJson(path, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function errorMessageFromUnknown(error) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function readResponseMessage(response) {
  const contentType = response.headers.get("content-type");
  if (contentType !== null && contentType.includes("application/json")) {
    const payload = await response.json();
    if (payload.detail !== undefined) {
      return String(payload.detail);
    }
    return JSON.stringify(payload);
  }
  const text = await response.text();
  if (text.trim() === "") {
    return `${response.status} ${response.statusText}`;
  }
  return text.trim();
}

async function requestJson(path, request) {
  const response = await fetch(path, request);
  if (!response.ok) {
    const message = await readResponseMessage(response);
    throw new Error(message);
  }
  const responseText = await response.text();
  if (responseText.trim() === "") {
    return {};
  }
  return JSON.parse(responseText);
}

function normalizePortEntries(rawPorts) {
  const entries = [];
  rawPorts.forEach((rawEntry) => {
    if (typeof rawEntry === "string") {
      entries.push({
        port: rawEntry,
        device_type: "unknown",
        hint: "unknown",
        label: `${rawEntry} (unknown)`,
      });
      return;
    }
    entries.push({
      port: String(rawEntry.port),
      device_type: String(rawEntry.device_type),
      hint: String(rawEntry.hint),
      label: String(rawEntry.label),
    });
  });
  return entries;
}

function pickPreferredPort(entries, wantedType, fallbackPort) {
  const typedMatch = entries.find((entry) => entry.device_type === wantedType);
  if (typedMatch !== undefined) {
    return typedMatch.port;
  }
  const exactFallback = entries.find((entry) => entry.port === fallbackPort);
  if (exactFallback !== undefined) {
    return exactFallback.port;
  }
  if (entries.length === 0) {
    return "";
  }
  return entries[0].port;
}

function reportActionError(error) {
  appendLog(`Error: ${errorMessageFromUnknown(error)}`);
}

function setThermocyclerSaveVisibility() {
  const saveButton = document.getElementById("tcProtocolSaveButton");
  saveButton.style.display = appState.tcProtocolCanSave ? "inline-block" : "none";
}

function clearThermocyclerLoadedProtocol() {
  appState.tcProtocolCurrentFile = "";
  appState.tcProtocolFileHandle = null;
  appState.tcProtocolCanSave = false;
  document.getElementById("tcProtocolFileInput").value = "";
  setThermocyclerSaveVisibility();
}

function markThermocyclerLoadedProtocol(fileName, fileHandle = null) {
  appState.tcProtocolCurrentFile = fileName;
  appState.tcProtocolFileHandle = fileHandle;
  appState.tcProtocolCanSave = fileName.trim() !== "";
  document.getElementById("tcProtocolFileInput").value = fileName;
  setThermocyclerSaveVisibility();
}

function nextThermocyclerCycleGroup() {
  appState.tcCycleGroupCounter += 1;
  return `cycle-${appState.tcCycleGroupCounter}`;
}

function createDefaultThermocyclerStep(stepIndex) {
  return {
    label: `Step ${stepIndex + 1}`,
    temperature: 95,
    duration: 30,
    repeat: 1,
    ramp_rate: "max",
    cycle_group: null,
  };
}

function renderThermocyclerSteps() {
  const body = document.getElementById("tcStepsBody");
  body.innerHTML = "";
  appState.tcProtocolSteps.forEach((step, index) => {
    const row = document.createElement("tr");
    row.innerHTML = `
      <td>${index + 1}</td>
      <td><input type="text" data-field="label" data-index="${index}" value="${step.label}" /></td>
      <td><input type="number" step="0.1" data-field="temperature" data-index="${index}" value="${step.temperature}" /></td>
      <td><input type="number" step="1" data-field="duration" data-index="${index}" value="${step.duration}" /></td>
      <td><input type="number" min="1" step="1" data-field="repeat" data-index="${index}" value="${step.repeat}" /></td>
      <td><input type="text" data-field="ramp_rate" data-index="${index}" value="${thermocyclerRampRateInputText(step.ramp_rate)}" /></td>
      <td>
        <button type="button" data-action="add-below-step" data-index="${index}">Add Step Below</button>
        <button type="button" data-action="delete-step" data-index="${index}">Delete</button>
      </td>
    `;
    body.appendChild(row);
  });
  body.querySelectorAll("input[data-field]").forEach((input) => {
    input.addEventListener("input", (event) => {
      const element = event.target;
      const index = Number(element.dataset.index);
      const field = element.dataset.field;
      if (field === "label") {
        appState.tcProtocolSteps[index].label = element.value;
        return;
      }
      if (field === "ramp_rate") {
        appState.tcProtocolSteps[index].ramp_rate = parseThermocyclerRampRate(element.value);
        return;
      }
      if (field === "repeat") {
        appState.tcProtocolSteps[index].repeat = parseRepeatCount(element.value);
        return;
      }
      appState.tcProtocolSteps[index][field] = Number(element.value);
    });
  });
  body.querySelectorAll("button[data-action='add-below-step']").forEach((button) => {
    button.addEventListener("click", () => {
      const index = Number(button.dataset.index);
      appState.tcProtocolSteps.splice(index + 1, 0, createDefaultThermocyclerStep(index + 1));
      renderThermocyclerSteps();
    });
  });
  body.querySelectorAll("button[data-action='delete-step']").forEach((button) => {
    button.addEventListener("click", () => {
      const index = Number(button.dataset.index);
      appState.tcProtocolSteps.splice(index, 1);
      if (appState.tcProtocolSteps.length === 0) {
        appState.tcProtocolSteps.push(createDefaultThermocyclerStep(0));
      }
      renderThermocyclerSteps();
    });
  });
}

function appendThermocyclerBuilderRowsFromSchedule(entry, destination) {
  if (entry.type === "step") {
    destination.push({
      label: entry.label === "" ? `Step ${destination.length + 1}` : String(entry.label),
      temperature: Number(entry.temperature),
      duration: Number(entry.duration),
      repeat: 1,
      ramp_rate: parseThermocyclerRampRate(
        entry.ramp_rate === undefined || entry.ramp_rate === null ? "max" : String(entry.ramp_rate)
      ),
      cycle_group: null,
    });
    return;
  }
  const cycleGroup = nextThermocyclerCycleGroup();
  const nestedRows = [];
  entry.steps.forEach((nestedEntry) => {
    appendThermocyclerBuilderRowsFromSchedule(nestedEntry, nestedRows);
  });
  nestedRows.forEach((row) => {
    destination.push({
      label: row.label,
      temperature: row.temperature,
      duration: row.duration,
      repeat: parseRepeatCount(String(entry.repetitions)),
      ramp_rate: row.ramp_rate,
      cycle_group: cycleGroup,
    });
  });
}

function setThermocyclerBuilder(descriptionPayload) {
  document.getElementById("tcMetaNameInput").value = descriptionPayload.metadata.name;
  document.getElementById("tcMetaDescriptionInput").value = descriptionPayload.metadata.description;
  document.getElementById("tcMetaAuthorInput").value = descriptionPayload.metadata.author;
  document.getElementById("tcMetaVersionInput").value = descriptionPayload.metadata.version;
  document.getElementById("tcSettingLidTempInput").value = String(
    descriptionPayload.settings.lid_temperature
  );
  document.getElementById("tcSettingVolumeInput").value = String(descriptionPayload.settings.volume);
  appState.tcProtocolSteps = [];
  appState.tcCycleGroupCounter = 0;
  if (Array.isArray(descriptionPayload.schedule)) {
    descriptionPayload.schedule.forEach((entry) => {
      appendThermocyclerBuilderRowsFromSchedule(entry, appState.tcProtocolSteps);
    });
  } else {
    descriptionPayload.steps.forEach((step, index) => {
      appState.tcProtocolSteps.push({
        label: step.label === "" ? `Step ${index + 1}` : step.label,
        temperature: Number(step.temperature),
        duration: Number(step.duration),
        repeat: 1,
        ramp_rate: parseThermocyclerRampRate(
          step.ramp_rate === undefined || step.ramp_rate === null ? "max" : String(step.ramp_rate)
        ),
        cycle_group: null,
      });
    });
  }
  if (appState.tcProtocolSteps.length === 0) {
    appState.tcProtocolSteps.push(createDefaultThermocyclerStep(0));
  }
  renderThermocyclerSteps();
}

function readThermocyclerBuilder() {
  const metadata = {
    name: document.getElementById("tcMetaNameInput").value,
    description: document.getElementById("tcMetaDescriptionInput").value,
    author: document.getElementById("tcMetaAuthorInput").value,
    version: document.getElementById("tcMetaVersionInput").value,
  };
  const settings = {
    lid_temperature: Number(document.getElementById("tcSettingLidTempInput").value),
    volume: Number(document.getElementById("tcSettingVolumeInput").value),
  };
  const steps = appState.tcProtocolSteps.map((step, index) => ({
    label: step.label === "" ? `Step ${index + 1}` : step.label,
    temperature: Number(step.temperature),
    duration: Number(step.duration),
    repeat: parseRepeatCount(String(step.repeat)),
    ramp_rate: parseThermocyclerRampRate(
      step.ramp_rate === undefined || step.ramp_rate === null ? "max" : String(step.ramp_rate)
    ),
    cycle_group: step.cycle_group,
  }));
  return {
    metadata,
    settings,
    steps,
  };
}

function yamlQuoted(value) {
  return JSON.stringify(String(value));
}

function appendYamlStep(lines, prefix, step) {
  lines.push(`${prefix}- type: step`);
  lines.push(`${prefix}  label: ${yamlQuoted(step.label)}`);
  lines.push(`${prefix}  temperature: ${step.temperature}`);
  lines.push(`${prefix}  duration: ${step.duration}`);
  if (typeof step.ramp_rate === "number") {
    lines.push(`${prefix}  ramp_rate: ${step.ramp_rate}`);
  } else {
    lines.push(`${prefix}  ramp_rate: ${yamlQuoted(step.ramp_rate)}`);
  }
}

function buildThermocyclerProtocolYaml() {
  const protocol = readThermocyclerBuilder();
  const lines = [
    "metadata:",
    `  name: ${yamlQuoted(protocol.metadata.name)}`,
    `  description: ${yamlQuoted(protocol.metadata.description)}`,
    `  author: ${yamlQuoted(protocol.metadata.author)}`,
    `  version: ${yamlQuoted(protocol.metadata.version)}`,
    "",
    "settings:",
    `  lid_temperature: ${protocol.settings.lid_temperature}`,
    `  volume: ${protocol.settings.volume}`,
    "",
    "schedule:",
  ];

  let index = 0;
  while (index < protocol.steps.length) {
    const step = protocol.steps[index];
    const repeat = parseRepeatCount(String(step.repeat));
    const cycleGroup = step.cycle_group;
    if (repeat > 1) {
      const cycleSteps = [step];
      if (cycleGroup !== null) {
        let cursor = index + 1;
        while (cursor < protocol.steps.length) {
          const nextStep = protocol.steps[cursor];
          if (nextStep.cycle_group !== cycleGroup) {
            break;
          }
          if (parseRepeatCount(String(nextStep.repeat)) !== repeat) {
            break;
          }
          cycleSteps.push(nextStep);
          cursor += 1;
        }
        index = cursor;
      } else {
        index += 1;
      }
      lines.push("  - type: cycle");
      lines.push(`    repetitions: ${repeat}`);
      lines.push("    steps:");
      cycleSteps.forEach((cycleStep) => {
        appendYamlStep(lines, "      ", cycleStep);
      });
      continue;
    }
    appendYamlStep(lines, "  ", step);
    index += 1;
  }
  return `${lines.join("\n")}\n`;
}

async function loadTemplateIntoThermocyclerBuilder() {
  const template = await apiGet("/api/thermocycler/protocol-template");
  const description = await apiPost("/api/thermocycler/protocols/describe", {
    content: template.content,
  });
  setThermocyclerBuilder(description);
  clearThermocyclerLoadedProtocol();
}

async function readLocalProtocolFile(fileHandle) {
  const file = await fileHandle.getFile();
  return file.text();
}

async function writeLocalProtocolFile(fileHandle, content) {
  const writable = await fileHandle.createWritable();
  await writable.write(content);
  await writable.close();
}

async function chooseLocalProtocolOpenFile() {
  if (typeof window.showOpenFilePicker !== "function") {
    throw new Error("File open dialog is unavailable in this browser.");
  }
  const handles = await window.showOpenFilePicker({
    multiple: false,
    types: [
      {
        description: "YAML protocol files",
        accept: { "application/x-yaml": [".yaml", ".yml"], "text/yaml": [".yaml", ".yml"] },
      },
    ],
  });
  return handles[0];
}

async function chooseLocalProtocolSaveFile(suggestedName) {
  if (typeof window.showSaveFilePicker !== "function") {
    throw new Error("File save dialog is unavailable in this browser.");
  }
  return window.showSaveFilePicker({
    suggestedName,
    types: [
      {
        description: "YAML protocol files",
        accept: { "application/x-yaml": [".yaml"], "text/yaml": [".yaml"] },
      },
    ],
  });
}

function csvEscape(value) {
  const text = value === null || value === undefined ? "None" : String(value);
  if (text.includes(",") || text.includes("\"") || text.includes("\n")) {
    return `"${text.replaceAll("\"", "\"\"")}"`;
  }
  return text;
}

function formatTimestamp(epochSeconds) {
  const date = new Date(epochSeconds * 1000);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  const second = String(date.getSeconds()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:${minute}:${second}`;
}

function buildThermocyclerCsv(points) {
  const header =
    "timestamp,block_current,block_target,block_hold,block_ramp_c_per_s,lid_current,lid_target,lid_status,run_status,step_index,step_label\n";
  const rows = points.map((point) =>
    [
      formatTimestamp(point.timestamp),
      csvEscape(point.block_current),
      csvEscape(point.block_target),
      csvEscape(point.block_hold),
      csvEscape(point.block_ramp_c_per_s),
      csvEscape(point.lid_current),
      csvEscape(point.lid_target),
      csvEscape(point.lid_status),
      csvEscape(point.run_status),
      csvEscape(point.step_index),
      csvEscape(point.step_label),
    ].join(",")
  );
  return `${header}${rows.join("\n")}${rows.length === 0 ? "" : "\n"}`;
}

function buildTemperatureModuleCsv(points) {
  const header = "timestamp,current_temp,target_temp,status\n";
  const rows = points.map((point) =>
    [
      formatTimestamp(point.timestamp),
      csvEscape(point.current_temp),
      csvEscape(point.target_temp),
      csvEscape(point.status),
    ].join(",")
  );
  return `${header}${rows.join("\n")}${rows.length === 0 ? "" : "\n"}`;
}

async function writeTextFileToDirectory(directoryHandle, fileName, content) {
  const fileHandle = await directoryHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(content);
  await writable.close();
}

async function writeBlobFileToDirectory(directoryHandle, fileName, blob) {
  const fileHandle = await directoryHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();
}

async function canvasToPngBlob(canvas) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      resolve(blob);
    }, "image/png");
  });
}

async function finalizeThermocyclerBrowserLog(currentRunStatus) {
  if (appState.tcBrowserLogSession === null) {
    return;
  }
  const session = appState.tcBrowserLogSession;
  appState.tcBrowserLogSession = null;
  try {
    const telemetry = appState.thermocyclerTelemetry.slice(session.telemetryStartIndex);
    const csvContent = buildThermocyclerCsv(telemetry);
    await writeTextFileToDirectory(
      session.directoryHandle,
      "thermocycler_protocol.yaml",
      session.protocolText
    );
    await writeTextFileToDirectory(session.directoryHandle, "thermocycler_log.csv", csvContent);
    const chartCanvas = document.getElementById("tcChart");
    const chartBlob = await canvasToPngBlob(chartCanvas);
    if (chartBlob !== null) {
      await writeBlobFileToDirectory(
        session.directoryHandle,
        "thermocycler_temperature_plot.png",
        chartBlob
      );
    }
    appendLog(
      `Thermocycler browser log saved to ${session.directoryHandle.name} (status: ${currentRunStatus}).`
    );
  } catch (error) {
    reportActionError(error);
  }
}

async function finalizeTemperatureModuleBrowserLog(currentStatus) {
  if (appState.tmBrowserLogSession === null) {
    return;
  }
  const session = appState.tmBrowserLogSession;
  appState.tmBrowserLogSession = null;
  try {
    const telemetry = appState.temperatureModuleTelemetry.slice(session.telemetryStartIndex);
    const csvContent = buildTemperatureModuleCsv(telemetry);
    await writeTextFileToDirectory(
      session.directoryHandle,
      "temperature_module_log.csv",
      csvContent
    );
    const chartCanvas = document.getElementById("tmChart");
    const chartBlob = await canvasToPngBlob(chartCanvas);
    if (chartBlob !== null) {
      await writeBlobFileToDirectory(
        session.directoryHandle,
        "temperature_module_temperature_plot.png",
        chartBlob
      );
    }
    appendLog(
      `Temperature module browser log saved to ${session.directoryHandle.name} (status: ${currentStatus}).`
    );
  } catch (error) {
    reportActionError(error);
  }
}

function toFiniteNumber(value) {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = Number(value);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return parsed;
}

function prepareChartCanvas(canvasId) {
  const canvas = document.getElementById(canvasId);
  if (canvas === null) {
    return null;
  }
  const rect = canvas.getBoundingClientRect();
  const rectWidth = Number(rect.width);
  const widthCss = Number.isFinite(rectWidth) && rectWidth > 0 ? Math.max(320, Math.floor(rectWidth)) : 320;
  const heightCss = 320;
  const dprRaw = Number(window.devicePixelRatio || 1);
  const dpr = Number.isFinite(dprRaw) && dprRaw > 0 ? dprRaw : 1;
  const widthPx = Math.floor(widthCss * dpr);
  const heightPx = Math.floor(heightCss * dpr);
  if (canvas.width !== widthPx || canvas.height !== heightPx) {
    canvas.width = widthPx;
    canvas.height = heightPx;
  }
  const context = canvas.getContext("2d");
  if (context === null) {
    return null;
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, widthCss, heightCss);
  return { context, widthCss, heightCss };
}

function drawSeries(context, points, scaleX, scaleY, color) {
  context.strokeStyle = color;
  context.lineWidth = 2.1;
  context.beginPath();
  let hasPoint = false;
  points.forEach((point) => {
    const x = scaleX(point.x);
    const y = scaleY(point.y);
    if (!hasPoint) {
      context.moveTo(x, y);
      hasPoint = true;
      return;
    }
    context.lineTo(x, y);
  });
  if (hasPoint) {
    context.stroke();
  }
  if (points.length === 1) {
    const only = points[0];
    context.fillStyle = color;
    context.beginPath();
    context.arc(scaleX(only.x), scaleY(only.y), 3.2, 0, Math.PI * 2);
    context.fill();
  }
}

function drawLineChart(canvasId, xValues, yPrimary, ySecondary, primaryColor, secondaryColor) {
  const prepared = prepareChartCanvas(canvasId);
  if (prepared === null) {
    return;
  }
  const context = prepared.context;
  const width = prepared.widthCss;
  const height = prepared.heightCss;
  const margin = { left: 54, right: 18, top: 14, bottom: 34 };
  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;

  const primaryPoints = [];
  const secondaryPoints = [];
  for (let index = 0; index < xValues.length; index += 1) {
    const x = toFiniteNumber(xValues[index]);
    const y1 = toFiniteNumber(yPrimary[index]);
    if (x !== null && y1 !== null) {
      primaryPoints.push({ x, y: y1 });
    }
    if (ySecondary !== null) {
      const y2 = toFiniteNumber(ySecondary[index]);
      if (x !== null && y2 !== null) {
        secondaryPoints.push({ x, y: y2 });
      }
    }
  }
  const allPoints = primaryPoints.concat(secondaryPoints);
  if (allPoints.length === 0) {
    context.fillStyle = "#8a806f";
    context.font = "12px IBM Plex Sans, sans-serif";
    context.fillText("No telemetry yet", margin.left + 6, margin.top + 20);
    return;
  }

  let minX = allPoints[0].x;
  let maxX = allPoints[0].x;
  let minY = allPoints[0].y;
  let maxY = allPoints[0].y;
  allPoints.forEach((point) => {
    minX = Math.min(minX, point.x);
    maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
  });
  if (maxX <= minX) {
    maxX = minX + 1;
  }
  if (maxY <= minY) {
    maxY = minY + 1;
  }
  const yPadding = Math.max(1, (maxY - minY) * 0.12);
  minY -= yPadding;
  maxY += yPadding;

  function scaleX(value) {
    return margin.left + ((value - minX) / (maxX - minX)) * plotWidth;
  }

  function scaleY(value) {
    return margin.top + (1 - (value - minY) / (maxY - minY)) * plotHeight;
  }

  context.strokeStyle = "#e2dccc";
  context.lineWidth = 1;
  const horizontalTicks = 6;
  const verticalTicks = 8;
  for (let tick = 0; tick <= horizontalTicks; tick += 1) {
    const ratio = tick / horizontalTicks;
    const y = margin.top + ratio * plotHeight;
    context.beginPath();
    context.moveTo(margin.left, y);
    context.lineTo(width - margin.right, y);
    context.stroke();
  }
  for (let tick = 0; tick <= verticalTicks; tick += 1) {
    const ratio = tick / verticalTicks;
    const x = margin.left + ratio * plotWidth;
    context.beginPath();
    context.moveTo(x, margin.top);
    context.lineTo(x, height - margin.bottom);
    context.stroke();
  }

  context.strokeStyle = "#9d9380";
  context.lineWidth = 1.2;
  context.beginPath();
  context.moveTo(margin.left, margin.top);
  context.lineTo(margin.left, height - margin.bottom);
  context.lineTo(width - margin.right, height - margin.bottom);
  context.stroke();

  context.fillStyle = "#756e60";
  context.font = "12px IBM Plex Sans, sans-serif";
  context.textAlign = "right";
  for (let tick = 0; tick <= horizontalTicks; tick += 1) {
    const ratio = tick / horizontalTicks;
    const value = maxY - ratio * (maxY - minY);
    const y = margin.top + ratio * plotHeight;
    context.fillText(value.toFixed(1), margin.left - 8, y + 4);
  }
  context.textAlign = "center";
  const startLabel = "0s";
  const elapsedSeconds = Math.max(0, maxX - minX);
  const endLabel = `${Math.round(elapsedSeconds)}s`;
  context.fillText(startLabel, margin.left, height - 10);
  context.fillText(endLabel, width - margin.right, height - 10);
  context.fillText("Time (s)", margin.left + plotWidth / 2, height - 10);

  drawSeries(context, primaryPoints, scaleX, scaleY, primaryColor);
  if (ySecondary !== null && secondaryPoints.length > 0) {
    drawSeries(context, secondaryPoints, scaleX, scaleY, secondaryColor);
  }
}

function renderThermocyclerState(state) {
  document.getElementById("tcConnected").textContent = String(state.connected);
  document.getElementById("tcPort").textContent = displayValue(state.port);
  document.getElementById("tcModel").textContent = displayValue(state.model);
  document.getElementById("tcVersion").textContent = displayValue(state.version);
  document.getElementById("tcSerial").textContent = displayValue(state.serial);
  document.getElementById("tcLidStatus").textContent = state.lid_status;
  document.getElementById("tcBlockCurrent").textContent = displayValue(state.block_current);
  document.getElementById("tcBlockTarget").textContent = displayValue(state.block_target);
  document.getElementById("tcBlockRampMeasured").textContent = displayValue(state.block_ramp_c_per_s);
  document.getElementById("tcLidCurrent").textContent = displayValue(state.lid_current);
  document.getElementById("tcLidTarget").textContent = displayValue(state.lid_target);
  document.getElementById("tcRunStatus").textContent = state.run_status;
  let runLogText = state.run_log_directory;
  if (runLogText === "" && appState.tcBrowserLogSession !== null) {
    runLogText = `[browser] ${appState.tcBrowserLogSession.directoryHandle.name}`;
  }
  if (runLogText === "") {
    runLogText = "-";
  }
  document.getElementById("tcRunLogDir").textContent = runLogText;
}

function renderTemperatureModuleState(state) {
  document.getElementById("tmConnected").textContent = String(state.connected);
  document.getElementById("tmPort").textContent = displayValue(state.port);
  document.getElementById("tmModel").textContent = displayValue(state.model);
  document.getElementById("tmVersion").textContent = displayValue(state.version);
  document.getElementById("tmSerial").textContent = displayValue(state.serial);
  document.getElementById("tmStatus").textContent = state.status;
  document.getElementById("tmCurrentTemp").textContent = displayValue(state.current_temp);
  document.getElementById("tmTargetTemp").textContent = displayValue(state.target_temp);
  document.getElementById("tmControlTargetTemp").textContent = displayValue(state.control_target_temp);
  document.getElementById("tmSessionActive").textContent = String(state.session_active);
  let logText = state.log_directory;
  if (logText === "" && appState.tmBrowserLogSession !== null) {
    logText = `[browser] ${appState.tmBrowserLogSession.directoryHandle.name}`;
  }
  if (logText === "") {
    logText = "-";
  }
  document.getElementById("tmLogDir").textContent = logText;
}

function renderCharts() {
  try {
    const tcX = appState.thermocyclerTelemetry.map((point) => point.timestamp);
    const tcYBlock = appState.thermocyclerTelemetry.map((point) => point.block_current);
    const tcYLid = appState.thermocyclerTelemetry.map((point) => point.lid_current);
    drawLineChart("tcChart", tcX, tcYBlock, tcYLid, "#c94f2d", "#2f7a74");

    const tmX = appState.temperatureModuleTelemetry.map((point) => point.timestamp);
    const tmY = appState.temperatureModuleTelemetry.map((point) => point.current_temp);
    drawLineChart("tmChart", tmX, tmY, null, "#2f7a74", "#2f7a74");
  } catch (_error) {}
}

async function refreshState() {
  if (USE_LOCAL_SERIAL) {
    renderAllLocalState();
    return;
  }
  const data = await apiGet("/api/state");
  const previousThermocyclerState = appState.thermocyclerState;
  const previousTemperatureModuleState = appState.temperatureModuleState;
  appState.thermocyclerTelemetry = data.thermocycler_telemetry;
  appState.temperatureModuleTelemetry = data.temperature_module_telemetry;
  appState.thermocyclerState = data.thermocycler_state;
  appState.temperatureModuleState = data.temperature_module_state;
  renderThermocyclerState(data.thermocycler_state);
  renderTemperatureModuleState(data.temperature_module_state);
  renderCharts();
  if (
    previousThermocyclerState !== null &&
    previousThermocyclerState.run_status === "running" &&
    data.thermocycler_state.run_status !== "running"
  ) {
    await finalizeThermocyclerBrowserLog(data.thermocycler_state.run_status);
  }
  if (
    previousTemperatureModuleState !== null &&
    previousTemperatureModuleState.session_active &&
    !data.temperature_module_state.session_active
  ) {
    await finalizeTemperatureModuleBrowserLog(data.temperature_module_state.status);
  }
}

async function refreshPorts() {
  if (USE_LOCAL_SERIAL) {
    await refreshPortsLocal();
    return;
  }
  const data = await apiGet("/api/ports");
  const entries = normalizePortEntries(data.ports);
  const labels = entries.map((entry) => entry.label);
  document.getElementById("portsSummary").textContent = labels.join(", ");
  const tcSelect = document.getElementById("tcPortSelect");
  const tmSelect = document.getElementById("tmPortSelect");
  tcSelect.innerHTML = "";
  tmSelect.innerHTML = "";
  entries.forEach((entry) => {
    const tcOption = document.createElement("option");
    tcOption.value = entry.port;
    tcOption.textContent = entry.label;
    tcSelect.appendChild(tcOption);
    const tmOption = document.createElement("option");
    tmOption.value = entry.port;
    tmOption.textContent = entry.label;
    tmSelect.appendChild(tmOption);
  });
  const tcPort = pickPreferredPort(entries, "thermocycler", "/dev/ttyACM0");
  const tmPort = pickPreferredPort(entries, "temperature-module", "/dev/ttyACM1");
  if (tcPort !== "") {
    tcSelect.value = tcPort;
  }
  if (tmPort !== "") {
    tmSelect.value = tmPort;
  }
}

async function refreshThermocyclerProtocols() {
  if (USE_LOCAL_SERIAL) {
    return;
  }
  if (appState.tcProtocolCurrentFile === "") {
    return;
  }
  const data = await apiGet("/api/thermocycler/protocols");
  if (!data.files.includes(appState.tcProtocolCurrentFile)) {
    clearThermocyclerLoadedProtocol();
    appendLog("Previously loaded thermocycler protocol is no longer available on server.");
  }
}

async function maybeConfirmLogDirectory(pathValue) {
  const analysis = await apiPost("/api/logs/check-folder", { path: pathValue });
  if (analysis.is_file) {
    appendLog("Selected path is a file. Please use a directory.");
    return false;
  }
  if (analysis.requires_confirmation) {
    return window.confirm(
      `Log directory overlaps a previous path:\n` +
        `${analysis.normalized_path}\n` +
        `Overlaps with:\n` +
        `${analysis.overlap_path}\n` +
        `Reuse this folder?`
    );
  }
  return true;
}

async function chooseDirectory() {
  if (typeof window.showDirectoryPicker === "function") {
    try {
      const directoryHandle = await window.showDirectoryPicker({ mode: "readwrite" });
      return { kind: "browser", directoryHandle };
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return null;
      }
      appendLog(`Browser folder picker unavailable: ${errorMessageFromUnknown(error)}`);
    }
  }
  if (USE_LOCAL_SERIAL) {
    throw new Error(
      "Folder picker is unavailable in this browser. Use a Chromium browser with File System Access support."
    );
  }
  const data = await apiPost("/api/logs/select-folder");
  if (data.path === "") {
    return null;
  }
  return { kind: "server", path: data.path };
}

function emptyThermocyclerState() {
  return {
    connected: false,
    port: "",
    model: "",
    version: "",
    serial: "",
    block_current: null,
    block_target: null,
    block_hold: null,
    block_ramp_c_per_s: null,
    lid_current: null,
    lid_target: null,
    lid_status: "unknown",
    run_status: "idle",
    run_name: "",
    run_log_directory: "",
    current_step_index: 0,
    current_step_label: "",
    total_steps: 0,
  };
}

function emptyTemperatureModuleState() {
  return {
    connected: false,
    port: "",
    model: "",
    version: "",
    serial: "",
    current_temp: null,
    target_temp: null,
    control_target_temp: null,
    status: "idle",
    session_active: false,
    log_directory: "",
  };
}

function assertLocalSerialAvailable() {
  if (!USE_LOCAL_SERIAL) {
    throw new Error("Browser serial API is unavailable. Use a Chromium browser over https or localhost.");
  }
}

function createLocalSerialIo(serialPort, terminator) {
  return {
    port: serialPort,
    terminator,
    writer: null,
    reader: null,
    decodePipePromise: null,
    readLoopPromise: null,
    lineBuffer: "",
    lineQueue: [],
    lineWaiters: [],
    commandChain: Promise.resolve(),
  };
}

function resolveLocalLine(io, line) {
  if (io.lineWaiters.length > 0) {
    const waiter = io.lineWaiters.shift();
    clearTimeout(waiter.timeoutId);
    waiter.resolve(line);
    return;
  }
  io.lineQueue.push(line);
}

function rejectAllLocalWaiters(io, message) {
  while (io.lineWaiters.length > 0) {
    const waiter = io.lineWaiters.shift();
    clearTimeout(waiter.timeoutId);
    waiter.reject(new Error(message));
  }
}

async function openLocalSerialIo(serialPort, terminator) {
  const io = createLocalSerialIo(serialPort, terminator);
  await serialPort.open({ baudRate: LOCAL_SERIAL_BAUDRATE });
  io.writer = serialPort.writable.getWriter();
  const textDecoder = new TextDecoderStream();
  io.decodePipePromise = serialPort.readable.pipeTo(textDecoder.writable).catch(() => null);
  io.reader = textDecoder.readable.getReader();
  io.readLoopPromise = (async () => {
    while (true) {
      const packet = await io.reader.read();
      if (packet.done) {
        break;
      }
      io.lineBuffer += packet.value;
      while (true) {
        const newlineIndex = io.lineBuffer.indexOf("\n");
        if (newlineIndex === -1) {
          break;
        }
        const line = io.lineBuffer.slice(0, newlineIndex).replace(/\r/g, "").trim();
        io.lineBuffer = io.lineBuffer.slice(newlineIndex + 1);
        if (line === "") {
          continue;
        }
        resolveLocalLine(io, line);
      }
    }
  })().catch(() => null);
  return io;
}

async function closeLocalSerialIo(io) {
  if (io === null) {
    return;
  }
  rejectAllLocalWaiters(io, "Serial connection closed.");
  if (io.reader !== null) {
    try {
      await io.reader.cancel();
    } catch (_error) {}
    io.reader.releaseLock();
  }
  if (io.writer !== null) {
    try {
      await io.writer.close();
    } catch (_error) {}
    io.writer.releaseLock();
  }
  try {
    await io.port.close();
  } catch (_error) {}
  if (io.readLoopPromise !== null) {
    await io.readLoopPromise;
  }
  if (io.decodePipePromise !== null) {
    await io.decodePipePromise;
  }
}

async function nextLocalLine(io, timeoutMs) {
  if (io.lineQueue.length > 0) {
    return io.lineQueue.shift();
  }
  return new Promise((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      reject(new Error("Timed out waiting for serial response."));
    }, timeoutMs);
    io.lineWaiters.push({ resolve, reject, timeoutId });
  });
}

function dropQueuedAckLines(io) {
  while (io.lineQueue.length > 0) {
    const line = io.lineQueue[0];
    if (line.toLowerCase() !== "ok") {
      break;
    }
    io.lineQueue.shift();
  }
}

async function localSendCommand(io, command, timeoutMs = 5000) {
  const executeCommand = async () => {
    dropQueuedAckLines(io);
    await io.writer.write(new TextEncoder().encode(`${command}${io.terminator}`));
    const payloadLines = [];
    while (true) {
      const line = await nextLocalLine(io, timeoutMs);
      const normalized = String(line).trim();
      if (normalized.toLowerCase() === "ok") {
        dropQueuedAckLines(io);
        return payloadLines.join(" ");
      }
      if (normalized.endsWith(" OK")) {
        const body = normalized.slice(0, -3).trim();
        if (body !== "") {
          payloadLines.push(body);
        }
        dropQueuedAckLines(io);
        return payloadLines.join(" ");
      }
      payloadLines.push(normalized);
    }
  };
  io.commandChain = io.commandChain
    .catch(() => null)
    .then(executeCommand);
  return io.commandChain;
}

function resetThermocyclerLocalState() {
  appState.thermocyclerState = emptyThermocyclerState();
  appState.tcLastSampleTimestamp = null;
  appState.tcLastBlockCurrent = null;
  appState.tcPollPauseUntilMs = 0;
  if (appState.tcPollTimer !== null) {
    window.clearInterval(appState.tcPollTimer);
    appState.tcPollTimer = null;
  }
}

function pauseThermocyclerPollingForLidMotion() {
  appState.tcPollPauseUntilMs = Date.now() + TC_LID_MOTION_POLL_PAUSE_MS;
}

function resetTemperatureModuleLocalState() {
  appState.temperatureModuleState = emptyTemperatureModuleState();
  appState.tmIdleReference = null;
  if (appState.tmPollTimer !== null) {
    window.clearInterval(appState.tmPollTimer);
    appState.tmPollTimer = null;
  }
}

function appendTelemetryWithLimit(list, point) {
  list.push(point);
  if (list.length > MAX_TELEMETRY_POINTS) {
    list.splice(0, list.length - MAX_TELEMETRY_POINTS);
  }
}

async function readThermocyclerDeviceInfoLocal(io) {
  const payload = await localSendCommand(io, "M115");
  const values = parseKeyValues(payload);
  let model = "";
  let version = "";
  let serial = "";
  if ("model" in values) {
    model = values.model;
    version = values.version;
    serial = values.serial;
  } else {
    model = values.HW;
    version = values.FW;
    serial = values.SerialNo;
  }
  const identity = inferDeviceTypeFromText(`${payload} ${model} ${serial}`);
  return { model, version, serial, identity };
}

async function readTemperatureModuleDeviceInfoLocal(io) {
  const payload = await localSendCommand(io, "M115");
  const values = parseKeyValues(payload);
  const model = values.model;
  const version = values.version;
  const serial = values.serial;
  const identity = inferDeviceTypeFromText(`${payload} ${model} ${serial}`);
  return { model, version, serial, identity };
}

function renderAllLocalState() {
  renderThermocyclerState(appState.thermocyclerState);
  renderTemperatureModuleState(appState.temperatureModuleState);
  renderCharts();
}

async function sampleThermocyclerLocal() {
  if (appState.tcLocalIo === null || appState.thermocyclerState === null) {
    return;
  }
  const platePayload = await localSendCommand(appState.tcLocalIo, "M105");
  const lidPayload = await localSendCommand(appState.tcLocalIo, "M141");
  const lidStatusPayload = await localSendCommand(appState.tcLocalIo, "M119");
  const plate = parseKeyValues(platePayload);
  const lid = parseKeyValues(lidPayload);
  const lidStatus = parseKeyValues(lidStatusPayload);
  const timestampSeconds = Date.now() / 1000;
  const blockCurrent = parseOptionalNumberToken(plate.C);
  const blockTarget = parseOptionalNumberToken(plate.T);
  const blockHold = parseOptionalNumberToken(plate.H);
  let measuredRamp = null;
  if (
    blockCurrent !== null &&
    appState.tcLastSampleTimestamp !== null &&
    appState.tcLastBlockCurrent !== null
  ) {
    const elapsed = timestampSeconds - appState.tcLastSampleTimestamp;
    if (elapsed > 0) {
      measuredRamp = Math.abs(blockCurrent - appState.tcLastBlockCurrent) / elapsed;
    }
  }
  appState.tcLastSampleTimestamp = timestampSeconds;
  appState.tcLastBlockCurrent = blockCurrent;
  appState.thermocyclerState.block_current = blockCurrent;
  appState.thermocyclerState.block_target = blockTarget;
  appState.thermocyclerState.block_hold = blockHold;
  appState.thermocyclerState.block_ramp_c_per_s = measuredRamp;
  appState.thermocyclerState.lid_current = parseOptionalNumberToken(lid.C);
  appState.thermocyclerState.lid_target = parseOptionalNumberToken(lid.T);
  if ("Lid" in lidStatus) {
    appState.thermocyclerState.lid_status = String(lidStatus.Lid).toLowerCase();
  }
  appendTelemetryWithLimit(appState.thermocyclerTelemetry, {
    timestamp: timestampSeconds,
    block_current: appState.thermocyclerState.block_current,
    block_target: appState.thermocyclerState.block_target,
    block_hold: appState.thermocyclerState.block_hold,
    block_ramp_c_per_s: appState.thermocyclerState.block_ramp_c_per_s,
    lid_current: appState.thermocyclerState.lid_current,
    lid_target: appState.thermocyclerState.lid_target,
    lid_status: appState.thermocyclerState.lid_status,
    run_status: appState.thermocyclerState.run_status,
    step_index: appState.thermocyclerState.current_step_index,
    step_label: appState.thermocyclerState.current_step_label,
  });
  renderAllLocalState();
}

function updateTemperatureModuleStatusLocal() {
  const state = appState.temperatureModuleState;
  if (state.current_temp === null) {
    state.status = "idle";
    return;
  }
  if (appState.tmIdleReference === null) {
    appState.tmIdleReference = state.current_temp;
  }
  if (state.target_temp === null) {
    const difference = Math.abs(state.current_temp - appState.tmIdleReference);
    if (difference < TM_STATUS_DELTA) {
      state.status = "idle";
      appState.tmIdleReference = state.current_temp;
    } else {
      state.status = "returning to idle temp";
    }
    return;
  }
  const difference = Math.abs(state.target_temp - state.current_temp);
  if (difference < TM_STATUS_DELTA) {
    state.status = "holding";
  } else {
    state.status = "marching towards the set temp";
  }
}

async function sampleTemperatureModuleLocal() {
  if (appState.tmLocalIo === null || appState.temperatureModuleState === null) {
    return;
  }
  const payload = await localSendCommand(appState.tmLocalIo, "M105");
  const values = parseKeyValues(payload);
  appState.temperatureModuleState.current_temp = parseOptionalNumberToken(values.C);
  appState.temperatureModuleState.target_temp = parseOptionalNumberToken(values.T);
  updateTemperatureModuleStatusLocal();
  appendTelemetryWithLimit(appState.temperatureModuleTelemetry, {
    timestamp: Date.now() / 1000,
    current_temp: appState.temperatureModuleState.current_temp,
    target_temp: appState.temperatureModuleState.target_temp,
    status: appState.temperatureModuleState.status,
  });
  renderAllLocalState();
}

async function connectThermocyclerLocal() {
  assertLocalSerialAvailable();
  if (appState.tcLocalIo !== null) {
    await disconnectThermocyclerLocal();
  }
  const preferredDescriptor = document.getElementById("tcPortSelect").value;
  const selected = await chooseLocalPortForConnection(
    "thermocycler",
    preferredDescriptor,
    [{ usbVendorId: OPENTRONS_USB_VENDOR_ID, usbProductId: THERMOCYCLER_USB_PRODUCT_ID }]
  );
  const selectedPort = selected.port;
  const io = await openLocalSerialIo(selectedPort, "\r\n");
  const info = await readThermocyclerDeviceInfoLocal(io);
  if (info.identity.device_type !== "thermocycler") {
    await closeLocalSerialIo(io);
    throw new Error("Selected device is not a thermocycler.");
  }
  appState.tcLocalIo = io;
  appState.thermocyclerState = emptyThermocyclerState();
  appState.thermocyclerState.connected = true;
  appState.thermocyclerState.port = localPortLabel(selectedPort, info.identity.hint);
  appState.thermocyclerState.model = info.model;
  appState.thermocyclerState.version = info.version;
  appState.thermocyclerState.serial = info.serial;
  if (selected.source === "granted") {
    appendLog("Thermocycler auto-selected from granted local devices.");
  }
  if (appState.tcPollTimer !== null) {
    window.clearInterval(appState.tcPollTimer);
  }
  appState.tcPollTimer = window.setInterval(async () => {
    try {
      if (Date.now() < appState.tcPollPauseUntilMs) {
        return;
      }
      await sampleThermocyclerLocal();
    } catch (error) {
      reportActionError(error);
    }
  }, 1000);
  await sampleThermocyclerLocal();
  renderAllLocalState();
  await refreshPorts();
}

async function disconnectThermocyclerLocal() {
  if (appState.tcRunPromise !== null) {
    appState.tcStopRequested = true;
    await appState.tcRunPromise;
  }
  if (appState.tcPollTimer !== null) {
    window.clearInterval(appState.tcPollTimer);
    appState.tcPollTimer = null;
  }
  await closeLocalSerialIo(appState.tcLocalIo);
  appState.tcLocalIo = null;
  resetThermocyclerLocalState();
  renderAllLocalState();
  await refreshPorts();
}

async function connectTemperatureModuleLocal() {
  assertLocalSerialAvailable();
  if (appState.tmLocalIo !== null) {
    await disconnectTemperatureModuleLocal();
  }
  const preferredDescriptor = document.getElementById("tmPortSelect").value;
  const selected = await chooseLocalPortForConnection(
    "temperature-module",
    preferredDescriptor,
    [{ usbVendorId: OPENTRONS_USB_VENDOR_ID, usbProductId: TEMPERATURE_MODULE_USB_PRODUCT_ID }]
  );
  const selectedPort = selected.port;
  const io = await openLocalSerialIo(selectedPort, "\r\n\r\n");
  const info = await readTemperatureModuleDeviceInfoLocal(io);
  if (info.identity.device_type !== "temperature-module") {
    await closeLocalSerialIo(io);
    throw new Error("Selected device is not a temperature module.");
  }
  appState.tmLocalIo = io;
  appState.temperatureModuleState = emptyTemperatureModuleState();
  appState.temperatureModuleState.connected = true;
  appState.temperatureModuleState.port = localPortLabel(selectedPort, info.identity.hint);
  appState.temperatureModuleState.model = info.model;
  appState.temperatureModuleState.version = info.version;
  appState.temperatureModuleState.serial = info.serial;
  if (selected.source === "granted") {
    appendLog("Temperature module auto-selected from granted local devices.");
  }
  if (appState.tmPollTimer !== null) {
    window.clearInterval(appState.tmPollTimer);
  }
  appState.tmPollTimer = window.setInterval(async () => {
    try {
      await sampleTemperatureModuleLocal();
    } catch (error) {
      reportActionError(error);
    }
  }, 1000);
  await sampleTemperatureModuleLocal();
  renderAllLocalState();
  await refreshPorts();
}

async function disconnectTemperatureModuleLocal() {
  if (
    appState.temperatureModuleState !== null &&
    appState.temperatureModuleState.session_active &&
    appState.tmLocalIo !== null
  ) {
    await stopTemperatureModuleSessionLocal();
  }
  if (appState.tmPollTimer !== null) {
    window.clearInterval(appState.tmPollTimer);
    appState.tmPollTimer = null;
  }
  await closeLocalSerialIo(appState.tmLocalIo);
  appState.tmLocalIo = null;
  resetTemperatureModuleLocalState();
  renderAllLocalState();
  await refreshPorts();
}

async function runThermocyclerProgramLocal(programDescription, protocolText) {
  if (appState.tcLocalIo === null || appState.thermocyclerState === null) {
    throw new Error("Thermocycler is not connected.");
  }
  appState.tcStopRequested = false;
  appState.thermocyclerState.run_status = "running";
  appState.thermocyclerState.run_name = programDescription.metadata.name;
  appState.thermocyclerState.current_step_index = 0;
  appState.thermocyclerState.current_step_label = "";
  appState.thermocyclerState.total_steps = programDescription.steps.length;
  renderAllLocalState();
  const outputDirectory = document.getElementById("tcOutputDirInput").value.trim();
  if (appState.tcBrowserDirectoryHandle !== null) {
    appState.tcBrowserLogSession = {
      directoryHandle: appState.tcBrowserDirectoryHandle,
      telemetryStartIndex: appState.thermocyclerTelemetry.length,
      protocolText,
    };
  } else if (outputDirectory !== "") {
    appState.thermocyclerState.run_log_directory = outputDirectory;
  } else {
    appState.thermocyclerState.run_log_directory = "";
  }
  renderAllLocalState();
  const execute = async () => {
    try {
      await localSendCommand(
        appState.tcLocalIo,
        `M140 S${Number(programDescription.settings.lid_temperature).toFixed(2)}`
      );
      for (const step of programDescription.steps) {
        if (appState.tcStopRequested) {
          appState.thermocyclerState.run_status = "stopped";
          break;
        }
        appState.thermocyclerState.current_step_index = Number(step.index);
        appState.thermocyclerState.current_step_label = String(step.label);
        renderAllLocalState();
        if (step.ramp_rate === "max") {
          await localSendCommand(appState.tcLocalIo, "M566");
        } else {
          await localSendCommand(appState.tcLocalIo, `M566 S${Number(step.ramp_rate).toFixed(2)}`);
        }
        let command = `M104 S${Number(step.temperature).toFixed(2)}`;
        if (Number(step.duration) > 0) {
          command = `${command} H${Number(step.duration).toFixed(2)}`;
        }
        command = `${command} V${Number(programDescription.settings.volume).toFixed(2)}`;
        await localSendCommand(appState.tcLocalIo, command);
        if (Number(step.duration) === -1) {
          while (!appState.tcStopRequested) {
            await sleepMs(1000);
          }
        } else {
          const endTime = Date.now() + Number(step.duration) * 1000;
          while (Date.now() < endTime && !appState.tcStopRequested) {
            await sleepMs(1000);
          }
        }
      }
      if (appState.thermocyclerState.run_status === "running") {
        appState.thermocyclerState.run_status = "completed";
      }
      await localSendCommand(appState.tcLocalIo, "M18");
    } finally {
      const finalStatus = appState.thermocyclerState.run_status;
      appState.thermocyclerState.current_step_index = 0;
      appState.thermocyclerState.current_step_label = "";
      appState.thermocyclerState.total_steps = 0;
      renderAllLocalState();
      await finalizeThermocyclerBrowserLog(finalStatus);
      appState.tcRunPromise = null;
      appState.tcStopRequested = false;
    }
  };
  appState.tcRunPromise = execute();
  return appState.tcRunPromise;
}

async function stopThermocyclerProgramLocal() {
  if (appState.tcRunPromise === null) {
    return;
  }
  appState.tcStopRequested = true;
  await appState.tcRunPromise;
}

async function startOrUpdateTemperatureModuleSessionLocal(target) {
  if (appState.tmLocalIo === null || appState.temperatureModuleState === null) {
    throw new Error("Temperature module is not connected.");
  }
  const state = appState.temperatureModuleState;
  if (!state.session_active) {
    state.session_active = true;
    state.log_directory = "";
    const outputDirectory = document.getElementById("tmOutputDirInput").value.trim();
    if (appState.tmBrowserDirectoryHandle !== null) {
      appState.tmBrowserLogSession = {
        directoryHandle: appState.tmBrowserDirectoryHandle,
        telemetryStartIndex: appState.temperatureModuleTelemetry.length,
      };
    } else if (outputDirectory !== "") {
      state.log_directory = outputDirectory;
    }
  }
  state.control_target_temp = target;
  await localSendCommand(appState.tmLocalIo, `M104 S${target.toFixed(2)}`);
  renderAllLocalState();
}

async function stopTemperatureModuleSessionLocal() {
  if (appState.tmLocalIo === null || appState.temperatureModuleState === null) {
    return;
  }
  await localSendCommand(appState.tmLocalIo, "M18");
  appState.temperatureModuleState.session_active = false;
  appState.temperatureModuleState.control_target_temp = null;
  renderAllLocalState();
  await finalizeTemperatureModuleBrowserLog(appState.temperatureModuleState.status);
}

async function refreshPortsLocal() {
  assertLocalSerialAvailable();
  const grantedPorts = await navigator.serial.getPorts();
  const entries = [];
  for (const port of grantedPorts) {
    const descriptor = localPortDescriptor(port);
    const inferred = inferDeviceTypeFromText(descriptor);
    entries.push({
      port: descriptor,
      device_type: inferred.device_type,
      hint: inferred.hint,
      label: localPortLabel(port, inferred.hint),
    });
  }
  const labels = entries.map((entry) => entry.label);
  if (labels.length === 0) {
    document.getElementById("portsSummary").textContent =
      "No granted local serial devices. Click Connect once to grant a local USB device.";
  } else {
    document.getElementById("portsSummary").textContent = labels.join(", ");
  }
  const tcSelect = document.getElementById("tcPortSelect");
  const tmSelect = document.getElementById("tmPortSelect");
  tcSelect.innerHTML = "";
  tmSelect.innerHTML = "";
  const placeholderTc = document.createElement("option");
  placeholderTc.value = "";
  placeholderTc.textContent = "Auto-select granted device";
  tcSelect.appendChild(placeholderTc);
  const placeholderTm = document.createElement("option");
  placeholderTm.value = "";
  placeholderTm.textContent = "Auto-select granted device";
  tmSelect.appendChild(placeholderTm);
  entries.forEach((entry) => {
    const tcOption = document.createElement("option");
    tcOption.value = entry.port;
    tcOption.textContent = entry.label;
    tcSelect.appendChild(tcOption);
    const tmOption = document.createElement("option");
    tmOption.value = entry.port;
    tmOption.textContent = entry.label;
    tmSelect.appendChild(tmOption);
  });
}

function setupActions() {
  document.getElementById("tcOutputDirInput").addEventListener("input", () => {
    const value = document.getElementById("tcOutputDirInput").value;
    if (!value.startsWith("[browser] ")) {
      appState.tcBrowserDirectoryHandle = null;
    }
  });
  document.getElementById("tmOutputDirInput").addEventListener("input", () => {
    const value = document.getElementById("tmOutputDirInput").value;
    if (!value.startsWith("[browser] ")) {
      appState.tmBrowserDirectoryHandle = null;
    }
  });

  document.getElementById("refreshPortsButton").addEventListener("click", async () => {
    await refreshPorts();
    appendLog("Ports refreshed.");
  });

  document.getElementById("tcConnectButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      await connectThermocyclerLocal();
      appendLog("Thermocycler connected from local browser device.");
      return;
    }
    const port = document.getElementById("tcPortSelect").value;
    await apiPost("/api/thermocycler/connect", { port });
    await refreshState();
    appendLog(`Thermocycler connected on ${port}.`);
  });

  document.getElementById("tcDisconnectButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      await disconnectThermocyclerLocal();
      appendLog("Thermocycler disconnected.");
      return;
    }
    await apiPost("/api/thermocycler/disconnect");
    await refreshState();
    appendLog("Thermocycler disconnected.");
  });

  document.getElementById("tcOpenLidButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      if (appState.tcLocalIo === null) {
        appendLog("Thermocycler is not connected.");
        return;
      }
      try {
        await localSendCommand(appState.tcLocalIo, "M126", 30000);
      } catch (error) {
        appendLog(`Thermocycler lid-open command returned error: ${errorMessageFromUnknown(error)}`);
      }
      pauseThermocyclerPollingForLidMotion();
      appState.thermocyclerState.lid_status = "opening";
      renderAllLocalState();
      window.setTimeout(() => {
        sampleThermocyclerLocal().catch(reportActionError);
      }, TC_LID_MOTION_POLL_PAUSE_MS + 250);
      appendLog("Thermocycler lid open command sent.");
      return;
    }
    await apiPost("/api/thermocycler/lid/open");
    await refreshState();
    appendLog("Thermocycler lid open command sent.");
  });

  document.getElementById("tcCloseLidButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      if (appState.tcLocalIo === null) {
        appendLog("Thermocycler is not connected.");
        return;
      }
      try {
        await localSendCommand(appState.tcLocalIo, "M127", 30000);
      } catch (error) {
        appendLog(`Thermocycler lid-close command returned error: ${errorMessageFromUnknown(error)}`);
      }
      pauseThermocyclerPollingForLidMotion();
      appState.thermocyclerState.lid_status = "closing";
      renderAllLocalState();
      window.setTimeout(() => {
        sampleThermocyclerLocal().catch(reportActionError);
      }, TC_LID_MOTION_POLL_PAUSE_MS + 250);
      appendLog("Thermocycler lid close command sent.");
      return;
    }
    await apiPost("/api/thermocycler/lid/close");
    await refreshState();
    appendLog("Thermocycler lid close command sent.");
  });

  document.getElementById("tcDeactivateButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      if (appState.tcLocalIo === null) {
        appendLog("Thermocycler is not connected.");
        return;
      }
      await localSendCommand(appState.tcLocalIo, "M18");
      await sampleThermocyclerLocal();
      appendLog("Thermocycler deactivate command sent.");
      return;
    }
    await apiPost("/api/thermocycler/manual/deactivate");
    await refreshState();
    appendLog("Thermocycler deactivate command sent.");
  });

  document.getElementById("tcStopBlockButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      if (appState.tcLocalIo === null) {
        appendLog("Thermocycler is not connected.");
        return;
      }
      await localSendCommand(appState.tcLocalIo, "M14");
      await sampleThermocyclerLocal();
      appendLog("Thermocycler block heat stopped.");
      return;
    }
    await apiPost("/api/thermocycler/manual/deactivate-block");
    await refreshState();
    appendLog("Thermocycler block heat stopped.");
  });

  document.getElementById("tcStopLidButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      if (appState.tcLocalIo === null) {
        appendLog("Thermocycler is not connected.");
        return;
      }
      await localSendCommand(appState.tcLocalIo, "M108");
      await sampleThermocyclerLocal();
      appendLog("Thermocycler lid heat stopped.");
      return;
    }
    await apiPost("/api/thermocycler/manual/deactivate-lid");
    await refreshState();
    appendLog("Thermocycler lid heat stopped.");
  });

  document.getElementById("tcBlockForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (USE_LOCAL_SERIAL) {
      if (appState.tcLocalIo === null) {
        appendLog("Thermocycler is not connected.");
        return;
      }
      const temperature = Number(document.getElementById("tcBlockTempInput").value);
      const holdSeconds = parseOptionalNumber(document.getElementById("tcBlockHoldInput").value);
      const volume = parseOptionalNumber(document.getElementById("tcBlockVolumeInput").value);
      const rampRate = parseOptionalNumber(document.getElementById("tcBlockRampInput").value);
      if (rampRate !== null) {
        await localSendCommand(appState.tcLocalIo, `M566 S${rampRate.toFixed(2)}`);
      }
      let command = `M104 S${temperature.toFixed(2)}`;
      if (holdSeconds !== null) {
        command = `${command} H${holdSeconds.toFixed(2)}`;
      }
      if (volume !== null) {
        command = `${command} V${volume.toFixed(2)}`;
      }
      await localSendCommand(appState.tcLocalIo, command);
      await sampleThermocyclerLocal();
      appendLog("Thermocycler manual hold target updated.");
      return;
    }
    await apiPost("/api/thermocycler/manual/block", {
      temperature: Number(document.getElementById("tcBlockTempInput").value),
      hold_seconds: parseOptionalNumber(document.getElementById("tcBlockHoldInput").value),
      volume: parseOptionalNumber(document.getElementById("tcBlockVolumeInput").value),
      ramp_rate: parseOptionalNumber(document.getElementById("tcBlockRampInput").value),
    });
    await refreshState();
    appendLog("Thermocycler manual hold target updated.");
  });

  document.getElementById("tcLidForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (USE_LOCAL_SERIAL) {
      if (appState.tcLocalIo === null) {
        appendLog("Thermocycler is not connected.");
        return;
      }
      const temperature = parseOptionalNumber(document.getElementById("tcLidTempInput").value);
      const target = temperature === null ? 105 : temperature;
      await localSendCommand(appState.tcLocalIo, `M140 S${target.toFixed(2)}`);
      appState.thermocyclerState.lid_target = target;
      await sampleThermocyclerLocal();
      appendLog("Thermocycler lid target updated.");
      return;
    }
    await apiPost("/api/thermocycler/manual/lid", {
      temperature: parseOptionalNumber(document.getElementById("tcLidTempInput").value),
    });
    await refreshState();
    appendLog("Thermocycler lid target updated.");
  });

  document.getElementById("tcProtocolTemplateButton").addEventListener("click", async () => {
    await loadTemplateIntoThermocyclerBuilder();
    appendLog("Thermocycler program reset to template.");
  });

  document.getElementById("tcProtocolValidateButton").addEventListener("click", async () => {
    const content = buildThermocyclerProtocolYaml();
    const result = await apiPost("/api/thermocycler/protocols/validate", { content });
    document.getElementById("tcValidationOutput").textContent =
      `Valid | ${result.name} | ${result.step_count} steps | lid ${result.lid_temperature} C | volume ${result.volume} uL`;
    appendLog("Thermocycler protocol validated.");
  });

  document.getElementById("tcProtocolSaveButton").addEventListener("click", async () => {
    const content = buildThermocyclerProtocolYaml();
    if (USE_LOCAL_SERIAL) {
      if (appState.tcProtocolFileHandle === null) {
        appendLog("No loaded local file. Use Load or Save As first.");
        return;
      }
      await writeLocalProtocolFile(appState.tcProtocolFileHandle, content);
      appendLog(`Thermocycler protocol overwritten: ${appState.tcProtocolCurrentFile}.`);
      return;
    }
    if (appState.tcProtocolCurrentFile === "") {
      appendLog("No loaded protocol. Use Load or Save As first.");
      return;
    }
    const result = await apiPut(`/api/thermocycler/protocols/${appState.tcProtocolCurrentFile}`, {
      content,
    });
    markThermocyclerLoadedProtocol(result.file_name, null);
    appendLog(`Thermocycler program saved to ${result.file_name}.`);
    await refreshThermocyclerProtocols();
  });

  document.getElementById("tcProtocolSaveAsButton").addEventListener("click", async () => {
    const content = buildThermocyclerProtocolYaml();
    if (USE_LOCAL_SERIAL) {
      const suggestedName =
        document.getElementById("tcProtocolFileInput").value.trim() === ""
          ? "thermocycler_protocol.yaml"
          : document.getElementById("tcProtocolFileInput").value.trim();
      let fileHandle = null;
      try {
        fileHandle = await chooseLocalProtocolSaveFile(suggestedName);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          return;
        }
        throw error;
      }
      await writeLocalProtocolFile(fileHandle, content);
      markThermocyclerLoadedProtocol(fileHandle.name, fileHandle);
      appendLog(`Thermocycler protocol saved as local file: ${fileHandle.name}.`);
      return;
    }
    const fileName = document.getElementById("tcProtocolFileInput").value.trim();
    if (fileName === "") {
      appendLog("Provide a file name for Save As.");
      return;
    }
    const result = await apiPut(`/api/thermocycler/protocols/${fileName}`, { content });
    markThermocyclerLoadedProtocol(result.file_name, null);
    appendLog(`Thermocycler program saved as ${result.file_name}.`);
    await refreshThermocyclerProtocols();
  });

  document.getElementById("tcProtocolLoadButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      let fileHandle = null;
      try {
        fileHandle = await chooseLocalProtocolOpenFile();
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          return;
        }
        throw error;
      }
      const content = await readLocalProtocolFile(fileHandle);
      const description = await apiPost("/api/thermocycler/protocols/describe", {
        content,
      });
      setThermocyclerBuilder(description);
      markThermocyclerLoadedProtocol(fileHandle.name, fileHandle);
      appendLog(`Thermocycler local protocol loaded: ${fileHandle.name}.`);
      return;
    }
    const fileName = document.getElementById("tcProtocolFileInput").value.trim();
    if (fileName === "") {
      appendLog("Enter a protocol file name to load.");
      return;
    }
    const data = await apiGet(`/api/thermocycler/protocols/${fileName}`);
    const description = await apiPost("/api/thermocycler/protocols/describe", {
      content: data.content,
    });
    setThermocyclerBuilder(description);
    markThermocyclerLoadedProtocol(fileName, null);
    appendLog(`Thermocycler program loaded: ${fileName}.`);
  });

  document.getElementById("tcSelectOutputDirButton").addEventListener("click", async () => {
    const selected = await chooseDirectory();
    if (selected === null) {
      return;
    }
    if (selected.kind === "browser") {
      appState.tcBrowserDirectoryHandle = selected.directoryHandle;
      document.getElementById("tcOutputDirInput").value = `[browser] ${selected.directoryHandle.name}`;
      appendLog(`Thermocycler browser output folder selected: ${selected.directoryHandle.name}`);
      return;
    }
    appState.tcBrowserDirectoryHandle = null;
    document.getElementById("tcOutputDirInput").value = selected.path;
    appendLog(`Thermocycler output directory selected: ${selected.path}`);
  });

  document.getElementById("tcRunStartButton").addEventListener("click", async () => {
    const content = buildThermocyclerProtocolYaml();
    if (USE_LOCAL_SERIAL) {
      if (appState.tcLocalIo === null) {
        appendLog("Thermocycler is not connected.");
        return;
      }
      if (appState.tcRunPromise !== null) {
        appendLog("Thermocycler run is already active.");
        return;
      }
      const outputDirectory = document.getElementById("tcOutputDirInput").value.trim();
      if (appState.tcBrowserDirectoryHandle === null && outputDirectory !== "") {
        appendLog(
          "Path-based logging is unavailable in browser-local mode. Use Select Folder for browser logging."
        );
      }
      const description = await apiPost("/api/thermocycler/protocols/describe", { content });
      runThermocyclerProgramLocal(description, content).catch(reportActionError);
      if (appState.tcBrowserDirectoryHandle === null && outputDirectory === "") {
        appendLog("Thermocycler run started without file logging.");
        return;
      }
      appendLog("Thermocycler run started.");
      return;
    }
    const outputDirectory = document.getElementById("tcOutputDirInput").value;
    const browserDirectoryHandle = appState.tcBrowserDirectoryHandle;
    if (browserDirectoryHandle === null && outputDirectory.trim().startsWith("[browser] ")) {
      appendLog("Browser folder handle is not available. Please reselect a browser folder.");
      return;
    }
    let confirmed = false;
    let normalizedOutputDirectory = null;
    if (browserDirectoryHandle === null && outputDirectory.trim() !== "") {
      normalizedOutputDirectory = outputDirectory.trim();
      confirmed = await maybeConfirmLogDirectory(normalizedOutputDirectory);
      if (!confirmed) {
        appendLog("Thermocycler run canceled due to directory reuse.");
        return;
      }
    }
    const telemetryStartIndex = appState.thermocyclerTelemetry.length;
    await apiPost("/api/thermocycler/run", {
      content,
      output_directory: normalizedOutputDirectory,
      confirm_reuse: confirmed,
    });
    if (browserDirectoryHandle !== null) {
      appState.tcBrowserLogSession = {
        directoryHandle: browserDirectoryHandle,
        telemetryStartIndex,
        protocolText: content,
      };
      appendLog(
        `Thermocycler run started with browser logging to ${browserDirectoryHandle.name}.`
      );
      return;
    }
    if (normalizedOutputDirectory === null) {
      appendLog("Thermocycler run started without file logging.");
      return;
    }
    appendLog("Thermocycler run started.");
  });

  document.getElementById("tcRunStopButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      await stopThermocyclerProgramLocal();
      appendLog("Thermocycler stop requested.");
      return;
    }
    await apiPost("/api/thermocycler/run/stop");
    await refreshState();
    appendLog("Thermocycler stop requested.");
  });

  document.getElementById("tmConnectButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      await connectTemperatureModuleLocal();
      appendLog("Temperature module connected from local browser device.");
      return;
    }
    const port = document.getElementById("tmPortSelect").value;
    await apiPost("/api/temperature-module/connect", { port });
    await refreshState();
    appendLog(`Temperature module connected on ${port}.`);
  });

  document.getElementById("tmDisconnectButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      await disconnectTemperatureModuleLocal();
      appendLog("Temperature module disconnected.");
      return;
    }
    await apiPost("/api/temperature-module/disconnect");
    await refreshState();
    appendLog("Temperature module disconnected.");
  });

  document.getElementById("tmSelectOutputDirButton").addEventListener("click", async () => {
    const selected = await chooseDirectory();
    if (selected === null) {
      return;
    }
    if (selected.kind === "browser") {
      appState.tmBrowserDirectoryHandle = selected.directoryHandle;
      document.getElementById("tmOutputDirInput").value = `[browser] ${selected.directoryHandle.name}`;
      appendLog(`Temperature module browser output folder selected: ${selected.directoryHandle.name}`);
      return;
    }
    appState.tmBrowserDirectoryHandle = null;
    document.getElementById("tmOutputDirInput").value = selected.path;
    appendLog(`Temperature module output directory selected: ${selected.path}`);
  });

  document.getElementById("tmStartButton").addEventListener("click", async () => {
    const target = Number(document.getElementById("tmTargetInput").value);
    if (USE_LOCAL_SERIAL) {
      if (appState.tmLocalIo === null) {
        appendLog("Temperature module is not connected.");
        return;
      }
      const outputDirectory = document.getElementById("tmOutputDirInput").value.trim();
      if (appState.tmBrowserDirectoryHandle === null && outputDirectory !== "") {
        appendLog(
          "Path-based logging is unavailable in browser-local mode. Use Select Folder for browser logging."
        );
      }
      await startOrUpdateTemperatureModuleSessionLocal(target);
      appendLog("Temperature module target updated.");
      return;
    }
    const outputDirectory = document.getElementById("tmOutputDirInput").value;
    const sessionActive =
      appState.temperatureModuleState !== null && appState.temperatureModuleState.session_active;
    const browserDirectoryHandle = appState.tmBrowserDirectoryHandle;
    if (
      !sessionActive &&
      browserDirectoryHandle === null &&
      outputDirectory.trim().startsWith("[browser] ")
    ) {
      appendLog("Browser folder handle is not available. Please reselect a browser folder.");
      return;
    }
    let confirmed = false;
    let normalizedOutputDirectory = null;
    if (!sessionActive && browserDirectoryHandle === null && outputDirectory.trim() !== "") {
      normalizedOutputDirectory = outputDirectory.trim();
      confirmed = await maybeConfirmLogDirectory(normalizedOutputDirectory);
      if (!confirmed) {
        appendLog("Temperature module session start canceled.");
        return;
      }
    }
    const telemetryStartIndex = appState.temperatureModuleTelemetry.length;
    await apiPost("/api/temperature-module/start", {
      temperature: target,
      output_directory: sessionActive ? null : normalizedOutputDirectory,
      confirm_reuse: confirmed,
    });
    await refreshState();
    if (!sessionActive && browserDirectoryHandle !== null) {
      appState.tmBrowserLogSession = {
        directoryHandle: browserDirectoryHandle,
        telemetryStartIndex,
      };
      appendLog(
        `Temperature module session started with browser logging to ${browserDirectoryHandle.name}.`
      );
      return;
    }
    if (!sessionActive && normalizedOutputDirectory === null) {
      appendLog("Temperature module session started without file logging.");
      return;
    }
    appendLog("Temperature module target updated.");
  });

  document.getElementById("tmStopButton").addEventListener("click", async () => {
    if (USE_LOCAL_SERIAL) {
      await stopTemperatureModuleSessionLocal();
      appendLog("Temperature module session stopped.");
      return;
    }
    await apiPost("/api/temperature-module/stop");
    await refreshState();
    appendLog("Temperature module session stopped.");
  });
}

async function init() {
  window.addEventListener("unhandledrejection", (event) => {
    event.preventDefault();
    reportActionError(event.reason);
  });
  appState.thermocyclerState = emptyThermocyclerState();
  appState.temperatureModuleState = emptyTemperatureModuleState();
  setThermocyclerSaveVisibility();
  window.addEventListener("resize", () => {
    renderCharts();
  });
  renderAllLocalState();
  setupActions();
  try {
    await refreshPorts();
    await refreshThermocyclerProtocols();
    await loadTemplateIntoThermocyclerBuilder();
    if (USE_LOCAL_SERIAL) {
      appendLog("Dashboard initialized in local browser-device mode.");
    } else {
      appendLog("Dashboard initialized.");
    }
    await refreshState();
  } catch (error) {
    reportActionError(error);
  }
  if (USE_LOCAL_SERIAL) {
    navigator.serial.addEventListener("connect", () => {
      refreshPorts().catch(reportActionError);
    });
    navigator.serial.addEventListener("disconnect", () => {
      refreshPorts().catch(reportActionError);
    });
    return;
  }
  window.setInterval(async () => {
    try {
      await refreshState();
      lastRefreshErrorMessage = "";
    } catch (error) {
      const message = errorMessageFromUnknown(error);
      if (message !== lastRefreshErrorMessage) {
        appendLog(`Error (state refresh): ${message}`);
        lastRefreshErrorMessage = message;
      }
    }
  }, 1000);
}

init();
