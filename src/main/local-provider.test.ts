import { describe, expect, it, vi } from "vitest";
import { LocalToneProvider, defaultRuntimeEndpoints } from "./local-provider";
import { DEFAULT_RIG } from "../shared/effects";

type MockRoute = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function mockFetch(route: MockRoute): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const response = await route(url, init);
    if (!response) throw new Error(`connection refused: ${url}`);
    return response;
  }) as unknown as typeof fetch;
}

function memoryPersistence(initial: { runtime?: string; id?: string } = {}) {
  let value = initial;
  return {
    load: () => value,
    save: (runtime: string, id: string) => { value = { runtime, id }; },
    current: () => value
  };
}

const PROPOSAL = {
  id: "test-proposal",
  summary: "Glassy ambient wash",
  rationale: "Long reverb and slow chorus create the wash.",
  assumptions: ["Neck pickup"],
  warnings: [],
  operations: []
};

describe("local tone provider", () => {
  it("reports unavailable when no runtime responds", async () => {
    const provider = new LocalToneProvider(memoryPersistence(), defaultRuntimeEndpoints({}), mockFetch(() => undefined));
    const status = await provider.getStatus();
    expect(status.available).toBe(false);
    expect(status.models).toEqual([]);
    expect(status.error).toMatch(/Ollama or LM Studio/);
  });

  it("lists models from both runtimes and filters embedding models", async () => {
    const provider = new LocalToneProvider(memoryPersistence(), defaultRuntimeEndpoints({}), mockFetch((url) => {
      if (url.endsWith("/api/tags")) return json({ models: [{ name: "llama3.2:3b" }, { name: "nomic-embed-text" }] });
      if (url.endsWith("/v1/models")) return json({ data: [{ id: "qwen2.5-7b" }, { id: "text-embedding-nomic-embed-text-v1.5" }] });
      return undefined;
    }));
    const status = await provider.getStatus();
    expect(status.available).toBe(true);
    expect(status.models).toEqual([
      { id: "llama3.2:3b", runtime: "ollama", runtimeLabel: "Ollama" },
      { id: "qwen2.5-7b", runtime: "lmstudio", runtimeLabel: "LM Studio" }
    ]);
    expect(status.selected).toEqual({ id: "llama3.2:3b", runtime: "ollama", runtimeLabel: "Ollama" });
  });

  it("restores a persisted model selection when it is still available", async () => {
    const persistence = memoryPersistence({ runtime: "lmstudio", id: "qwen2.5-7b" });
    const provider = new LocalToneProvider(persistence, defaultRuntimeEndpoints({}), mockFetch((url) => {
      if (url.endsWith("/api/tags")) return json({ models: [{ name: "llama3.2:3b" }] });
      if (url.endsWith("/v1/models")) return json({ data: [{ id: "qwen2.5-7b" }] });
      return undefined;
    }));
    const status = await provider.getStatus();
    expect(status.selected?.id).toBe("qwen2.5-7b");
    expect(status.selected?.runtime).toBe("lmstudio");
  });

  it("persists an explicit model selection", async () => {
    const persistence = memoryPersistence();
    const provider = new LocalToneProvider(persistence, defaultRuntimeEndpoints({}), mockFetch((url) => {
      if (url.endsWith("/api/tags")) return json({ models: [{ name: "llama3.2:3b" }, { name: "mistral:7b" }] });
      if (url.endsWith("/v1/models")) return undefined;
      return undefined;
    }));
    const status = await provider.selectModel("ollama", "mistral:7b");
    expect(status.selected?.id).toBe("mistral:7b");
    expect(persistence.current()).toEqual({ runtime: "ollama", id: "mistral:7b" });
  });

  it("rejects selecting a model the runtime no longer serves", async () => {
    const provider = new LocalToneProvider(memoryPersistence(), defaultRuntimeEndpoints({}), mockFetch((url) => {
      if (url.endsWith("/api/tags")) return json({ models: [{ name: "llama3.2:3b" }] });
      return undefined;
    }));
    await expect(provider.selectModel("ollama", "gone:1b")).rejects.toThrow(/no longer available/);
  });

  it("returns a validated proposal from a chat completion", async () => {
    const provider = new LocalToneProvider(memoryPersistence(), defaultRuntimeEndpoints({}), mockFetch((url) => {
      if (url.endsWith("/api/tags")) return json({ models: [{ name: "llama3.2:3b" }] });
      if (url.endsWith("/v1/chat/completions")) {
        return json({ choices: [{ message: { content: `Here you go:\n${JSON.stringify(PROPOSAL)}` } }] });
      }
      return undefined;
    }));
    const proposal = await provider.propose("dreamy shoegaze wash", DEFAULT_RIG);
    expect(proposal.summary).toBe("Glassy ambient wash");
  });

  it("restores the app-generated proposal id when the model omits it", async () => {
    const { id: _dropped, ...withoutId } = PROPOSAL;
    const provider = new LocalToneProvider(memoryPersistence(), defaultRuntimeEndpoints({}), mockFetch((url) => {
      if (url.endsWith("/api/tags")) return json({ models: [{ name: "llama3.2:3b" }] });
      if (url.endsWith("/v1/chat/completions")) {
        return json({ choices: [{ message: { content: JSON.stringify(withoutId) } }] });
      }
      return undefined;
    }));
    const proposal = await provider.propose("dreamy shoegaze wash", DEFAULT_RIG);
    expect(proposal.id).toMatch(/[0-9a-f-]{36}/);
    expect(proposal.summary).toBe("Glassy ambient wash");
  });

  it("asks the model to repair invalid JSON once before failing over", async () => {
    let completions = 0;
    const provider = new LocalToneProvider(memoryPersistence(), defaultRuntimeEndpoints({}), mockFetch((url) => {
      if (url.endsWith("/api/tags")) return json({ models: [{ name: "llama3.2:3b" }] });
      if (url.endsWith("/v1/chat/completions")) {
        completions += 1;
        if (completions === 1) return json({ choices: [{ message: { content: "{\"summary\": \"missing fields\"}" } }] });
        return json({ choices: [{ message: { content: JSON.stringify(PROPOSAL) } }] });
      }
      return undefined;
    }));
    const proposal = await provider.propose("tight polished funk", DEFAULT_RIG);
    expect(completions).toBe(2);
    expect(proposal.id).toBe("test-proposal");
  });

  it("retries without response_format when the server rejects it", async () => {
    const bodies: string[] = [];
    const provider = new LocalToneProvider(memoryPersistence(), defaultRuntimeEndpoints({}), mockFetch((url, init) => {
      if (url.endsWith("/api/tags")) return json({ models: [{ name: "llama3.2:3b" }] });
      if (url.endsWith("/v1/chat/completions")) {
        const body = String(init?.body ?? "");
        bodies.push(body);
        if (body.includes("response_format")) return json({ error: "unsupported" }, 400);
        return json({ choices: [{ message: { content: JSON.stringify(PROPOSAL) } }] });
      }
      return undefined;
    }));
    const proposal = await provider.propose("vintage tweed grit", DEFAULT_RIG);
    expect(proposal.id).toBe("test-proposal");
    expect(bodies.some((body) => !body.includes("response_format"))).toBe(true);
  });

  it("honours endpoint overrides from the environment", () => {
    const endpoints = defaultRuntimeEndpoints({
      SIGNAL_BLOOM_OLLAMA_URL: "http://127.0.0.1:9999/",
      SIGNAL_BLOOM_LMSTUDIO_URL: "http://127.0.0.1:8888"
    } as NodeJS.ProcessEnv);
    expect(endpoints[0]?.baseUrl).toBe("http://127.0.0.1:9999");
    expect(endpoints[1]?.baseUrl).toBe("http://127.0.0.1:8888");
  });
});
