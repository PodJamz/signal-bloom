import { EventEmitter } from "node:events";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AudioDeviceCatalog, EngineTelemetry, RigState } from "../shared/contracts";

const DEFAULT_TELEMETRY: EngineTelemetry = {
  inputPeak: -60,
  outputPeak: -60,
  cpuLoad: 0,
  sampleRate: 48_000,
  bufferFrames: 128,
  dropouts: 0,
  connected: false
};

export function engineRestartDelay(attempt: number): number {
  return Math.min(10_000, 750 * 2 ** Math.max(0, attempt));
}

export class EngineBridge extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private simulation?: NodeJS.Timeout;
  private restartTimer?: NodeJS.Timeout;
  private candidate?: string;
  private stopping = false;
  private restartAttempts = 0;
  private inputId?: string;
  private outputId?: string;
  private lastRig?: RigState;
  private audioHealthy = false;
  private launchedAt = 0;

  start(resourcesPath: string, appPath: string): void {
    const configured = process.env.SIGNAL_BLOOM_ENGINE;
    const packaged = join(resourcesPath, "audio-engine");
    const development = join(appPath, "engine", "target", "release", "audio-engine");
    this.candidate = configured ?? (existsSync(packaged) ? packaged : development);
    this.stopping = false;
    this.launch();
  }

  private launch(): void {
    if (this.stopping || this.child || !this.candidate) return;
    if (!existsSync(this.candidate)) {
      this.startSimulation();
      return;
    }
    if (this.simulation) {
      clearInterval(this.simulation);
      this.simulation = undefined;
    }
    this.buffer = Buffer.alloc(0);
    this.audioHealthy = false;
    this.launchedAt = Date.now();
    const child = spawn(this.candidate, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(this.inputId ? { SIGNAL_BLOOM_INPUT_ID: this.inputId } : {}),
        ...(this.outputId ? { SIGNAL_BLOOM_OUTPUT_ID: this.outputId } : {})
      }
    });
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => this.consume(chunk));
    child.stderr.on("data", (chunk: Buffer) => console.warn(`[audio-engine] ${chunk.toString().trim()}`));
    child.once("spawn", () => {
      this.send({ type: "hello", protocolVersion: 1 });
      if (this.lastRig) this.send({ type: "replaceRig", rig: this.lastRig });
    });
    const stopped = () => {
      if (this.child !== child) return;
      this.child = undefined;
      this.audioHealthy = false;
      this.emit("telemetry", { ...DEFAULT_TELEMETRY });
      this.startSimulation();
      this.scheduleRestart();
    };
    child.once("error", stopped);
    child.once("exit", stopped);
  }

  private scheduleRestart(): void {
    if (this.stopping || this.restartTimer || !this.candidate) return;
    const delay = engineRestartDelay(this.restartAttempts);
    this.restartAttempts = Math.min(this.restartAttempts + 1, 4);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.launch();
    }, delay);
  }

  setRig(rig: RigState): void {
    this.lastRig = structuredClone(rig);
    this.send({ type: "replaceRig", rig });
  }

  configureDevices(inputId: string | undefined, outputId: string | undefined): void {
    if (this.inputId === inputId && this.outputId === outputId && this.child) return;
    this.inputId = inputId;
    this.outputId = outputId;
    this.restartAttempts = 0;
    if (this.child) this.child.kill("SIGTERM");
    else this.launch();
  }

  needsDeviceFallback(): boolean {
    return this.restartAttempts > 0 || (!this.audioHealthy && this.launchedAt > 0 && Date.now() - this.launchedAt > 2_500);
  }

  restartAudio(): void {
    this.restartAttempts = 0;
    if (this.child) this.child.kill("SIGTERM");
    else this.launch();
  }

  listDevices(): AudioDeviceCatalog {
    if (!this.candidate || !existsSync(this.candidate)) {
      return { inputs: [], outputs: [], selectedInputId: this.inputId, selectedOutputId: this.outputId };
    }
    const result = spawnSync(this.candidate, ["--list-devices"], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 512 * 1_024
    });
    if (result.status !== 0) throw new Error(result.stderr.trim() || "Unable to enumerate audio devices");
    const parsed = JSON.parse(result.stdout) as AudioDeviceCatalog;
    return { ...parsed, selectedInputId: this.inputId, selectedOutputId: this.outputId };
  }

  startRecording(path: string): void {
    this.send({ type: "startRecording", path });
  }

  stopRecording(): void {
    this.send({ type: "stopRecording" });
  }

  startLooper(tempo: number, bars: number, metronome: boolean, countIn: boolean): void {
    this.send({ type: "startLooper", tempo, bars, metronome, countIn });
  }

  stopLooper(): void {
    this.send({ type: "stopLooper" });
  }

  overdubLooper(): void {
    this.send({ type: "overdubLooper" });
  }

  undoLooperLayer(): void {
    this.send({ type: "undoLooperLayer" });
  }

  stop(): void {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    if (this.simulation) clearInterval(this.simulation);
    this.simulation = undefined;
    this.child?.kill("SIGTERM");
    this.child = undefined;
  }

  private send(message: unknown): void {
    if (!this.child) return;
    const payload = Buffer.from(JSON.stringify(message));
    const frame = Buffer.allocUnsafe(payload.length + 4);
    frame.writeUInt32BE(payload.length, 0);
    payload.copy(frame, 4);
    this.child.stdin.write(frame);
  }

  private consume(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length > 1_048_576) {
        this.child?.kill();
        return;
      }
      if (this.buffer.length < length + 4) return;
      const body = this.buffer.subarray(4, length + 4);
      this.buffer = this.buffer.subarray(length + 4);
      try {
        const message = JSON.parse(body.toString()) as { type?: string; telemetry?: EngineTelemetry };
        if (message.type === "telemetry" && message.telemetry) {
          this.audioHealthy = message.telemetry.connected;
          if (message.telemetry.connected) this.restartAttempts = 0;
          this.emit("telemetry", message.telemetry);
        }
      } catch {
        this.child?.kill();
      }
    }
  }

  private startSimulation(): void {
    if (this.simulation) return;
    let phase = 0;
    this.simulation = setInterval(() => {
      phase += 0.11;
      this.emit("telemetry", {
        ...DEFAULT_TELEMETRY,
        inputPeak: -36 + Math.sin(phase) * 7,
        outputPeak: -32 + Math.sin(phase * 1.2) * 8,
        cpuLoad: 0.08 + Math.abs(Math.sin(phase * 0.3)) * 0.04
      });
    }, 50);
  }
}
