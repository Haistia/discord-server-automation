import { isCategory } from '../discord/channelTypes.ts';
import {
  AREA_TR,
  countBySeverity,
  SEVERITY_ORDER,
  SEVERITY_TR,
  type Finding,
  type FindingTarget,
  type NamingSkip,
  type NamingStyle,
  type NamingSuggestion,
  type ServerAnalysis,
  withRoleRanks,
} from '../analysis/index.ts';
import { isKnownChannelType } from '../analysis/naming.ts';
import { contentFilterLabel, INTENT_TR, managedKind, shortPermissions, verificationLabel } from '../analysis/permissionsAudit.ts';
import { capList, displayChannel } from '../analysis/structure.ts';
import type { Snapshot } from '../inventory/types.ts';
import { redact } from '../util/redact.ts';

/**
 * SERVER_AUDIT.md: sunucu sahibi için Türkçe sunucu denetim raporu. Yalnız snapshot ve analiz
 * sonucundan üretilir; token, webhook adresi, davet ya da kullanıcı adı içermez.
 * Dosyanın başındaki Markdown yardımcıları PERMISSIONS_AUDIT.md tarafından da kullanılır.
 */

// ------------------------------------------------------------------ ortak Markdown yardımcıları

/** Uzun ve orta çizgi: kullanıcı verisinde (kanal konusu gibi) geçse bile raporda düz tireye çevrilir. */
const LONG_DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`, 'gu');

/**
 * Markdown satır içi ve tablo hücresi kaçışı. Maskeleme kaçıştan ÖNCE yapılır: "_" kaçırılınca
 * webhook adresi ya da token kalıbı bozulur ve sonradan yakalanamaz. ">" yalnız satır başında
 * anlam taşır ve metinler satır başında kullanılmaz; ham dosya okunaklı kalsın diye kaçırılmaz.
 */
export function esc(text: string): string {
  return redact(text)
    .replace(/\r?\n/gu, ' ')
    .replace(/[\\`*_[\]<|]/gu, '\\$&');
}

/** Satır içi kod (ID, kimlik, ad örneği). */
export function code(text: string): string {
  return `\`${redact(text).replace(/`/gu, "'")}\``;
}

export function yesNo(value: boolean | null): string {
  return value === null ? '-' : value ? 'evet' : 'hayır';
}

export function mdTable(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  if (rows.length === 0) return [];
  return [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`), ''];
}

export function shortText(text: string | null, max = 60): string {
  if (!text) return '';
  const flat = [...text.replace(/\s+/gu, ' ').trim()];
  return flat.length > max ? `${flat.slice(0, max - 3).join('')}...` : flat.join('');
}

/**
 * Konu önizlemesi: baştaki uzun süs dizisi (⋅•⋅⋅• gibi, harf ya da rakam içermeyen) atlanır;
 * yoksa 60 karakterlik önizleme yalnız süsten oluşur ve konunun ne olduğu görünmez.
 */
export function topicPreview(topic: string | null, max = 60): string {
  if (!topic) return '';
  const flat = topic.replace(/\s+/gu, ' ').trim();
  const firstText = flat.search(/[\p{L}\p{N}]/u);
  if (firstText > 10) return shortText(`...${flat.slice(firstText)}`, max);
  return shortText(flat, max);
}

/** Kanal ID'sinden okunur ad (#metin, 🔊 ses, KATEGORİ). */
export function channelLabel(snapshot: Snapshot, id: string | null): string {
  if (!id) return 'seçili değil';
  const c = snapshot.channels.find((x) => x.id === id);
  return c ? displayChannel(c) : `bilinmeyen kanal ${id}`;
}

export function targetLabel(snapshot: Snapshot, t: FindingTarget): string {
  const name = t.name ?? t.id ?? '?';
  switch (t.type) {
    case 'channel':
    case 'category': {
      const c = t.id ? snapshot.channels.find((x) => x.id === t.id) : undefined;
      if (!c) return name;
      return isCategory(c.type) ? `${c.name} (kategori)` : displayChannel(c);
    }
    case 'role':
      return name === '@everyone' ? '@everyone' : `${name} (rol)`;
    case 'guild':
      return 'sunucu ayarları';
    case 'webhook':
      return `${name} (webhook)`;
    case 'bot':
      return `${name} (bot)`;
    case 'integration':
      return `${name} (entegrasyon)`;
  }
}

export function reportHeader(title: string, snapshot: Snapshot, analysis: ServerAnalysis): string[] {
  return [
    `# ${title}: ${esc(snapshot.guild.name)}`,
    '',
    `- Oluşturulma: ${analysis.generatedAt}`,
    `- Sunucu: ${esc(snapshot.guild.name)} (ID ${code(snapshot.guild.id)})`,
    `- Anlık görüntü: ${snapshot.capturedAt} (${snapshot.tool.name} ${snapshot.tool.version})`,
    '- Bu rapor salt okunur bir incelemedir; Discord tarafında hiçbir şey değiştirilmedi.',
    '',
  ];
}

/** "Özet": sayılar + en önemli 5 sorun (bilgi düzeyindekiler sayılmaz). findings önem sırasında gelir. */
export function summarySection(countLines: readonly string[], findings: readonly Finding[]): string[] {
  const counts = countBySeverity(findings);
  const top = findings.filter((f) => f.severity !== 'info').slice(0, 5);
  return [
    '## Özet',
    '',
    ...countLines.map((l) => `- ${l}`),
    `- Bulgular: ${SEVERITY_ORDER.map((s) => `${SEVERITY_TR[s].toLocaleLowerCase('tr')} ${counts[s]}`).join(', ')}`,
    '',
    '### En önemli 5 sorun',
    '',
    ...(top.length > 0
      ? top.map((f, i) => `${i + 1}. **${SEVERITY_TR[f.severity]}:** ${esc(f.title)} (${code(f.id)})`)
      : ['Kritik, yüksek, orta ya da düşük önemde bulgu yok.']),
    '',
  ];
}

export function findingBlock(snapshot: Snapshot, f: Finding): string[] {
  const targets = f.targets.slice(0, 8).map((t) => esc(targetLabel(snapshot, t)));
  const more = f.targets.length > 8 ? ` ve ${f.targets.length - 8} hedef daha` : '';
  return [
    `#### ${esc(f.title)}`,
    '',
    `- Kimlik: ${code(f.id)} · Alan: ${AREA_TR[f.area]}${f.needsOwner ? ' · Sunucu sahibinin yapması ya da karar vermesi gerekiyor' : ''}`,
    ...(targets.length > 0 ? [`- Hedef: ${targets.join(', ')}${more}`] : []),
    `- Ayrıntı: ${esc(f.detail)}`,
    `- Öneri: ${esc(f.recommendation)}`,
    '',
  ];
}

/** Bulgular önem gruplarına ayrılmış olarak. */
export function findingsBySeveritySection(snapshot: Snapshot, findings: readonly Finding[], heading: string): string[] {
  const lines = [heading, ''];
  if (findings.length === 0) return [...lines, 'Bulgu yok.', ''];
  for (const sev of SEVERITY_ORDER) {
    const group = findings.filter((f) => f.severity === sev);
    if (group.length === 0) continue;
    lines.push(`### ${SEVERITY_TR[sev]} (${group.length})`, '');
    for (const f of group) lines.push(...findingBlock(snapshot, f));
  }
  return lines;
}

export function limitsSection(snapshot: Snapshot): string[] {
  const lines = ['## Okunamayanlar ve API sınırları', ''];
  if (snapshot.unavailable.length > 0) {
    lines.push('Bu çalıştırmada okunamayan bölümler:', '');
    for (const u of snapshot.unavailable) lines.push(`- ${esc(u.section)}: ${esc(u.reason)}`);
  } else {
    lines.push('Bu çalıştırmada okunmak istenen tüm bölümler okundu.');
  }
  if (!snapshot.guild.isCommunity) lines.push('', 'Karşılama ekranı yalnız Topluluk sunucularında olduğu için okunmadı.');
  const intents = snapshot.bot.privilegedIntents;
  lines.push(
    '',
    "Discord API'nin bu araca vermediği ya da bilerek toplanmayan bilgiler:",
    '',
    '- Tam üye listesi: ayrıcalıklı Guild Members intent ister ve yapılandırma işi için gerekmez. Rol üye sayıları resmi sayım uç noktasından okunur.',
    '- Diğer kullanıcıların mesaj içerikleri: Message Content intent ister; okunmaz ve saklanmaz. Sabitlenmiş mesajlarda yalnız botun kendi mesajlarının metni tutulur.',
    "- Sunucu Rehberi (Server Guide) ve Ana Sayfa (Home) ayarları: herkese açık API'de yok; Discord arayüzünden kontrol edilmeli.",
    '- Davet bağlantıları: bu sunucunun davetleri bilerek toplanmaz; bağlantıyı bilen herkes sunucuya girebileceği için rapora yazılmaz. Rol ya da kanal adında geçen bir bağlantı (şablon tanıtımı gibi) adın parçası olduğu için olduğu gibi görünür.',
    '- Webhook adresleri ve tokenları, yasak listesi ve kullanıcı adları: bilerek toplanmaz.',
    `- Botun ayrıcalıklı intent durumu: Message Content ${INTENT_TR[intents.messageContent]}, Guild Members ${INTENT_TR[intents.guildMembers]}, Presence ${INTENT_TR[intents.presence]}.`,
    '',
  );
  return lines;
}

/** Son metin: gizli bilgi maskesi, uzun çizgi temizliği, fazla boş satır. */
export function finalizeMarkdown(lines: readonly string[]): string {
  const text = redact(lines.join('\n')).replace(LONG_DASHES, '-').replace(/\n{3,}/gu, '\n\n');
  return `${text.trimEnd()}\n`;
}

// ------------------------------------------------------------------ SERVER_AUDIT.md bölümleri

const NOTIFICATIONS_TR: Record<number, string> = { 0: 'Tüm mesajlar', 1: 'Yalnız bahsetmeler' };
const COVERAGE_TR = { covered: 'var', partial: 'kısmen', missing: 'yok' } as const;
const CONFIDENCE_TR = { high: 'yüksek', medium: 'orta', low: 'düşük' } as const;
const CASE_TR: Record<NamingStyle['categoryCase'], string> = {
  upper: 'TAMAMI BÜYÜK HARF',
  title: 'Kelime Başları Büyük',
  lower: 'tamamı küçük harf',
  mixed: 'karışık',
};

function overviewSection(snapshot: Snapshot): string[] {
  const g = snapshot.guild;
  const members =
    g.approximateMemberCount === null
      ? 'okunamadı'
      : `${g.approximateMemberCount}${g.approximatePresenceCount !== null ? ` (çevrimiçi yaklaşık ${g.approximatePresenceCount})` : ''}`;
  const afk = g.afkChannelId ? `${channelLabel(snapshot, g.afkChannelId)} (${Math.round(g.afkTimeout / 60)} dk)` : 'seçili değil';
  const rows: string[][] = [
    ['Ad', esc(g.name)],
    ['ID', code(g.id)],
    ['Yaklaşık üye', members],
    ['Topluluk (Community)', yesNo(g.isCommunity)],
    ['Boost', `seviye ${g.premiumTier}${g.premiumSubscriptionCount !== null ? `, ${g.premiumSubscriptionCount} boost` : ''}`],
    ['Tercih edilen dil', esc(g.preferredLocale)],
    ['Doğrulama seviyesi', `${g.verificationLevel}: ${verificationLabel(g.verificationLevel)}`],
    ['Müstehcen içerik filtresi', contentFilterLabel(g.explicitContentFilter)],
    ['Moderasyon için 2FA', g.mfaLevel === 0 ? 'zorunlu değil' : 'zorunlu'],
    ['Varsayılan bildirim', NOTIFICATIONS_TR[g.defaultMessageNotifications] ?? String(g.defaultMessageNotifications)],
    ['Sistem mesajları kanalı', esc(channelLabel(snapshot, g.systemChannelId))],
    ['Kurallar kanalı', esc(channelLabel(snapshot, g.rulesChannelId))],
    ['Topluluk güncellemeleri kanalı', esc(channelLabel(snapshot, g.publicUpdatesChannelId))],
    ['AFK kanalı', esc(afk)],
    ['Özel emoji / çıkartma', `${snapshot.emojis.length} / ${snapshot.stickers.length}`],
    ['Planlı etkinlik', snapshot.scheduledEvents === null ? 'okunamadı' : String(snapshot.scheduledEvents.length)],
    ['Otomatik moderasyon kuralı', snapshot.autoModRules === null ? 'okunamadı' : String(snapshot.autoModRules.length)],
    ['Sunucu özellikleri', g.features.length > 0 ? esc(g.features.join(', ')) : 'yok'],
  ];
  return ['## Sunucu genel bilgisi', '', ...mdTable(['Alan', 'Değer'], rows)];
}

function treeSection(snapshot: Snapshot): string[] {
  const rows = snapshot.channels.map((c) => {
    const cat = isCategory(c.type);
    const name = cat ? `**${esc(c.name)}**` : `${c.parentId ? '└ ' : ''}${esc(displayChannel(c))}`;
    const hidden = c.everyoneCanView ? 'hayır' : 'evet';
    const bot = c.botCanView ? '' : ' (bot göremiyor)';
    const type = isKnownChannelType(c.type) ? c.typeName : `${c.typeName} (tanınmıyor, dokunma)`;
    return [name, esc(type), cat ? '-' : yesNo(c.permissionsSynced), `${hidden}${bot}`, esc(topicPreview(c.topic))];
  });
  const unknown = snapshot.channels.filter((c) => !isKnownChannelType(c.type));
  return [
    '## Kanal ağacı',
    '',
    'Discord kenar çubuğu sırasıyla. "Kategoriyle eşit": kanalın izinleri kategorisininkiyle birebir aynı mı. "Gizli": @everyone kanalı göremiyor.',
    ...(unknown.length > 0
      ? [
          '',
          `Türü tanınmayan kanal: ${esc(capList(unknown.map((c) => `${c.name} (${c.typeName})`), 'kanal', 8))}. Discord'un yeni ya da özel bir kanal türü olabilir; bu araç onun için öneri yapmaz, kanala dokunmadan bırak.`,
        ]
      : []),
    '',
    ...mdTable(['Kanal', 'Tür', 'Kategoriyle eşit', 'Gizli', 'Konu'], rows),
  ];
}

function rolesSection(snapshot: Snapshot): string[] {
  const rows = snapshot.roles.map((r) => [
    r.isEveryone ? '-' : String(r.rank),
    esc(r.name),
    r.colorHex.toLowerCase() === '#000000' ? 'yok' : r.colorHex,
    r.memberCount === null ? (r.isEveryone ? 'herkes' : '?') : String(r.memberCount),
    r.managed ? managedKind(r) : 'hayır',
    r.isEveryone ? '-' : yesNo(r.botCanManage),
    r.dangerousPermissions.length > 0 ? esc(shortPermissions(r.dangerousPermissions)) : '-',
  ]);
  // Eşit konum değeri bir kez açıklanır (şablonla kurulan sunucularda rollerin çoğu aynı değerde olabilir).
  const counts = new Map<number, number>();
  for (const r of snapshot.roles) if (!r.isEveryone) counts.set(r.position, (counts.get(r.position) ?? 0) + 1);
  const [tiePosition, tieCount] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
  const tieNote =
    tieCount > 1
      ? [`Not: ${tieCount} rolün Discord konum değeri aynı (${tiePosition}); Discord eşitlikte daha eski rolü üstte saydığı için sıra buna göre hesaplandı.`, '']
      : [];
  return [
    '## Roller',
    '',
    'Yukarıdan aşağı hiyerarşi sırasıyla. "Bot yönetebilir": bu araç rolü düzenleyip üyelere verebilir mi.',
    '',
    ...tieNote,
    ...mdTable(['Sıra', 'Rol', 'Renk', 'Üye', 'Managed', 'Bot yönetebilir', 'Tehlikeli yetkiler'], rows),
  ];
}

function botsSection(snapshot: Snapshot, analysis: ServerAnalysis): string[] {
  const lines = ['## Botlar', ''];
  if (snapshot.integrations === null) lines.push('Entegrasyon listesi okunamadı; botlar managed rollerden çıkarıldı.', '');
  if (analysis.bots.length === 0) return [...lines, 'Bot bulunamadı.', ''];
  const roleName = (id: string): string => snapshot.roles.find((r) => r.id === id)?.name ?? id;
  const rows = analysis.bots.map((b) => [
    esc(`${b.name}${b.isSelf ? ' (bu araç)' : ''}`),
    b.source === 'integration' ? 'entegrasyon' : 'managed rol',
    esc(b.knownAs ?? (b.isSelf ? '-' : 'tanınmadı')),
    esc(b.likelyPurposes.join(', ') || '-'),
    esc(b.managedRoleIds.map(roleName).join(', ') || '-'),
    esc(shortPermissions(b.dangerousPermissions) || '-'),
  ]);
  return [
    ...lines,
    'Botlar yalnız adlarından tanınır; amaçlar tahmindir ve botun panelinden doğrulanmalıdır.',
    '',
    ...mdTable(['Bot', 'Kaynak', 'Tanınan', 'Olası amaç', 'Managed rol', 'Tehlikeli yetkiler'], rows),
  ];
}

function coverageSection(analysis: ServerAnalysis): string[] {
  const rows = analysis.coverage.map((c) => [esc(c.area), COVERAGE_TR[c.status], esc(c.note)]);
  return [
    '## Topluluk alanları',
    '',
    'Bir oyun topluluğu sunucusunda beklenen alanlar ve onları karşılayan kanallar (adlardaki İngilizce ve Türkçe anahtar kelimelerle bulunur).',
    '',
    ...mdTable(['Alan', 'Durum', 'Not'], rows),
  ];
}

function namingSection(snapshot: Snapshot, analysis: ServerAnalysis): string[] {
  const st = analysis.style;
  const seps = st.separators.map((s) => (s === ' ' ? 'boşluk' : code(s))).join(', ') || 'yok';
  const changed = analysis.naming.filter((n) => n.changed);
  const typeOf = (id: string): string => snapshot.channels.find((c) => c.id === id)?.typeName ?? '?';
  const rows = changed.map((n) => [
    esc(n.currentName),
    `**${esc(n.suggestedName ?? '')}**`,
    typeOf(n.channelId),
    esc(n.parentName ?? '-'),
    CONFIDENCE_TR[n.confidence],
    esc(n.reason),
  ]);
  const skipped = (skip: NamingSkip): NamingSuggestion[] => analysis.naming.filter((n) => n.skip === skip);
  const unknownType = skipped('unknown-type');
  const template = skipped('template');
  const notes = [
    unknownType.length > 0
      ? `- Türü tanınmayan kanal, öneri yok: ${esc(capList(unknownType.map((n) => `${n.currentName} (tür ${n.type})`), 'kanal', 8))}. Kanala dokunmadan bırak.`
      : '',
    template.length > 0 ? `- Şablon kalıntısı, öneri yok: ${template.length} ad (bkz. ${code('structure.template-leftovers')}).` : '',
    skipped('decorative').length > 0 ? `- Yalnız süs karakterli ad, öneri yok: ${skipped('decorative').length} ad.` : '',
    skipped('unknown-words').length > 0
      ? `- Sözlükte karşılığı olmayan ad, öneri yok: ${esc(capList(skipped('unknown-words').map((n) => n.currentName), 'ad', 8))}.`
      : '',
  ].filter(Boolean);
  const fonts = st.fonts.map((f) => `${f.label} (${f.names} ad)`).join(', ');
  return [
    '## Adlandırma',
    '',
    '### Mevcut stil',
    '',
    `- Emoji önekli ad: ${st.emojiPrefixed} / ${st.total}`,
    `- Ayraçlar: ${seps}`,
    `- Türkçe karakter: ${st.usesTurkishChars ? 'kullanılıyor' : 'kullanılmıyor'}`,
    `- Kategori yazımı: ${CASE_TR[st.categoryCase]}`,
    ...(fonts ? [`- Süslü yazı tipi: ${esc(fonts)}; öneriler aynı yazı tipiyle yazılır. Bu yazı tiplerinde Ç, Ğ, İ, Ö, Ş, Ü olmadığı için gerekirse A-Z ile yazılabilen bir karşılık seçilir.`] : []),
    `- Örnek adlar: ${st.examples.map((e) => code(e)).join(', ') || '-'}`,
    '',
    '### Ad önerileri (yalnız değişenler)',
    '',
    changed.length > 0
      ? `${analysis.naming.length} addan ${changed.length} tanesi için öneri var. Emoji önekleri, ayraçlar ve oyun terimleri korunur; Türkçe karakterli önerilerin ASCII biçimi notta yazılı.`
      : 'Değiştirilmesi önerilen ad yok.',
    '',
    ...(notes.length > 0 ? [...notes, ''] : []),
    ...mdTable(['Şu anki ad', 'Önerilen ad', 'Tür', 'Kategori', 'Güven', 'Not'], rows),
  ];
}

function nextStepsSection(analysis: ServerAnalysis): string[] {
  const actionable = analysis.findings.filter((f) => f.severity !== 'info');
  const owner = analysis.findings.filter((f) => f.needsOwner && f.severity !== 'info').slice(0, 8);
  const ownerInfo = analysis.findings.filter((f) => f.needsOwner && f.severity === 'info').slice(0, 4);
  const byPlan = actionable.filter((f) => !f.needsOwner).slice(0, 8);
  const renames = analysis.naming.filter((n) => n.changed).length;
  const lines = ['## Önerilen sonraki adımlar', ''];
  let step = 1;
  if (owner.length + ownerInfo.length > 0) {
    lines.push(`${step++}. **Sunucu sahibinin yapması ya da karar vermesi gerekenler** (Discord arayüzünden; bot bunları yapamaz ya da onay ister):`);
    for (const f of [...owner, ...ownerInfo]) lines.push(`   - ${esc(f.title)}`);
  }
  if (byPlan.length > 0) {
    lines.push(`${step++}. **Plan ile düzeltilebilecekler** (önce ${code('npm run plan')} ile kuru çalıştırma, sonra onay kodu ile ${code('npm run apply')}):`);
    for (const f of byPlan) lines.push(`   - ${esc(f.title)}`);
  }
  if (renames > 0) {
    lines.push(`${step++}. **Ad önerileri:** ${renames} ad için Türkçe öneri var. Beğenilenler tek bir planda ${code('channel.update')} işlemleri olarak toplanabilir; yeniden adlandırma geri alınabilir.`);
  }
  lines.push(
    `${step++}. **Yedek ve geri alma:** her uygulamadan önce ${code('npm run backup')} ile güncel yedek al; uygulanan her değişiklik ${code('npm run rollback')} ile geri alınabilir.`,
    `${step}. **Tekrar denetim:** değişikliklerden sonra ${code('npm run audit')} ile bu raporu yeniden üret ve bulguların kapandığını kontrol et.`,
    '',
  );
  return lines;
}

/** SERVER_AUDIT.md içeriği. Eski yedeklerde eksik olan rol sırası analizdeki kuralla tamamlanır. */
export function renderServerAudit(input: Snapshot, analysis: ServerAnalysis): string {
  const snapshot = withRoleRanks(input);
  const s = analysis.summary;
  const cov = analysis.coverage;
  const count = (status: 'covered' | 'partial' | 'missing'): number => cov.filter((c) => c.status === status).length;
  const lines = [
    ...reportHeader('Sunucu Denetimi', snapshot, analysis),
    ...summarySection(
      [
        `${s.categories} kategori, ${s.channels} kanal (${s.textChannels} metin tabanlı, ${s.voiceChannels} ses${s.unknownTypeChannels > 0 ? `, ${s.unknownTypeChannels} tanınmayan türde` : ''})`,
        `${s.roles} rol (@everyone hariç), ${s.managedRoles} tanesi managed (bot, boost ya da entegrasyon rolü)`,
        `${s.bots} bot, ${snapshot.webhooks === null ? 'okunamayan sayıda' : snapshot.webhooks.length} webhook`,
        `Topluluk alanları: ${count('covered')} var, ${count('partial')} kısmen, ${count('missing')} yok`,
        `Ad önerisi: ${analysis.naming.filter((n) => n.changed).length} kanal ve kategori`,
      ],
      analysis.findings,
    ),
    ...overviewSection(snapshot),
    ...treeSection(snapshot),
    ...rolesSection(snapshot),
    ...botsSection(snapshot, analysis),
    ...coverageSection(analysis),
    ...namingSection(snapshot, analysis),
    ...findingsBySeveritySection(snapshot, analysis.findings, '## Bulgular'),
    ...limitsSection(snapshot),
    ...nextStepsSection(analysis),
  ];
  return finalizeMarkdown(lines);
}
