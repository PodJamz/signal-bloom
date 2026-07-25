import { app, BrowserWindow, ipcMain, session, shell, systemPreferences } from "electron";
import { join } from "node:path";
import { EngineBridge } from "./engine";
import { RigStore } from "./store";
import { changeProposalSchema, rigStateSchema, type ChangeProposal, type RigState } from "../shared/contracts";
import type { EngineTelemetry } from "../shared/contracts";
import { createLocalProposal } from "../shared/tone-catalog";
import { CodexToneProvider } from "./codex-provider";
import { LocalToneProvider } from "./local-provider";
import { dialog } from "electron";
import { readFile, writeFile } from "node:fs/promises";

let mainWindow: BrowserWindow | undefined;
const engine = new EngineBridge();
const codex = new CodexToneProvider();
let store: RigStore;
let localAI: LocalToneProvider;
let preferredAudioSelection: { inputId?: string; outputId?: string } = {};
let activeAudioSelection: { inputId?: string; outputId?: string } = {};
let preferredAudioSuspended = false;

function microphonePermission(): "not-determined" | "granted" | "denied" | "restricted" | "unknown" {
  if (process.platform !== "darwin") return "granted";
  const status = systemPreferences.getMediaAccessStatus("microphone");
  return ["not-determined", "granted", "denied", "restricted", "unknown"].includes(status)
    ? status as ReturnType<typeof microphonePermission>
    : "unknown";
}

function resolvedAudioCatalog() {
  const catalog = engine.listDevices();
  const inputAvailable = (id: string | undefined) => Boolean(id && catalog.inputs.some((device) => device.id === id));
  const outputAvailable = (id: string | undefined) => Boolean(id && catalog.outputs.some((device) => device.id === id));
  const preferredAvailable = inputAvailable(preferredAudioSelection.inputId)
    && outputAvailable(preferredAudioSelection.outputId);

  if (!preferredAvailable) preferredAudioSuspended = false;
  if (
    preferredAvailable
    && activeAudioSelection.inputId === preferredAudioSelection.inputId
    && activeAudioSelection.outputId === preferredAudioSelection.outputId
    && engine.needsDeviceFallback()
  ) {
    preferredAudioSuspended = true;
  }

  const inputId = preferredAvailable && !preferredAudioSuspended
    ? preferredAudioSelection.inputId
    : catalog.inputs.find((device) => device.isDefault)?.id ?? catalog.inputs[0]?.id;
  const outputId = preferredAvailable && !preferredAudioSuspended
    ? preferredAudioSelection.outputId
    : catalog.outputs.find((device) => device.isDefault)?.id ?? catalog.outputs[0]?.id;

  if (
    inputId && outputId
    && (inputId !== activeAudioSelection.inputId || outputId !== activeAudioSelection.outputId)
  ) {
    activeAudioSelection = { inputId, outputId };
    engine.configureDevices(inputId, outputId);
  }

  return {
    ...catalog,
    selectedInputId: inputId,
    selectedOutputId: outputId,
    microphonePermission: microphonePermission()
  };
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: "#171814",
    titleBarStyle: "hiddenInset",
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  if (process.env.ELECTRON_RENDERER_URL) mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  else mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
}

app.whenReady().then(() => {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => callback({
    responseHeaders: {
      ...details.responseHeaders,
      "Content-Security-Policy": ["default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:8787; img-src 'self' data:"]
    }
  }));
  store = new RigStore(join(app.getPath("userData"), "signal-bloom.db"));
  preferredAudioSelection = store.loadAudioSelection();
  activeAudioSelection = { ...preferredAudioSelection };
  engine.configureDevices(activeAudioSelection.inputId, activeAudioSelection.outputId);
  engine.start(process.resourcesPath, app.getAppPath());
  engine.on("telemetry", (telemetry) => mainWindow?.webContents.send("engine:telemetry", telemetry));
  codex.on("status", (status) => {
    if (!app.isPackaged) console.info("[tone-guide]", {
      available: status.available,
      authenticated: status.authenticated,
      provider: status.provider,
      planType: status.planType,
      error: status.error
    });
    mainWindow?.webContents.send("ai:status-changed", status);
  });
  void codex.start();
  localAI = new LocalToneProvider({
    load: () => store.loadLocalModelSelection(),
    save: (runtime, id) => store.saveLocalModelSelection(runtime, id)
  });
  localAI.on("status", (status) => {
    if (!app.isPackaged) console.info("[tone-guide:local]", {
      available: status.available,
      models: status.models.length,
      selected: status.selected?.id,
      error: status.error
    });
    mainWindow?.webContents.send("ai:local-status-changed", status);
  });
  void localAI.getStatus();
  createWindow();
});

ipcMain.handle("rig:load", () => store.load());
ipcMain.handle("rig:save", (_event, value: unknown) => store.save(rigStateSchema.parse(value)));
ipcMain.handle("preset:list", () => store.listPresets());
ipcMain.handle("preset:save", (_event, value: unknown) => store.savePreset(rigStateSchema.parse(value)));
ipcMain.handle("preset:delete", (_event, id: unknown) => {
  if (typeof id !== "string") throw new Error("Invalid preset id");
  return store.deletePreset(id);
});
ipcMain.handle("preset:export", async (_event, value: unknown) => {
  const rig = rigStateSchema.parse(value);
  const result = await dialog.showSaveDialog(mainWindow!, {
    title: "Export Signal Bloom preset",
    defaultPath: `${rig.name.replace(/[^a-z0-9 _-]/gi, "").trim() || "Guitar Tone"}.bloom.json`,
    filters: [{ name: "Signal Bloom Preset", extensions: ["json"] }]
  });
  if (result.canceled || !result.filePath) return false;
  await writeFile(result.filePath, `${JSON.stringify({ format: "signal-bloom-preset", version: 1, rig }, null, 2)}\n`, "utf8");
  return true;
});
ipcMain.handle("preset:import", async () => {
  const result = await dialog.showOpenDialog(mainWindow!, {
    title: "Import Signal Bloom preset",
    properties: ["openFile"],
    filters: [{ name: "Signal Bloom Preset", extensions: ["json"] }]
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const parsed = JSON.parse(await readFile(result.filePaths[0], "utf8")) as { format?: string; version?: number; rig?: unknown };
  if (parsed.format !== "signal-bloom-preset" || parsed.version !== 1) throw new Error("Unsupported preset file");
  const rig = rigStateSchema.parse(parsed.rig);
  store.savePreset(rig);
  return rig;
});
ipcMain.handle("engine:set-rig", (_event, value: unknown) => engine.setRig(rigStateSchema.parse(value)));
ipcMain.handle("recording:start", async () => {
  const result = await dialog.showSaveDialog(mainWindow!, {
    title: "Record dry and processed riff",
    defaultPath: "Signal Bloom Riff.wav",
    filters: [{ name: "24-bit WAV Audio", extensions: ["wav"] }]
  });
  if (result.canceled || !result.filePath) return null;
  engine.startRecording(result.filePath);
  return result.filePath;
});
ipcMain.handle("recording:stop", () => engine.stopRecording());
ipcMain.handle("looper:start", (_event, tempo: unknown, bars: unknown, metronome: unknown, countIn: unknown) => {
  if (typeof tempo !== "number" || tempo < 40 || tempo > 240) throw new Error("Invalid tempo");
  if (typeof bars !== "number" || !Number.isInteger(bars) || bars < 1 || bars > 32) throw new Error("Invalid bar count");
  if (typeof metronome !== "boolean" || typeof countIn !== "boolean") throw new Error("Invalid looper options");
  engine.startLooper(tempo, bars, metronome, countIn);
});
ipcMain.handle("looper:stop", () => engine.stopLooper());
ipcMain.handle("looper:overdub", () => engine.overdubLooper());
ipcMain.handle("looper:undo-layer", () => engine.undoLooperLayer());
ipcMain.handle("audio:open-settings", () => {
  if (process.platform === "darwin") {
    return shell.openExternal("x-apple.systempreferences:com.apple.Sound-Settings.extension");
  }
});
ipcMain.handle("audio:devices", () => resolvedAudioCatalog());
ipcMain.handle("audio:select-devices", (_event, inputId: unknown, outputId: unknown) => {
  if (typeof inputId !== "string" || typeof outputId !== "string") throw new Error("Invalid audio device selection");
  const catalog = engine.listDevices();
  if (!catalog.inputs.some((device) => device.id === inputId)) throw new Error("Input device is no longer available");
  if (!catalog.outputs.some((device) => device.id === outputId)) throw new Error("Output device is no longer available");
  store.saveAudioSelection(inputId, outputId);
  preferredAudioSelection = { inputId, outputId };
  activeAudioSelection = { inputId, outputId };
  preferredAudioSuspended = false;
  engine.configureDevices(inputId, outputId);
  return { ...catalog, selectedInputId: inputId, selectedOutputId: outputId, microphonePermission: microphonePermission() };
});
ipcMain.handle("audio:request-microphone", async () => {
  if (process.platform === "darwin") await systemPreferences.askForMediaAccess("microphone");
  engine.restartAudio();
  return resolvedAudioCatalog();
});
ipcMain.handle("audio:open-microphone-settings", () => {
  if (process.platform === "darwin") {
    return shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone");
  }
});
ipcMain.handle("diagnostics:export", async (_event, value: unknown) => {
  const source = (value && typeof value === "object" ? value : {}) as Partial<EngineTelemetry>;
  const number = (candidate: unknown, fallback = 0) =>
    typeof candidate === "number" && Number.isFinite(candidate) ? candidate : fallback;
  const report = {
    format: "signal-bloom-diagnostics",
    version: 1,
    createdAt: new Date().toISOString(),
    appVersion: app.getVersion(),
    platform: process.platform,
    architecture: process.arch,
    audio: {
      sampleRate: number(source.sampleRate),
      bufferFrames: number(source.bufferFrames),
      bufferMin: number(source.bufferMin),
      bufferMax: number(source.bufferMax),
      bufferStable: source.bufferStable === true,
      cpuLoad: number(source.cpuLoad),
      cpuPeak: number(source.cpuPeak),
      callbackCount: number(source.callbackCount),
      callbacksOver50: number(source.callbacksOver50),
      callbacksOver100: number(source.callbacksOver100),
      dropouts: number(source.dropouts),
      uptimeSeconds: number(source.uptimeSeconds)
    }
  };
  const result = await dialog.showSaveDialog(mainWindow!, {
    title: "Export Signal Bloom diagnostics",
    defaultPath: `Signal Bloom Diagnostics ${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{ name: "Diagnostics JSON", extensions: ["json"] }]
  });
  if (result.canceled || !result.filePath) return false;
  await writeFile(result.filePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return true;
});
ipcMain.handle("ai:status", () => codex.getStatus());
ipcMain.handle("ai:login", async () => {
  const { authUrl } = await codex.login();
  if (authUrl) {
    const url = new URL(authUrl);
    if (url.protocol !== "https:" || !["chatgpt.com", "auth.openai.com"].includes(url.hostname)) {
      throw new Error("The authentication URL was not an approved OpenAI domain");
    }
    await shell.openExternal(authUrl);
  }
  return codex.getStatus();
});
ipcMain.handle("ai:logout", () => codex.logout());
ipcMain.handle("ai:local-status", (_event, refresh: unknown) => localAI.getStatus(refresh === true));
ipcMain.handle("ai:local-select", (_event, runtime: unknown, modelId: unknown) => {
  if (typeof runtime !== "string" || typeof modelId !== "string") throw new Error("Invalid local model selection");
  return localAI.selectModel(runtime, modelId);
});
ipcMain.handle("ai:proposal", async (_event, prompt: string, value: unknown): Promise<ChangeProposal> => {
  const rig: RigState = rigStateSchema.parse(value);
  if (typeof prompt !== "string" || prompt.length < 2 || prompt.length > 2_000) throw new Error("Invalid prompt");
  const aiStatus = await codex.getStatus();
  if (aiStatus.authenticated) {
    try {
      return await codex.propose(prompt, rig);
    } catch (error) {
      console.warn("ChatGPT tone proposal failed; trying the next tone source", error);
    }
  }
  const localStatus = await localAI.getStatus();
  if (localStatus.available && localStatus.selected) {
    try {
      return await localAI.propose(prompt, rig);
    } catch (error) {
      console.warn("Local model tone proposal failed; using curated fallback", error);
    }
  }
  try {
    const response = await fetch("http://127.0.0.1:8787/v1/proposals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt, rig }),
      signal: AbortSignal.timeout(8_000)
    });
    if (!response.ok) throw new Error(`Assistant returned ${response.status}`);
    return changeProposalSchema.parse(await response.json());
  } catch {
    return changeProposalSchema.parse(createLocalProposal(prompt, rig));
  }
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => {
  engine.stop();
  codex.stop();
});
