import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { ChangeProposal, LocalAIStatus, LocalModelInfo, LocalRuntimeId, RigState } from "../shared/contracts";
import { changeProposalSchema } from "../shared/contracts";
import { buildTonePrompt, extractProposalJson } from "./tone-prompt";

type FetchLike = typeof fetch;

type RuntimeEndpoint = {
  id: LocalRuntimeId;
  label: string;
  baseUrl: string;
};

const DETECT_TIMEOUT_MS = 1_500;
// Generous because the first request to a local server may cold-load a large
// model from disk; the proposal chain still falls back if the wait fails.
const PROPOSAL_TIMEOUT_MS = 180_000;
const STATUS_CACHE_MS = 10_000;
const EMBEDDING_PATTERN = /embed|rerank/i;

export function defaultRuntimeEndpoints(env: NodeJS.ProcessEnv = process.env): RuntimeEndpoint[] {
  return [
    {
      id: "ollama",
      label: "Ollama",
      baseUrl: (env.SIGNAL_BLOOM_OLLAMA_URL ?? "http://127.0.0.1:11434").replace(/\/$/, "")
    },
    {
      id: "lmstudio",
      label: "LM Studio",
      baseUrl: (env.SIGNAL_BLOOM_LMSTUDIO_URL ?? "http://127.0.0.1:1234").replace(/\/$/, "")
    }
  ];
}

export class LocalToneProvider extends EventEmitter {
  private status: LocalAIStatus = { available: false, models: [] };
  private lastProbe = 0;
  private probing?: Promise<LocalAIStatus>;

  constructor(
    private readonly persistence: {
      load(): { runtime?: string; id?: string };
      save(runtime: string, id: string): void;
    },
    private readonly endpoints: RuntimeEndpoint[] = defaultRuntimeEndpoints(),
    private readonly fetchImpl: FetchLike = fetch
  ) {
    super();
  }

  async getStatus(force = false): Promise<LocalAIStatus> {
    if (!force && Date.now() - this.lastProbe < STATUS_CACHE_MS) return this.status;
    if (this.probing) return this.probing;
    this.probing = this.probe().finally(() => {
      this.probing = undefined;
    });
    return this.probing;
  }

  async selectModel(runtime: string, modelId: string): Promise<LocalAIStatus> {
    const status = await this.getStatus(true);
    const match = status.models.find((model) => model.runtime === runtime && model.id === modelId);
    if (!match) throw new Error("That model is no longer available from the local runtime");
    this.persistence.save(match.runtime, match.id);
    this.setStatus({ ...status, selected: match });
    return this.status;
  }

  async propose(prompt: string, rig: RigState): Promise<ChangeProposal> {
    const status = await this.getStatus();
    const selected = status.selected;
    if (!status.available || !selected) throw new Error("No local model is connected");
    const endpoint = this.endpoints.find((candidate) => candidate.id === selected.runtime);
    if (!endpoint) throw new Error("The selected local runtime is not configured");

    const modelPrompt = buildTonePrompt(prompt, rig, randomUUID());
    const first = await this.complete(endpoint, selected.id, [
      { role: "user", content: modelPrompt }
    ]);
    try {
      return changeProposalSchema.parse(extractProposalJson(first));
    } catch (error) {
      // Small local models sometimes return near-miss JSON; give the model one
      // chance to repair its own output against the validation failure.
      const detail = error instanceof Error ? error.message.slice(0, 600) : "Invalid proposal";
      const repaired = await this.complete(endpoint, selected.id, [
        { role: "user", content: modelPrompt },
        { role: "assistant", content: first },
        {
          role: "user",
          content: `That response failed validation: ${detail}. Reply again with exactly one corrected JSON object matching the schema and nothing else.`
        }
      ]);
      return changeProposalSchema.parse(extractProposalJson(repaired));
    }
  }

  private async complete(
    endpoint: RuntimeEndpoint,
    model: string,
    messages: Array<{ role: string; content: string }>
  ): Promise<string> {
    const body = {
      model,
      messages,
      temperature: 0.2,
      stream: false,
      response_format: { type: "json_object" as const }
    };
    let response = await this.post(`${endpoint.baseUrl}/v1/chat/completions`, body, PROPOSAL_TIMEOUT_MS);
    if (!response.ok) {
      // Some OpenAI-compatible servers reject response_format; retry without it.
      response = await this.post(
        `${endpoint.baseUrl}/v1/chat/completions`,
        { model, messages, temperature: 0.2, stream: false },
        PROPOSAL_TIMEOUT_MS
      );
    }
    if (!response.ok) throw new Error(`${endpoint.label} returned ${response.status}`);
    const payload = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new Error(`${endpoint.label} returned an empty response`);
    }
    return content;
  }

  private async probe(): Promise<LocalAIStatus> {
    const results = await Promise.all(this.endpoints.map(async (endpoint) => {
      try {
        return { endpoint, models: await this.listModels(endpoint) };
      } catch {
        return { endpoint, models: [] as string[] };
      }
    }));

    const models: LocalModelInfo[] = results.flatMap(({ endpoint, models: ids }) =>
      ids
        .filter((id) => !EMBEDDING_PATTERN.test(id))
        .map((id) => ({ id, runtime: endpoint.id, runtimeLabel: endpoint.label })));

    const persisted = this.persistence.load();
    const selected = models.find((model) => model.runtime === persisted.runtime && model.id === persisted.id)
      ?? models[0];

    this.lastProbe = Date.now();
    this.setStatus(models.length
      ? { available: true, models, selected }
      : {
          available: false,
          models: [],
          error: "No local model server found. Start Ollama or LM Studio and refresh."
        });
    return this.status;
  }

  private async listModels(endpoint: RuntimeEndpoint): Promise<string[]> {
    if (endpoint.id === "ollama") {
      const response = await this.get(`${endpoint.baseUrl}/api/tags`, DETECT_TIMEOUT_MS);
      if (!response.ok) throw new Error(`Ollama returned ${response.status}`);
      const payload = await response.json() as { models?: Array<{ name?: unknown }> };
      return (payload.models ?? [])
        .map((model) => model.name)
        .filter((name): name is string => typeof name === "string");
    }
    const response = await this.get(`${endpoint.baseUrl}/v1/models`, DETECT_TIMEOUT_MS);
    if (!response.ok) throw new Error(`${endpoint.label} returned ${response.status}`);
    const payload = await response.json() as { data?: Array<{ id?: unknown }> };
    return (payload.data ?? [])
      .map((model) => model.id)
      .filter((id): id is string => typeof id === "string");
  }

  private get(url: string, timeoutMs: number): Promise<Response> {
    return this.fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  }

  private post(url: string, body: unknown, timeoutMs: number): Promise<Response> {
    return this.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  }

  private setStatus(status: LocalAIStatus): void {
    this.status = status;
    this.emit("status", status);
  }
}
