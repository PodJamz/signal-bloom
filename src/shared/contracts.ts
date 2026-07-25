import { z } from "zod";

export const effectTypes = [
  "gate", "compressor", "boost", "overdrive", "fuzz", "eq", "amp",
  "cabinet", "chorus", "phaser", "tremolo", "delay", "reverb"
] as const;

export type EffectType = (typeof effectTypes)[number];

export type ParameterDefinition = {
  id: string;
  label: string;
  min: number;
  max: number;
  default: number;
  unit: string;
  choices?: string[];
};

export type EffectDefinition = {
  type: EffectType;
  name: string;
  family: string;
  color: string;
  description: string;
  parameters: ParameterDefinition[];
};

export const effectInstanceSchema = z.object({
  id: z.string().min(1),
  type: z.enum(effectTypes),
  bypassed: z.boolean(),
  parameters: z.record(z.string(), z.number().finite())
});
export type EffectInstance = z.infer<typeof effectInstanceSchema>;

export const rigStateSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string(),
  name: z.string(),
  inputGain: z.number().min(-24).max(24),
  outputGain: z.number().min(-24).max(12),
  globalBypass: z.boolean(),
  chain: z.array(effectInstanceSchema).max(24),
  tags: z.array(z.string())
});
export type RigState = z.infer<typeof rigStateSchema>;

const addEffect = z.object({
  op: z.literal("addEffect"),
  index: z.number().int().nonnegative(),
  effect: effectInstanceSchema
});
const removeEffect = z.object({ op: z.literal("removeEffect"), effectId: z.string() });
const moveEffect = z.object({
  op: z.literal("moveEffect"),
  effectId: z.string(),
  index: z.number().int().nonnegative()
});
const setParameter = z.object({
  op: z.literal("setParameter"),
  effectId: z.string(),
  parameterId: z.string(),
  value: z.number().finite()
});
const setBypass = z.object({
  op: z.literal("setBypass"),
  effectId: z.string(),
  bypassed: z.boolean()
});

export const proposalOperationSchema = z.discriminatedUnion("op", [
  addEffect, removeEffect, moveEffect, setParameter, setBypass
]);
export type ProposalOperation = z.infer<typeof proposalOperationSchema>;

export const changeProposalSchema = z.object({
  id: z.string(),
  summary: z.string().min(2).max(64),
  rationale: z.string(),
  assumptions: z.array(z.string()),
  warnings: z.array(z.string()),
  operations: z.array(proposalOperationSchema).max(64)
});
export type ChangeProposal = z.infer<typeof changeProposalSchema>;

export type EngineTelemetry = {
  inputPeak: number;
  outputPeak: number;
  cpuLoad: number;
  cpuPeak?: number;
  callbackCount?: number;
  callbacksOver50?: number;
  callbacksOver100?: number;
  uptimeSeconds?: number;
  sampleRate: number;
  bufferFrames: number;
  bufferMin?: number;
  bufferMax?: number;
  bufferStable?: boolean;
  dropouts: number;
  connected: boolean;
  tunerFrequency?: number;
  tunerConfidence?: number;
  recording?: boolean;
  looperState?: "off" | "countingIn" | "capturing" | "playing" | "overdubbing";
  looperCanUndo?: boolean;
};

export type AIAccountStatus = {
  available: boolean;
  authenticated: boolean;
  provider: "chatgpt-codex" | "offline";
  email?: string;
  planType?: string;
  usedPercent?: number;
  resetsAt?: number;
  error?: string;
};

export type LocalRuntimeId = "ollama" | "lmstudio";

export type LocalModelInfo = {
  id: string;
  runtime: LocalRuntimeId;
  runtimeLabel: string;
};

export type LocalAIStatus = {
  available: boolean;
  models: LocalModelInfo[];
  selected?: LocalModelInfo;
  error?: string;
};

export type PresetRecord = {
  id: string;
  name: string;
  tags: string[];
  factory: boolean;
  updatedAt: string;
  rig: RigState;
};

export type AudioDeviceInfo = {
  id: string;
  name: string;
  isDefault: boolean;
};

export type AudioDeviceCatalog = {
  inputs: AudioDeviceInfo[];
  outputs: AudioDeviceInfo[];
  selectedInputId?: string;
  selectedOutputId?: string;
  microphonePermission?: "not-determined" | "granted" | "denied" | "restricted" | "unknown";
};

export type AppAPI = {
  loadRig(): Promise<RigState>;
  saveRig(rig: RigState): Promise<void>;
  sendRig(rig: RigState): Promise<void>;
  requestProposal(prompt: string, rig: RigState): Promise<ChangeProposal>;
  getAIStatus(): Promise<AIAccountStatus>;
  loginWithChatGPT(): Promise<AIAccountStatus>;
  logoutAI(): Promise<AIAccountStatus>;
  getLocalAIStatus(refresh?: boolean): Promise<LocalAIStatus>;
  selectLocalModel(runtime: string, modelId: string): Promise<LocalAIStatus>;
  listPresets(): Promise<PresetRecord[]>;
  savePreset(rig: RigState): Promise<PresetRecord[]>;
  deletePreset(id: string): Promise<PresetRecord[]>;
  exportPreset(rig: RigState): Promise<boolean>;
  importPreset(): Promise<RigState | null>;
  startRecording(): Promise<string | null>;
  stopRecording(): Promise<void>;
  startLooper(tempo: number, bars: number, metronome: boolean, countIn: boolean): Promise<void>;
  stopLooper(): Promise<void>;
  overdubLooper(): Promise<void>;
  undoLooperLayer(): Promise<void>;
  openAudioSettings(): Promise<void>;
  listAudioDevices(): Promise<AudioDeviceCatalog>;
  selectAudioDevices(inputId: string, outputId: string): Promise<AudioDeviceCatalog>;
  requestMicrophoneAccess(): Promise<AudioDeviceCatalog>;
  openMicrophoneSettings(): Promise<void>;
  exportDiagnostics(telemetry: EngineTelemetry): Promise<boolean>;
  subscribeAIStatus(listener: (value: AIAccountStatus) => void): () => void;
  subscribeLocalAIStatus(listener: (value: LocalAIStatus) => void): () => void;
  subscribeTelemetry(listener: (value: EngineTelemetry) => void): () => void;
};
