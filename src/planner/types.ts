import type { RegistryEntry } from '../state/messageRegistry.ts';
import type { Operation, Plan } from './schema.ts';

/**
 * Planlayıcı, yürütücü, geri alma ve doğrulama arasındaki sözleşmeler.
 * Bu dosyadaki tipler değişirse dört modül birlikte güncellenir.
 */

export type Risk = 'low' | 'medium' | 'high';
export type Reversibility = 'full' | 'partial' | 'none';
export type TargetType =
  | 'channel'
  | 'category'
  | 'role'
  | 'overwrite'
  | 'message'
  | 'webhook'
  | 'guild'
  | 'onboarding'
  | 'welcome-screen'
  | 'positions';

/** Diskten okunmuş, doğrulanmış plan + bağlı içerik dosyaları. */
export interface PlanBundle {
  plan: Plan;
  /** Plan dosyasının mutlak yolu. */
  file: string;
  /** contentFile / descriptionFile yolu (data/content'e göre) -> metin. */
  contents: Record<string, string>;
  /** sha256(stableStringify({ plan, contents })). İçerik dosyası değişirse hash de değişir. */
  hash: string;
}

/** Planda adı geçen bir mesajın canlı durumu (plan anında okunur). */
export interface MessageLookup {
  channelId: string;
  messageId: string;
  exists: boolean;
  authorId: string | null;
  authorIsSelf: boolean;
  pinned: boolean;
  /** Yalnız botun kendi mesajında: sha256(stableStringify({content, embeds})). */
  contentHash: string | null;
  /** Yalnız botun kendi mesajında (düzenlemenin geri alınabilmesi için). */
  content: string | null;
  embeds: unknown[] | null;
}

export interface PlanLookups {
  /** "channelId:messageId" -> mesaj bilgisi */
  messages: Record<string, MessageLookup>;
  /** Planda geçen key'lerin kayıt defterindeki karşılığı (plan anındaki kopya). */
  registry: Record<string, RegistryEntry>;
}

export interface OpAnalysis {
  /** plan.operations içindeki sıra (0'dan). */
  index: number;
  op: Operation;
  /** Türkçe tek satır: "Kanal yeniden adlandır: #rules -> #kurallar" */
  summary: string;
  target: { type: TargetType; id: string | null; name: string | null };
  /** Değişecek alanların şimdiki değerleri (oluşturmada null). */
  current: Record<string, unknown> | null;
  /** Hedeflenen değerler. */
  desired: Record<string, unknown>;
  /** Canlı durum zaten hedefle aynı: uygulamada atlanır, istek gönderilmez. */
  noop: boolean;
  risk: Risk;
  riskReasons: string[];
  /** Botun bu işlem için ihtiyaç duyduğu yetkiler (API adlarıyla). */
  requiredPermissions: string[];
  /** Uygulanmasını engelleyen nedenler. Biri bile varsa plan geçersizdir. */
  blockers: string[];
  warnings: string[];
  reversibility: Reversibility;
  rollbackNote: string;
  /** Uygulamadan sonra neyin kontrol edileceği (Türkçe). */
  verification: string;
}

export interface DryRunTotals {
  ops: number;
  noop: number;
  low: number;
  medium: number;
  high: number;
  blocked: number;
}

export interface DryRunResult {
  schemaVersion: 1;
  planId: string;
  planTitle: string;
  planFile: string;
  planHash: string;
  /** apply --confirm için: planHash'in ilk 8 karakteri. */
  confirmCode: string;
  guildId: string;
  guildName: string;
  createdAt: string;
  /** Etkilenen nesnelerin canlı durumunun özeti; apply anında yeniden hesaplanıp karşılaştırılır. */
  stateFingerprint: string;
  ops: OpAnalysis[];
  totals: DryRunTotals;
  /** En az bir yüksek riskli işlem var: apply --high-risk ister. */
  highRisk: boolean;
  /** Plan düzeyindeki sorunlar (karışık risk paketi, ref hataları vb.). */
  problems: string[];
  /** blockers ve problems boşsa true. */
  valid: boolean;
}

export type StepStatus = 'applied' | 'skipped-noop' | 'failed' | 'not-run';

export interface RunStep {
  index: number;
  op: Operation;
  summary: string;
  status: StepStatus;
  startedAt: string | null;
  finishedAt: string | null;
  /** Değişiklikten hemen önce okunan nesne (kanal/rol/izin/mesaj metaverisi). */
  before: unknown;
  /** API yanıtından gelen sonuç nesnesi. */
  after: unknown;
  /** Oluşturma işlemlerinde yeni nesnenin ID'si. */
  createdId: string | null;
  /** Bu adımı geri alacak işlemler (plan şemasıyla aynı biçim). null: geri alınamaz. */
  inverse: Operation[] | null;
  reversibility: Reversibility;
  error: string | null;
}

export interface ValidationCheck {
  index: number;
  summary: string;
  ok: boolean;
  expected: unknown;
  actual: unknown;
  note: string | null;
}

export interface ValidationReport {
  checkedAt: string;
  ok: boolean;
  checks: ValidationCheck[];
}

export type RunStatus = 'completed' | 'partial' | 'failed' | 'aborted';

export interface RunJournal {
  schemaVersion: 1;
  /** YYYY-MM-DD_HHmmss_<planId kısaltması> */
  runId: string;
  kind: 'apply' | 'rollback';
  planId: string;
  planTitle: string;
  planHash: string;
  planFile: string;
  rollbackOf: string | null;
  guildId: string;
  startedAt: string;
  finishedAt: string | null;
  preBackupFile: string;
  status: RunStatus;
  steps: RunStep[];
  /** ref adı -> oluşturulan nesnenin ID'si */
  refs: Record<string, string>;
  validation: ValidationReport | null;
}
