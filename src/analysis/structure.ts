import { ChannelType } from 'discord.js';
import { isCategory, isVoiceLike } from '../discord/channelTypes.ts';
import type { ChannelInfo, RoleInfo, Snapshot } from '../inventory/types.ts';
import type { CoverageItem, Finding, FindingTarget } from './index.ts';
import { foldKey, isKnownChannelType, nameWords, templateLeftovers } from './naming.ts';

/**
 * Kanal yapısı (boş/kalabalık kategori, kategorisiz kanal, uzun ve tekrar eden ad, türü tanınmayan kanal,
 * şablon kalıntısı), topluluk ayarları ve topluluk alanlarının kanal kapsamı.
 */

/** Telefonda kenar çubuğunda kesilmeden görünen yaklaşık ad uzunluğu. */
export const MOBILE_NAME_LIMIT = 25;
/** Bu sayının üstünde kanal içeren kategori kalabalık sayılır. */
export const LARGE_CATEGORY_LIMIT = 12;
/** Metinlerde tek tek sayılan en fazla ad; kalanı "ve N ... daha" olarak yazılır. */
export const LIST_LIMIT = 12;

export function channelTarget(c: Pick<ChannelInfo, 'id' | 'name' | 'type'>): FindingTarget {
  return { type: isCategory(c.type) ? 'category' : 'channel', id: c.id, name: c.name };
}

/** Metinde gösterim: #metin, 🔊 ses, KATEGORİ; türü tanınmayan kanal "ad (tanınmayan tür N)". */
export function displayChannel(c: Pick<ChannelInfo, 'name' | 'type'>): string {
  if (isCategory(c.type)) return c.name;
  if (!isKnownChannelType(c.type)) return `${c.name} (tanınmayan tür ${c.type})`;
  return isVoiceLike(c.type) ? `🔊 ${c.name}` : `#${c.name}`;
}

/** Uzun listeyi kısaltır: "a, b, c ve 5 rol daha". */
export function capList(items: readonly string[], noun: string, max = LIST_LIMIT): string {
  const shown = items.slice(0, max).join(', ');
  return items.length > max ? `${shown} ve ${items.length - max} ${noun} daha` : shown;
}

export function listChannels(channels: readonly Pick<ChannelInfo, 'name' | 'type'>[], max = LIST_LIMIT): string {
  return capList(channels.map(displayChannel), 'kanal', max);
}

function roleTargetOf(r: Pick<RoleInfo, 'id' | 'name'>): FindingTarget {
  return { type: 'role', id: r.id, name: r.name };
}

export function structureFindings(snapshot: Snapshot): Finding[] {
  const out: Finding[] = [];
  const categories = snapshot.channels.filter((c) => isCategory(c.type));
  const catIds = new Set(categories.map((c) => c.id));
  const channels = snapshot.channels.filter((c) => !isCategory(c.type));
  const leftovers = templateLeftovers(snapshot);
  const leftoverIds = new Set(leftovers.channels.map((c) => c.id));

  for (const cat of categories) {
    const kids = channels.filter((c) => c.parentId === cat.id);
    if (kids.length === 0) {
      if (leftoverIds.has(cat.id)) continue;
      out.push({
        id: `structure.empty-category:${cat.id}`,
        severity: 'low',
        area: 'structure',
        title: `Boş kategori: ${cat.name}`,
        detail: `${cat.name} kategorisinde hiç kanal yok; kenar çubuğunda boş bir başlık olarak görünüyor.`,
        targets: [channelTarget(cat)],
        recommendation: 'Kullanılmayacaksa kategoriyi sil ya da ilgili kanalları içine taşı.',
        needsOwner: false,
      });
    } else if (kids.length > LARGE_CATEGORY_LIMIT) {
      out.push({
        id: `structure.large-category:${cat.id}`,
        severity: 'info',
        area: 'structure',
        title: `Kalabalık kategori: ${cat.name} (${kids.length} kanal)`,
        detail: `${cat.name} kategorisinde ${kids.length} kanal var; ${LARGE_CATEGORY_LIMIT} kanalın üstü özellikle telefonda kaydırması zor bir liste oluşturur.`,
        targets: [channelTarget(cat)],
        recommendation: 'Kategoriyi konuya göre ikiye bölmeyi ya da az kullanılan kanalları arşivlemeyi düşün.',
        needsOwner: false,
      });
    }
  }

  // Türü tanınmayan kanal Discord'un yeni bir türü olabilir: kategoriye taşıma gibi öneriler ona uygulanmaz.
  const unknownType = channels.filter((c) => !isKnownChannelType(c.type));
  if (unknownType.length > 0) {
    const types = [...new Set(unknownType.map((c) => c.type))].join(', ');
    out.push({
      id: 'structure.unknown-channel-type',
      severity: 'info',
      area: 'structure',
      title: `Türü tanınmayan kanal (${unknownType.length})`,
      detail:
        `${listChannels(unknownType)}: kanal türü (${types}) bu aracın tür tablosunda yok; Discord'un yeni ya da özel bir kanal türü olabilir. ` +
        'Bu kanal için ad önerilmez ve kategorisiz kanal uyarısına katılmaz.',
      targets: unknownType.map(channelTarget),
      recommendation: 'Bu kanala dokunma; ne olduğunu Discord arayüzünden kontrol et ve ayarlarını oradan yönet. Bir plana eklemeden önce türünün ne işe yaradığından emin ol.',
      needsOwner: false,
    });
  }

  const loose = channels.filter((c) => isKnownChannelType(c.type) && (c.parentId === null || !catIds.has(c.parentId)));
  if (loose.length > 0) {
    out.push({
      id: 'structure.uncategorized',
      severity: 'low',
      area: 'structure',
      title: `Kategorisiz kanallar (${loose.length})`,
      detail: `Bir kategoriye bağlı olmayan kanallar: ${listChannels(loose)}. Bu kanallar kenar çubuğunun en üstünde dağınık durur ve kategori izinlerini almaz.`,
      targets: loose.map(channelTarget),
      recommendation: 'Kanalları amacına uygun kategoriye taşı (plan ile channel.update, parentId).',
      needsOwner: false,
    });
  }

  const hasLeftovers = leftovers.roles.length + leftovers.channels.length + leftovers.topicChannels.length > 0;
  if (hasLeftovers) {
    const parts: string[] = [];
    if (leftovers.roles.length > 0) parts.push(`Roller: ${capList(leftovers.roles.map((r) => r.name), 'rol')}.`);
    if (leftovers.channels.length > 0) parts.push(`Kanallar: ${listChannels(leftovers.channels)}.`);
    if (leftovers.topicChannels.length > 0) {
      parts.push(
        `Ayrıca ${listChannels(leftovers.topicChannels)} kanalının konusu şablonun tanıtım metnini taşıyor (bağlantılar ve kullanım koşulları); kanal kalır, yalnız konusu değişebilir.`,
      );
    }
    const removable = leftovers.roles.length + leftovers.channels.length;
    out.push({
      id: 'structure.template-leftovers',
      severity: 'low',
      area: 'structure',
      title: removable > 0 ? `Şablondan kalan tanıtım rolleri ve kanalları (${removable})` : 'Şablondan kalan tanıtım metni',
      detail:
        `Sunucu hazır bir şablonla kurulmuş görünüyor; şablonun tanıtım (credit) öğeleri ("made by", davet bağlantısı, "credits appreciated" gibi) duruyor ve sunucuda bir işe yaramıyor. ${parts.join(' ')} ` +
        'Bu öğeler boş rol, uzun ad ve ad önerisi bulgularında ayrıca sayılmadı.',
      targets: [...leftovers.roles.map(roleTargetOf), ...leftovers.channels.map(channelTarget), ...leftovers.topicChannels.map(channelTarget)],
      recommendation:
        'Kaldırmak istersen ayrı bir silme planı hazırla (önce kanallar, sonra kategori ve roller: channel.delete, role.delete) ve önce kuru çalıştır. ' +
        'Silme geri alınamaz ve plan bunu yüksek riskli sayar; öncesinde npm run backup ile yedek al. Konusu şablon metni olan kanalda yalnız konuyu değiştirmek yeter (channel.update, topic).',
      needsOwner: true,
    });
  }

  const long = snapshot.channels.filter((c) => !leftoverIds.has(c.id) && [...c.name].length > MOBILE_NAME_LIMIT);
  if (long.length > 0) {
    out.push({
      id: 'structure.long-names',
      severity: 'low',
      area: 'structure',
      title: `Telefonda kesilen uzun adlar (${long.length})`,
      detail: `${MOBILE_NAME_LIMIT} karakterden uzun adlar mobil kenar çubuğunda kesilir: ${capList(
        long.map((c) => `${displayChannel(c)} (${[...c.name].length})`),
        'ad',
        8,
      )}.`,
      targets: long.map(channelTarget),
      recommendation: 'Adları kısalt; emoji öneki ve süs karakterleri (çizgi dizileri gibi) de karakter sayısına dahildir.',
      needsOwner: false,
    });
  }

  const groups = new Map<string, ChannelInfo[]>();
  for (const c of snapshot.channels) {
    if (leftoverIds.has(c.id)) continue;
    const words = nameWords(c.name);
    if (words.length === 0) continue;
    const kind = isCategory(c.type) ? 'kategori' : isVoiceLike(c.type) ? 'ses' : 'metin';
    const key = `${kind}:${words.join('-')}`;
    const list = groups.get(key);
    if (list) list.push(c);
    else groups.set(key, [c]);
  }
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    const where = capList(
      list.map((c) => `${displayChannel(c)}${c.parentName ? ` (${c.parentName})` : ''}`),
      'kanal',
      8,
    );
    out.push({
      id: `structure.duplicate-channel-names:${key}`,
      severity: 'low',
      area: 'structure',
      title: `Aynı adlı ${list.length} kanal: ${list[0]?.name ?? key}`,
      detail: `Emoji ve ayraçlar yok sayıldığında adı aynı olan kanallar: ${where}. Aramada ve etiketlemede karışıyorlar.`,
      targets: list.map(channelTarget),
      recommendation: 'Adları amaca göre ayırt et ya da gereksiz olanı kaldır (kanal silme ayrı onay ister).',
      needsOwner: false,
    });
  }
  return out;
}

// ------------------------------------------------------------------ topluluk ayarları

export function communityFindings(snapshot: Snapshot, coverage: readonly CoverageItem[]): Finding[] {
  const g = snapshot.guild;
  const guildTarget: FindingTarget = { type: 'guild', id: g.id, name: g.name };
  const out: Finding[] = [];
  const byId = new Map(snapshot.channels.map((c) => [c.id, c]));

  if (!g.isCommunity) {
    out.push({
      id: 'community.not-community',
      severity: 'info',
      area: 'community',
      title: 'Sunucu Topluluk (Community) sunucusu değil',
      detail:
        'Topluluk özelliği şunları açar: Discord tarafından tanınan kurallar kanalı, yeni üyeye soru sorup rol ve kanal seçtiren Onboarding, ' +
        'karşılama ekranı, takip edilebilir duyuru kanalları, sunucu analizleri (Server Insights) ve Sunucu Rehberi. ' +
        'Açabilmek için doğrulama seviyesi en az Düşük, müstehcen içerik filtresi "Tüm üyeler" olmalı; kurallar ve topluluk güncellemeleri kanalları seçilmeli.',
      targets: [guildTarget],
      recommendation:
        'Açmak istersen Sunucu Ayarları > Topluluğu Etkinleştir sihirbazını kullan ya da bir plan ile yap (plan "community-settings" onayı ister). ' +
        'Önce kurallar metninin hazır olması iyi olur.',
      needsOwner: true,
    });
  }

  if (!g.rulesChannelId) {
    const candidate = coverage.find((c) => c.area === 'Kurallar')?.channelIds[0];
    const candidateCh = candidate ? byId.get(candidate) : undefined;
    out.push({
      id: 'community.no-rules-channel',
      severity: g.isCommunity ? 'low' : 'info',
      area: 'community',
      title: 'Kurallar kanalı seçili değil',
      detail:
        (g.isCommunity
          ? 'Sunucu ayarlarında kurallar kanalı seçilmemiş.'
          : 'Discord kurallar kanalı ayarı yalnız Topluluk sunucularında var; şu an hiçbir kanal kurallar kanalı olarak tanımlı değil.') +
        (candidateCh ? ` Aday kanal: ${displayChannel(candidateCh)}.` : ' Kurallar için ayrılmış bir kanal da bulunamadı.'),
      targets: candidateCh ? [guildTarget, channelTarget(candidateCh)] : [guildTarget],
      recommendation: candidateCh
        ? `Topluluk açıkken ${displayChannel(candidateCh)} kanalını kurallar kanalı olarak seç (guild.update, rulesChannelId).`
        : 'Önce bir kurallar kanalı aç, sonra Topluluk ayarlarında onu kurallar kanalı olarak seç.',
      needsOwner: false,
    });
  }

  if (!g.systemChannelId) {
    out.push({
      id: 'community.no-system-channel',
      severity: 'low',
      area: 'community',
      title: 'Sistem mesajları kanalı yok',
      detail: 'Yeni üye katılma mesajları ve boost bildirimleri hiçbir kanala gitmiyor.',
      targets: [guildTarget],
      recommendation: 'Bir karşılama kanalını sistem mesajları kanalı yap (guild.update, systemChannelId).',
      needsOwner: false,
    });
  }

  if (!g.preferredLocale.toLowerCase().startsWith('tr')) {
    out.push({
      id: 'community.locale',
      severity: 'info',
      area: 'community',
      title: `Tercih edilen dil ${g.preferredLocale}`,
      detail: `Sunucunun tercih ettiği dil ${g.preferredLocale}. Discord'un topluluk bildirimleri ve keşif sayfası bu dili kullanır; Türkçe konuşan bir topluluk için "tr" uygun.`,
      targets: [guildTarget],
      recommendation: 'Tercih edilen dili "tr" yap (guild.update, preferredLocale). Ayar arayüzde Topluluk sunucularında görünür.',
      needsOwner: false,
    });
  }

  if (snapshot.onboarding && !snapshot.onboarding.enabled) {
    out.push({
      id: 'community.onboarding-disabled',
      severity: 'info',
      area: 'community',
      title: 'Onboarding kapalı',
      detail:
        'Yeni üyeler katılırken soru cevaplayarak (ör. "Neyle ilgileniyorsun: Raid, PvP, Dungeon") rol ve kanal seçemiyor. ' +
        'Onboarding Topluluk özelliği gerektirir.',
      targets: [guildTarget],
      recommendation: 'Topluluk açıldıktan sonra rol seçim soruları onboarding.set ile kurulabilir; sorular yalnız sorunsuz, yetkisiz rolleri vermeli.',
      needsOwner: false,
    });
  }

  if (!snapshot.welcomeScreen) {
    out.push({
      id: 'community.no-welcome-screen',
      severity: 'info',
      area: 'community',
      title: 'Karşılama ekranı yok',
      detail: g.isCommunity
        ? 'Karşılama ekranı ayarlanmamış ya da okunamadı; yeni üye önemli kanalları (kurallar, duyurular, rol seçimi) ilk girişte görmüyor.'
        : 'Karşılama ekranı yalnız Topluluk sunucularında açılabilir; yeni üyeye önemli kanalları (kurallar, duyurular, rol seçimi) ilk girişte gösterir.',
      targets: [guildTarget],
      recommendation: 'Topluluk açıkken welcome-screen.set ile en fazla 5 kanal kısa açıklamayla önerilebilir.',
      needsOwner: false,
    });
  }
  return out;
}

// ------------------------------------------------------------------ kapsam

interface AreaDef {
  area: string;
  keywords: readonly string[];
  /** Genel sohbet: başka bir alana uyan kanallar ve yetkili kanalları burada sayılmaz (game-chat oyun sohbetidir). */
  generic?: boolean;
  /** Yalnız ses kanallarıyla karşılanır. */
  voice?: boolean;
  /** Duyuru türündeki kanallar da sayılır. */
  announcementType?: boolean;
  /** Sunucu ayarındaki kurallar kanalı da sayılır. */
  rulesChannel?: boolean;
}

/** Bir oyun topluluğu sunucusunun alanları ve kanal adı anahtar kelimeleri (İngilizce ve Türkçe). */
export const COVERAGE_AREAS: readonly AreaDef[] = [
  { area: 'Hoş geldin', keywords: ['welcome', 'hello', 'hos-geldin', 'hoş-geldin', 'hosgeldin', 'hoşgeldin', 'merhaba', 'karşılama'] },
  { area: 'Kurallar', keywords: ['rules', 'rule', 'kurallar', 'kural'], rulesChannel: true },
  { area: 'Rol seçimi', keywords: ['roles', 'role-select', 'self-roles', 'reaction-roles', 'roller', 'rol-secimi', 'rol-seçimi'] },
  { area: 'Duyurular', keywords: ['announcements', 'announcement', 'news', 'duyuru'], announcementType: true },
  { area: 'Genel sohbet', keywords: ['general', 'chat', 'sohbet', 'genel'], generic: true },
  { area: 'Oyun sohbeti', keywords: ['game', 'gaming', 'in-game', 'ingame', 'oyun', 'oyun-ici', 'oyunici'] },
  { area: 'Raid organizasyonu', keywords: ['raid'] },
  { area: 'PvP / BG', keywords: ['pvp', 'bg', 'battleground', 'arena', 'premade'] },
  { area: 'Dungeon grupları', keywords: ['dungeon', 'lfg', 'zindan'] },
  { area: 'Rehberler', keywords: ['guide', 'rehber'] },
  { area: 'Loot', keywords: ['loot', 'dkp', 'ganimet'] },
  { area: 'Ekran görüntüleri', keywords: ['screenshot', 'ss', 'ekran'] },
  { area: 'Medya', keywords: ['media', 'clip', 'video', 'medya'] },
  { area: 'Bot komutları', keywords: ['bot', 'command', 'komut'] },
  { area: 'Ses kanalları', keywords: [], voice: true },
];

/** Yetkililere ayrıldığı adından anlaşılan kanal ve kategori kelimeleri (düz yazı, ASCII). */
const STAFF_WORDS: ReadonlySet<string> = new Set([
  'officer', 'officers', 'admin', 'admins', 'administrator', 'administrators', 'mod', 'mods', 'moderator', 'moderators',
  'moderation', 'staff', 'yetkili', 'yetkililer', 'yonetim', 'yonetici', 'yoneticiler', 'subay', 'subaylar', 'moderasyon',
]);

function hasStaffWord(name: string): boolean {
  return nameWords(name).some((w) => STAFF_WORDS.has(w));
}

/** Kanal yetkililere mi ayrılmış: kendi adında ya da kategorisinin adında yetkili kelimesi var. */
export function isStaffChannel(snapshot: Snapshot, c: ChannelInfo): boolean {
  if (hasStaffWord(c.name)) return true;
  const parent = c.parentId ? snapshot.channels.find((p) => p.id === c.parentId) : undefined;
  return parent !== undefined && hasStaffWord(parent.name);
}

/** Anahtar kelime eşleşmesi: tam kelime, sonuna "s" eklenmiş hali ya da 4+ harfli kökle başlayan kelime. */
function keywordHit(words: readonly string[], keyword: string): boolean {
  const kw = foldKey(keyword);
  if (kw.includes('-')) {
    const parts = kw.split('-');
    return words.some((_, i) => parts.every((p, j) => words[i + j] === p));
  }
  return words.some((w) => w === kw || w === `${kw}s` || (kw.length >= 4 && w.startsWith(kw)));
}

function matchesArea(def: AreaDef, c: ChannelInfo, snapshot: Snapshot): boolean {
  if (def.voice) return isVoiceLike(c.type);
  if (def.announcementType && c.type === ChannelType.GuildAnnouncement) return true;
  if (def.rulesChannel && snapshot.guild.rulesChannelId === c.id) return true;
  const words = nameWords(c.name);
  return def.keywords.some((k) => keywordHit(words, k));
}

/** Kapsam notunda sayılan en fazla kanal. */
const COVERAGE_LIST_LIMIT = 6;

/**
 * Topluluk alanlarının kanal kapsamı. Kanal gizliyse (üyeler göremiyorsa) alanı tam karşılamaz;
 * sunucu rol ile kapılıysa (kanalların çoğu @everyone'a kapalı) görünürlük hesaba katılmaz.
 * Şablon kalıntıları ve türü tanınmayan kanallar hiçbir alanı karşılamaz; yetkili kanalları genel sohbet sayılmaz.
 */
export function analyzeCoverage(snapshot: Snapshot): CoverageItem[] {
  const leftovers = new Set(templateLeftovers(snapshot).channels.map((c) => c.id));
  const channels = snapshot.channels.filter((c) => !isCategory(c.type) && !leftovers.has(c.id) && isKnownChannelType(c.type));
  const hidden = channels.filter((c) => !c.everyoneCanView).length;
  const gated = hidden * 2 > channels.length;
  const visible = (c: ChannelInfo): boolean => gated || c.everyoneCanView;

  const specific = new Map<AreaDef, ChannelInfo[]>();
  for (const def of COVERAGE_AREAS) {
    if (!def.generic) specific.set(def, channels.filter((c) => matchesArea(def, c, snapshot)));
  }
  const claimed = new Set<string>();
  for (const [def, list] of specific) if (!def.voice) for (const c of list) claimed.add(c.id);
  for (const c of channels) if (isStaffChannel(snapshot, c)) claimed.add(c.id);

  return COVERAGE_AREAS.map((def) => {
    const matched = def.generic ? channels.filter((c) => !claimed.has(c.id) && matchesArea(def, c, snapshot)) : (specific.get(def) ?? []);
    const rightKind = (c: ChannelInfo): boolean => (def.voice ? isVoiceLike(c.type) : !isVoiceLike(c.type));
    const good = matched.filter((c) => visible(c) && rightKind(c));
    const label = (c: ChannelInfo): string => `${displayChannel(c)}${visible(c) ? '' : ' (gizli)'}`;
    const labels = capList(matched.map(label), 'kanal', COVERAGE_LIST_LIMIT);
    let status: CoverageItem['status'];
    let note: string;
    if (good.length > 0) {
      status = 'covered';
      note = `Kanallar: ${labels}`;
    } else if (matched.length > 0) {
      status = 'partial';
      const onlyVoice = matched.every((c) => isVoiceLike(c.type));
      note = onlyVoice
        ? `Yalnız ses kanalı var: ${labels}. Yazılı kayıt ve duyuru için bir metin kanalı önerilir`
        : `Yalnız üyelerin göremediği kanallarda var: ${labels}`;
    } else {
      status = 'missing';
      note = def.voice ? 'Ses kanalı yok' : 'Bu amaca ayrılmış kanal bulunamadı';
    }
    return { area: def.area, channelIds: matched.map((c) => c.id), status, note };
  });
}

export function coverageFindings(snapshot: Snapshot, coverage: readonly CoverageItem[]): Finding[] {
  const missing = coverage.filter((c) => c.status === 'missing');
  const partial = coverage.filter((c) => c.status === 'partial');
  if (missing.length === 0 && partial.length === 0) return [];
  const byId = new Map(snapshot.channels.map((c) => [c.id, c]));
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`Kanalı olmayan alanlar: ${missing.map((m) => m.area).join(', ')}.`);
  if (partial.length > 0) parts.push(`Kısmen karşılanan alanlar: ${partial.map((p) => `${p.area} (${p.note})`).join('; ')}.`);
  const targets = partial.flatMap((p) => p.channelIds.flatMap((id) => {
    const c = byId.get(id);
    return c ? [channelTarget(c)] : [];
  }));
  return [
    {
      id: 'structure.coverage-gaps',
      severity: 'info',
      area: 'structure',
      title: 'Bazı topluluk alanları için kanal yok',
      detail: parts.join(' '),
      targets,
      recommendation:
        'Gerçekten ihtiyaç duyulan alanlar için kanal açılabilir (plan ile channel.create). Her alana kanal açmak gerekmez; ' +
        'küçük bir topluluk için az ve canlı kanal, çok ve boş kanaldan iyidir.',
      needsOwner: false,
    },
  ];
}
