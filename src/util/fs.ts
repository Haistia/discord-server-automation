import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { containsSecret, redact } from './redact.ts';

export function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

/** Anahtarları sıralı, deterministik JSON (hash için). bigint string'e çevrilir. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export class SecretLeakError extends Error {
  override name = 'SecretLeakError';
}

export interface WriteOptions {
  /** true (varsayılan) ise içerikte gizli bilgi bulunursa yazma reddedilir. */
  secretScan?: boolean;
}

/** Atomik yazma: önce geçici dosya, sonra rename. Gizli bilgi taraması yapar. */
export function writeText(file: string, text: string, options: WriteOptions = {}): void {
  if (options.secretScan !== false && containsSecret(text)) {
    throw new SecretLeakError(`Yazma durduruldu: ${path.basename(file)} içinde gizli bilgiye benzeyen bir değer var.`);
  }
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, file);
}

export function writeJson(file: string, data: unknown, options: WriteOptions = {}): string {
  const text = `${JSON.stringify(data, bigintReplacer, 2)}\n`;
  writeText(file, text, options);
  return text;
}

export function readJson<T = unknown>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

export function readText(file: string): string {
  return readFileSync(file, 'utf8');
}

function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

/** Yerel saatle YYYY-MM-DD */
export function today(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Yerel saatle YYYY-MM-DD_HHmmss (dosya adı için) */
export function stamp(date: Date = new Date()): string {
  return `${today(date)}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** Saat dilimi ofsetli ISO zaman (2026-11-16T14:30:12+03:00) */
export function isoLocal(date: Date = new Date()): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return (
    `${today(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** Dosya adı için güvenli kısa ad: küçük harf, Türkçe karakterler sadeleştirilir. */
export function slugify(text: string, max = 48): string {
  const map: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' };
  return text
    .toLocaleLowerCase('tr')
    .replace(/[çğıöşüâîû]/g, (ch) => map[ch] ?? ch)
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max) || 'plan';
}

/** Hata nesnesinden güvenli (maskeli) mesaj. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return redact(err.message);
  return redact(String(err));
}
