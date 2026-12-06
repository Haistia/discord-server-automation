import { namesToBits, P, parseBits } from '../discord/permissions.ts';
import { ADMIN_BITS } from '../planner/analyze.ts';
import { OperationSchema, PlanSchema, type Operation, type Plan } from '../planner/schema.ts';
import type { RunJournal, RunStep } from '../planner/types.ts';
import { isoLocal, slugify, today } from '../util/fs.ts';

/**
 * Bir çalıştırmanın geri alma planı: uygulanmış adımların ters işlemleri, SONDAN BAŞA doğru.
 * Sonuç sıradan bir plandır (kind: rollback); aynı plan -> kuru çalıştırma -> onay -> uygulama
 * yolundan geçer. Ters işlemler gerçek ID'lerle yazılmıştır, $ref içermez.
 */

export interface RollbackBuild {
  plan: Plan;
  irreversible: { index: number; summary: string; reason: string }[];
  skipped: { index: number; summary: string; reason: string }[];
}

const PLAN_ID = /^\d{4}-\d{2}-\d{2}_[a-z0-9][a-z0-9-]{0,60}$/;
const MAX_OPERATIONS = 150;

const IRREVERSIBLE_REASON: Partial<Record<Operation['op'], string>> = {
  'channel.delete': 'Silinen kanal geri getirilemez; yeniden oluşturulsa bile ID ve mesaj geçmişi kaybolur.',
  'role.delete': 'Silinen rol geri getirilemez; yeniden oluşturulsa bile ID değişir ve üyelere yeniden atanması gerekir.',
  'message.delete': 'Silinen mesaj geri getirilemez.',
  'webhook.delete': 'Silinen webhook geri getirilemez; yeniden oluşturulursa yeni bir adres alır.',
};

function rollbackPlanId(journal: RunJournal, now: Date): string {
  const base = slugify(journal.planId.replace(/^\d{4}-\d{2}-\d{2}_/, ''), 36).replace(/-+$/, '');
  const time = /^\d{4}-\d{2}-\d{2}_(\d{6})/.exec(journal.runId)?.[1];
  const id = `${today(now)}_geri-al-${base}${time ? `-${time}` : ''}`;
  return PLAN_ID.test(id) ? id : `${today(now)}_geri-al-${slugify(journal.runId, 40).replace(/-+$/, '')}`;
}

function noteFor(step: RunStep): string {
  const extra = step.status === 'failed' ? ' (başarısız adımın kısmi etkisi)' : step.reversibility === 'partial' ? ' (kısmi geri alma)' : '';
  return `Geri alma: #${step.index + 1} ${step.summary}${extra}`.slice(0, 500);
}

// ------------------------------------------------------------------ silinecek kanalın gizliliği

/** Kaldırılması kanalın içeriğini açan yetkiler. */
const EXPOSE_BITS = P.ViewChannel | P.ReadMessageHistory;

const PRUNED_REASON =
  'Kanal geri almanın sonraki adımında siliniyor; bu iznin eski hâline döndürülmesi kanalı silinene kadar görünür yapardı, bu yüzden atlandı.';

interface OwBits {
  allow: bigint;
  deny: bigint;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function owBits(value: unknown): (OwBits & { id: string }) | null {
  const o = asRecord(value);
  if (!o || typeof o['id'] !== 'string') return null;
  const bits = (v: unknown): bigint => (typeof v === 'string' && /^\d+$/.test(v) ? parseBits(v) : 0n);
  return { id: o['id'], allow: bits(o['allow']), deny: bits(o['deny']) };
}

/**
 * Adım uygulandıktan sonra kanalda bu hedefin izin satırı (çalıştırma kaydındaki "after" bilgisinden):
 * satır, satır yok (null) ya da bilinmiyor (undefined).
 */
function overwriteAfter(step: RunStep, targetId: string): OwBits | null | undefined {
  const after = asRecord(step.after);
  if (!after) return undefined;
  switch (step.op.op) {
    case 'overwrite.set': {
      const ow = owBits(after['overwrite']);
      return ow && ow.id === targetId ? ow : undefined;
    }
    case 'overwrite.delete':
      return after['overwrite'] === null ? null : undefined;
    case 'channel.update': {
      const list = after['permission_overwrites'];
      return Array.isArray(list) ? (list.map(owBits).find((o) => o?.id === targetId) ?? null) : undefined;
    }
    default:
      return undefined;
  }
}

/** Ters izin işlemi o anki satıra göre görüntüleme ya da geçmiş okuma yetkisi açıyor mu? Bilinmiyorsa açıyor sayılır. */
function exposes(op: Extract<Operation, { op: 'overwrite.set' | 'overwrite.delete' }>, cur: OwBits | null | undefined): boolean {
  if (cur === undefined) return true;
  const allow = cur?.allow ?? 0n;
  const deny = cur?.deny ?? 0n;
  if (op.op === 'overwrite.delete') return (deny & EXPOSE_BITS) !== 0n;
  const nextAllow = namesToBits(op.allow);
  const nextDeny = namesToBits(op.deny);
  return (nextAllow & ~allow & EXPOSE_BITS) !== 0n || (deny & ~nextDeny & EXPOSE_BITS) !== 0n;
}

/**
 * Geri alma sırasında: kanal sonraki bir adımda siliniyorsa, o kanalın gizliliğini kaldıran ters izin işlemi atılır.
 * Aksi halde kanal (ve bu arada yazılan mesajlar) silinene kadar herkese açılır; silme başarısız olursa açık kalır.
 * Diğer ters işlemler (ör. kısıtlayan izin, mesaj silme) olduğu gibi kalır.
 */
function dropExposingRestores(rows: { step: RunStep; ops: Operation[] }[], guildId: string): void {
  const flat = rows.flatMap((row) => row.ops);
  const deletedAt = new Map<string, number>();
  flat.forEach((op, i) => {
    if (op.op === 'channel.delete' && !deletedAt.has(op.id)) deletedAt.set(op.id, i);
  });
  if (deletedAt.size === 0) return;
  let i = 0;
  for (const row of rows) {
    row.ops = row.ops.filter((op) => {
      const at = i++;
      if (op.op !== 'overwrite.set' && op.op !== 'overwrite.delete') return true;
      const del = deletedAt.get(op.channelId);
      if (del === undefined || del <= at) return true;
      return !exposes(op, overwriteAfter(row.step, op.target === '@everyone' ? guildId : op.target));
    });
  }
}

// ------------------------------------------------------------------ çalıştırmanın verdiği yönetim yetkisi

function permissionBitsOf(value: unknown): bigint {
  const v = asRecord(value)?.['permissions'];
  return typeof v === 'string' && /^\d+$/.test(v) ? parseBits(v) : 0n;
}

/**
 * Adım yönetim yetkisi (Yönetici, Sunucuyu Yönet, Rolleri Yönet) verdi mi: bu yetkiyle rol oluşturdu ya da role ekledi.
 * Böyle bir adımın tersi o yetkiyi geri alır; planlayıcı bunu "admin-access-reduction" onayı olmadan engeller.
 * Geri alma yalnız çalıştırmanın kendi verdiğini kaldırdığı için onay geri alma planına eklenir (plan yine yüksek risklidir).
 */
function grantedAdmin(step: RunStep): boolean {
  if (step.op.op === 'role.create') return (permissionBitsOf(step.after) & ADMIN_BITS) !== 0n;
  if (step.op.op === 'role.update') return (permissionBitsOf(step.after) & ~permissionBitsOf(step.before) & ADMIN_BITS) !== 0n;
  return false;
}

export function buildRollbackPlan(journal: RunJournal, now: Date = new Date()): RollbackBuild {
  const operations: Operation[] = [];
  const irreversible: RollbackBuild['irreversible'] = [];
  const skipped: RollbackBuild['skipped'] = [];
  const rows: { step: RunStep; ops: Operation[] }[] = [];

  for (const step of [...journal.steps].reverse()) {
    const item = { index: step.index, summary: step.summary };
    if (step.status === 'skipped-noop') {
      skipped.push({ ...item, reason: 'Değişiklik gerekmediği için uygulanmamıştı.' });
      continue;
    }
    if (step.status === 'not-run') {
      const interrupted = step.startedAt !== null && step.finishedAt === null;
      skipped.push({
        ...item,
        reason: interrupted
          ? 'Çalıştırma bu adımda yarıda kesildi; uygulanıp uygulanmadığı bilinmiyor, sunucuda elle kontrol et.'
          : 'Hiç çalıştırılmadı.',
      });
      continue;
    }
    // Başarısız adım yalnız kısmi bir etki kaydettiyse (ör. mesaj gönderildi, sabitlenemedi) geri alınır.
    if (step.status === 'failed' && !step.inverse?.length) {
      skipped.push({ ...item, reason: 'Adım başarısız oldu; sunucuda değişiklik yapılmadı.' });
      continue;
    }
    if (step.inverse === null) {
      irreversible.push({ ...item, reason: IRREVERSIBLE_REASON[step.op.op] ?? 'Bu adımın önceki hali plan biçiminde ifade edilemiyor; geri alma işlemi yok.' });
      continue;
    }
    if (!step.inverse.length) {
      skipped.push({ ...item, reason: 'Geri alınacak bir değişiklik kaydedilmemiş.' });
      continue;
    }
    const parsed = step.inverse.map((op) => OperationSchema.safeParse(op));
    const ops = parsed.flatMap((r) => (r.success ? [r.data] : []));
    if (ops.length !== parsed.length) {
      irreversible.push({ ...item, reason: 'Kayıtlı geri alma işlemi plan şemasına uymuyor (kayıt elle değiştirilmiş olabilir).' });
      continue;
    }
    rows.push({ step, ops });
  }

  dropExposingRestores(rows, journal.guildId);
  for (const { step, ops } of rows) {
    if (!ops.length) {
      skipped.push({ index: step.index, summary: step.summary, reason: PRUNED_REASON });
      continue;
    }
    const note = noteFor(step);
    for (const op of ops) operations.push({ ...op, note });
  }
  // Listeler adım sırasının tersiyle (geri alma sırası) tutulur.
  skipped.sort((a, b) => b.index - a.index);

  if (!operations.length) {
    throw new Error(
      irreversible.length
        ? `${journal.runId} çalıştırmasında geri alınabilecek bir değişiklik yok; ${irreversible.length} adım geri alınamaz (silme işlemleri).`
        : `${journal.runId} çalıştırmasında geri alınacak bir değişiklik yok (uygulanmış adım bulunmuyor).`,
    );
  }
  if (operations.length > MAX_OPERATIONS) {
    throw new Error(
      `Geri alma planı ${operations.length} işlem içeriyor; bir planda en fazla ${MAX_OPERATIONS} işlem olabilir. ` +
        'Çalıştırmayı daha küçük planlarla geri almak gerekir.',
    );
  }

  const title = `Geri alma: ${journal.planTitle}`;
  const description =
    `${journal.runId} çalıştırmasının geri alınması: ${operations.length} işlem.` +
    (irreversible.length ? ` Geri alınamayan adım: ${irreversible.length}.` : '') +
    (skipped.length ? ` Atlanan adım: ${skipped.length}.` : '');
  const result = PlanSchema.safeParse({
    schemaVersion: 1,
    id: rollbackPlanId(journal, now),
    title: title.length > 200 ? `${title.slice(0, 197)}...` : title,
    description,
    guildId: journal.guildId,
    createdAt: isoLocal(now),
    author: 'tool',
    kind: 'rollback',
    rollbackOf: journal.runId,
    acknowledge: rows.some((row) => row.ops.length > 0 && grantedAdmin(row.step)) ? ['admin-access-reduction'] : [],
    operations,
  });
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.') || '(plan)'}: ${i.message}`).join('; ');
    throw new Error(`Geri alma planı plan şemasına uymuyor: ${issues}`);
  }
  return { plan: result.data, irreversible, skipped };
}
