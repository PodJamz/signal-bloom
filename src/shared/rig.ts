import { EFFECTS } from "./effects";
import { changeProposalSchema, rigStateSchema, type ChangeProposal, type RigState } from "./contracts";

export function applyProposal(current: RigState, raw: ChangeProposal): RigState {
  const proposal = changeProposalSchema.parse(raw);
  const next = structuredClone(current);
  for (const operation of proposal.operations) {
    if (operation.op === "addEffect") {
      if (next.chain.some((effect) => effect.id === operation.effect.id)) throw new Error("Duplicate effect id");
      if (next.chain.length >= 24) throw new Error("Effect chain is full");
      if (operation.index > next.chain.length) throw new Error("Invalid insertion index");
      const definition = EFFECTS[operation.effect.type];
      const knownParameters = new Set(definition.parameters.map((parameter) => parameter.id));
      const unknown = Object.keys(operation.effect.parameters).find((id) => !knownParameters.has(id));
      if (unknown) throw new Error(`Unknown parameter ${unknown}`);
      const effect = structuredClone(operation.effect);
      effect.parameters = Object.fromEntries(definition.parameters.map((parameter) => [
        parameter.id,
        Math.min(parameter.max, Math.max(parameter.min, effect.parameters[parameter.id] ?? parameter.default))
      ]));
      next.chain.splice(operation.index, 0, effect);
    } else if (operation.op === "removeEffect") {
      if (!next.chain.some((effect) => effect.id === operation.effectId)) throw new Error(`Unknown effect ${operation.effectId}`);
      next.chain = next.chain.filter((effect) => effect.id !== operation.effectId);
    } else if (operation.op === "moveEffect") {
      const index = next.chain.findIndex((effect) => effect.id === operation.effectId);
      if (index < 0) throw new Error(`Unknown effect ${operation.effectId}`);
      if (operation.index >= next.chain.length) throw new Error("Invalid move index");
      const [effect] = next.chain.splice(index, 1);
      if (!effect) throw new Error("Invalid move");
      next.chain.splice(operation.index, 0, effect);
    } else {
      const effect = next.chain.find((candidate) => candidate.id === operation.effectId);
      if (!effect) throw new Error(`Unknown effect ${operation.effectId}`);
      if (operation.op === "setBypass") effect.bypassed = operation.bypassed;
      if (operation.op === "setParameter") {
        const definition = EFFECTS[effect.type].parameters.find((parameter) => parameter.id === operation.parameterId);
        if (!definition) throw new Error(`Unknown parameter ${operation.parameterId}`);
        effect.parameters[operation.parameterId] = Math.min(definition.max, Math.max(definition.min, operation.value));
      }
    }
  }
  next.name = proposal.summary;
  next.id = crypto.randomUUID();
  return rigStateSchema.parse(next);
}
