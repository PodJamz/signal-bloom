import type { PresetRecord, RigState } from "./contracts";
import { createEffect, DEFAULT_RIG } from "./effects";

function preset(id: string, name: string, tags: string[], chain: RigState["chain"]): PresetRecord {
  return {
    id,
    name,
    tags,
    factory: true,
    updatedAt: "2026-07-24T00:00:00.000Z",
    rig: {
      schemaVersion: 1,
      id,
      name,
      inputGain: 0,
      outputGain: -3,
      globalBypass: false,
      tags,
      chain
    }
  };
}

function configured(type: Parameters<typeof createEffect>[0], id: string, values: Record<string, number>) {
  const effect = createEffect(type, id);
  Object.assign(effect.parameters, values);
  return effect;
}

export const FACTORY_PRESETS: PresetRecord[] = [
  { id: DEFAULT_RIG.id, name: DEFAULT_RIG.name, tags: DEFAULT_RIG.tags, factory: true, updatedAt: "2026-07-24T00:00:00.000Z", rig: DEFAULT_RIG },
  preset("factory-soaring-wall", "Soaring Wall Lead", ["lead", "classic", "ambient"], [
    configured("gate", "sw-gate", { threshold: -62, release: 160 }),
    configured("compressor", "sw-comp", { sustain: 58, attack: 34, level: 2 }),
    configured("fuzz", "sw-fuzz", { fuzz: 62, bias: 53, level: -1 }),
    configured("eq", "sw-eq", { low: -1, lowMid: 2, highMid: 3.5, high: -1 }),
    configured("amp", "sw-amp", { gain: 48, bass: 47, mid: 66, treble: 54, presence: 50, master: 68 }),
    configured("cabinet", "sw-cab", { mic: 58, room: 15, lowCut: 76 }),
    configured("delay", "sw-delay", { time: 430, feedback: 42, tone: 38, mix: 27 }),
    configured("reverb", "sw-reverb", { decay: 4.4, preDelay: 31, tone: 44, mix: 21 })
  ]),
  preset("factory-violet-wash", "Violet Wash", ["shoegaze", "ambient", "wide"], [
    configured("compressor", "vw-comp", { sustain: 52, attack: 20, level: 1 }),
    configured("overdrive", "vw-drive", { drive: 46, tone: 42, level: 1 }),
    configured("amp", "vw-amp", { gain: 38, bass: 55, mid: 48, treble: 44, presence: 40, master: 65 }),
    configured("cabinet", "vw-cab", { mic: 40, room: 22, lowCut: 68 }),
    configured("chorus", "vw-chorus", { rate: 0.45, depth: 52, mix: 32 }),
    configured("delay", "vw-delay", { time: 510, feedback: 48, tone: 32, mix: 33 }),
    configured("reverb", "vw-reverb", { decay: 8.2, preDelay: 12, tone: 36, mix: 48 })
  ]),
  preset("factory-polished-chops", "Polished Chops", ["clean", "funk", "rhythm"], [
    configured("gate", "pc-gate", { threshold: -57, release: 75 }),
    configured("compressor", "pc-comp", { sustain: 66, attack: 8, level: 2 }),
    configured("eq", "pc-eq", { low: -3, lowMid: -1, highMid: 2, high: 2 }),
    configured("amp", "pc-amp", { gain: 20, bass: 42, mid: 48, treble: 66, presence: 62, master: 72 }),
    configured("cabinet", "pc-cab", { mic: 34, room: 10, lowCut: 92 }),
    configured("chorus", "pc-chorus", { rate: 0.8, depth: 20, mix: 12 })
  ])
];
