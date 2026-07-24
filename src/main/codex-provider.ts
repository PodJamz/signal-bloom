import { EventEmitter } from "node:events";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { AIAccountStatus, ChangeProposal, RigState } from "../shared/contracts";
import { changeProposalSchema } from "../shared/contracts";
import { EFFECTS } from "../shared/effects";

type JsonRpcMessage = {
  id?: number | string;
  method?: string;
  result?: any;
  error?: { code?: number; message?: string };
  params?: any;
};

type Pending = {
  resolve(value: any): void;
  reject(error: Error): void;
  timeout: NodeJS.Timeout;
};

const CODEX_CANDIDATES = [
  process.env.SIGNAL_BLOOM_CODEX,
  "/Applications/ChatGPT.app/Contents/Resources/codex",
  "/usr/local/bin/codex",
  "/opt/homebrew/bin/codex"
].filter((value): value is string => Boolean(value));

export class CodexToneProvider extends EventEmitter {
  private process?: ChildProcessWithoutNullStreams;
  private pending = new Map<number | string, Pending>();
  private requestId = 0;
  private ready?: Promise<void>;
  private lastProcessError = "";
  private status: AIAccountStatus = {
    available: false,
    authenticated: false,
    provider: "offline"
  };
  private activeTurn?: {
    threadId: string;
    text: string;
    resolve(value: string): void;
    reject(error: Error): void;
    timeout: NodeJS.Timeout;
  };

  async start(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = this.startInternal().catch((error) => {
      const message = error instanceof Error ? error.message : "Codex provider failed to initialize";
      this.setStatus({ available: true, authenticated: false, provider: "offline", error: message });
      this.ready = undefined;
    });
    return this.ready;
  }

  private async startInternal(): Promise<void> {
    const executable = CODEX_CANDIDATES.find(existsSync);
    if (!executable) {
      this.setStatus({ available: false, authenticated: false, provider: "offline", error: "Codex runtime not found" });
      return;
    }
    this.process = spawn(executable, ["app-server"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, RUST_LOG: "error" }
    });
    const lines = createInterface({ input: this.process.stdout });
    lines.on("line", (line) => {
      try {
        this.handle(JSON.parse(line) as JsonRpcMessage);
      } catch {
        // Ignore non-protocol stdout rather than forwarding potentially sensitive text.
      }
    });
    this.process.stderr.on("data", (chunk: Buffer) => {
      this.lastProcessError = `${this.lastProcessError}${chunk.toString()}`.slice(-1_000);
    });
    this.process.on("error", (error) => {
      this.setStatus({ available: false, authenticated: false, provider: "offline", error: error.message });
    });
    this.process.on("exit", () => {
      this.process = undefined;
      this.ready = undefined;
      this.failAll(new Error("ChatGPT provider stopped"));
      const detail = this.lastProcessError.match(/Error: ([^\n]+)/)?.[1];
      this.setStatus({
        available: false,
        authenticated: false,
        provider: "offline",
        error: detail ? `Codex: ${detail}` : "Codex runtime stopped"
      });
    });

    await this.request("initialize", {
      clientInfo: { name: "signal_bloom", title: "Signal Bloom", version: "0.2.0" }
    });
    this.notify("initialized", {});
    await this.refreshStatus();
  }

  async getStatus(): Promise<AIAccountStatus> {
    await this.start();
    if (this.status.available) await this.refreshStatus();
    return this.status;
  }

  async login(): Promise<{ status: AIAccountStatus; authUrl?: string }> {
    await this.start();
    if (!this.process) return { status: this.status };
    const result = await this.request("account/login/start", {
      type: "chatgpt",
      useHostedLoginSuccessPage: true,
      appBrand: "chatgpt"
    });
    return { status: this.status, authUrl: typeof result?.authUrl === "string" ? result.authUrl : undefined };
  }

  async logout(): Promise<AIAccountStatus> {
    await this.start();
    if (this.process) await this.request("account/logout", {});
    await this.refreshStatus();
    return this.status;
  }

  async propose(prompt: string, rig: RigState): Promise<ChangeProposal> {
    await this.start();
    if (!this.status.authenticated || !this.process) throw new Error("ChatGPT is not connected");

    const threadParams = {
      model: "gpt-5.6-sol",
      ephemeral: true,
      approvalPolicy: "never",
      sandbox: "read-only",
      serviceName: "signal_bloom_tone_guide"
    };
    let thread;
    try {
      thread = await this.request("thread/start", threadParams);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("unknown variant")) throw error;
      thread = await this.request("thread/start", { ...threadParams, sandbox: "readOnly" });
    }
    const threadId = thread?.thread?.id;
    if (typeof threadId !== "string") throw new Error("Unable to start tone session");

    const modelPrompt = this.buildPrompt(prompt, rig);
    const responseText = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.activeTurn = undefined;
        reject(new Error("Tone request timed out"));
      }, 45_000);
      this.activeTurn = { threadId, text: "", resolve, reject, timeout };
      this.request("turn/start", {
        threadId,
        input: [{ type: "text", text: modelPrompt }]
      }).catch((error) => {
        clearTimeout(timeout);
        this.activeTurn = undefined;
        reject(error);
      });
    });
    return changeProposalSchema.parse(this.parseJson(responseText));
  }

  stop(): void {
    this.process?.kill("SIGTERM");
    this.process = undefined;
    this.ready = undefined;
  }

  private async refreshStatus(): Promise<void> {
    if (!this.process) return;
    try {
      const result = await this.request("account/read", { refreshToken: false });
      const account = result?.account;
      const authenticated = account?.type === "chatgpt";
      let usedPercent: number | undefined;
      let resetsAt: number | undefined;
      if (authenticated) {
        try {
          const limits = await this.request("account/rateLimits/read", {});
          usedPercent = limits?.rateLimits?.primary?.usedPercent;
          resetsAt = limits?.rateLimits?.primary?.resetsAt;
        } catch {
          // Plan details remain useful when rate-limit reads are unavailable.
        }
      }
      this.setStatus({
        available: true,
        authenticated,
        provider: authenticated ? "chatgpt-codex" : "offline",
        email: typeof account?.email === "string" ? account.email : undefined,
        planType: typeof account?.planType === "string" ? account.planType : undefined,
        usedPercent: typeof usedPercent === "number" ? usedPercent : undefined,
        resetsAt: typeof resetsAt === "number" ? resetsAt : undefined
      });
    } catch (error) {
      this.setStatus({
        available: true,
        authenticated: false,
        provider: "offline",
        error: error instanceof Error ? error.message : "Unable to read ChatGPT account"
      });
    }
  }

  private buildPrompt(request: string, rig: RigState): string {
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
      `Use this proposal id: ${randomUUID()}`,
      `Effect catalog: ${JSON.stringify(catalog)}`,
      `Current rig: ${JSON.stringify(rig)}`,
      `Player request: ${request}`
    ].join("\n\n");
  }

  private parseJson(text: string): unknown {
    const trimmed = text.trim();
    try {
      return JSON.parse(trimmed);
    } catch {
      const match = trimmed.match(/\{[\s\S]*\}/);
      if (!match) throw new Error("The tone guide returned an invalid proposal");
      return JSON.parse(match[0]);
    }
  }

  private request(method: string, params: unknown, timeoutMs = 15_000): Promise<any> {
    if (!this.process) return Promise.reject(new Error("ChatGPT provider is unavailable"));
    const id = ++this.requestId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timeout });
      this.write({ method, id, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  private write(message: unknown): void {
    this.process?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handle(message: JsonRpcMessage): void {
    if (message.id !== undefined && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id)!;
      clearTimeout(pending.timeout);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message ?? "Provider request failed"));
      else pending.resolve(message.result);
      return;
    }
    if (message.method === "account/updated" || message.method === "account/login/completed") {
      void this.refreshStatus();
      return;
    }
    if (message.method === "item/agentMessage/delta" && this.activeTurn) {
      const delta = message.params?.delta;
      if (typeof delta === "string") this.activeTurn.text += delta;
      return;
    }
    if (message.method === "item/completed" && this.activeTurn) {
      const item = message.params?.item;
      if (item?.type === "agentMessage" && typeof item.text === "string") this.activeTurn.text = item.text;
      return;
    }
    if (message.method === "turn/completed" && this.activeTurn) {
      const active = this.activeTurn;
      this.activeTurn = undefined;
      clearTimeout(active.timeout);
      const status = message.params?.turn?.status;
      if (status === "completed") active.resolve(active.text);
      else active.reject(new Error(message.params?.turn?.error?.message ?? `Tone request ${status ?? "failed"}`));
    }
  }

  private setStatus(status: AIAccountStatus): void {
    this.status = status;
    this.emit("status", status);
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
    if (this.activeTurn) {
      clearTimeout(this.activeTurn.timeout);
      this.activeTurn.reject(error);
      this.activeTurn = undefined;
    }
  }
}
