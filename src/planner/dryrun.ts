import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AppPaths } from '../config/env.ts';
import { readJson, writeJson } from '../util/fs.ts';
import { PlanSchema } from './schema.ts';
import type { DryRunResult } from './types.ts';

/**
 * Kuru çalıştırma sonucu data/plans/<planId>.dryrun.json dosyasında durur. apply bu dosyadaki
 * plan hash'i, onay kodunu ve durum parmak izini canlı durumla yeniden karşılaştırır.
 */

function validPlanId(planId: string): boolean {
  return PlanSchema.shape.id.safeParse(planId).success;
}

export function dryRunPath(paths: AppPaths, planId: string): string {
  if (!validPlanId(planId)) throw new Error(`Geçersiz plan id: "${planId}" (YYYY-MM-DD_kisa-ad biçiminde olmalı).`);
  return path.join(paths.plans, `${planId}.dryrun.json`);
}

/** Sonucu yazar ve dosya yolunu döndürür. Gizli bilgi taraması writeJson içinde yapılır. */
export function writeDryRun(result: DryRunResult, paths: AppPaths): string {
  const file = dryRunPath(paths, result.planId);
  writeJson(file, result);
  return file;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Yürütücünün ve onay kapısının okuduğu her işlem alanı doğru türde olmalı. */
function isOpAnalysis(v: unknown): boolean {
  return (
    isObject(v) &&
    Number.isInteger(v['index']) &&
    typeof v['summary'] === 'string' &&
    typeof v['noop'] === 'boolean' &&
    (v['risk'] === 'low' || v['risk'] === 'medium' || v['risk'] === 'high') &&
    Array.isArray(v['blockers']) &&
    isObject(v['desired']) &&
    isObject(v['target']) &&
    (v['reversibility'] === 'full' || v['reversibility'] === 'partial' || v['reversibility'] === 'none')
  );
}

function isDryRunResult(v: unknown, planId: string): v is DryRunResult {
  if (!isObject(v)) return false;
  const strings = ['planHash', 'confirmCode', 'guildId', 'createdAt', 'stateFingerprint'] as const;
  return (
    v['schemaVersion'] === 1 &&
    v['planId'] === planId &&
    strings.every((k) => typeof v[k] === 'string') &&
    typeof v['valid'] === 'boolean' &&
    typeof v['highRisk'] === 'boolean' &&
    Array.isArray(v['problems']) &&
    Array.isArray(v['ops']) &&
    v['ops'].every(isOpAnalysis)
  );
}

/** Kayıtlı kuru çalıştırma sonucu; yoksa, bozuksa, alanları eksikse ya da başka plana aitse null. */
export function readDryRun(paths: AppPaths, planId: string): DryRunResult | null {
  if (!validPlanId(planId)) return null;
  const file = dryRunPath(paths, planId);
  if (!existsSync(file)) return null;
  try {
    const data = readJson<unknown>(file);
    return isDryRunResult(data, planId) ? data : null;
  } catch {
    return null;
  }
}
