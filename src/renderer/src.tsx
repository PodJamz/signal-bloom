import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { EFFECTS, DEFAULT_RIG, createEffect } from "../shared/effects";
import { applyProposal } from "../shared/rig";
import type { AIAccountStatus, AudioDeviceCatalog, ChangeProposal, EffectInstance, EffectType, EngineTelemetry, LocalAIStatus, PresetRecord, RigState } from "../shared/contracts";
import "./styles.css";

const EMPTY_TELEMETRY: EngineTelemetry = {
  inputPeak: -60, outputPeak: -60, cpuLoad: 0, sampleRate: 48_000, bufferFrames: 128, dropouts: 0, connected: false
};
const OFFLINE_AI: AIAccountStatus = {
  available: false, authenticated: false, provider: "offline"
};
const OFFLINE_LOCAL_AI: LocalAIStatus = { available: false, models: [] };

function fallbackApi() {
  return {
    loadRig: async () => structuredClone(DEFAULT_RIG),
    saveRig: async () => {},
    sendRig: async () => {},
    requestProposal: async (prompt: string, rig: RigState) => {
      const { createLocalProposal } = await import("../shared/tone-catalog");
      return createLocalProposal(prompt, rig);
    },
    getAIStatus: async () => OFFLINE_AI,
    loginWithChatGPT: async () => OFFLINE_AI,
    logoutAI: async () => OFFLINE_AI,
    getLocalAIStatus: async () => OFFLINE_LOCAL_AI,
    selectLocalModel: async () => OFFLINE_LOCAL_AI,
    listPresets: async () => [],
    savePreset: async () => [],
    deletePreset: async () => [],
    exportPreset: async () => false,
    importPreset: async () => null,
    startRecording: async () => null,
    stopRecording: async () => {},
    startLooper: async () => {},
    stopLooper: async () => {},
    overdubLooper: async () => {},
    undoLooperLayer: async () => {},
    openAudioSettings: async () => {},
  listAudioDevices: async () => ({ inputs: [], outputs: [] }),
  selectAudioDevices: async () => ({ inputs: [], outputs: [] }),
  requestMicrophoneAccess: async () => ({ inputs: [], outputs: [] }),
  openMicrophoneSettings: async () => undefined,
    exportDiagnostics: async () => false,
    subscribeAIStatus: () => () => {},
    subscribeLocalAIStatus: () => () => {},
    subscribeTelemetry: () => () => {}
  };
}

const api = window.signalBloom ?? fallbackApi();

function dbToMeter(value: number): number {
  return Math.max(2, Math.min(100, ((value + 60) / 60) * 100));
}

function tunerReading(frequency?: number, confidence?: number): { note: string; cents: number; frequency: number } | null {
  if (!frequency || !confidence || confidence < 0.6 || frequency < 55 || frequency > 1_200) return null;
  const midi = 69 + 12 * Math.log2(frequency / 440);
  const rounded = Math.round(midi);
  const notes = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
  return {
    note: `${notes[((rounded % 12) + 12) % 12]}${Math.floor(rounded / 12) - 1}`,
    cents: Math.round((midi - rounded) * 100),
    frequency
  };
}

function Meter({ label, value }: { label: string; value: number }) {
  return (
    <div className={`meter-block ${value > -1 ? "clipping" : ""}`}>
      <span>{label}</span>
      <div className="meter-track"><div className="meter-fill" style={{ height: `${dbToMeter(value)}%` }} /></div>
      <small>{value > -1 ? "CLIP" : `${Math.round(value)} dB`}</small>
    </div>
  );
}

function Knob({ label, value, min, max, unit, onChange }: {
  label: string; value: number; min: number; max: number; unit: string; onChange(value: number): void;
}) {
  const angle = -132 + ((value - min) / (max - min)) * 264;
  const display = Math.abs(value) < 10 && value % 1 !== 0 ? value.toFixed(1) : Math.round(value);
  return (
    <label className="knob-control" title={`${label}: ${display}${unit}`}>
      <span className="knob" style={{ "--angle": `${angle}deg` } as React.CSSProperties}>
        <i />
        <input
          aria-label={label}
          type="range"
          min={min}
          max={max}
          step={(max - min) / 100}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
        />
      </span>
      <b>{label}</b>
      <small>{display}{unit === "%" ? "" : ` ${unit}`}</small>
    </label>
  );
}

function ParameterControl({ label, value, min, max, unit, choices, onChange }: {
  label: string; value: number; min: number; max: number; unit: string; choices?: string[]; onChange(value: number): void;
}) {
  if (!choices) return <Knob label={label} value={value} min={min} max={max} unit={unit} onChange={onChange} />;
  return (
    <label className="choice-control">
      <b>{label}</b>
      <select value={Math.round(value)} onChange={(event) => onChange(Number(event.target.value))} aria-label={label}>
        {choices.map((choice, index) => <option key={choice} value={index}>{choice}</option>)}
      </select>
    </label>
  );
}

function Pedal({ effect, selected, onSelect, onToggle, onParameter, onDragStart, onDrop }: {
  effect: EffectInstance;
  selected: boolean;
  onSelect(): void;
  onToggle(): void;
  onParameter(id: string, value: number): void;
  onDragStart(): void;
  onDrop(): void;
}) {
  const definition = EFFECTS[effect.type];
  return (
    <article
      className={`pedal ${selected ? "selected" : ""} ${effect.bypassed ? "bypassed" : ""}`}
      style={{ "--pedal-color": definition.color } as React.CSSProperties}
      onClick={onSelect}
      draggable
      onDragStart={onDragStart}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => { event.preventDefault(); onDrop(); }}
    >
      <header>
        <span>{definition.family}</span>
        <button className="grip" aria-label={`Move ${definition.name}`}>⠿</button>
      </header>
      <h3>{definition.name}</h3>
      <p>{definition.description}</p>
      <div className="knobs">
        {definition.parameters.slice(0, 4).map((parameter) => (
          <ParameterControl
            key={parameter.id}
            {...parameter}
            value={effect.parameters[parameter.id] ?? parameter.default}
            onChange={(value) => onParameter(parameter.id, value)}
          />
        ))}
      </div>
      <button
        className={`footswitch ${effect.bypassed ? "" : "on"}`}
        aria-label={`${effect.bypassed ? "Enable" : "Bypass"} ${definition.name}`}
        onClick={(event) => { event.stopPropagation(); onToggle(); }}
      ><span /></button>
    </article>
  );
}

function ProposalCard({ proposal, onApply, onDismiss }: {
  proposal: ChangeProposal; onApply(): void; onDismiss(): void;
}) {
  const additions = proposal.operations.filter((operation) => operation.op === "addEffect");
  return (
    <div className="proposal-card">
      <div className="proposal-label">PROPOSED RIG</div>
      <h3>{proposal.summary}</h3>
      <p>{proposal.rationale}</p>
      <div className="mini-chain">
        {additions.map((operation) => operation.op === "addEffect" && (
          <span key={operation.effect.id} style={{ borderColor: EFFECTS[operation.effect.type].color }}>
            {EFFECTS[operation.effect.type].name}
          </span>
        ))}
      </div>
      <ul>{proposal.assumptions.map((item) => <li key={item}>{item}</li>)}</ul>
      <div className="proposal-actions">
        <button className="ghost" onClick={onDismiss}>Dismiss</button>
        <button className="primary" onClick={onApply}>Apply &amp; A/B</button>
      </div>
    </div>
  );
}

function App() {
  const [rig, setRig] = useState<RigState>(structuredClone(DEFAULT_RIG));
  const [undo, setUndo] = useState<RigState[]>([]);
  const [slotA, setSlotA] = useState<RigState | null>(null);
  const [slotB, setSlotB] = useState<RigState | null>(null);
  const [activeSlot, setActiveSlot] = useState<"A" | "B">("B");
  const [selected, setSelected] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState(EMPTY_TELEMETRY);
  const [devices, setDevices] = useState<AudioDeviceCatalog>({ inputs: [], outputs: [] });
  const [deviceBusy, setDeviceBusy] = useState(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [aiStatus, setAIStatus] = useState<AIAccountStatus>(OFFLINE_AI);
  const [localAI, setLocalAI] = useState<LocalAIStatus>(OFFLINE_LOCAL_AI);
  const [localBusy, setLocalBusy] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(true);
  const [prompt, setPrompt] = useState("");
  const [proposal, setProposal] = useState<ChangeProposal | null>(null);
  const [thinking, setThinking] = useState(false);
  const [clarification, setClarification] = useState<string | null>(null);
  const [assistantError, setAssistantError] = useState<string | null>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [presets, setPresets] = useState<PresetRecord[]>([]);
  const [presetSearch, setPresetSearch] = useState("");
  const [transport, setTransport] = useState<"idle" | "recording" | "looping">("idle");
  const [transportBusy, setTransportBusy] = useState(false);
  const [tempo, setTempo] = useState(92);
  const [loopBars, setLoopBars] = useState(4);
  const [metronome, setMetronome] = useState(true);
  const [countIn, setCountIn] = useState(true);
  const [calibrating, setCalibrating] = useState(false);
  const dragIndex = useRef<number | null>(null);
  const calibrationPeak = useRef(-60);
  const calibrationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    api.loadRig().then(setRig).catch(() => setRig(structuredClone(DEFAULT_RIG)));
    api.listPresets().then(setPresets).catch(() => setPresets([]));
    api.listAudioDevices().then(setDevices).catch((error) => setDeviceError(error instanceof Error ? error.message : "Unable to list audio devices"));
    api.getAIStatus().then(setAIStatus).catch(() => setAIStatus(OFFLINE_AI));
    api.getLocalAIStatus().then(setLocalAI).catch(() => setLocalAI(OFFLINE_LOCAL_AI));
    const stopTelemetry = api.subscribeTelemetry(setTelemetry);
    const stopAI = api.subscribeAIStatus(setAIStatus);
    const stopLocalAI = api.subscribeLocalAIStatus(setLocalAI);
    return () => {
      stopTelemetry();
      stopAI();
      stopLocalAI();
      if (calibrationTimer.current) clearTimeout(calibrationTimer.current);
    };
  }, []);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "visible" || deviceBusy) return;
      api.listAudioDevices()
        .then((catalog) => {
          setDevices(catalog);
          setDeviceError(null);
        })
        .catch((error) => setDeviceError(error instanceof Error ? error.message : "Unable to refresh audio devices"));
    };
    const timer = window.setInterval(refresh, 2_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [deviceBusy]);

  useEffect(() => {
    if (calibrating) calibrationPeak.current = Math.max(calibrationPeak.current, telemetry.inputPeak);
  }, [calibrating, telemetry.inputPeak]);

  useEffect(() => {
    const timer = setTimeout(() => {
      api.saveRig(rig).catch(console.error);
      api.sendRig(rig).catch(console.error);
    }, 120);
    return () => clearTimeout(timer);
  }, [rig]);

  const commit = useCallback((updater: (value: RigState) => RigState) => {
    setRig((current) => {
      setUndo((items) => [...items.slice(-19), structuredClone(current)]);
      return updater(structuredClone(current));
    });
  }, []);

  const undoLast = useCallback(() => {
    setUndo((items) => {
      const previous = items.at(-1);
      if (previous) setRig(structuredClone(previous));
      return previous ? items.slice(0, -1) : items;
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const editing = target?.matches("input, textarea, select, [contenteditable='true']");
      if (editing) return;
      if (event.metaKey && !event.shiftKey && event.key.toLowerCase() === "z") {
        event.preventDefault();
        undoLast();
      }
      if (event.metaKey && event.shiftKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        setRig((current) => ({ ...current, globalBypass: !current.globalBypass }));
      }
      if (event.key === "Escape") {
        setLibraryOpen(false);
        setProposal(null);
        setSelected(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [undoLast]);

  const setParameter = (effectId: string, parameterId: string, value: number) => {
    setRig((current) => ({
      ...current,
      chain: current.chain.map((effect) => effect.id === effectId
        ? { ...effect, parameters: { ...effect.parameters, [parameterId]: value } }
        : effect)
    }));
  };

  const toggleRecording = async () => {
    if (transportBusy) return;
    setTransportBusy(true);
    try {
      if (transport === "recording") {
        await api.stopRecording();
        setTransport("idle");
      } else {
        const path = await api.startRecording();
        if (path) setTransport("recording");
      }
    } finally {
      setTransportBusy(false);
    }
  };

  const startCalibration = () => {
    if (calibrationTimer.current) clearTimeout(calibrationTimer.current);
    calibrationPeak.current = -60;
    setCalibrating(true);
    calibrationTimer.current = setTimeout(() => {
      const trim = Math.max(-24, Math.min(24, -12 - calibrationPeak.current));
      setRig((current) => ({ ...current, inputGain: Math.round(trim * 10) / 10 }));
      setCalibrating(false);
      calibrationTimer.current = null;
    }, 5_000);
  };

  const stopTransport = async () => {
    if (transportBusy) return;
    setTransportBusy(true);
    try {
      if (transport === "recording") await api.stopRecording();
      if (transport === "looping") await api.stopLooper();
      setTransport("idle");
    } finally {
      setTransportBusy(false);
    }
  };

  const toggleLooper = async () => {
    if (transportBusy) return;
    setTransportBusy(true);
    try {
      if (transport === "looping") {
        await api.stopLooper();
        setTransport("idle");
      } else {
        if (transport === "recording") await api.stopRecording();
        await api.startLooper(tempo, loopBars, metronome, countIn);
        setTransport("looping");
      }
    } finally {
      setTransportBusy(false);
    }
  };

  const submitPrompt = async () => {
    if (!prompt.trim() || thinking) return;
    const request = prompt.trim();
    if (/comfortably numb/i.test(request) && !/(first|second|solo|verse|intro|chorus|outro)/i.test(request)) {
      setClarification("Which section should I build around?");
      setProposal(null);
      setAssistantError(null);
      return;
    }
    setThinking(true);
    setClarification(null);
    setAssistantError(null);
    setProposal(null);
    try {
      setProposal(await api.requestProposal(request, rig));
      setPrompt("");
    } catch (error) {
      setAssistantError(error instanceof Error ? error.message : "The tone guide could not create this rig.");
    } finally {
      setThinking(false);
    }
  };

  const applyAIProposal = () => {
    if (!proposal) return;
    const before = structuredClone(rig);
    commit((current) => {
      const next = applyProposal(current, proposal);
      setSlotA(before);
      setSlotB(structuredClone(next));
      setActiveSlot("B");
      return next;
    });
    setProposal(null);
  };

  const swapSlot = (slot: "A" | "B") => {
    const target = slot === "A" ? slotA : slotB;
    if (!target) return;
    setActiveSlot(slot);
    setRig(structuredClone(target));
  };

  const saveCurrentPreset = async () => {
    const value = rig.id.startsWith("factory-")
      ? { ...rig, id: crypto.randomUUID(), name: `${rig.name} Copy` }
      : rig;
    if (value !== rig) setRig(value);
    setPresets(await api.savePreset(value));
  };

  const selectedEffect = rig.chain.find((effect) => effect.id === selected);
  const selectedInputId = devices.selectedInputId
    ?? devices.inputs.find((device) => device.isDefault)?.id
    ?? devices.inputs[0]?.id
    ?? "";
  const selectedOutputId = devices.selectedOutputId
    ?? devices.outputs.find((device) => device.isDefault)?.id
    ?? devices.outputs[0]?.id
    ?? "";
  const selectDevices = async (inputId: string, outputId: string) => {
    if (!inputId || !outputId || deviceBusy) return;
    setDeviceBusy(true);
    setDeviceError(null);
    try {
      setDevices(await api.selectAudioDevices(inputId, outputId));
    } catch (error) {
      setDeviceError(error instanceof Error ? error.message : "Unable to configure this interface");
      setDevices(await api.listAudioDevices());
    } finally {
      setDeviceBusy(false);
    }
  };
  const latency = useMemo(() => ((telemetry.bufferFrames / telemetry.sampleRate) * 2_000).toFixed(1), [telemetry]);
  const tuner = useMemo(() => tunerReading(telemetry.tunerFrequency, telemetry.tunerConfidence), [telemetry.tunerFrequency, telemetry.tunerConfidence]);
  const transportLabel = transport === "recording"
    ? (telemetry.recording ? "RECORDING" : "ARMING…")
    : transport === "looping"
      ? (telemetry.looperState === "capturing"
          ? `CAPTURING ${loopBars} ${loopBars === 1 ? "BAR" : "BARS"}`
          : telemetry.looperState === "countingIn"
            ? "COUNT-IN"
          : telemetry.looperState === "overdubbing"
            ? "OVERDUBBING"
            : telemetry.looperState === "playing" ? "LOOPING" : "ARMING…")
      : "READY";
  const observedBufferRange = telemetry.bufferMin && telemetry.bufferMax
    ? `${telemetry.bufferMin}–${telemetry.bufferMax}`
    : `${telemetry.bufferFrames}`;
  const rtGate = telemetry.bufferStable === false
    ? { label: "ADAPTER FAIL", className: "warning" }
    : (telemetry.uptimeSeconds ?? 0) < 1_800
      ? { label: `SOAK ${Math.floor((telemetry.uptimeSeconds ?? 0) / 60)}/30m`, className: "" }
      : telemetry.dropouts === 0
        && (telemetry.callbacksOver100 ?? 0) === 0
        && (telemetry.callbackCount ?? 0) > 0
        && (telemetry.callbacksOver50 ?? 0) / (telemetry.callbackCount ?? 1) <= 0.0001
        ? { label: "PASS", className: "healthy" }
        : { label: "FAIL", className: "warning" };
  const visiblePresets = useMemo(() => {
    const query = presetSearch.trim().toLowerCase();
    return presets.filter((item) => !query || item.name.toLowerCase().includes(query) || item.tags.some((tag) => tag.includes(query))).slice(0, 8);
  }, [presets, presetSearch]);

  return (
    <main className={`app ${assistantOpen ? "with-assistant" : ""}`}>
      <header className="topbar">
        <div className="brand"><div className="brand-mark">S</div><div><b>SIGNAL BLOOM</b><span>GUITAR STUDIO</span></div></div>
        <div className="preset-title">
          <span>ACTIVE RIG</span>
          <input value={rig.name} title={rig.name} onChange={(event) => setRig({ ...rig, name: event.target.value })} aria-label="Rig name" />
          <button className="save-pill" onClick={saveCurrentPreset}>SAVE PRESET</button>
        </div>
        <div className="top-actions">
          <button className="icon-button" disabled={!undo.length} onClick={undoLast} aria-label="Undo" title="Undo (⌘Z)">↶</button>
          <div className="ab-switch">
            <button className={activeSlot === "A" ? "active" : ""} disabled={!slotA} onClick={() => swapSlot("A")}>A</button>
            <button className={activeSlot === "B" ? "active" : ""} disabled={!slotB} onClick={() => swapSlot("B")}>B</button>
          </div>
          <button title="Global bypass (⌘⇧B)" className={`bypass ${rig.globalBypass ? "active" : ""}`} onClick={() => setRig({ ...rig, globalBypass: !rig.globalBypass })}>
            <i /> {rig.globalBypass ? "BYPASSED" : "LIVE"}
          </button>
          <button className={`assistant-toggle ${assistantOpen ? "active" : ""}`} onClick={() => setAssistantOpen(!assistantOpen)}>✦</button>
        </div>
      </header>

      <section className="workspace">
        <aside className="left-rail">
          <div className="device-card">
            <span className="eyebrow">AUDIO INTERFACE</span>
            <strong>{deviceBusy ? "Restarting audio…" : telemetry.connected ? "Engine connected" : "Waiting for engine"}</strong>
            <small>Core Audio · {(telemetry.sampleRate / 1_000).toFixed(1)} kHz</small>
            <label className="device-select">
              <span>GUITAR INPUT</span>
              <select
                aria-label="Guitar input device"
                value={selectedInputId}
                disabled={deviceBusy || !devices.inputs.length}
                onChange={(event) => selectDevices(event.target.value, selectedOutputId)}
              >
                {!devices.inputs.length && <option value="">No inputs found</option>}
                {devices.inputs.map((device) => <option key={device.id} value={device.id}>{device.name}{device.isDefault ? " · Default" : ""}</option>)}
              </select>
            </label>
            <label className="device-select">
              <span>MONITOR OUTPUT</span>
              <select
                aria-label="Monitor output device"
                value={selectedOutputId}
                disabled={deviceBusy || !devices.outputs.length}
                onChange={(event) => selectDevices(selectedInputId, event.target.value)}
              >
                {!devices.outputs.length && <option value="">No outputs found</option>}
                {devices.outputs.map((device) => <option key={device.id} value={device.id}>{device.name}{device.isDefault ? " · Default" : ""}</option>)}
              </select>
            </label>
            {deviceError && <p className="device-error">{deviceError}</p>}
            {devices.microphonePermission && devices.microphonePermission !== "granted" && (
              <div className="permission-card">
                <strong>Microphone access required</strong>
                <small>macOS is blocking audio from guitar inputs.</small>
                <button onClick={async () => {
                  if (devices.microphonePermission === "denied" || devices.microphonePermission === "restricted") {
                    await api.openMicrophoneSettings();
                    return;
                  }
                  setDeviceBusy(true);
                  try { setDevices(await api.requestMicrophoneAccess()); }
                  finally { setDeviceBusy(false); }
                }}>
                  {devices.microphonePermission === "not-determined" ? "Allow Microphone Access" : "Open Microphone Privacy"}
                </button>
              </div>
            )}
            <label className="input-trim">
              <span>INPUT TRIM</span>
              <input type="range" min="-24" max="24" step="0.5" value={rig.inputGain} onChange={(event) => setRig({ ...rig, inputGain: Number(event.target.value) })} />
              <b>{rig.inputGain > 0 ? "+" : ""}{rig.inputGain.toFixed(1)} dB</b>
            </label>
            <button className={calibrating ? "active" : ""} disabled={calibrating || !telemetry.connected} onClick={startCalibration}>
              {calibrating ? "Play your hardest…" : "Calibrate Input · 5 sec"}
            </button>
            <button onClick={async () => {
              setDeviceError(null);
              try { setDevices(await api.listAudioDevices()); } catch (error) {
                setDeviceError(error instanceof Error ? error.message : "Unable to refresh devices");
              }
            }}>Refresh Devices</button>
            <button onClick={() => api.openAudioSettings()}>Open Audio Settings</button>
          </div>
          <div className="preset-browser">
            <div className="preset-browser-head">
              <span className="eyebrow">PRESETS</span>
              <div>
                <button title="Import preset" onClick={async () => {
                  const imported = await api.importPreset();
                  if (imported) {
                    setRig(imported);
                    setPresets(await api.listPresets());
                  }
                }}>↓</button>
                <button title="Export active preset" onClick={() => api.exportPreset(rig)}>↑</button>
              </div>
            </div>
            <input value={presetSearch} onChange={(event) => setPresetSearch(event.target.value)} placeholder="Search tones…" aria-label="Search presets" />
            <div className="preset-list">
              {visiblePresets.map((item) => (
                <div className="preset-row" key={`${item.factory ? "factory" : "user"}-${item.id}`}>
                  <button className={rig.id === item.rig.id ? "active" : ""} onClick={() => {
                    setUndo((values) => [...values.slice(-19), structuredClone(rig)]);
                    setRig(structuredClone(item.rig));
                  }}>
                    <span>{item.name}</span>
                    <small>{item.factory ? "FACTORY" : "YOURS"} · {item.tags[0] ?? "tone"}</small>
                  </button>
                  {!item.factory && (
                    <button className="delete-preset" aria-label={`Delete ${item.name}`} onClick={async () => setPresets(await api.deletePreset(item.id))}>×</button>
                  )}
                </div>
              ))}
            </div>
          </div>
          <div className="meters">
            <Meter label="IN" value={telemetry.inputPeak} />
            <Meter label="OUT" value={telemetry.outputPeak} />
          </div>
          <div className="status-card">
            <div><span>BUFFER</span><b className={telemetry.bufferStable === false ? "warning" : ""} title={telemetry.bufferStable === false ? `Observed ${observedBufferRange} frames; the requested 64/128-frame release target was not held` : undefined}>{telemetry.bufferFrames}{telemetry.bufferStable === false ? " ⚠" : ""}</b></div>
            <div><span>I/O BUFFERS</span><b>{latency} ms</b></div>
            <div><span>ENGINE</span><b className="healthy">{telemetry.connected ? "NATIVE" : "PREVIEW"}</b></div>
            <div><span>DSP NOW / PEAK</span><b title={`${(telemetry.callbackCount ?? 0).toLocaleString()} callbacks observed`}>{Math.round(telemetry.cpuLoad * 100)}% / {Math.round((telemetry.cpuPeak ?? telemetry.cpuLoad) * 100)}%</b></div>
            <div><span>30m RT GATE</span><b className={rtGate.className} title={`${telemetry.callbacksOver50 ?? 0} callbacks ≥50%; ${telemetry.callbacksOver100 ?? 0} missed deadline; ${telemetry.dropouts} dropouts`}>{rtGate.label}</b></div>
            <button className="diagnostics-button" onClick={() => api.exportDiagnostics(telemetry)}>Export diagnostics</button>
          </div>
          <div className={`tuner ${tuner ? "hearing" : ""}`}>
            <span>TUNER</span>
            <strong>{tuner?.note ?? "—"}</strong>
            <div className="tuner-scale">
              <i style={{ left: `${tuner ? Math.max(3, Math.min(97, 50 + tuner.cents)) : 50}%` }} />
            </div>
            <small>{tuner ? `${tuner.cents > 0 ? "+" : ""}${tuner.cents} cents · ${tuner.frequency.toFixed(1)} Hz` : "Play a note"}</small>
          </div>
        </aside>

        <section className="board-area">
          <div className="board-header">
            <div><span className="eyebrow">SIGNAL PATH</span><h1>Pedalboard</h1></div>
            <button className="add-button" onClick={() => setLibraryOpen(!libraryOpen)}>＋ Add effect</button>
          </div>
          {libraryOpen && (
            <div className="effect-library">
              {(Object.keys(EFFECTS) as EffectType[]).map((type) => (
                <button key={type} onClick={() => {
                  commit((current) => ({ ...current, chain: [...current.chain, createEffect(type)] }));
                  setLibraryOpen(false);
                }}>
                  <i style={{ background: EFFECTS[type].color }} />
                  <span><b>{EFFECTS[type].name}</b><small>{EFFECTS[type].family}</small></span>
                </button>
              ))}
            </div>
          )}
          <div className="pedal-scroll">
            <div className="pedalboard">
              {rig.chain.map((effect, index) => (
                <React.Fragment key={effect.id}>
                  <div className="jack" />
                  <Pedal
                    effect={effect}
                    selected={effect.id === selected}
                    onSelect={() => setSelected(effect.id === selected ? null : effect.id)}
                    onToggle={() => commit((current) => ({
                      ...current,
                      chain: current.chain.map((item) => item.id === effect.id ? { ...item, bypassed: !item.bypassed } : item)
                    }))}
                    onParameter={(id, value) => setParameter(effect.id, id, value)}
                    onDragStart={() => { dragIndex.current = index; }}
                    onDrop={() => {
                      if (dragIndex.current === null || dragIndex.current === index) return;
                      commit((current) => {
                        const chain = [...current.chain];
                        const [moved] = chain.splice(dragIndex.current!, 1);
                        if (moved) chain.splice(index, 0, moved);
                        return { ...current, chain };
                      });
                      dragIndex.current = null;
                    }}
                  />
                </React.Fragment>
              ))}
              <div className="jack" />
            </div>
          </div>
          {selectedEffect && (
            <div className="detail-drawer">
              <div>
                <span className="eyebrow">DETAILED CONTROL</span>
                <h3>{EFFECTS[selectedEffect.type].name}</h3>
              </div>
              <div className="detail-knobs">
                {EFFECTS[selectedEffect.type].parameters.map((parameter) => (
                  <ParameterControl key={parameter.id} {...parameter} value={selectedEffect.parameters[parameter.id] ?? parameter.default} onChange={(value) => setParameter(selectedEffect.id, parameter.id, value)} />
                ))}
              </div>
              <button className="remove" onClick={() => {
                commit((current) => ({ ...current, chain: current.chain.filter((effect) => effect.id !== selectedEffect.id) }));
                setSelected(null);
              }}>Remove</button>
            </div>
          )}
        </section>

        {assistantOpen && (
          <aside className="assistant">
            <div className="assistant-head">
              <div className="spark">✦</div>
              <div>
                <span>THE TONE GUIDE · {aiStatus.authenticated ? "CHATGPT" : localAI.available ? "LOCAL" : "OFFLINE"}</span>
                <h2>Ask for a sound</h2>
              </div>
              <button onClick={() => setAssistantOpen(false)}>×</button>
            </div>
            <div className="conversation">
              <div className={`account-card ${aiStatus.authenticated ? "connected" : ""}`}>
                <div className="account-icon">{aiStatus.authenticated ? "✓" : "◎"}</div>
                <div>
                  <strong>{aiStatus.authenticated ? `ChatGPT ${aiStatus.planType ?? ""}` : "Connect ChatGPT"}</strong>
                  <small>
                    {aiStatus.authenticated
                      ? `${aiStatus.email ?? "Account connected"}${aiStatus.usedPercent !== undefined ? ` · ${Math.round(aiStatus.usedPercent)}% used` : ""}`
                      : aiStatus.available
                        ? aiStatus.error ?? "Use your Codex subscription quota"
                        : aiStatus.error ?? "Codex runtime unavailable · curated tones active"}
                  </small>
                  {aiStatus.authenticated && aiStatus.usedPercent !== undefined && (
                    <span className="quota"><i style={{ width: `${Math.min(100, aiStatus.usedPercent)}%` }} /></span>
                  )}
                </div>
                <button
                  disabled={authBusy || !aiStatus.available}
                  onClick={async () => {
                    setAuthBusy(true);
                    try {
                      setAIStatus(aiStatus.authenticated ? await api.logoutAI() : await api.loginWithChatGPT());
                    } finally {
                      setAuthBusy(false);
                    }
                  }}
                >
                  {authBusy ? "…" : aiStatus.authenticated ? "Sign out" : "Connect"}
                </button>
              </div>
              <div className={`account-card ${localAI.available ? "connected" : ""}`}>
                <div className="account-icon">{localAI.available ? "✓" : "◎"}</div>
                <div>
                  <strong>{localAI.available ? "Local model" : "Connect a local model"}</strong>
                  <small>
                    {localAI.available
                      ? `${localAI.selected?.runtimeLabel ?? "Local"} · private, on this Mac`
                      : localAI.error ?? "Start Ollama or LM Studio, then refresh"}
                  </small>
                  {localAI.available && (
                    <select
                      className="model-select"
                      aria-label="Local model"
                      value={localAI.selected ? `${localAI.selected.runtime}::${localAI.selected.id}` : ""}
                      disabled={localBusy}
                      onChange={async (event) => {
                        const [runtime, ...rest] = event.target.value.split("::");
                        if (!runtime || !rest.length) return;
                        setLocalBusy(true);
                        try { setLocalAI(await api.selectLocalModel(runtime, rest.join("::"))); }
                        finally { setLocalBusy(false); }
                      }}
                    >
                      {localAI.models.map((model) => (
                        <option key={`${model.runtime}::${model.id}`} value={`${model.runtime}::${model.id}`}>
                          {model.id} · {model.runtimeLabel}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <button
                  disabled={localBusy}
                  onClick={async () => {
                    setLocalBusy(true);
                    try { setLocalAI(await api.getLocalAIStatus(true)); }
                    finally { setLocalBusy(false); }
                  }}
                >
                  {localBusy ? "…" : "Refresh"}
                </button>
              </div>
              <div className="guide-message">
                <span>✦</span>
                <p>Describe a song, player, era or feeling. I’ll build a complete rig you can preview before it touches your sound.</p>
              </div>
              <div className="suggestions">
                {["Comfortably Numb, second solo", "Dreamy shoegaze wash", "Tight polished funk"].map((suggestion) => (
                  <button key={suggestion} onClick={() => setPrompt(suggestion)}>{suggestion}</button>
                ))}
              </div>
              {clarification && (
                <div className="clarification">
                  <p>{clarification}</p>
                  {["clean verse", "first solo", "second solo"].map((section) => (
                    <button key={section} onClick={() => {
                      setPrompt(`Comfortably Numb, ${section}`);
                      setClarification(null);
                    }}>{section}</button>
                  ))}
                </div>
              )}
              {assistantError && <div className="assistant-error">⚠ {assistantError}</div>}
              {thinking && <div className="thinking"><i /><i /><i /> Shaping the signal…</div>}
              {proposal && <ProposalCard proposal={proposal} onApply={applyAIProposal} onDismiss={() => setProposal(null)} />}
            </div>
            <div className="composer">
              <textarea
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); submitPrompt(); }
                }}
                placeholder="Make it sing, but keep the low end tight…"
                aria-label="Tone request"
              />
              <button disabled={!prompt.trim() || thinking} onClick={submitPrompt}>↑</button>
              <small>Audio stays on this Mac · {aiStatus.authenticated ? "ChatGPT connected" : localAI.available ? `${localAI.selected?.id ?? "local model"}` : "offline recipes"}</small>
            </div>
          </aside>
        )}
      </section>

      <footer className="transport">
        <div className="tempo">
          <span>TEMPO</span><button onClick={() => setTempo(Math.max(40, tempo - 1))}>−</button><b>{tempo}</b><button onClick={() => setTempo(Math.min(240, tempo + 1))}>＋</button><small>BPM</small>
          <select aria-label="Loop length" value={loopBars} onChange={(event) => setLoopBars(Number(event.target.value))}>
            {[1, 2, 4, 8, 16, 32].map((bars) => <option key={bars} value={bars}>{bars} bar{bars === 1 ? "" : "s"}</option>)}
          </select>
          <label title="Hear a click while looping"><input type="checkbox" checked={metronome} onChange={(event) => setMetronome(event.target.checked)} /> CLICK</label>
          <label title="Wait one bar before loop capture"><input type="checkbox" checked={countIn} onChange={(event) => setCountIn(event.target.checked)} /> COUNT-IN</label>
        </div>
        <div className="transport-controls">
          <button disabled={transportBusy} className={transport === "looping" ? "active" : ""} onClick={toggleLooper}>↻ <span>{transport === "looping" ? "CLEAR LOOP" : `${loopBars}-BAR LOOP`}</span></button>
          {transport === "looping" && (
            <>
              <button
                className={telemetry.looperState === "overdubbing" ? "active" : ""}
                disabled={telemetry.looperState !== "playing"}
                onClick={() => api.overdubLooper()}
              >＋ <span>OVERDUB</span></button>
              <button disabled={!telemetry.looperCanUndo} onClick={() => api.undoLooperLayer()}>↶ <span>UNDO LAYER</span></button>
            </>
          )}
          <button disabled={transportBusy} className={`record ${transport === "recording" ? "active" : ""}`} onClick={toggleRecording}><i /> <span>{transport === "recording" ? "FINISH TAKE" : "RECORD RIFF"}</span></button>
          <button disabled={transport === "idle" || transportBusy} onClick={stopTransport}>■ <span>STOP</span></button>
        </div>
        <div className="transport-status"><i className={transport !== "idle" ? "active" : ""} /><span>{transportLabel}</span><small>24-bit · Dry + Wet</small></div>
      </footer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
