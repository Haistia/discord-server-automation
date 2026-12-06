import path from 'node:path';
import { writeBackup } from '../backup/backup.ts';
import { describeError } from '../discord/errors.ts';
import { ApplyRefusedError, executePlan } from '../executor/execute.ts';
import { writeRunJournal } from '../executor/runs.ts';
import { captureSnapshot } from '../inventory/inspector.ts';
import { TOOL_DISPLAY_NAME } from '../meta.ts';
import { analyzePlan } from '../planner/analyze.ts';
import { readDryRun } from '../planner/dryrun.ts';
import { collectLookups } from '../planner/lookups.ts';
import { loadPlan } from '../planner/plan.ts';
import type { DryRunResult, PlanBundle } from '../planner/types.ts';
import { FileMessageRegistry } from '../state/messageRegistry.ts';
import { stableStringify } from '../util/fs.ts';
import { log } from '../util/log.ts';
import { validateRun } from '../validation/validate.ts';
import { flagString, parseArgs } from './args.ts';
import { createContext, guildIdentityProblems, type Context } from './context.ts';

/**
 * npm run apply -- <plan.json> --confirm <kod> [--high-risk]
 * Sıra: plan + kuru çalıştırma kaydı -> taze anlık görüntü -> kimlik kilidi -> kaydın taze analizle
 * doğrulanması -> ön yedek -> yürütme (sapma ve onay kontrolleri executor içinde) -> taze anlık
 * görüntü -> doğrulama.
 */
export async function run(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ['high-risk']);
  const file = args.positional[0];
  const confirm = flagString(args, 'confirm');
  if (!file || !confirm) {
    log.fail('Kullanım: npm run apply -- data/plans/<plan>.json --confirm <onay-kodu> [--high-risk]');
    log.info('Onay kodu `npm run plan` çıktısının sonunda yazar. Önce plan çalıştırılmalı.');
    return 2;
  }
  return applyPlanFile(createContext(), file, { confirm, allowHighRisk: args.flags['high-risk'] === true });
}

export interface ApplyOptions {
  confirm: string;
  allowHighRisk: boolean;
}

/** Saat farkı payı: bundan daha ileri tarihli kuru çalıştırma kaydı elle değiştirilmiş sayılır. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/** Kuru çalıştırma kaydının yürütücünün güvendiği alanları: kapı kararını bunlar belirler. */
function gateView(r: DryRunResult): { valid: boolean; highRisk: boolean; ops: unknown[] } {
  return {
    valid: r.valid,
    highRisk: r.highRisk,
    ops: r.ops.map((o) => ({
      index: o.index,
      noop: o.noop,
      risk: o.risk,
      blocked: o.blockers.length > 0,
      existingId: typeof o.desired['existingId'] === 'string' ? o.desired['existingId'] : null,
    })),
  };
}

const yesNo = (v: boolean): string => (v ? 'evet' : 'hayır');

/**
 * Diskteki kuru çalıştırma kaydı yalnız bir dosyadır: elle (ya da bir ajan tarafından) değiştirilebilir.
 * Yürütücü ondaki valid, highRisk, noop ve existingId alanlarına güvendiği için kayıt, aynı planın
 * taze snapshot ile yeniden yapılan analiziyle karşılaştırılır; onay kodu da plan hash'ine bağlanır.
 */
export function dryRunIntegrityProblems(stored: DryRunResult, fresh: DryRunResult, bundle: PlanBundle, now: Date): string[] {
  // Plan sonradan düzenlendiyse kayıt doğal olarak tutmaz; "elle değiştirilmiş" demek yanıltıcı olur.
  if (stored.planHash !== bundle.hash) {
    return ['Plan dosyası ya da bağlı içerik dosyaları kuru çalıştırmadan sonra değişmiş (hash farklı); npm run plan ile yeniden çalıştır.'];
  }
  const problems: string[] = [];
  if (stored.confirmCode.trim().toLowerCase() !== bundle.hash.slice(0, 8)) {
    problems.push('Kuru çalıştırma kaydındaki onay kodu planın hash\'inden üretilmemiş; kayıt elle değiştirilmiş olabilir.');
  }
  const created = Date.parse(stored.createdAt);
  if (!Number.isNaN(created) && created - now.getTime() > CLOCK_SKEW_MS) {
    problems.push('Kuru çalıştırma zamanı ileri bir tarihi gösteriyor; kayıt elle değiştirilmiş olabilir.');
  }
  const a = gateView(stored);
  const b = gateView(fresh);
  if (stableStringify(a) !== stableStringify(b)) {
    const diffs: string[] = [];
    if (a.highRisk !== b.highRisk) diffs.push(`yüksek risk kayıtta ${yesNo(a.highRisk)}, şimdi ${yesNo(b.highRisk)}`);
    if (a.valid !== b.valid) diffs.push(`uygulanabilir kayıtta ${yesNo(a.valid)}, şimdi ${yesNo(b.valid)}`);
    if (a.ops.length !== b.ops.length) {
      diffs.push(`işlem sayısı kayıtta ${a.ops.length}, planda ${b.ops.length}`);
    } else {
      a.ops.forEach((op, i) => {
        if (stableStringify(op) !== stableStringify(b.ops[i])) diffs.push(`işlem ${i + 1} farklı`);
      });
    }
    problems.push(
      `Kuru çalıştırma kaydı planın şimdiki analiziyle uyuşmuyor (${diffs.join('; ')}); kayıt elle değiştirilmiş ya da sunucu değişmiş olabilir.`,
    );
  }
  return problems;
}

/** apply komutunun gövdesi; testler sahte istemcili bir Context ile çağırır. */
export async function applyPlanFile(ctx: Context, file: string, options: ApplyOptions): Promise<number> {
  const confirm = options.confirm;
  log.title(`${TOOL_DISPLAY_NAME}: onaylı plan uygulanıyor`);
  const bundle = loadPlan(path.resolve(file), ctx.paths);
  const dryRun = readDryRun(ctx.paths, bundle.plan.id);
  if (!dryRun) {
    log.fail(`Bu plan için geçerli bir kuru çalıştırma kaydı yok (dosya yok, bozuk ya da başka plana ait). Önce: npm run plan -- ${file}`);
    return 3;
  }

  // Üye sayıları risk/engel kararlarını etkilemez; sıkı rate limit yüzünden apply bunları okumaz.
  const snapshot = await captureSnapshot(ctx.api, { onProgress: (m) => log.info(`.. ${m}`), includeMemberCounts: false });
  const identity = guildIdentityProblems(ctx.config, snapshot);
  if (identity.length) {
    for (const p of identity) log.fail(p);
    log.fail('Sunucu kimliği doğrulanamadı; yazma işlemi yapılmadı.');
    return 3;
  }

  const registry = new FileMessageRegistry(ctx.paths);
  const lookups = await collectLookups(ctx.api, bundle, snapshot, registry);
  const integrity = dryRunIntegrityProblems(dryRun, analyzePlan(bundle, snapshot, lookups), bundle, new Date());
  if (integrity.length) {
    ctx.logger.write({
      kind: bundle.plan.kind === 'rollback' ? 'rollback' : 'apply',
      action: 'refused',
      result: 'blocked',
      planId: bundle.plan.id,
      message: integrity.join(' | '),
    });
    log.fail('Uygulama reddedildi, Discord\'a hiçbir yazma isteği gönderilmedi:');
    for (const r of integrity) log.info(`- ${r}`);
    log.info(`Yeniden kuru çalıştır ve raporu yeniden onayla: npm run plan -- ${file}`);
    return 3;
  }

  const backup = writeBackup(snapshot, ctx.paths, `pre-apply:${bundle.plan.id}`);
  log.ok(`Ön yedek alındı: data/backups/${backup.file}`);

  let journal;
  try {
    journal = await executePlan({
      api: ctx.api,
      bundle,
      dryRun,
      snapshot,
      lookups,
      registry,
      logger: ctx.logger,
      paths: ctx.paths,
      preBackupFile: backup.file,
      confirmCode: confirm,
      allowHighRisk: options.allowHighRisk,
      onStep: (step) => {
        const tag = step.status === 'applied' ? 'OK ' : step.status === 'skipped-noop' ? '== ' : step.status === 'failed' ? 'XX ' : '-- ';
        log.plain(`  ${tag} #${step.index + 1} ${step.summary}${step.error ? `: ${step.error}` : ''}`);
      },
    });
  } catch (err) {
    if (err instanceof ApplyRefusedError) {
      log.fail('Uygulama reddedildi, Discord\'a hiçbir yazma isteği gönderilmedi:');
      for (const r of err.reasons) log.info(`- ${r}`);
      return 3;
    }
    throw err;
  }

  log.blank();
  log.info('.. sonuç doğrulanıyor (canlı durum yeniden okunuyor)');
  try {
    const after = await captureSnapshot(ctx.api, { includeMemberCounts: false });
    journal.validation = await validateRun({ api: ctx.api, journal, snapshot: after, registry, contents: bundle.contents });
  } catch (err) {
    log.warn(`Doğrulama çalıştırılamadı: ${describeError(err)}`);
  }
  writeRunJournal(ctx.paths, journal);
  ctx.logger.write({
    kind: 'validate',
    action: 'post-apply',
    runId: journal.runId,
    planId: journal.planId,
    result: journal.validation?.ok ? 'ok' : 'failed',
    message: journal.validation ? `${journal.validation.checks.filter((c) => c.ok).length}/${journal.validation.checks.length} kontrol geçti` : 'doğrulama yok',
  });

  const applied = journal.steps.filter((s) => s.status === 'applied').length;
  const skipped = journal.steps.filter((s) => s.status === 'skipped-noop').length;
  const failed = journal.steps.filter((s) => s.status === 'failed').length;
  const notRun = journal.steps.filter((s) => s.status === 'not-run').length;
  log.blank();
  log.title(`Çalıştırma ${journal.runId}: ${journal.status}`);
  log.info(`${applied} uygulandı, ${skipped} zaten uygundu, ${failed} başarısız, ${notRun} çalıştırılmadı`);
  if (journal.validation) {
    const bad = journal.validation.checks.filter((c) => !c.ok);
    if (journal.validation.ok) log.ok(`Doğrulama geçti: ${journal.validation.checks.length} kontrolün hepsi canlı durumla eşleşiyor`);
    else {
      log.fail(`Doğrulama: ${bad.length} kontrol başarısız`);
      for (const c of bad) log.info(`- #${c.index + 1} ${c.summary}${c.note ? `: ${c.note}` : ''}`);
    }
  }
  log.info(`Geri almak için: npm run rollback -- ${journal.runId}`);
  return journal.status === 'completed' && journal.validation?.ok ? 0 : 1;
}
