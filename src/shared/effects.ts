import type { EffectDefinition, EffectInstance, EffectType, RigState } from "./contracts";

const p = (id: string, label: string, min: number, max: number, value: number, unit = "%", choices?: string[]) =>
  ({ id, label, min, max, default: value, unit, choices });

export const EFFECTS: Record<EffectType, EffectDefinition> = {
  gate: { type: "gate", name: "Hush Gate", family: "UTILITY", color: "#bac7b2", description: "Transparent downward expander", parameters: [p("threshold", "Threshold", -80, -20, -58, "dB"), p("release", "Release", 10, 500, 120, "ms")] },
  compressor: { type: "compressor", name: "Velvet Comp", family: "DYNAMICS", color: "#d7ad68", description: "Soft-knee studio compression", parameters: [p("sustain", "Sustain", 0, 100, 45), p("attack", "Attack", 1, 100, 28, "ms"), p("level", "Level", -12, 12, 1, "dB")] },
  boost: { type: "boost", name: "Lift", family: "DRIVE", color: "#efc15d", description: "Clean boost with tone shaping", parameters: [p("gain", "Gain", 0, 18, 5, "dB"), p("tone", "Tone", 0, 100, 50)] },
  overdrive: { type: "overdrive", name: "Amber Drive", family: "DRIVE", color: "#d69b45", description: "Touch-sensitive asymmetric overdrive", parameters: [p("drive", "Drive", 0, 100, 40), p("tone", "Tone", 0, 100, 52), p("level", "Level", -12, 12, 0, "dB")] },
  fuzz: { type: "fuzz", name: "Solar Fuzz", family: "DRIVE", color: "#d86650", description: "Saturated vintage fuzz", parameters: [p("fuzz", "Fuzz", 0, 100, 70), p("bias", "Bias", 0, 100, 50), p("level", "Level", -12, 12, -2, "dB")] },
  eq: { type: "eq", name: "Contour", family: "TONE", color: "#9eaa8f", description: "Musical four-band equalizer", parameters: [p("low", "Low", -12, 12, 0, "dB"), p("lowMid", "Low Mid", -12, 12, 0, "dB"), p("highMid", "High Mid", -12, 12, 0, "dB"), p("high", "High", -12, 12, 0, "dB")] },
  amp: { type: "amp", name: "Northstar Amp", family: "AMP", color: "#718d94", description: "Four responsive amplifier voices", parameters: [p("gain", "Gain", 0, 100, 42), p("bass", "Bass", 0, 100, 48), p("mid", "Mid", 0, 100, 58), p("treble", "Treble", 0, 100, 55), p("presence", "Presence", 0, 100, 48), p("master", "Master", 0, 100, 62), p("voice", "Voice", 0, 3, 0, "", ["American Clean", "British Crunch", "Vintage Headroom", "Modern Gain"])] },
  cabinet: { type: "cabinet", name: "Open Back 2×12", family: "CABINET", color: "#8c745d", description: "Original compact cabinet response", parameters: [p("mic", "Mic Position", 0, 100, 44), p("room", "Room", 0, 100, 12), p("lowCut", "Low Cut", 40, 180, 75, "Hz")] },
  chorus: { type: "chorus", name: "Glass Chorus", family: "MODULATION", color: "#77aeb6", description: "Wide analog-style chorus", parameters: [p("rate", "Rate", 0.05, 8, 0.7, "Hz"), p("depth", "Depth", 0, 100, 35), p("mix", "Mix", 0, 100, 28)] },
  phaser: { type: "phaser", name: "Orbit", family: "MODULATION", color: "#8d87ad", description: "Four-stage phaser", parameters: [p("rate", "Rate", 0.05, 10, 0.5, "Hz"), p("depth", "Depth", 0, 100, 50), p("feedback", "Feedback", 0, 90, 35)] },
  tremolo: { type: "tremolo", name: "Pulse", family: "MODULATION", color: "#bd786f", description: "Bias and optical tremolo", parameters: [p("rate", "Rate", 0.2, 14, 4, "Hz"), p("depth", "Depth", 0, 100, 45), p("shape", "Shape", 0, 100, 35)] },
  delay: { type: "delay", name: "Halo Echo", family: "TIME", color: "#748fb1", description: "Stereo tape and digital echoes", parameters: [p("time", "Time", 30, 1200, 430, "ms"), p("feedback", "Feedback", 0, 92, 38), p("tone", "Tone", 0, 100, 42), p("mix", "Mix", 0, 100, 28)] },
  reverb: { type: "reverb", name: "Afterglow", family: "SPACE", color: "#8e82a8", description: "Plate, room, hall and spring spaces", parameters: [p("decay", "Decay", 0.2, 12, 3.8, "s"), p("preDelay", "Pre-delay", 0, 180, 24, "ms"), p("tone", "Tone", 0, 100, 48), p("mix", "Mix", 0, 100, 24)] }
};

export function createEffect(type: EffectType, id = `${type}-${crypto.randomUUID()}`): EffectInstance {
  return {
    id,
    type,
    bypassed: false,
    parameters: Object.fromEntries(EFFECTS[type].parameters.map((parameter) => [parameter.id, parameter.default]))
  };
}

export const DEFAULT_RIG: RigState = {
  schemaVersion: 1,
  id: "factory-clean-canvas",
  name: "Clean Canvas",
  inputGain: 0,
  outputGain: -3,
  globalBypass: false,
  tags: ["clean", "ambient"],
  chain: [
    createEffect("gate", "gate-1"),
    createEffect("compressor", "compressor-1"),
    createEffect("overdrive", "overdrive-1"),
    createEffect("amp", "amp-1"),
    createEffect("cabinet", "cabinet-1"),
    createEffect("delay", "delay-1"),
    createEffect("reverb", "reverb-1")
  ]
};
