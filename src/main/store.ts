import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_RIG } from "../shared/effects";
import { rigStateSchema, type PresetRecord, type RigState } from "../shared/contracts";
import { FACTORY_PRESETS } from "../shared/presets";

export class RigStore {
  private db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS presets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        tags TEXT NOT NULL,
        rig TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  load(): RigState {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get("active-rig") as { value: string } | undefined;
    if (!row) return structuredClone(DEFAULT_RIG);
    try {
      return rigStateSchema.parse(JSON.parse(row.value));
    } catch {
      return structuredClone(DEFAULT_RIG);
    }
  }

  save(rig: RigState): void {
    const valid = rigStateSchema.parse(rig);
    this.db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run("active-rig", JSON.stringify(valid), new Date().toISOString());
  }

  loadAudioSelection(): { inputId?: string; outputId?: string } {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get("audio-selection") as { value: string } | undefined;
    if (!row) return {};
    try {
      const value = JSON.parse(row.value) as { inputId?: unknown; outputId?: unknown };
      return {
        inputId: typeof value.inputId === "string" ? value.inputId : undefined,
        outputId: typeof value.outputId === "string" ? value.outputId : undefined
      };
    } catch {
      return {};
    }
  }

  saveAudioSelection(inputId: string, outputId: string): void {
    this.db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run("audio-selection", JSON.stringify({ inputId, outputId }), new Date().toISOString());
  }

  loadLocalModelSelection(): { runtime?: string; id?: string } {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get("local-model") as { value: string } | undefined;
    if (!row) return {};
    try {
      const value = JSON.parse(row.value) as { runtime?: unknown; id?: unknown };
      return {
        runtime: typeof value.runtime === "string" ? value.runtime : undefined,
        id: typeof value.id === "string" ? value.id : undefined
      };
    } catch {
      return {};
    }
  }

  saveLocalModelSelection(runtime: string, id: string): void {
    this.db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run("local-model", JSON.stringify({ runtime, id }), new Date().toISOString());
  }

  listPresets(): PresetRecord[] {
    const rows = this.db.prepare("SELECT id, name, tags, rig, updated_at FROM presets ORDER BY updated_at DESC").all() as Array<{
      id: string; name: string; tags: string; rig: string; updated_at: string;
    }>;
    const user = rows.flatMap((row) => {
      try {
        return [{
          id: row.id,
          name: row.name,
          tags: JSON.parse(row.tags) as string[],
          factory: false,
          updatedAt: row.updated_at,
          rig: rigStateSchema.parse(JSON.parse(row.rig))
        }];
      } catch {
        return [];
      }
    });
    return [...FACTORY_PRESETS.map((item) => structuredClone(item)), ...user];
  }

  savePreset(rig: RigState): PresetRecord[] {
    const valid = rigStateSchema.parse(rig);
    const now = new Date().toISOString();
    const id = valid.id.startsWith("factory-") ? crypto.randomUUID() : valid.id;
    const saved = { ...valid, id };
    this.db.prepare(`
      INSERT INTO presets (id, name, tags, rig, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, tags = excluded.tags, rig = excluded.rig, updated_at = excluded.updated_at
    `).run(id, saved.name, JSON.stringify(saved.tags), JSON.stringify(saved), now);
    return this.listPresets();
  }

  deletePreset(id: string): PresetRecord[] {
    this.db.prepare("DELETE FROM presets WHERE id = ?").run(id);
    return this.listPresets();
  }
}
