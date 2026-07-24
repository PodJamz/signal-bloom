import { createEffect } from "./effects";
import type { ChangeProposal, EffectInstance, RigState } from "./contracts";

type Recipe = {
  matches: RegExp;
  title: string;
  rationale: string;
  assumptions: string[];
  chain: Array<[EffectInstance["type"], Record<string, number>]>;
};

const RECIPES: Recipe[] = [
  {
    matches: /comfortably numb|gilmour|soaring.*lead|pink floyd/i,
    title: "Soaring Wall Lead",
    rationale: "A sustained, mid-forward lead into a high-headroom amp, with a dark repeating echo and spacious plate tail.",
    assumptions: ["Inspired by the second solo's larger, more driven live feel.", "A bridge pickup with the guitar tone backed off slightly will get closest."],
    chain: [
      ["gate", { threshold: -62, release: 160 }],
      ["compressor", { sustain: 58, attack: 34, level: 2 }],
      ["fuzz", { fuzz: 62, bias: 53, level: -1 }],
      ["eq", { low: -1, lowMid: 2, highMid: 3.5, high: -1 }],
      ["amp", { gain: 48, bass: 47, mid: 66, treble: 54, presence: 50, master: 68 }],
      ["cabinet", { mic: 58, room: 15, lowCut: 76 }],
      ["delay", { time: 430, feedback: 42, tone: 38, mix: 27 }],
      ["reverb", { decay: 4.4, preDelay: 31, tone: 44, mix: 21 }]
    ]
  },
  {
    matches: /shoegaze|dreamy|wall of sound/i,
    title: "Violet Wash",
    rationale: "Compression and drive create a dense foundation while chorus and long, dark ambience blur the edges.",
    assumptions: ["Designed for open chords and slow picking.", "Start with neck or middle pickup."],
    chain: [
      ["compressor", { sustain: 52, attack: 20, level: 1 }],
      ["overdrive", { drive: 46, tone: 42, level: 1 }],
      ["amp", { gain: 38, bass: 55, mid: 48, treble: 44, presence: 40, master: 65 }],
      ["cabinet", { mic: 40, room: 22, lowCut: 68 }],
      ["chorus", { rate: 0.45, depth: 52, mix: 32 }],
      ["delay", { time: 510, feedback: 48, tone: 32, mix: 33 }],
      ["reverb", { decay: 8.2, preDelay: 12, tone: 36, mix: 48 }]
    ]
  },
  {
    matches: /funk|nile rodgers|clean.*chop/i,
    title: "Polished Chops",
    rationale: "Fast compression, a lean clean amp and subtle chorus keep sixteenth-note rhythm crisp and even.",
    assumptions: ["Use a bridge-plus-middle pickup position.", "Keep your picking hand tight and close to the bridge."],
    chain: [
      ["gate", { threshold: -57, release: 75 }],
      ["compressor", { sustain: 66, attack: 8, level: 2 }],
      ["eq", { low: -3, lowMid: -1, highMid: 2, high: 2 }],
      ["amp", { gain: 20, bass: 42, mid: 48, treble: 66, presence: 62, master: 72 }],
      ["cabinet", { mic: 34, room: 10, lowCut: 92 }],
      ["chorus", { rate: 0.8, depth: 20, mix: 12 }]
    ]
  }
];

const DEFAULT_RECIPE: Recipe = {
  matches: /.*/,
  title: "Balanced Studio Rig",
  rationale: "A touch-sensitive drive, balanced amplifier and restrained ambience make a versatile starting point.",
  assumptions: ["I interpreted the request as a polished modern guitar tone.", "Tell me whether you want it cleaner, heavier, darker or wider."],
  chain: [
    ["gate", { threshold: -60, release: 120 }],
    ["compressor", { sustain: 38, attack: 28, level: 1 }],
    ["overdrive", { drive: 32, tone: 50, level: 1 }],
    ["amp", { gain: 35, bass: 49, mid: 55, treble: 52, presence: 48, master: 65 }],
    ["cabinet", { mic: 45, room: 12, lowCut: 76 }],
    ["delay", { time: 360, feedback: 25, tone: 46, mix: 17 }],
    ["reverb", { decay: 2.8, preDelay: 18, tone: 48, mix: 18 }]
  ]
};

export function createLocalProposal(prompt: string, rig: RigState): ChangeProposal {
  const recipe = RECIPES.find((candidate) => candidate.matches.test(prompt)) ?? DEFAULT_RECIPE;
  const operations: ChangeProposal["operations"] = rig.chain.map((effect) => ({ op: "removeEffect" as const, effectId: effect.id }));
  recipe.chain.forEach(([type, values], index) => {
    const effect = createEffect(type, `proposal-${type}-${index}`);
    Object.assign(effect.parameters, values);
    operations.push({ op: "addEffect", index, effect });
  });
  return {
    id: crypto.randomUUID(),
    summary: recipe.title,
    rationale: recipe.rationale,
    assumptions: recipe.assumptions,
    warnings: ["Inspired by tonal characteristics; not an exact reproduction or artist endorsement."],
    operations
  };
}
