const appState = {
  temperatureModuleState: null,
  thermocyclerTelemetry: [],
  temperatureModuleTelemetry: [],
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

function drawLineChart(canvasId, xValues, yPrimary, ySecondary, primaryColor, secondaryColor) {
  const canvas = document.getElementById(canvasId);
  const context = canvas.getContext("2d");
  const width = canvas.width;
  const height = canvas.height;
  context.clearRect(0, 0, width, height);

  context.strokeStyle = "#d5cdbb";
  context.lineWidth = 1;
  for (let tick = 0; tick <= 8; tick += 1) {
    const y = (height / 8) * tick;
    context.beginPath();
    context.moveTo(0, y);
    context.lineTo(width, y);
    context.stroke();
  }

  if (xValues.length < 2) {
    return;
  }

  let minValue = 0;
  let maxValue = 100;
  yPrimary.forEach((value) => {
    if (value !== null) {
      minValue = Math.min(minValue, value);
      maxValue = Math.max(maxValue, value);
    }
  });
  if (ySecondary !== null) {
    ySecondary.forEach((value) => {
      if (value !== null) {
        minValue = Math.min(minValue, value);
        maxValue = Math.max(maxValue, value);
      }
    });
  }
  const padding = 5;
  minValue -= padding;
  maxValue += padding;
  const span = Math.max(1, xValues[xValues.length - 1] - xValues[0]);

  function scaleX(value) {
    return ((value - xValues[0]) / span) * width;
  }

  function scaleY(value) {
    return height - ((value - minValue) / (maxValue - minValue)) * height;
  }

  context.strokeStyle = primaryColor;
  context.lineWidth = 2.2;
  context.beginPath();
  yPrimary.forEach((value, index) => {
    if (value === null) {
      return;
    }
    const x = scaleX(xValues[index]);
    const y = scaleY(value);
    if (index === 0) {
      context.moveTo(x, y);
    } else {
      context.lineTo(x, y);
    }
  });
  context.stroke();

  if (ySecondary !== null) {
    context.strokeStyle = secondaryColor;
    context.beginPath();
    ySecondary.forEach((value, index) => {
      if (value === null) {
        return;
      }
      const x = scaleX(xValues[index]);
      const y = scaleY(value);
      if (index === 0) {
        context.moveTo(x, y);
      } else {
        context.lineTo(x, y);
      }
    });
    context.stroke();
  }
}

function renderThermocyclerState(state) {
  document.getElementById("tcConnected").textContent = String(state.connected);
  document.getElementById("tcPort").textContent = state.port;
  document.getElementById("tcModel").textContent = state.model;
  document.getElementById("tcVersion").textContent = state.version;
  document.getElementById("tcSerial").textContent = state.serial;
  document.getElementById("tcLidStatus").textContent = state.lid_status;
  document.getElementById("tcBlockCurrent").textContent = String(state.block_current);
  document.getElementById("tcBlockTarget").textContent = String(state.block_target);
  document.getElementById("tcLidCurrent").textContent = String(state.lid_current);
  document.getElementById("tcLidTarget").textContent = String(state.lid_target);
  document.getElementById("tcRunStatus").textContent = state.run_status;
  document.getElementById("tcRunLogDir").textContent = state.run_log_directory;
}

function renderTemperatureModuleState(state) {
  appState.temperatureModuleState = state;
  document.getElementById("tmConnected").textContent = String(state.connected);
  document.getElementById("tmPort").textContent = state.port;
  document.getElementById("tmModel").textContent = state.model;
  document.getElementById("tmVersion").textContent = state.version;
  document.getElementById("tmSerial").textContent = state.serial;
  document.getElementById("tmStatus").textContent = state.status;
  document.getElementById("tmCurrentTemp").textContent = String(state.current_temp);
  document.getElementById("tmTargetTemp").textContent = String(state.target_temp);
  document.getElementById("tmSessionActive").textContent = String(state.session_active);
  document.getElementById("tmLogDir").textContent = state.log_directory;
}

function renderCharts() {
  if (appState.thermocyclerTelemetry.length > 0) {
    const x = appState.thermocyclerTelemetry.map((point) => point.timestamp);
    const yBlock = appState.thermocyclerTelemetry.map((point) => point.block_current);
    const yLid = appState.thermocyclerTelemetry.map((point) => point.lid_current);
    drawLineChart("tcChart", x, yBlock, yLid, "#c94f2d", "#2f7a74");
  }
  if (appState.temperatureModuleTelemetry.length > 0) {
    const x = appState.temperatureModuleTelemetry.map((point) => point.timestamp);
    const y = appState.temperatureModuleTelemetry.map((point) => point.current_temp);
    drawLineChart("tmChart", x, y, null, "#2f7a74", "#2f7a74");
  }
}

async function refreshState() {
  const data = await apiGet("/api/state");
  appState.thermocyclerTelemetry = data.thermocycler_telemetry;
  appState.temperatureModuleTelemetry = data.temperature_module_telemetry;
  renderThermocyclerState(data.thermocycler_state);
  renderTemperatureModuleState(data.temperature_module_state);
  renderCharts();
}

async function refreshPorts() {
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
  const data = await apiGet("/api/thermocycler/protocols");
  const select = document.getElementById("tcProtocolSelect");
  select.innerHTML = "";
  data.files.forEach((file) => {
    const option = document.createElement("option");
    option.value = file;
    option.textContent = file;
    select.appendChild(option);
  });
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
  const data = await apiPost("/api/logs/select-folder");
  return data.path;
}

function setupActions() {
  document.getElementById("refreshPortsButton").addEventListener("click", async () => {
    await refreshPorts();
    appendLog("Ports refreshed.");
  });

  document.getElementById("tcConnectButton").addEventListener("click", async () => {
    const port = document.getElementById("tcPortSelect").value;
    await apiPost("/api/thermocycler/connect", { port });
    appendLog(`Thermocycler connected on ${port}.`);
  });

  document.getElementById("tcDisconnectButton").addEventListener("click", async () => {
    await apiPost("/api/thermocycler/disconnect");
    appendLog("Thermocycler disconnected.");
  });

  document.getElementById("tcOpenLidButton").addEventListener("click", async () => {
    await apiPost("/api/thermocycler/lid/open");
    appendLog("Thermocycler lid open command sent.");
  });

  document.getElementById("tcCloseLidButton").addEventListener("click", async () => {
    await apiPost("/api/thermocycler/lid/close");
    appendLog("Thermocycler lid close command sent.");
  });

  document.getElementById("tcDeactivateButton").addEventListener("click", async () => {
    await apiPost("/api/thermocycler/manual/deactivate");
    appendLog("Thermocycler deactivate command sent.");
  });

  document.getElementById("tcBlockForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    await apiPost("/api/thermocycler/manual/block", {
      temperature: Number(document.getElementById("tcBlockTempInput").value),
      hold_seconds: parseOptionalNumber(document.getElementById("tcBlockHoldInput").value),
      volume: parseOptionalNumber(document.getElementById("tcBlockVolumeInput").value),
      ramp_rate: parseOptionalNumber(document.getElementById("tcBlockRampInput").value),
    });
    appendLog("Thermocycler block target updated.");
  });

  document.getElementById("tcLidForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    await apiPost("/api/thermocycler/manual/lid", {
      temperature: parseOptionalNumber(document.getElementById("tcLidTempInput").value),
    });
    appendLog("Thermocycler lid target updated.");
  });

  document.getElementById("tcProtocolTemplateButton").addEventListener("click", async () => {
    const data = await apiGet("/api/thermocycler/protocol-template");
    document.getElementById("tcProtocolEditor").value = data.content;
    appendLog("Thermocycler protocol template loaded.");
  });

  document.getElementById("tcProtocolValidateButton").addEventListener("click", async () => {
    const content = document.getElementById("tcProtocolEditor").value;
    const result = await apiPost("/api/thermocycler/protocols/validate", { content });
    document.getElementById("tcValidationOutput").textContent =
      `Valid | ${result.name} | ${result.step_count} steps | lid ${result.lid_temperature} C | volume ${result.volume} uL`;
    appendLog("Thermocycler protocol validated.");
  });

  document.getElementById("tcProtocolSaveButton").addEventListener("click", async () => {
    const fileName = document.getElementById("tcProtocolFileInput").value;
    const content = document.getElementById("tcProtocolEditor").value;
    if (fileName.trim() === "") {
      appendLog("Provide a protocol file name before saving.");
      return;
    }
    const result = await apiPut(`/api/thermocycler/protocols/${fileName}`, { content });
    appendLog(`Thermocycler protocol saved as ${result.file_name}.`);
    await refreshThermocyclerProtocols();
  });

  document.getElementById("tcProtocolLoadButton").addEventListener("click", async () => {
    const fileName = document.getElementById("tcProtocolSelect").value;
    if (fileName === "") {
      appendLog("No protocol selected.");
      return;
    }
    const data = await apiGet(`/api/thermocycler/protocols/${fileName}`);
    document.getElementById("tcProtocolEditor").value = data.content;
    document.getElementById("tcProtocolFileInput").value = fileName;
    appendLog(`Thermocycler protocol loaded: ${fileName}.`);
  });

  document.getElementById("tcSelectOutputDirButton").addEventListener("click", async () => {
    const selected = await chooseDirectory();
    if (selected !== "") {
      document.getElementById("tcOutputDirInput").value = selected;
      appendLog(`Thermocycler output directory selected: ${selected}`);
    }
  });

  document.getElementById("tcRunStartButton").addEventListener("click", async () => {
    const content = document.getElementById("tcProtocolEditor").value;
    const outputDirectory = document.getElementById("tcOutputDirInput").value;
    if (outputDirectory.trim() === "") {
      appendLog("Provide thermocycler output directory.");
      return;
    }
    const confirmed = await maybeConfirmLogDirectory(outputDirectory);
    if (!confirmed) {
      appendLog("Thermocycler run canceled due to directory reuse.");
      return;
    }
    await apiPost("/api/thermocycler/run", {
      content,
      output_directory: outputDirectory,
      confirm_reuse: confirmed,
    });
    appendLog("Thermocycler run started.");
  });

  document.getElementById("tcRunStopButton").addEventListener("click", async () => {
    await apiPost("/api/thermocycler/run/stop");
    appendLog("Thermocycler stop requested.");
  });

  document.getElementById("tmConnectButton").addEventListener("click", async () => {
    const port = document.getElementById("tmPortSelect").value;
    await apiPost("/api/temperature-module/connect", { port });
    appendLog(`Temperature module connected on ${port}.`);
  });

  document.getElementById("tmDisconnectButton").addEventListener("click", async () => {
    await apiPost("/api/temperature-module/disconnect");
    appendLog("Temperature module disconnected.");
  });

  document.getElementById("tmSelectOutputDirButton").addEventListener("click", async () => {
    const selected = await chooseDirectory();
    if (selected !== "") {
      document.getElementById("tmOutputDirInput").value = selected;
      appendLog(`Temperature module output directory selected: ${selected}`);
    }
  });

  document.getElementById("tmStartButton").addEventListener("click", async () => {
    const target = Number(document.getElementById("tmTargetInput").value);
    const outputDirectory = document.getElementById("tmOutputDirInput").value;
    const sessionActive =
      appState.temperatureModuleState !== null && appState.temperatureModuleState.session_active;
    if (!sessionActive && outputDirectory.trim() === "") {
      appendLog("Provide temperature-module output directory for a new session.");
      return;
    }
    let confirmed = false;
    if (!sessionActive && outputDirectory.trim() !== "") {
      confirmed = await maybeConfirmLogDirectory(outputDirectory);
      if (!confirmed) {
        appendLog("Temperature module session start canceled.");
        return;
      }
    }
    await apiPost("/api/temperature-module/start", {
      temperature: target,
      output_directory: sessionActive ? null : outputDirectory,
      confirm_reuse: confirmed,
    });
    appendLog("Temperature module target updated.");
  });

  document.getElementById("tmStopButton").addEventListener("click", async () => {
    await apiPost("/api/temperature-module/stop");
    appendLog("Temperature module session stopped.");
  });
}

async function init() {
  window.addEventListener("unhandledrejection", (event) => {
    event.preventDefault();
    reportActionError(event.reason);
  });
  setupActions();
  try {
    await refreshPorts();
    await refreshThermocyclerProtocols();
    const template = await apiGet("/api/thermocycler/protocol-template");
    document.getElementById("tcProtocolEditor").value = template.content;
    appendLog("Dashboard initialized.");
    await refreshState();
  } catch (error) {
    reportActionError(error);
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
