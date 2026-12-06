import { TOOL_DISPLAY_NAME } from '../meta.ts';
import { log } from '../util/log.ts';
import { parseArgs } from './args.ts';
import { createContext } from './context.ts';
import { dryRunPlanFile, relativeToRoot } from './planFlow.ts';

/** npm run plan -- <plan.json>: doğrula + kuru çalıştır. Discord değişmez. */
export async function run(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const file = args.positional[0];
  if (!file) {
    log.fail('Kullanım: npm run plan -- data/plans/<plan>.json');
    return 2;
  }
  const ctx = createContext();
  log.title(`${TOOL_DISPLAY_NAME}: kuru çalıştırma (dry-run, Discord değişmez)`);
  const outcome = await dryRunPlanFile(ctx, file);
  log.blank();
  log.info(`Kuru çalıştırma kaydı: ${relativeToRoot(outcome.dryRunFile)}`);
  log.info(`İnceleme özeti (Markdown): ${relativeToRoot(outcome.markdownFile)}`);
  return outcome.result.valid ? 0 : 3;
}
