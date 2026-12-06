import { buildPaths } from '../config/env.ts';
import { listRuns } from '../executor/runs.ts';
import { log, table } from '../util/log.ts';

/** npm run runs: geçmiş çalıştırmalar (ağ kullanmaz, token gerekmez). */
export function run(_argv: string[]): Promise<number> {
  const runs = listRuns(buildPaths());
  if (!runs.length) {
    log.info('Henüz çalıştırma yok.');
    return Promise.resolve(0);
  }
  log.plain(table(runs.map((r) => [r.runId, r.kind, r.status, r.planId, r.startedAt.replace('T', ' ').slice(0, 19)]), ['runId', 'tür', 'durum', 'plan', 'başlangıç']));
  return Promise.resolve(0);
}
