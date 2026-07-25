import { contextBridge, ipcRenderer } from "electron";
import type { AIAccountStatus, AppAPI, EngineTelemetry, LocalAIStatus, RigState } from "../shared/contracts";

const api: AppAPI = {
  loadRig: () => ipcRenderer.invoke("rig:load"),
  saveRig: (rig: RigState) => ipcRenderer.invoke("rig:save", rig),
  sendRig: (rig: RigState) => ipcRenderer.invoke("engine:set-rig", rig),
  requestProposal: (prompt: string, rig: RigState) => ipcRenderer.invoke("ai:proposal", prompt, rig),
  getAIStatus: () => ipcRenderer.invoke("ai:status"),
  loginWithChatGPT: () => ipcRenderer.invoke("ai:login"),
  logoutAI: () => ipcRenderer.invoke("ai:logout"),
  getLocalAIStatus: (refresh?: boolean) => ipcRenderer.invoke("ai:local-status", refresh),
  selectLocalModel: (runtime: string, modelId: string) => ipcRenderer.invoke("ai:local-select", runtime, modelId),
  listPresets: () => ipcRenderer.invoke("preset:list"),
  savePreset: (rig: RigState) => ipcRenderer.invoke("preset:save", rig),
  deletePreset: (id: string) => ipcRenderer.invoke("preset:delete", id),
  exportPreset: (rig: RigState) => ipcRenderer.invoke("preset:export", rig),
  importPreset: () => ipcRenderer.invoke("preset:import"),
  startRecording: () => ipcRenderer.invoke("recording:start"),
  stopRecording: () => ipcRenderer.invoke("recording:stop"),
  startLooper: (tempo: number, bars: number, metronome: boolean, countIn: boolean) => ipcRenderer.invoke("looper:start", tempo, bars, metronome, countIn),
  stopLooper: () => ipcRenderer.invoke("looper:stop"),
  overdubLooper: () => ipcRenderer.invoke("looper:overdub"),
  undoLooperLayer: () => ipcRenderer.invoke("looper:undo-layer"),
  openAudioSettings: () => ipcRenderer.invoke("audio:open-settings"),
  listAudioDevices: () => ipcRenderer.invoke("audio:devices"),
  selectAudioDevices: (inputId: string, outputId: string) => ipcRenderer.invoke("audio:select-devices", inputId, outputId),
  requestMicrophoneAccess: () => ipcRenderer.invoke("audio:request-microphone"),
  openMicrophoneSettings: () => ipcRenderer.invoke("audio:open-microphone-settings"),
  exportDiagnostics: (telemetry: EngineTelemetry) => ipcRenderer.invoke("diagnostics:export", telemetry),
  subscribeAIStatus: (listener: (value: AIAccountStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: AIAccountStatus) => listener(value);
    ipcRenderer.on("ai:status-changed", handler);
    return () => ipcRenderer.removeListener("ai:status-changed", handler);
  },
  subscribeLocalAIStatus: (listener: (value: LocalAIStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: LocalAIStatus) => listener(value);
    ipcRenderer.on("ai:local-status-changed", handler);
    return () => ipcRenderer.removeListener("ai:local-status-changed", handler);
  },
  subscribeTelemetry: (listener: (value: EngineTelemetry) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: EngineTelemetry) => listener(value);
    ipcRenderer.on("engine:telemetry", handler);
    return () => ipcRenderer.removeListener("engine:telemetry", handler);
  }
};

contextBridge.exposeInMainWorld("signalBloom", api);
