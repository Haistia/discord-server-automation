import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AppPaths } from '../config/env.ts';
import { readJson, writeJson } from '../util/fs.ts';

/**
 * Botun gönderdiği mesajların kaydı: plan içindeki `key` -> mesaj.
 * Aynı plan iki kez uygulansa bile aynı metin ikinci kez gönderilmez (idempotency).
 * Dosya: data/state/messages.json (gizli bilgi içermez; varsayılan .gitignore data/ klasörünü dışlar).
 */
export interface RegistryEntry {
  key: string;
  channelId: string;
  messageId: string;
  contentHash: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  runId: string;
  planId: string;
}

export interface MessageRegistry {
  get(key: string): RegistryEntry | undefined;
  set(entry: RegistryEntry): void;
  remove(key: string): void;
  all(): RegistryEntry[];
  save(): void;
}

export class FileMessageRegistry implements MessageRegistry {
  private readonly file: string;
  private readonly entries = new Map<string, RegistryEntry>();

  constructor(paths: AppPaths) {
    this.file = path.join(paths.state, 'messages.json');
    if (existsSync(this.file)) {
      for (const e of readJson<RegistryEntry[]>(this.file)) this.entries.set(e.key, e);
    }
  }

  get(key: string): RegistryEntry | undefined {
    return this.entries.get(key);
  }

  set(entry: RegistryEntry): void {
    this.entries.set(entry.key, entry);
  }

  remove(key: string): void {
    this.entries.delete(key);
  }

  all(): RegistryEntry[] {
    return [...this.entries.values()].sort((a, b) => a.key.localeCompare(b.key));
  }

  save(): void {
    writeJson(this.file, this.all());
  }
}

export class MemoryMessageRegistry implements MessageRegistry {
  private readonly entries = new Map<string, RegistryEntry>();
  saves = 0;

  get(key: string): RegistryEntry | undefined {
    return this.entries.get(key);
  }

  set(entry: RegistryEntry): void {
    this.entries.set(entry.key, entry);
  }

  remove(key: string): void {
    this.entries.delete(key);
  }

  all(): RegistryEntry[] {
    return [...this.entries.values()];
  }

  save(): void {
    this.saves++;
  }
}
