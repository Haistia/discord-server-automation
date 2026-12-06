import path from 'node:path';
import { readRunJournal } from '../executor/runs.ts';
import { TOOL_DISPLAY_NAME } from '../meta.ts';
import { buildRollbackPlan } from '../rollback/rollback.ts';
import { writeJson } from '../util/fs.ts';
import { log } from '../util/log.ts';
import { parseArgs } from './args.ts';
import { createContext } from './context.ts';
import { dryRunPlanFile, relativeToRoot } from './planFlow.ts';

/**
 * npm run rollback -- <runId|latest>
 * Geri alma planı üretir ve kuru çalıştırır. Kendisi Discord'a yazmaz: uygulama, normal
 * onay kapısından (npm run apply -- <geri-alma-planı> --confirm <kod>) geçer.
 */
export async function run(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const runId = args.positional[0] ?? 'latest';
  const ctx = createContext();
  log.title(`${TOOL_DISPLAY_NAME}: geri alma planı`);
  const journal = readRunJournal(ctx.paths, runId);
  const build = buildRollbackPlan(journal);
  const file = path.join(ctx.paths.plans, `${build.plan.id}.json`);
  writeJson(file, build.plan);
  log.ok(`Geri alma planı yazıldı: ${relativeToRoot(file)} (${build.plan.operations.length} işlem, kaynak çalıştırma ${journal.runId})`);
  if (build.irreversible.length) {
    log.warn('Geri alınamayan adımlar (yedekten elle yeniden kurulabilir, ID değişir):');
    for (const s of build.irreversible) log.info(`- #${s.index + 1} ${s.summary}: ${s.reason}`);
  }
  if (build.skipped.length) {
    log.info('Atlanan adımlar:');
    for (const s of build.skipped) log.info(`- #${s.index + 1} ${s.summary}: ${s.reason}`);
  }
  log.blank();
  const outcome = await dryRunPlanFile(ctx, file);
  return outcome.result.valid ? 0 : 3;
}
