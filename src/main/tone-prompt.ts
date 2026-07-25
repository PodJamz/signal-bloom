import { randomUUID } from "node:crypto";
import type { RigState } from "../shared/contracts";
import { EFFECTS } from "../shared/effects";

export function buildTonePrompt(request: string, rig: RigState, proposalId: string = randomUUID()): string {
  const catalog = Object.values(EFFECTS).map((effect) => ({
    type: effect.type,
    description: effect.description,
    parameters: effect.parameters.map(({ id, min, max, default: defaultValue, unit, choices }) =>
      ({ id, min, max, default: defaultValue, unit, choices }))
  }));
  return [
    "Role: You are Signal Bloom's expert guitar tone designer.",
    "Goal: Turn the player's request into one musically convincing serial guitar-effects rig.",
    "Success criteria: choose only catalog effects; use legal parameter ranges; order gain before amp/cab and time effects after; preserve useful current effects when the request is a refinement.",
    "Constraints: Never use tools, browse files, or discuss implementation. Do not claim exact artist endorsement. Audio is not available. Return exactly one JSON object with no markdown.",
    "Output schema: {id:string,summary:string,rationale:string,assumptions:string[],warnings:string[],operations:Array<addEffect|removeEffect|moveEffect|setParameter|setBypass>}. Keep summary to 2–5 evocative words and rationale to 1–3 sentences.",
    "Operation shapes: addEffect={op:'addEffect',index:number,effect:{id:string,type:string,bypassed:boolean,parameters:object}}; removeEffect={op:'removeEffect',effectId:string}; moveEffect={op:'moveEffect',effectId:string,index:number}; setParameter={op:'setParameter',effectId:string,parameterId:string,value:number}; setBypass={op:'setBypass',effectId:string,bypassed:boolean}.",
    `Use this proposal id: ${proposalId}`,
    `Effect catalog: ${JSON.stringify(catalog)}`,
    `Current rig: ${JSON.stringify(rig)}`,
    `Player request: ${request}`
  ].join("\n\n");
}

export function extractProposalJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("The tone guide returned an invalid proposal");
    return JSON.parse(match[0]);
  }
}
