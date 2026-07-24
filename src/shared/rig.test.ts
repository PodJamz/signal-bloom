import { describe, expect, it } from "vitest";
import { createEffect, DEFAULT_RIG } from "./effects";
import { applyProposal } from "./rig";
import { createLocalProposal } from "./tone-catalog";
import { changeProposalSchema, rigStateSchema } from "./contracts";

describe("tone proposal boundary", () => {
  it("creates a valid inspired lead recipe", () => {
    const proposal = createLocalProposal("Comfortably Numb, second solo", DEFAULT_RIG);
    expect(changeProposalSchema.parse(proposal).summary).toBe("Soaring Wall Lead");
    const next = applyProposal(DEFAULT_RIG, proposal);
    expect(rigStateSchema.parse(next).chain.map((effect) => effect.type)).toEqual([
      "gate", "compressor", "fuzz", "eq", "amp", "cabinet", "delay", "reverb"
    ]);
  });

  it("clamps model-supplied parameter values at the local trust boundary", () => {
    const effect = DEFAULT_RIG.chain.find((candidate) => candidate.type === "delay")!;
    const next = applyProposal(DEFAULT_RIG, {
      id: "test",
      summary: "Safe",
      rationale: "Test",
      assumptions: [],
      warnings: [],
      operations: [{ op: "setParameter", effectId: effect.id, parameterId: "feedback", value: 1000 }]
    });
    expect(next.chain.find((candidate) => candidate.id === effect.id)?.parameters.feedback).toBe(92);
  });

  it("rejects parameters that do not exist in the effect catalog", () => {
    const effect = DEFAULT_RIG.chain[0]!;
    expect(() => applyProposal(DEFAULT_RIG, {
      id: "test",
      summary: "Invalid",
      rationale: "Test",
      assumptions: [],
      warnings: [],
      operations: [{ op: "setParameter", effectId: effect.id, parameterId: "shell", value: 1 }]
    })).toThrow("Unknown parameter");
  });

  it("normalizes complete effects added by an untrusted model", () => {
    const effect = createEffect("chorus", "model-chorus");
    effect.parameters = { rate: 999 };
    const next = applyProposal(DEFAULT_RIG, {
      id: "test",
      summary: "Safe Chorus",
      rationale: "Test",
      assumptions: [],
      warnings: [],
      operations: [{ op: "addEffect", index: DEFAULT_RIG.chain.length, effect }]
    });
    const added = next.chain.at(-1)!;
    expect(added.parameters.rate).toBe(8);
    expect(added.parameters.depth).toBe(35);
    expect(added.parameters.mix).toBe(28);
  });

  it("rejects unknown parameters on model-added effects", () => {
    const effect = createEffect("boost", "hostile-boost");
    effect.parameters.shell = 1;
    expect(() => applyProposal(DEFAULT_RIG, {
      id: "test",
      summary: "Unsafe Boost",
      rationale: "Test",
      assumptions: [],
      warnings: [],
      operations: [{ op: "addEffect", index: 0, effect }]
    })).toThrow("Unknown parameter");
  });
});
