import { existsSync } from 'node:fs';
import type { AuditLogger, AuditResult } from '../audit/logger.ts';
import type { AppPaths } from '../config/env.ts';
import { auditReason, type DiscordApi } from '../discord/api.ts';
import { describeError } from '../discord/errors.ts';
import type { Snapshot } from '../inventory/types.ts';
import type { ResolveCtx } from '../planner/desired.ts';
import { computeStateFingerprint } from '../planner/fingerprint.ts';
import { OperationSchema, type Operation } from '../planner/schema.ts';
import type { DryRunResult, OpAnalysis, PlanBundle, PlanLookups, Reversibility, RunJournal, RunStep } from '../planner/types.ts';
import type { MessageRegistry } from '../state/messageRegistry.ts';
import { isoLocal, slugify, stamp } from '../util/fs.ts';
import { PartialOpError, runOperation, type OpOutcome } from './ops.ts';
import { runJournalPath, writeRunJournal } from './runs.ts';

/**
 * Yürütücü: onaylanmış ve kuru çalıştırılmış bir planı sırayla uygular. Bütün kontroller
 * yazma kilidi açılmadan önce yapılır; kilit her durumda (hata dahil) yeniden kapanır.
 * İlk hatada durur: otomatik yeniden deneme yok (429/5xx REST katmanında ele alınır).
 */

export class ApplyRefusedError extends Error {
  override name = 'ApplyRefusedError';
  reasons: string[];

  constructor(reasons: string[]) {
    super(`Uygulama reddedildi: ${reasons.join(' | ')}`);
    this.reasons = reasons;
  }
}

export interface ExecuteParams {
  api: DiscordApi;
  bundle: PlanBundle;
  dryRun: DryRunResult;
  /** Uygulamadan hemen önce alınmış taze anlık görüntü. */
  snapshot: Snapshot;
  /** Uygulamadan hemen önce okunmuş taze mesaj ve kayıt defteri bilgisi. */
  lookups: PlanLookups;
  registry: MessageRegistry;
  logger: AuditLogger;
  paths: AppPaths;
  preBackupFile: string;
  confirmCode: string;
  allowHighRisk: boolean;
  now?: () => Date;
  onStep?: (step: RunStep) => void;
}

const MAX_DRY_RUN_AGE_MS = 24 * 60 * 60 * 1000;

function refusalReasons(p: ExecuteParams, at: Date): string[] {
  const { api, bundle, dryRun, snapshot } = p;
  const plan = bundle.plan;
  const reasons: string[] = [];
  if (!dryRun.valid) {
    reasons.push('Kuru çalıştırma sonucu geçersiz (engelleyici sorun var); plan düzeltilip yeniden kuru çalıştırılmadan uygulanamaz.');
  }
  if (dryRun.planHash !== bundle.hash) {
    reasons.push('Plan dosyası ya da bağlı içerik dosyaları kuru çalıştırmadan sonra değişmiş (hash farklı); npm run plan ile yeniden çalıştır.');
  }
  const code = p.confirmCode.trim().toLowerCase();
  if (!code) reasons.push('Onay kodu verilmedi; kuru çalıştırma raporundaki kodu --confirm <kod> ile yaz.');
  else if (code !== dryRun.confirmCode.trim().toLowerCase()) reasons.push('Onay kodu kuru çalıştırma raporundaki kodla eşleşmiyor.');
  if (dryRun.confirmCode.trim().toLowerCase() !== dryRun.planHash.slice(0, 8).toLowerCase()) {
    reasons.push("Kuru çalıştırma kaydındaki onay kodu planın hash'inden üretilmemiş; kayıt elle değiştirilmiş olabilir.");
  }
  const ids = [dryRun.guildId, api.guildId, snapshot.guild.id, plan.guildId];
  if (new Set(ids).size !== 1) {
    reasons.push(
      `Sunucu kimliği uyuşmuyor (kuru çalıştırma: ${dryRun.guildId}, API istemcisi: ${api.guildId}, ` +
        `anlık görüntü: ${snapshot.guild.id}, plan: ${plan.guildId}).`,
    );
  }
  if (dryRun.highRisk && !p.allowHighRisk) {
    reasons.push('Planda yüksek riskli işlem var; bilerek uygulamak için --high-risk bayrağı da gerekli.');
  }
  if (computeStateFingerprint(bundle, snapshot, p.lookups) !== dryRun.stateFingerprint) {
    reasons.push('Kuru çalıştırmadan sonra sunucu değişmiş; npm run plan ile yeniden çalıştır.');
  }
  const created = Date.parse(dryRun.createdAt);
  if (Number.isNaN(created)) reasons.push('Kuru çalıştırmanın zamanı okunamadı; npm run plan ile yeniden çalıştır.');
  else if (at.getTime() - created > MAX_DRY_RUN_AGE_MS) reasons.push('Kuru çalıştırma 24 saatten eski; npm run plan ile yeniden çalıştır.');
  else if (created - at.getTime() > 5 * 60 * 1000) reasons.push('Kuru çalıştırmanın zamanı ileri tarihli; kayıt elle değiştirilmiş olabilir. npm run plan ile yeniden çalıştır.');
  const indexes = new Set(dryRun.ops.map((a) => a.index));
  if (dryRun.ops.length !== plan.operations.length || plan.operations.some((_, i) => !indexes.has(i))) {
    reasons.push('Kuru çalıştırma sonucu bu planın işlemleriyle eşleşmiyor; npm run plan ile yeniden çalıştır.');
  }
  if (!p.preBackupFile.trim()) reasons.push('Uygulama öncesi yedek belirtilmemiş; yedek alınmadan uygulama yapılmaz.');
  return reasons;
}

/** YYYY-MM-DD_HHmmss_<plan kısa adı>; aynı saniyede ikinci çalıştırma varsa sonuna -2, -3 eklenir. */
function makeRunId(paths: AppPaths, at: Date, planId: string): string {
  const short = slugify(planId.replace(/^\d{4}-\d{2}-\d{2}_/, ''), 40).replace(/-+$/, '') || 'plan';
  const base = `${stamp(at)}_${short}`;
  let id = base;
  for (let n = 2; existsSync(runJournalPath(paths, id)); n++) id = `${base}-${n}`;
  return id;
}

/** Ters işlemler plan şemasından geçmeli; geçmeyen düşürülür ve geri alınabilirlik buna göre azalır. */
function checkInverse(inverse: Operation[] | null, reversibility: Reversibility): Pick<RunStep, 'inverse' | 'reversibility'> {
  if (!inverse) return { inverse: null, reversibility: 'none' };
  const valid = inverse.flatMap((op) => {
    const parsed = OperationSchema.safeParse(op);
    return parsed.success ? [parsed.data] : [];
  });
  if (valid.length === inverse.length) return { inverse: valid, reversibility };
  return valid.length ? { inverse: valid, reversibility: 'partial' } : { inverse: null, reversibility: 'none' };
}

function record(step: RunStep, outcome: OpOutcome): void {
  step.before = outcome.before;
  step.after = outcome.after;
  step.createdId = outcome.createdId;
  if (outcome.status === 'skipped-noop') {
    step.inverse = null;
    step.reversibility = outcome.reversibility;
    return;
  }
  Object.assign(step, checkInverse(outcome.inverse, outcome.reversibility));
}

/** Kuru çalıştırma "zaten var" dediği oluşturmalarda ref, mevcut nesneye bağlanır. */
function mapExistingRef(op: Operation, analysis: OpAnalysis, refs: Record<string, string>): void {
  if (op.op !== 'channel.create' && op.op !== 'role.create' && op.op !== 'webhook.create') return;
  const existing = analysis.desired['existingId'];
  if (op.ref && typeof existing === 'string' && existing) refs[op.ref] = existing;
}

function notify(onStep: ExecuteParams['onStep'], step: RunStep): void {
  try {
    onStep?.(step);
  } catch {
    // Ekran geri çağrısındaki bir hata uygulamayı yarıda bırakmaz.
  }
}

export async function executePlan(p: ExecuteParams): Promise<RunJournal> {
  const now = p.now ?? ((): Date => new Date());
  const { api, bundle, dryRun, snapshot, logger, paths } = p;
  const plan = bundle.plan;
  const kind = plan.kind === 'rollback' ? 'rollback' : 'apply';

  const reasons = refusalReasons(p, now());
  if (reasons.length) {
    logger.write({ kind, action: 'refused', result: 'blocked', planId: plan.id, message: reasons.join(' | ') });
    throw new ApplyRefusedError(reasons);
  }

  const analyses = new Map(dryRun.ops.map((a) => [a.index, a]));
  const startedAt = now();
  const runId = makeRunId(paths, startedAt, plan.id);
  const journal: RunJournal = {
    schemaVersion: 1,
    runId,
    kind,
    planId: plan.id,
    planTitle: plan.title,
    planHash: bundle.hash,
    planFile: bundle.file,
    rollbackOf: plan.rollbackOf ?? null,
    guildId: plan.guildId,
    startedAt: isoLocal(startedAt),
    finishedAt: null,
    preBackupFile: p.preBackupFile,
    // Bitene kadar 'aborted': süreç yarıda ölürse diskteki kayıt bunu doğru gösterir.
    status: 'aborted',
    steps: plan.operations.map((op, index) => {
      const a = analyses.get(index);
      return {
        index,
        op,
        summary: a?.summary ?? op.op,
        status: 'not-run',
        startedAt: null,
        finishedAt: null,
        before: null,
        after: null,
        createdId: null,
        inverse: null,
        reversibility: a?.reversibility ?? 'none',
        error: null,
      };
    }),
    refs: {},
    validation: null,
  };
  writeRunJournal(paths, journal);
  logger.write({ kind, action: 'start', result: 'info', runId, planId: plan.id, message: `${plan.operations.length} işlem sırayla uygulanacak` });

  const resolve: ResolveCtx = { refs: journal.refs, everyoneRoleId: snapshot.guild.id, contents: bundle.contents };
  let failed = false;
  api.unlockWrites(`${plan.id} planı uygulanıyor (${runId})`);
  try {
    for (const step of journal.steps) {
      if (failed) {
        notify(p.onStep, step);
        continue;
      }
      const analysis = analyses.get(step.index);
      const t0 = Date.now();
      let result: AuditResult;
      step.startedAt = isoLocal(now());
      if (analysis?.noop) {
        step.status = 'skipped-noop';
        step.reversibility = 'full';
        mapExistingRef(step.op, analysis, journal.refs);
        result = 'skipped';
      } else {
        // Süreç bu adımda kesilirse kayıtta başlamış ama bitmemiş görünür.
        writeRunJournal(paths, journal);
        try {
          const outcome = await runOperation(
            {
              api,
              resolve,
              registry: p.registry,
              botUserId: snapshot.bot.userId,
              runId,
              planId: plan.id,
              reason: auditReason(`${plan.id} #${step.index + 1} ${step.summary}`),
              now,
            },
            step.op,
          );
          record(step, outcome);
          step.status = outcome.status;
          result = outcome.status === 'applied' ? 'ok' : 'skipped';
        } catch (err) {
          failed = true;
          if (err instanceof PartialOpError) record(step, err.outcome);
          step.status = 'failed';
          step.error = describeError(err);
          result = 'failed';
        }
      }
      step.finishedAt = isoLocal(now());
      writeRunJournal(paths, journal);
      logger.write({
        kind: 'op',
        action: step.op.op,
        result,
        runId,
        planId: plan.id,
        target: analysis ? { ...analysis.target, id: step.createdId ?? analysis.target.id } : { type: step.op.op },
        before: step.before,
        after: step.after,
        message: step.error ? `${step.summary}: ${step.error}` : step.summary,
        durationMs: Date.now() - t0,
      });
      notify(p.onStep, step);
    }
  } finally {
    api.lockWrites();
  }

  const changed = journal.steps.some((s) => s.status === 'applied' || (s.status === 'failed' && s.inverse !== null));
  journal.status = !failed ? 'completed' : changed ? 'partial' : 'failed';
  journal.finishedAt = isoLocal(now());
  writeRunJournal(paths, journal);
  const count = (status: RunStep['status']): number => journal.steps.filter((s) => s.status === status).length;
  logger.write({
    kind,
    action: 'finish',
    result: failed ? 'failed' : 'ok',
    runId,
    planId: plan.id,
    message:
      `${journal.status}: ${count('applied')} uygulandı, ${count('skipped-noop')} atlandı, ` +
      `${count('failed')} başarısız, ${count('not-run')} çalıştırılmadı`,
  });
  return journal;
}
