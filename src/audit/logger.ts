import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { ensureDir, isoLocal, today } from '../util/fs.ts';
import { containsSecret, redactDeep } from '../util/redact.ts';

/**
 * Denetim günlüğü: data/audit/YYYY-MM-DD.jsonl. Her satır bir olay.
 * Yazmadan önce maskelenir; maskelemeden sonra hâlâ gizli bilgi varsa satır atılır.
 */

export type AuditKind = 'health' | 'audit' | 'backup' | 'plan' | 'apply' | 'rollback' | 'validate' | 'op';
export type AuditResult = 'ok' | 'skipped' | 'failed' | 'blocked' | 'info';

export interface AuditEvent {
  kind: AuditKind;
  action: string;
  result: AuditResult;
  runId?: string;
  planId?: string;
  target?: { type: string; id?: string | null; name?: string | null };
  before?: unknown;
  after?: unknown;
  message?: string;
  durationMs?: number;
}

export class AuditLogger {
  private readonly dir: string;
  readonly written: AuditEvent[] = [];

  constructor(auditDir: string) {
    this.dir = auditDir;
  }

  write(event: AuditEvent): void {
    const record = redactDeep({ ts: isoLocal(), ...event });
    const line = JSON.stringify(record, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    if (containsSecret(line)) return;
    ensureDir(this.dir);
    appendFileSync(path.join(this.dir, `${today()}.jsonl`), `${line}\n`, 'utf8');
    this.written.push(event);
  }
}

/** Testler ve kuru çalıştırma için diske yazmayan günlükçü. */
export class MemoryAuditLogger extends AuditLogger {
  constructor() {
    super('');
  }

  override write(event: AuditEvent): void {
    this.written.push(redactDeep(event));
  }
}
