import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { core } from 'zod';
import type { AppPaths } from '../config/env.ts';
import { PERMISSION_NAMES } from '../discord/permissions.ts';
import { sha256, stableStringify } from '../util/fs.ts';
import { OP_NAMES, PlanSchema, type Plan } from './schema.ts';
import type { PlanBundle } from './types.ts';

/**
 * Plan dosyasını okur ve doğrular: şema (zod), içerik dosyaları (data/content), hash.
 * Hata mesajları Türkçedir ve JSON yolunu gösterir: "operations[2].set.name: ...".
 */

export class PlanValidationError extends Error {
  override name = 'PlanValidationError';
  issues: string[];

  constructor(message: string, issues: string[]) {
    const shown = issues.slice(0, 25).map((i) => `  - ${i}`);
    if (issues.length > 25) shown.push(`  ... ve ${issues.length - 25} sorun daha`);
    super(issues.length > 0 ? `${message}\n${shown.join('\n')}` : message);
    this.issues = issues;
  }
}

/** Bir içerik dosyası için makul üst sınır: Discord mesajı en fazla birkaç bin karakterdir. */
const MAX_CONTENT_BYTES = 100_000;

// ------------------------------------------------------------------ zod hata metinleri

const TYPE_TR: Record<string, string> = {
  string: 'metin',
  number: 'sayı',
  int: 'tam sayı',
  boolean: 'true/false',
  array: 'liste',
  object: 'nesne',
  null: 'null',
  undefined: 'boş',
};

function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'liste';
  return TYPE_TR[typeof value] ?? typeof value;
}

function show(value: unknown): string {
  return typeof value === 'string' ? `"${value}"` : String(value);
}

function sizeText(origin: string, n: number | bigint, max: boolean, inclusive: boolean | undefined): string {
  const bound = inclusive === false ? (max ? `${n} değerinden küçük` : `${n} değerinden büyük`) : `${max ? 'en fazla' : 'en az'} ${n}`;
  if (origin === 'string') return `${bound} karakter olmalı`;
  if (origin === 'array' || origin === 'set') return `${bound} öğe içermeli`;
  return `${bound} olmalı`;
}

/** Şemada özel mesajı olmayan zod hataları için Türkçe karşılıklar (şemadaki mesajlar önceliklidir). */
const turkishErrors: core.$ZodErrorMap = (iss) => {
  switch (iss.code) {
    case 'invalid_type':
      return iss.input === undefined ? 'zorunlu alan eksik' : `${TYPE_TR[iss.expected] ?? iss.expected} olmalı, ${kindOf(iss.input)} verilmiş`;
    case 'invalid_value':
      return `geçerli değerler: ${iss.values.map(show).join(', ')}`;
    case 'too_small':
      return sizeText(iss.origin, iss.minimum, false, iss.inclusive);
    case 'too_big':
      return sizeText(iss.origin, iss.maximum, true, iss.inclusive);
    case 'invalid_format':
      return iss.format === 'url' ? 'geçerli bir URL olmalı' : `biçim geçersiz (${iss.format})`;
    case 'not_multiple_of':
      return `${String(iss.divisor)} katı olmalı`;
    case 'unrecognized_keys':
      return `bilinmeyen alan: ${iss.keys.map((k) => `"${k}"`).join(', ')} (yazım hatası olabilir; şemada olmayan alan kabul edilmez)`;
    case 'invalid_union': {
      if (iss.input === undefined) return 'zorunlu alan eksik';
      if ('note' in iss && iss.note === 'No matching discriminator') {
        const opValue = iss.input && typeof iss.input === 'object' ? (iss.input as Record<string, unknown>)['op'] : iss.input;
        const head = opValue === undefined ? '"op" alanı eksik' : `bilinmeyen işlem türü ${show(opValue)}`;
        return `${head}; geçerli işlemler: ${OP_NAMES.join(', ')}`;
      }
      const nested = [...new Set(iss.errors.flat().map((e) => e.message))];
      return nested.length > 0 ? nested.join(' ya da ') : 'geçersiz değer';
    }
    case 'invalid_key':
      return 'geçersiz anahtar';
    case 'invalid_element':
      return 'geçersiz öğe';
    default:
      return undefined;
  }
};

function formatPath(segments: readonly PropertyKey[]): string {
  let out = '';
  for (const seg of segments) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else out += out ? `.${String(seg)}` : String(seg);
  }
  return out || '(plan)';
}

function valueAt(root: unknown, segments: readonly PropertyKey[]): unknown {
  let cur: unknown = root;
  for (const seg of segments) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[seg];
  }
  return cur;
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j] ?? 0;
      row[j] = Math.min((row[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length] ?? 0;
}

/** Bilinmeyen yetki adı için öneri: önce büyük/küçük harf farkı, sonra en yakın yazım. */
function unknownPermissionText(name: string): string {
  const lower = name.toLowerCase();
  let hint = PERMISSION_NAMES.find((n) => n.toLowerCase() === lower) ?? null;
  if (!hint) {
    let best = Number.POSITIVE_INFINITY;
    for (const n of PERMISSION_NAMES) {
      const d = editDistance(lower, n.toLowerCase());
      if (d < best) {
        best = d;
        hint = n;
      }
    }
    if (best > Math.max(2, Math.floor(name.length / 4))) hint = null;
  }
  return `Bilinmeyen yetki adı "${name}"${hint ? ` (bunu mu demek istedin: ${hint})` : ''}; discord.js PermissionFlagsBits adı olmalı, ör. ViewChannel`;
}

function schemaIssues(json: unknown, issues: readonly core.$ZodIssue[]): string[] {
  const unknownKeyPaths = new Set(issues.filter((i) => i.code === 'unrecognized_keys').map((i) => formatPath(i.path)));
  const out: string[] = [];
  for (const issue of issues) {
    const where = formatPath(issue.path);
    // Bilinmeyen alan büyük olasılıkla yazım hatasıdır; aynı nesnedeki "set boş olamaz" gibi türetilmiş
    // özel hatalar yanıltıcı olur, gösterilmez.
    if (issue.code === 'custom' && unknownKeyPaths.has(where)) continue;
    let message = issue.message;
    const value = valueAt(json, issue.path);
    if (issue.code === 'custom' && message.startsWith('Bilinmeyen yetki adı') && typeof value === 'string') {
      message = unknownPermissionText(value);
    }
    out.push(`${where}: ${message}`);
  }
  return [...new Set(out)];
}

// ------------------------------------------------------------------ içerik dosyaları

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Windows editörlerinin eklediği UTF-8 BOM işareti (U+FEFF). */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** BOM ve Windows satır sonları kaldırılır: aynı metin her makinede aynı hash'i verir. */
function normalizeText(text: string): string {
  return stripBom(text).replace(/\r\n?/g, '\n');
}

function contentRefs(plan: Plan): { rel: string; where: string }[] {
  const refs: { rel: string; where: string }[] = [];
  plan.operations.forEach((op, i) => {
    if (op.op !== 'message.send' && op.op !== 'message.edit') return;
    if (op.contentFile) refs.push({ rel: op.contentFile, where: `operations[${i}].contentFile` });
    op.embeds?.forEach((e, j) => {
      if (e.descriptionFile) refs.push({ rel: e.descriptionFile, where: `operations[${i}].embeds[${j}].descriptionFile` });
    });
  });
  return refs;
}

function readContents(plan: Plan, paths: AppPaths): { contents: Record<string, string>; issues: string[] } {
  const contents: Record<string, string> = {};
  const issues: string[] = [];
  const root = path.resolve(paths.content);
  for (const { rel, where } of contentRefs(plan)) {
    if (rel in contents) continue;
    const shown = `data/content/${rel}`;
    const abs = path.resolve(root, rel);
    if (!isInside(root, abs)) {
      issues.push(`${where}: içerik dosyası data/content dışına çıkamaz (${rel})`);
      continue;
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      issues.push(`${where}: içerik dosyası bulunamadı: ${shown}`);
      continue;
    }
    // Bağlantı (symlink) ile klasör dışına çıkılmasın.
    if (!isInside(realpathSync(root), realpathSync(abs))) {
      issues.push(`${where}: içerik dosyası data/content dışını gösteriyor (${rel})`);
      continue;
    }
    if (statSync(abs).size > MAX_CONTENT_BYTES) {
      issues.push(`${where}: içerik dosyası çok büyük (${shown}, en fazla ${MAX_CONTENT_BYTES} bayt)`);
      continue;
    }
    contents[rel] = normalizeText(readFileSync(abs, 'utf8'));
  }
  return { contents, issues };
}

// ------------------------------------------------------------------ dışa açık API

/**
 * JSON nesnesini plan olarak doğrular, içerik dosyalarını okur ve hash'i hesaplar.
 * hash = sha256(stableStringify({ plan, contents })): içerik dosyası değişirse hash de değişir.
 */
export function parsePlan(json: unknown, file: string, paths: AppPaths): PlanBundle {
  const name = path.basename(file);
  const parsed = PlanSchema.safeParse(json, { error: turkishErrors });
  if (!parsed.success) {
    const issues = schemaIssues(json, parsed.error.issues);
    throw new PlanValidationError(`Plan dosyası geçersiz: ${name} (${issues.length} sorun)`, issues);
  }
  const plan = parsed.data;
  const { contents, issues } = readContents(plan, paths);
  if (issues.length > 0) {
    throw new PlanValidationError(`Plan dosyasının içerik dosyaları okunamadı: ${name} (${issues.length} sorun)`, issues);
  }
  return { plan, file: path.resolve(file), contents, hash: sha256(stableStringify({ plan, contents })) };
}

function jsonErrorText(err: unknown, text: string): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/end of (json )?input/i.test(message)) return 'JSON beklenmedik yerde bitiyor (kapanmamış parantez ya da tırnak olabilir)';
  const lineCol = /line (\d+) column (\d+)/.exec(message);
  let line: number | null = lineCol ? Number(lineCol[1]) : null;
  let column: number | null = lineCol ? Number(lineCol[2]) : null;
  const pos = /position (\d+)/.exec(message);
  if (line === null && pos) {
    const before = text.slice(0, Number(pos[1]));
    line = before.split('\n').length;
    column = before.length - before.lastIndexOf('\n');
  }
  return line !== null
    ? `JSON sözdizimi hatası: satır ${line}, sütun ${column ?? '?'} (eksik ya da fazla virgül, tırnak veya parantez olabilir)`
    : 'JSON sözdizimi hatası (eksik ya da fazla virgül, tırnak veya parantez olabilir)';
}

/** Plan dosyasını diskten okur. Okuma ve JSON hataları da PlanValidationError olarak döner. */
export function loadPlan(file: string, paths: AppPaths): PlanBundle {
  const abs = path.resolve(file);
  let text: string;
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    throw new PlanValidationError(`Plan dosyası okunamadı: ${file}`, [`dosya bulunamadı ya da okunamıyor: ${file}`]);
  }
  const clean = stripBom(text);
  let json: unknown;
  try {
    json = JSON.parse(clean);
  } catch (err) {
    throw new PlanValidationError(`Plan dosyası JSON olarak okunamadı: ${path.basename(abs)}`, [jsonErrorText(err, clean)]);
  }
  return parsePlan(json, abs, paths);
}
