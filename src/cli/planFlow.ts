import path from 'node:path';
import { PROJECT_ROOT } from '../config/env.ts';
import { captureSnapshot } from '../inventory/inspector.ts';
import type { Snapshot } from '../inventory/types.ts';
import { analyzePlan } from '../planner/analyze.ts';
import { writeDryRun } from '../planner/dryrun.ts';
import { collectLookups } from '../planner/lookups.ts';
import { loadPlan } from '../planner/plan.ts';
import { renderDryRun, renderDryRunMarkdown } from '../planner/render.ts';
import type { DryRunResult, PlanBundle } from '../planner/types.ts';
import { FileMessageRegistry } from '../state/messageRegistry.ts';
import { writeText } from '../util/fs.ts';
import { log } from '../util/log.ts';
import { guildIdentityProblems, type Context } from './context.ts';

export interface DryRunOutcome {
  bundle: PlanBundle;
  snapshot: Snapshot;
  result: DryRunResult;
  dryRunFile: string;
  markdownFile: string;
}

export function relativeToRoot(file: string): string {
  return path.relative(PROJECT_ROOT, path.resolve(file)).split(path.sep).join('/');
}

/**
 * Plan dosyasını yükler, canlı sunucuyu salt okunur okur, kuru çalıştırır ve sonucu
 * data/plans/<planId>.dryrun.json + .dryrun.md olarak yazar. Discord'a hiçbir yazma isteği gitmez.
 */
export async function dryRunPlanFile(ctx: Context, planFile: string): Promise<DryRunOutcome> {
  const bundle = loadPlan(path.resolve(planFile), ctx.paths);
  log.info(`.. plan yüklendi: ${bundle.plan.id} (${bundle.plan.operations.length} işlem)`);
  // Üye sayıları yalnız rol silme uyarılarında kullanılır; uç noktanın sınırı sıkı olduğu için gerekmedikçe okunmaz.
  const needsCounts = bundle.plan.operations.some((op) => op.op === 'role.delete');
  const snapshot = await captureSnapshot(ctx.api, { onProgress: (m) => log.info(`.. ${m}`), includeMemberCounts: needsCounts });
  for (const problem of guildIdentityProblems(ctx.config, snapshot)) log.warn(problem);
  const registry = new FileMessageRegistry(ctx.paths);
  const lookups = await collectLookups(ctx.api, bundle, snapshot, registry);
  const result = analyzePlan(bundle, snapshot, lookups);
  const dryRunFile = writeDryRun(result, ctx.paths);
  const markdownFile = dryRunFile.replace(/\.json$/, '.md');
  const rel = relativeToRoot(planFile);
  writeText(markdownFile, renderDryRunMarkdown(result, rel));
  ctx.logger.write({
    kind: 'plan',
    action: 'dry-run',
    planId: result.planId,
    result: result.valid ? 'ok' : 'blocked',
    message: `${result.totals.ops} işlem, ${result.totals.noop} zaten uygun, yüksek risk: ${result.highRisk ? 'evet' : 'hayır'}, onay kodu ${result.confirmCode}`,
  });
  log.blank();
  log.plain(renderDryRun(result, rel));
  return { bundle, snapshot, result, dryRunFile, markdownFile };
}
