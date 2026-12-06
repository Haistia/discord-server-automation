import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { AppPaths } from '../config/env.ts';
import type { RunJournal } from '../planner/types.ts';
import { readJson, writeJson } from '../util/fs.ts';
import { redactDeep } from '../util/redact.ts';

/**
 * Çalıştırma kayıtları: data/runs/<runId>.json. Her adımdan sonra yeniden yazılır; süreç
 * yarıda kesilse bile hangi adımda kalındığı ve neyin geri alınacağı diskte kalır.
 */

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,120}$/;

export function runJournalPath(paths: AppPaths, runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error(`Geçersiz çalıştırma kimliği: "${runId}"`);
  return path.join(paths.runs, `${runId}.json`);
}

/** Yazmadan önce maskeler; maskelemeden sonra hâlâ gizli bilgi varsa writeJson yazmayı reddeder. */
export function writeRunJournal(paths: AppPaths, journal: RunJournal): void {
  writeJson(runJournalPath(paths, journal.runId), redactDeep(journal));
}

function isRunJournal(value: unknown): value is RunJournal {
  if (!value || typeof value !== 'object') return false;
  const j = value as Partial<RunJournal>;
  return (
    j.schemaVersion === 1 &&
    typeof j.runId === 'string' &&
    (j.kind === 'apply' || j.kind === 'rollback') &&
    typeof j.planId === 'string' &&
    typeof j.status === 'string' &&
    typeof j.startedAt === 'string' &&
    Array.isArray(j.steps)
  );
}

/** "latest" en son çalıştırmayı verir. Dosya adı (.json ile) ya da yolu da kabul edilir. */
export function readRunJournal(paths: AppPaths, runId: string): RunJournal {
  let id = path.basename(runId.trim()).replace(/\.json$/i, '');
  if (id === 'latest') {
    const last = listRuns(paths).at(-1);
    if (!last) throw new Error('Hiç çalıştırma kaydı yok (data/runs boş).');
    id = last.runId;
  }
  const file = runJournalPath(paths, id);
  if (!existsSync(file)) throw new Error(`Çalıştırma kaydı bulunamadı: ${id}. Mevcut kayıtları görmek için: npm run runs`);
  const data = readJson<unknown>(file);
  if (!isRunJournal(data)) throw new Error(`Çalıştırma kaydı bozuk ya da tanınmayan biçimde: ${id}`);
  return data;
}

/** Tüm çalıştırmalar, eskiden yeniye (en son çalıştırma listenin sonunda). Bozuk dosyalar atlanır. */
export function listRuns(paths: AppPaths): { runId: string; kind: string; status: string; planId: string; startedAt: string }[] {
  if (!existsSync(paths.runs)) return [];
  const runs: { runId: string; kind: string; status: string; planId: string; startedAt: string }[] = [];
  for (const name of readdirSync(paths.runs)) {
    if (!name.endsWith('.json')) continue;
    try {
      const data = readJson<unknown>(path.join(paths.runs, name));
      if (isRunJournal(data)) runs.push({ runId: data.runId, kind: data.kind, status: data.status, planId: data.planId, startedAt: data.startedAt });
    } catch {
      // Okunamayan dosya listeyi bozmaz.
    }
  }
  const time = (s: string): number => {
    const t = Date.parse(s);
    return Number.isNaN(t) ? 0 : t;
  };
  return runs.sort((a, b) => time(a.startedAt) - time(b.startedAt) || a.runId.localeCompare(b.runId));
}
