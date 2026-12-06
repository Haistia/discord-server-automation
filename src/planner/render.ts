import { typeName } from '../discord/channelTypes.ts';
import { diffBits, parseBits } from '../discord/permissions.ts';
import { NOOP_LABEL, permissionText, RISK_LABEL } from './risk.ts';
import type { DryRunResult, OpAnalysis } from './types.ts';

/**
 * Kuru çalıştırma sonucunun metin hali: terminal için kısa çıktı, onaylayacak kişi için Markdown.
 * Ham değerler (yetki bitleri, kanal türleri) okunur biçime çevrilir; ID'ler özet satırında adlarıyla geçer.
 */

const FIELD_LABEL: Record<string, string> = {
  name: 'ad',
  topic: 'konu',
  nsfw: 'NSFW',
  rateLimitPerUser: 'yavaş mod (sn)',
  bitrate: 'bit hızı',
  userLimit: 'kullanıcı sınırı',
  position: 'sıra',
  lockPermissions: 'izinler kategoriyle eşit',
  type: 'tür',
  overwrites: 'izin satırları',
  colorHex: 'renk',
  hoist: 'ayrı göster',
  mentionable: 'herkes etiketleyebilir',
  permissions: 'yetkiler',
  unicodeEmoji: 'emoji',
  allow: 'izin',
  deny: 'engel',
  content: 'içerik',
  embeds: 'embed',
  pin: 'sabitle',
  pinned: 'sabitli',
  allowMentions: 'bildirimler',
  description: 'açıklama',
  systemChannelFlags: 'sistem mesajı ayarları',
  afkTimeout: 'AFK süresi (sn)',
  verificationLevel: 'doğrulama seviyesi',
  explicitContentFilter: 'müstehcen içerik filtresi',
  defaultMessageNotifications: 'varsayılan bildirim',
  preferredLocale: 'dil',
  features: 'özellikler',
  enabled: 'açık',
  mode: 'mod',
  defaultChannelIds: 'varsayılan kanallar',
  prompts: 'sorular',
  welcomeChannels: 'karşılama kanalları',
  items: 'öğeler',
};

/** Özet satırında adlarıyla zaten görünen ya da yalnız makine için tutulan alanlar. */
const HIDDEN = new Set([
  'existingId',
  'contentHash',
  'key',
  'id',
  'channelId',
  'messageId',
  'parentId',
  'deleted',
  'removed',
  'authorIsSelf',
  'overwriteCount',
  'systemChannelId',
  'rulesChannelId',
  'publicUpdatesChannelId',
  'safetyAlertsChannelId',
  'afkChannelId',
  'items',
]);
const BIT_KEYS = new Set(['permissions', 'allow', 'deny']);
const COUNT_UNIT: Record<string, string> = {
  prompts: 'soru',
  defaultChannelIds: 'kanal',
  welcomeChannels: 'kanal',
  items: 'öğe',
  overwrites: 'izin satırı',
};

function isBits(value: unknown): value is string {
  return typeof value === 'string' && /^\d+$/.test(value);
}

/** Çok satırlı olabilen serbest metinler: tek satıra indirilip uzunluğuyla gösterilir (liste ve terminal düzeni bozulmasın). */
const LONG_TEXT_KEYS = new Set(['content', 'description', 'topic']);

/** Kod noktası sınırında keser: emoji ve Unicode kalın harfler (iki UTF-16 birimi) ortadan bölünüp bozuk karakter olmaz. */
function oneLine(text: string, max = 70): string {
  const flat = [...text.replace(/\s+/g, ' ').trim()];
  return flat.length > max ? `${flat.slice(0, max - 3).join('')}...` : flat.join('');
}

function fmt(key: string, value: unknown): string {
  if (value === null || value === undefined) return '(yok)';
  if (BIT_KEYS.has(key) && isBits(value)) return permissionText(parseBits(value));
  if (key === 'type') {
    if (typeof value === 'number') return typeName(value);
    if (value === 'role') return 'rol';
    if (value === 'member') return 'üye';
  }
  if (key === 'overwrites' && value === 'sync') return 'kategoriyle eşit';
  if (typeof value === 'boolean') return value ? 'evet' : 'hayır';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    if (!LONG_TEXT_KEYS.has(key)) return value;
    return value === '' ? '(yok)' : `"${oneLine(value)}" (${value.length} karakter)`;
  }
  if (Array.isArray(value) && key === 'embeds') {
    const titles = value.map((e) => (e && typeof e === 'object' ? (e as { title?: unknown }).title : undefined)).filter((t): t is string => typeof t === 'string');
    return `${value.length} adet${titles.length > 0 ? ` (${titles.map((t) => `"${oneLine(t, 40)}"`).join(', ')})` : ''}`;
  }
  if (Array.isArray(value)) {
    const unit = COUNT_UNIT[key];
    if (unit) return `${value.length} ${unit}`;
    if (value.every((v) => typeof v === 'string')) return value.length > 0 ? value.join(', ') : '(boş)';
    return `${value.length} öğe`;
  }
  if (key === 'allowMentions') return 'özel ayar';
  return 'ayrıntı JSON dosyasında';
}

function same(key: string, a: unknown, b: unknown): boolean {
  if (key === 'colorHex' && typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  if (BIT_KEYS.has(key) && isBits(a) && isBits(b)) return parseBits(a) === parseBits(b);
  if (key === 'topic' || key === 'description') return (a ?? '') === (b ?? '');
  return JSON.stringify(a) === JSON.stringify(b);
}

/** "alan: eski -> yeni" satırları. Zaten uygun işlemlerde boş döner. */
export function changeLines(op: OpAnalysis): string[] {
  if (op.noop) return [];
  const lines: string[] = [];
  const current = op.current;
  for (const [key, want] of Object.entries(op.desired)) {
    if (HIDDEN.has(key) || want === undefined) continue;
    const label = FIELD_LABEL[key] ?? key;
    if (current && key in current) {
      const before = current[key];
      if (same(key, before, want)) continue;
      if (BIT_KEYS.has(key) && isBits(before) && isBits(want)) {
        const { added, removed } = diffBits(parseBits(before), parseBits(want));
        const parts = [added !== 0n ? `+ ${permissionText(added)}` : '', removed !== 0n ? `- ${permissionText(removed)}` : ''].filter(Boolean);
        lines.push(`${label}: ${parts.join('; ')}`);
      } else {
        lines.push(`${label}: ${fmt(key, before)} -> ${fmt(key, want)}`);
      }
      continue;
    }
    if (want === null || want === false || (isBits(want) && parseBits(want) === 0n && BIT_KEYS.has(key))) continue;
    lines.push(`${label}: ${fmt(key, want)}`);
  }
  return lines;
}

function tagOf(op: OpAnalysis): string {
  return op.noop ? NOOP_LABEL : RISK_LABEL[op.risk];
}

function shellArg(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value;
}

function activeCount(result: DryRunResult): number {
  return result.totals.ops - result.totals.noop;
}

/** Uygulama komutu; plan uygulanamıyorsa ya da değişiklik yoksa null. */
export function applyCommand(result: DryRunResult, planRelPath: string): string | null {
  if (!result.valid || activeCount(result) === 0) return null;
  return `npm run apply -- ${shellArg(planRelPath)} --confirm ${result.confirmCode}${result.highRisk ? ' --high-risk' : ''}`;
}

function notApplicable(result: DryRunResult, planRelPath: string): string {
  if (result.valid) return 'Uygulanacak değişiklik yok: tüm işlemler zaten uygun.';
  const parts = [
    result.totals.blocked > 0 ? `${result.totals.blocked} işlemde engel var` : '',
    result.problems.length > 0 ? `${result.problems.length} plan sorunu var` : '',
  ].filter(Boolean);
  return `Bu plan uygulanamaz: ${parts.join(', ')}. Planı düzeltip yeniden kuru çalıştır: npm run plan -- ${shellArg(planRelPath)}`;
}

function totalsText(result: DryRunResult): string {
  const t = result.totals;
  return `Toplam ${t.ops} işlem: ${t.noop} zaten uygun, ${t.low} düşük, ${t.medium} orta, ${t.high} yüksek riskli; ${t.blocked} işlemde engel.`;
}

export function renderDryRun(result: DryRunResult, planRelPath: string): string {
  const out: string[] = [
    `Kuru çalıştırma: ${result.planTitle}`,
    `Plan: ${result.planId}   Sunucu: ${result.guildName} (${result.guildId})`,
    `Discord'a yazma isteği gönderilmedi; sonuçlar ${result.createdAt} anındaki duruma göre.`,
    '',
  ];
  const pad = '       ';
  for (const op of result.ops) {
    out.push(`${String(op.index + 1).padStart(3)}. [${tagOf(op)}] ${op.summary}`);
    for (const line of changeLines(op)) out.push(`${pad}${line}`);
    if (!op.noop && op.risk !== 'low') out.push(`${pad}risk: ${op.riskReasons.join('; ')}`);
    for (const b of op.blockers) out.push(`${pad}ENGEL: ${b}`);
    for (const w of op.warnings) out.push(`${pad}uyarı: ${w}`);
  }
  out.push('', totalsText(result));
  if (result.problems.length > 0) {
    out.push('Plan sorunları:');
    for (const p of result.problems) out.push(`  - ${p}`);
  }
  out.push(`Plan hash: ${result.planHash.slice(0, 16)}   Durum parmak izi: ${result.stateFingerprint.slice(0, 16)}`, '');
  const cmd = applyCommand(result, planRelPath);
  if (cmd) {
    out.push(result.highRisk ? 'Planda yüksek riskli işlem var. Açıkça onaylanırsa uygulamak için:' : 'Uygulamak için:');
    out.push(`  ${cmd}`);
  } else {
    out.push(notApplicable(result, planRelPath));
  }
  return out.join('\n');
}

// ------------------------------------------------------------------ Markdown

/** Kullanıcı metnindeki Markdown işaretlerini etkisizleştirir (kanal adındaki _ italik olmasın). */
function md(text: string): string {
  return text.replace(/[\\`*_[\]<]/g, (ch) => (ch === '<' ? '&lt;' : `\\${ch}`));
}

/** Tablo hücresi: ayrıca | işareti kaçırılır. */
function mdCell(text: string): string {
  return md(text).replace(/\|/g, '\\|');
}

/** Onaylayacak kişi için iki üç cümlelik özet. */
function reviewSummary(result: DryRunResult): string {
  const t = result.totals;
  const active = activeCount(result);
  const parts = [t.low ? `${t.low} düşük riskli` : '', t.medium ? `${t.medium} orta riskli` : '', t.high ? `${t.high} yüksek riskli` : ''].filter(Boolean);
  if (t.noop > 0) parts.push(`${t.noop} işlem zaten uygun olduğu için atlanacak`);
  const first = `Bu plan ${result.guildName} sunucusunda ${t.ops} işlem içeriyor: ${parts.join(', ')}.`;
  let second: string;
  if (!result.valid) {
    const why = [t.blocked ? `${t.blocked} işlemde engel` : '', result.problems.length ? `${result.problems.length} plan sorunu` : ''].filter(Boolean);
    second = `Şu haliyle uygulanamaz (${why.join(', ')}); ayrıntılar aşağıda.`;
  } else if (active === 0) {
    second = 'Uygulanacak bir değişiklik yok; sunucu zaten plandaki durumda.';
  } else if (result.highRisk) {
    second = 'Plan geçerli ama yüksek riskli işlem içeriyor; uygulamak için onay kodu ve ayrıca --high-risk bayrağı gerekir.';
  } else {
    second = 'Plan geçerli; onay koduyla uygulanabilir.';
  }
  const none = result.ops.filter((o) => !o.noop && o.reversibility === 'none').length;
  const partial = result.ops.filter((o) => !o.noop && o.reversibility === 'partial').length;
  let third = '';
  if (active > 0) {
    if (none > 0) third = `${none} işlem geri alınamaz (silme); uygulamadan önce yedek alınır ama silinen nesneler aynı ID ile geri gelmez.`;
    else if (partial > 0) third = `${partial} işlem yalnız kısmen geri alınabilir; diğer adımlar geri alınabilir.`;
    else third = 'Uygulamadan önce yedek alınır ve tüm adımlar geri alınabilir.';
  }
  return [first, second, third].filter(Boolean).join(' ');
}

const REVERSIBILITY_TR: Record<OpAnalysis['reversibility'], string> = { full: 'tam', partial: 'kısmi', none: 'yok' };

export function renderDryRunMarkdown(result: DryRunResult, planRelPath: string): string {
  const cmd = applyCommand(result, planRelPath);
  const verdict = cmd ? (result.highRisk ? 'Uygulanabilir (yüksek risk)' : 'Uygulanabilir') : result.valid ? 'Değişiklik yok' : 'Uygulanamaz';
  const out: string[] = [
    `# Kuru çalıştırma: ${md(result.planTitle)}`,
    '',
    md(reviewSummary(result)),
    '',
    '| Alan | Değer |',
    '| --- | --- |',
    `| Plan | \`${result.planId}\` |`,
    `| Plan dosyası | \`${planRelPath}\` |`,
    `| Sunucu | ${mdCell(result.guildName)} (\`${result.guildId}\`) |`,
    `| Kuru çalıştırma zamanı | ${result.createdAt} |`,
    `| Sonuç | ${verdict} |`,
    `| Onay kodu | \`${result.confirmCode}\` |`,
    '',
    '## İşlemler',
    '',
  ];
  for (const op of result.ops) {
    out.push(`${op.index + 1}. **[${tagOf(op)}]** ${md(op.summary)}`);
    const lines = changeLines(op);
    if (lines.length > 0) out.push(`   - Değişiklik: ${lines.map(md).join('; ')}`);
    out.push(`   - Risk: ${md(op.riskReasons.join('; '))}`);
    for (const b of op.blockers) out.push(`   - **Engel:** ${md(b)}`);
    for (const w of op.warnings) out.push(`   - Uyarı: ${md(w)}`);
    if (!op.noop) {
      out.push(`   - Geri alma: ${REVERSIBILITY_TR[op.reversibility]}. ${md(op.rollbackNote)}`);
      out.push(`   - Doğrulama: ${md(op.verification)}`);
    }
  }
  out.push('', `**${md(totalsText(result))}**`, '');
  if (result.problems.length > 0) {
    out.push('## Plan sorunları', '');
    for (const p of result.problems) out.push(`- ${md(p)}`);
    out.push('');
  }
  out.push('## Uygulama', '');
  if (cmd) {
    if (result.highRisk) out.push('Planda yüksek riskli işlem var; yalnız açıkça onaylanırsa çalıştırılır.', '');
    out.push('```', cmd, '```');
  } else {
    out.push(md(notApplicable(result, planRelPath)));
  }
  out.push('', `Plan hash: \`${result.planHash}\`  `, `Durum parmak izi: \`${result.stateFingerprint}\``, '');
  return out.join('\n');
}
