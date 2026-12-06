import { existsSync } from 'node:fs';
import path from 'node:path';
import { readRunJournal, writeRunJournal } from '../executor/runs.ts';
import { captureSnapshot } from '../inventory/inspector.ts';
import { TOOL_DISPLAY_NAME } from '../meta.ts';
import { loadPlan } from '../planner/plan.ts';
import type { ValidationReport } from '../planner/types.ts';
import { FileMessageRegistry } from '../state/messageRegistry.ts';
import { log } from '../util/log.ts';
import { validateRun, validateStateAgainstPlan } from '../validation/validate.ts';
import { parseArgs } from './args.ts';
import { createContext } from './context.ts';

function print(report: ValidationReport): void {
  for (const c of report.checks) {
    const line = `#${c.index + 1} ${c.summary}${c.note ? ` (${c.note})` : ''}`;
    if (c.ok) log.ok(line);
    else log.fail(line);
  }
  log.blank();
  log.title(report.ok ? `Doğrulama geçti (${report.checks.length} kontrol)` : `Doğrulama başarısız: ${report.checks.filter((c) => !c.ok).length}/${report.checks.length}`);
}

/**
 * npm run validate -- <runId|latest>       : bir çalıştırmanın sonucunu canlı durumla karşılaştırır
 * npm run validate -- data/plans/<plan>.json : canlı durum planın hedefiyle aynı mı (mesajlar hariç)
 */
export async function run(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const target = args.positional[0] ?? 'latest';
  const ctx = createContext();
  log.title(`${TOOL_DISPLAY_NAME}: doğrulama (salt okuma)`);
  const snapshot = await captureSnapshot(ctx.api, { includeMemberCounts: false });

  const asPlan = target.endsWith('.json') && existsSync(path.resolve(target)) && !path.resolve(target).startsWith(ctx.paths.runs);
  if (asPlan) {
    const bundle = loadPlan(path.resolve(target), ctx.paths);
    const report = validateStateAgainstPlan(bundle, snapshot, {});
    print(report);
    return report.ok ? 0 : 1;
  }

  const journal = readRunJournal(ctx.paths, target);
  const registry = new FileMessageRegistry(ctx.paths);
  const report = await validateRun({ api: ctx.api, journal, snapshot, registry });
  journal.validation = report;
  writeRunJournal(ctx.paths, journal);
  ctx.logger.write({ kind: 'validate', action: 'validate', runId: journal.runId, planId: journal.planId, result: report.ok ? 'ok' : 'failed' });
  print(report);
  return report.ok ? 0 : 1;
}
