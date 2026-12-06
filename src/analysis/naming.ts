import { CHANNEL_TYPE_TR, discordNormalizesName, isCategory, isVoiceLike, normalizeChannelName } from '../discord/channelTypes.ts';
import type { ChannelInfo, RoleInfo, Snapshot } from '../inventory/types.ts';
import type { Finding, NamingSkip, NamingStyle, NamingSuggestion } from './index.ts';

/**
 * Kanal ve kategori adları: sunucunun mevcut adlandırma stilinin tespiti ve her ad için
 * kısa, mobil dostu Türkçe öneri. Öneri yalnız öneridir; uygulanması plan (channel.update) ve onay ister.
 *
 * Kurallar:
 * - Emoji önekleri ve ayraç karakterleri (📜│, ・, ┃ ...) birebir korunur, yalnız kelimeler değişir.
 * - Oyun ve Discord terimleri (PvP, BG, Raid, LFG, AFK, Officer ...) çevrilmez.
 * - Metin tabanlı kanallar küçük harf ve tireli kalır (normalizeChannelName).
 * - Ses kanalları ve kategoriler adın kendi yazımını korur (WELCOME -> HOŞ GELDİN, General -> Genel).
 * - Süslü yazılar (matematiksel kalın, küçük büyük harf, tam genişlik ...) NFKC ile tanınır ve öneri aynı
 *   yazı tipiyle yazılır. Bu yazı tiplerinde Ç Ğ İ Ö Ş Ü olmadığı için gerekirse A-Z ile yazılabilen doğal
 *   bir karşılık seçilir (WELCOME -> MERHABA); birleşik işaretle harf uydurulmaz.
 * - Sözlükte olmayan kelime olduğu gibi kalır ve öneri düşük güvenle işaretlenir; hiçbir kelimesi
 *   tanınmayan, yalnız süs karakterinden oluşan, türü tanınmayan ya da şablon kalıntısı olan ad öneri almaz.
 */

type Confidence = NamingSuggestion['confidence'];
type NameCase = 'upper' | 'lower' | 'title' | 'sentence' | 'mixed';

interface Entry {
  /** Tek başına kullanılan Türkçe karşılık (kelimeler boşlukla ayrılır, küçük harf). */
  tr: string;
  /** İsim tamlamasının sonunda kullanılan biçim: raid-signups -> raid-kayıtları */
  head?: string;
  /** Sıfat: kendinden sonraki ismi tamlama ekine sokmaz (general-rules -> genel-kurallar). */
  adj?: boolean;
  /** Üslup tercihi gerektiren karşılık: öneri orta güvenle verilir. */
  medium?: boolean;
  /** Önerinin yanında gösterilecek alternatif karşılık. */
  alt?: string;
  /** Süslü yazı tipinde Türkçe harf yoksa kullanılacak, A-Z ile yazılabilen doğal karşılık. */
  fontSafe?: string;
}

const noun = (tr: string, head?: string): Entry => (head ? { tr, head } : { tr });
const adj = (tr: string): Entry => ({ tr, adj: true });
const styled = (tr: string, alt?: string): Entry => (alt ? { tr, medium: true, alt } : { tr, medium: true });

/** İngilizce kelime ya da kelime grubu (küçük harf, kelimeler boşlukla) -> Türkçe karşılık. */
const DICTIONARY: ReadonlyMap<string, Entry> = new Map<string, Entry>([
  // karşılama ve bilgi
  ['hello', { tr: 'hoş geldin', fontSafe: 'merhaba' }],
  ['welcome', { tr: 'hoş geldin', fontSafe: 'merhaba' }],
  ['rules', noun('kurallar', 'kuralları')],
  ['rule', noun('kural', 'kuralı')],
  ['roles', noun('roller', 'rolleri')],
  ['role', noun('rol', 'rolü')],
  ['announcements', noun('duyurular', 'duyuruları')],
  ['announcement', noun('duyuru', 'duyurusu')],
  ['news', noun('haberler', 'haberleri')],
  ['updates', noun('güncellemeler', 'güncellemeleri')],
  ['info', noun('bilgi', 'bilgisi')],
  ['information', noun('bilgilendirme')],
  ['faq', noun('sss')],
  ['readme', noun('burayı oku')],
  ['introductions', noun('tanışma')],
  ['introduction', noun('tanışma')],
  ['intros', noun('tanışma')],
  ['verify', noun('doğrulama')],
  ['verification', noun('doğrulama')],
  ['links', noun('bağlantılar', 'bağlantıları')],
  ['resources', noun('kaynaklar', 'kaynakları')],
  // sohbet
  ['general', adj('genel')],
  ['chat', noun('sohbet')],
  ['talk', styled('muhabbet')],
  ['lounge', styled('lobi', 'sohbet odası')],
  ['lobby', noun('lobi')],
  ['chill', styled('muhabbet', 'takılma')],
  ['hangout', styled('takılma')],
  ['yapping', styled('geyik', 'muhabbet')],
  ['offtopic', noun('konu dışı')],
  ['memes', styled('mizah', 'caps')],
  ['meme', styled('mizah', 'caps')],
  ['pets', styled('patiler', 'evcil hayvanlar')],
  ['pet', styled('pati', 'evcil hayvan')],
  ['music', noun('müzik')],
  ['suggestions', noun('öneriler', 'önerileri')],
  ['suggestion', noun('öneri', 'önerisi')],
  ['feedback', noun('geri bildirim', 'geri bildirimi')],
  ['help', noun('yardım')],
  ['support', noun('destek')],
  ['questions', noun('sorular', 'soruları')],
  ['discussion', noun('tartışma', 'tartışması')],
  ['polls', noun('anketler', 'anketleri')],
  ['poll', noun('anket', 'anketi')],
  ['giveaways', noun('çekilişler', 'çekilişleri')],
  ['giveaway', noun('çekiliş', 'çekilişi')],
  // medya
  ['screenshots', noun('ekran görüntüleri')],
  ['screenshot', noun('ekran görüntüsü')],
  ['media', noun('medya')],
  ['clips', noun('klipler', 'klipleri')],
  ['clip', noun('klip', 'klibi')],
  ['videos', noun('videolar', 'videoları')],
  ['photos', noun('fotoğraflar', 'fotoğrafları')],
  ['pics', noun('fotoğraflar', 'fotoğrafları')],
  ['images', noun('görseller', 'görselleri')],
  ['gallery', noun('galeri', 'galerisi')],
  ['highlights', noun('öne çıkanlar')],
  ['streams', noun('yayınlar', 'yayınları')],
  ['streaming', noun('yayın')],
  // bot, komut ve kayıt
  ['commands', noun('komutlar', 'komutları')],
  ['command', noun('komut', 'komutu')],
  ['logs', noun('log')],
  ['tools', noun('araçlar', 'araçları')],
  ['tool', noun('araç', 'aracı')],
  // oyun ve organizasyon
  ['guides', noun('rehberler', 'rehberleri')],
  ['guide', noun('rehber', 'rehberi')],
  ['signups', noun('kayıtlar', 'kayıtları')],
  ['signup', noun('kayıt', 'kaydı')],
  ['registration', noun('kayıt', 'kaydı')],
  ['events', noun('etkinlikler', 'etkinlikleri')],
  ['event', noun('etkinlik', 'etkinliği')],
  ['schedule', noun('takvim', 'takvimi')],
  ['calendar', noun('takvim', 'takvimi')],
  ['strats', noun('taktikler', 'taktikleri')],
  ['strategies', noun('taktikler', 'taktikleri')],
  ['strategy', noun('taktik', 'taktiği')],
  ['tactics', noun('taktikler', 'taktikleri')],
  // Raid ataması: "görev dağılımı" doğal; süslü yazıda Ö ve Ğ olmadığı için "atamalar".
  ['assignments', { tr: 'görev dağılımı', medium: true, alt: 'atamalar', fontSafe: 'atamalar' }],
  ['assignment', { tr: 'görev dağılımı', medium: true, alt: 'atamalar', fontSafe: 'atamalar' }],
  ['achievements', noun('başarımlar', 'başarımları')],
  ['professions', noun('meslekler', 'meslekleri')],
  ['classes', noun('sınıflar', 'sınıfları')],
  ['class', noun('sınıf', 'sınıfı')],
  ['crafting', noun('üretim')],
  ['trade', noun('takas')],
  ['trading', noun('takas')],
  ['market', noun('pazar', 'pazarı')],
  ['applications', noun('başvurular', 'başvuruları')],
  ['application', noun('başvuru', 'başvurusu')],
  ['apply', noun('başvuru')],
  ['recruitment', noun('üye alımı')],
  ['groups', noun('gruplar', 'grupları')],
  ['group', noun('grup', 'grubu')],
  ['party', noun('parti', 'partisi')],
  ['team', noun('takım', 'takımı')],
  ['games', noun('oyunlar', 'oyunları')],
  ['game', noun('oyun', 'oyunu')],
  ['gaming', noun('oyun')],
  ['members', noun('üyeler', 'üyeleri')],
  ['member', noun('üye', 'üyesi')],
  ['staff', noun('yetkili')],
  ['moderators', noun('moderatörler')],
  ['moderation', noun('moderasyon')],
  ['community', noun('topluluk', 'topluluğu')],
  ['server', noun('sunucu', 'sunucusu')],
  ['archive', noun('arşiv', 'arşivi')],
  ['archived', noun('arşiv')],
  ['notes', noun('notlar', 'notları')],
  ['patch', noun('yama', 'yaması')],
  ['levels', noun('seviyeler', 'seviyeleri')],
  ['level', noun('seviye', 'seviyesi')],
  ['leaderboard', noun('sıralama')],
  ['meeting', noun('toplantı', 'toplantısı')],
  ['meetings', noun('toplantılar', 'toplantıları')],
  // ses ve kanal
  ['voice', noun('ses')],
  ['text', noun('metin')],
  ['channels', noun('kanallar', 'kanalları')],
  ['channel', noun('kanal', 'kanalı')],
  ['rooms', noun('odalar', 'odaları')],
  ['room', noun('oda', 'odası')],
  ['stage', noun('sahne')],
  // sıfatlar ve bağlaçlar (sonraki ismi tamlama ekine sokmaz)
  ['and', adj('ve')],
  ['other', adj('diğer')],
  ['new', adj('yeni')],
  ['main', adj('ana')],
  ['important', adj('önemli')],
  ['private', adj('özel')],
  ['live', adj('canlı')],
  ['ingame', adj('oyun içi')],
  // kelime grupları (en fazla dört kelime)
  ['off topic', noun('konu dışı')],
  ['sign ups', noun('kayıtlar', 'kayıtları')],
  ['sign up', noun('kayıt', 'kaydı')],
  ['self roles', noun('rol seçimi')],
  ['role select', noun('rol seçimi')],
  ['role selection', noun('rol seçimi')],
  ['pick roles', noun('rol seçimi')],
  ['get roles', noun('rol seçimi')],
  ['reaction roles', noun('rol seçimi')],
  ['looking for group', noun('grup arama')],
  ['voice channels', noun('ses kanalları')],
  ['text channels', noun('metin kanalları')],
  ['voice chat', noun('sesli sohbet')],
  ['start here', noun('buradan başla')],
  ['read me', noun('burayı oku')],
  ['introduce yourself', noun('tanışma')],
  ['patch notes', noun('yama notları')],
  ['new members', noun('yeni üyeler')],
  ['music bot', noun('müzik botu')],
  ['in game', adj('oyun içi')],
  ['in game chat', noun('oyun içi sohbet')],
]);

/** Kelime grubu aramasında denenecek en uzun grup. */
const MAX_PHRASE_WORDS = 4;

/**
 * Türkçe oyun ve Discord topluluklarında olduğu gibi kullanılan terimler: çevrilmez.
 * Officer bilerek burada: oyun topluluklarında "officer" denir, "subay" denmez.
 */
const KEPT: ReadonlySet<string> = new Set([
  'pvp', 'pve', 'bg', 'bgs', 'raid', 'raids', 'loot', 'discord', 'bot', 'bots',
  'dungeon', 'dungeons', 'premade', 'lfg', 'lfm', 'afk', 'dkp', 'arena', 'arenas', 'guild', 'guilds',
  'officer', 'officers', 'mythic', 'heroic', 'boss', 'bosses', 'tank', 'healer', 'dps',
  'wpvp', 'battleground', 'battlegrounds', 'key', 'keys', 'gm', 'mod', 'mods', 'admin', 'ticket', 'tickets', 'nitro', 'boost',
  'twitch', 'youtube', 'spotify', 'nsfw', 'pug', 'irl', 'gear', 'gearcheck',
  'world pvp', 'world boss', 'loot council', 'auction house', 'gear check',
]);

/** Sözlük dışında, sunucu adlarında sık geçen Türkçe kelimeler (ad zaten Türkçe mi diye bakmak için). */
const TURKISH_WORDS = [
  'lonca', 'sunucu', 'oyun', 'oyunlar', 'ses', 'sesli', 'oda', 'muhabbet', 'takılma', 'bilgi', 'bilgilendirme',
  'duyuru', 'duyurular', 'kural', 'kurallar', 'rol', 'roller', 'seçimi', 'seçim', 'genel', 'sohbet', 'etkinlik',
  'etkinlikler', 'yetkili', 'yetkililer', 'yönetim', 'yönetici', 'üye', 'üyeler', 'kayıt', 'kayıtlar', 'destek',
  'yardım', 'öneri', 'öneriler', 'şikayet', 'şikayetler', 'çekiliş', 'anket', 'galeri', 'mizah', 'caps', 'film',
  'dizi', 'müzik', 'medya', 'video', 'videolar', 'tanışma', 'zindan', 'baskın', 'ganimet', 'rehber', 'rehberler',
  'taktik', 'taktikler', 'arşiv', 'log', 'konu', 'dışı', 'diğer', 'yeni', 'ana', 'özel', 'kanal', 'kanallar',
  'metin', 'sahne', 'lobi', 'grup', 'gruplar', 'parti', 'takım', 'ekip', 'misafir', 'misafirler', 'ilan', 'ilanlar',
  'haber', 'haberler', 'güncelleme', 'yayın', 'canlı', 'fotoğraf', 'görsel', 'oyuncu', 'oyuncular', 'karşılama',
  'giriş', 'çıkış', 'hoş', 'geldin', 'geldiniz', 'hoşgeldin', 'hoşgeldiniz', 'merhaba', 'selam', 'spam', 'test',
  'ekran', 'görüntüleri', 'görüntüsü', 'komut', 'komutlar', 'sss', 'savaş', 'pazar', 'takas', 'meslek', 'başvuru',
  'alım', 'sıralama', 'seviye', 'not', 'notlar', 'yama', 'takvim', 'doğrulama', 'kaynaklar', 'bağlantılar',
  'tartışma', 'soru', 'sorular', 'klip', 'klipler', 'moderasyon', 'moderatör', 'topluluk', 'üretim', 'başarım',
  'buradan', 'başla', 'arama', 'kanalı', 'kanalları', 'odası', 'sohbeti', 'geyik', 'pati', 'patiler', 'sınıf',
  'görev', 'görevler', 'atama', 'atamalar', 'toplantı', 'araç', 'araçlar',
];

const TURKISH_CHARS = /[çğıöşüÇĞİÖŞÜ]/u;
/**
 * Kelime: harf, rakam, birleşik işaret ve kesme.
 * Emoji karakterleri (harf sınıfında olan bilgi simgesi dahil) kelimeye girmez, ayraç sayılır.
 */
const WORD_RE = /(?:(?![\p{Extended_Pictographic}\p{Join_Control}\p{Variation_Selector}\p{Me}])[\p{L}\p{N}\p{M}'’])+/gu;
/** Kelime grubu (off-topic, sign ups) yalnız sade ayraçların üzerinden birleşir. */
const PLAIN_SEP = /^[\s._-]+$/u;
const EMOJI_CHARS = /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\p{Join_Control}\p{Variation_Selector}\p{Me}]/gu;
const HAS_EMOJI = /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u;
const HAS_LETTER = /\p{L}/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

const FOLD: Record<string, string> = {
  ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u',
  Ç: 'C', Ğ: 'G', İ: 'I', Ö: 'O', Ş: 'S', Ü: 'U', Â: 'A', Î: 'I', Û: 'U',
};

/** Yerel olmayan küçültmenin bıraktığı birleşik nokta (i + U+0307); kaynakta görünmez karakter tutulmaz. */
const COMBINING_DOT_ABOVE = new RegExp(String.fromCharCode(0x307), 'gu');

/** Türkçe karakterleri ASCII karşılığına çevirir: hoş-geldin -> hos-geldin */
export function asciiFold(text: string): string {
  return text.replace(/[çğıöşüâîûÇĞİÖŞÜÂÎÛ]/gu, (ch) => FOLD[ch] ?? ch).replace(COMBINING_DOT_ABOVE, '');
}

// ------------------------------------------------------------------ süslü yazı tipleri

interface Font {
  /** Raporda gösterilen Türkçe ad. */
  label: string;
  /** Düz harf ya da rakam -> bu yazı tipindeki karşılığı. Olmayan harf haritada yoktur. */
  encode: ReadonlyMap<string, string>;
}

const LATIN_UPPER = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
const LATIN_LOWER = [...'abcdefghijklmnopqrstuvwxyz'];
const DIGITS = [...'0123456789'];

/** Unicode'da harfleri ardışık duran yazı tipi (matematiksel alfanümerikler, tam genişlik). */
function offsetFont(label: string, upper: number, lower: number, digits: number | null = null, exceptions: Readonly<Record<string, number>> = {}): Font {
  const encode = new Map<string, string>();
  LATIN_UPPER.forEach((ch, i) => encode.set(ch, String.fromCodePoint(upper + i)));
  LATIN_LOWER.forEach((ch, i) => encode.set(ch, String.fromCodePoint(lower + i)));
  if (digits !== null) DIGITS.forEach((ch, i) => encode.set(ch, String.fromCodePoint(digits + i)));
  for (const [ch, cp] of Object.entries(exceptions)) encode.set(ch, String.fromCodePoint(cp));
  return { label, encode };
}

/**
 * Küçük büyük harf (small caps): görünüşte büyük harftir, bu yüzden düz karşılığı BÜYÜK harftir.
 * Q ve X'in yaygın bir karşılığı yok; bu harfleri içeren öneri bu yazı tipinde yazılamaz sayılır.
 */
const SMALL_CAPS: Readonly<Record<string, number>> = {
  A: 0x1d00, B: 0x0299, C: 0x1d04, D: 0x1d05, E: 0x1d07, F: 0xa730, G: 0x0262, H: 0x029c, I: 0x026a,
  J: 0x1d0a, K: 0x1d0b, L: 0x029f, M: 0x1d0d, N: 0x0274, O: 0x1d0f, P: 0x1d18, R: 0x0280, S: 0xa731,
  T: 0x1d1b, U: 0x1d1c, V: 0x1d20, W: 0x1d21, Y: 0x028f, Z: 0x1d22,
};

/** Harfleri eksiksiz olan yazı tipleri. Boşluklu olanlar (el yazısı, gotik, çift çizgili) NFKC ile tanınır ama yeniden yazılmaz. */
const FONTS: readonly Font[] = [
  offsetFont('matematiksel kalın', 0x1d400, 0x1d41a, 0x1d7ce),
  offsetFont('matematiksel italik', 0x1d434, 0x1d44e, null, { h: 0x210e }),
  offsetFont('matematiksel kalın italik', 0x1d468, 0x1d482),
  offsetFont('kalın el yazısı', 0x1d4d0, 0x1d4ea),
  offsetFont('kalın gotik', 0x1d56c, 0x1d586),
  offsetFont('yalın', 0x1d5a0, 0x1d5ba, 0x1d7e2),
  offsetFont('yalın kalın', 0x1d5d4, 0x1d5ee, 0x1d7ec),
  offsetFont('yalın italik', 0x1d608, 0x1d622),
  offsetFont('yalın kalın italik', 0x1d63c, 0x1d656),
  offsetFont('eş aralıklı', 0x1d670, 0x1d68a, 0x1d7f6),
  offsetFont('tam genişlik', 0xff21, 0xff41, 0xff10),
  { label: 'küçük büyük harf', encode: new Map(Object.entries(SMALL_CAPS).map(([ch, cp]) => [ch, String.fromCodePoint(cp)])) },
];

const DECODE: ReadonlyMap<string, { font: Font; plain: string }> = new Map(
  FONTS.flatMap((font) => [...font.encode].map(([plain, fancy]): [string, { font: Font; plain: string }] => [fancy, { font, plain }])),
);

/**
 * Süslü yazının düz karşılığı (yalnız tanıma ve karşılaştırma için): küçük büyük harf çözülür, sonra NFKC.
 * Sonuç ASLA ada yazılmaz: NFKC bazı süs karakterlerini birleşik işarete çevirir (halka işareti gibi).
 */
export function plainText(text: string): string {
  let out = '';
  for (const ch of text) out += DECODE.get(ch)?.plain ?? ch;
  return out.normalize('NFKC');
}

/** Raporda gösterilecek düz metin: birleşik işaretler atılır. */
function displayPlain(text: string): string {
  return plainText(text).replace(/\p{M}/gu, '');
}

type WordFont = { kind: 'plain' } | { kind: 'font'; font: Font } | { kind: 'other' };

/** Kelimenin yazı tipi: düz, desteklenen tek bir süslü yazı tipi ya da karışık/desteklenmeyen. */
function wordFont(word: string): WordFont {
  let font: Font | null = null;
  let plain = false;
  for (const ch of word) {
    if (!LETTER_OR_DIGIT.test(ch)) continue;
    const d = DECODE.get(ch);
    if (d) {
      if (font && font !== d.font) return { kind: 'other' };
      font = d.font;
    } else if (ch.normalize('NFKC') !== ch) {
      return { kind: 'other' };
    } else {
      plain = true;
    }
  }
  if (font) return plain ? { kind: 'other' } : { kind: 'font', font };
  return { kind: 'plain' };
}

/** Birimin bütün kelimeleri aynı yazı tipinde olmalı; değilse birim yeniden yazılmaz. */
function unitFont(words: readonly string[]): WordFont {
  const fonts = words.map(wordFont);
  const first = fonts[0];
  if (!first) return { kind: 'plain' };
  for (const f of fonts) {
    if (f.kind !== first.kind) return { kind: 'other' };
    if (f.kind === 'font' && first.kind === 'font' && f.font !== first.font) return { kind: 'other' };
  }
  return first;
}

/** Metni yazı tipinde yazar; boşluk, tire ve alt çizgi olduğu gibi kalır. Yazılamayan harfler döner. */
function encodeIn(font: Font, text: string): { out: string | null; missing: string[] } {
  let out = '';
  const missing = new Set<string>();
  for (const ch of text) {
    if (/[\s_-]/u.test(ch)) {
      out += ch;
      continue;
    }
    const fancy = font.encode.get(ch);
    if (fancy) out += fancy;
    else missing.add(ch);
  }
  return missing.size > 0 ? { out: null, missing: [...missing] } : { out, missing: [] };
}

/** Dil bağımsız karşılaştırma anahtarı: düz yazı + Türkçe küçük harf + ASCII. "INFO" -> "info", "İLAN" -> "ilan", "𝐀𝐃𝐌𝐈𝐍" -> "admin" */
export function foldKey(word: string): string {
  return asciiFold(plainText(word).toLocaleLowerCase('tr'));
}

const TR_LEXICON: ReadonlySet<string> = new Set(
  [...TURKISH_WORDS, ...[...DICTIONARY.values()].flatMap((e) => [e.tr, e.head ?? '', e.alt ?? '', e.fontSafe ?? ''])]
    .flatMap((phrase) => phrase.split(' '))
    .filter(Boolean)
    .map(foldKey),
);

export interface NameToken {
  text: string;
  word: boolean;
}

/** Adı kelime ve ayraç parçalarına böler; parçalar birleştirilince ad birebir geri gelir. */
export function tokenizeName(name: string): NameToken[] {
  const out: NameToken[] = [];
  let last = 0;
  for (const m of name.matchAll(WORD_RE)) {
    if (m.index > last) out.push({ text: name.slice(last, m.index), word: false });
    out.push({ text: m[0], word: true });
    last = m.index + m[0].length;
  }
  if (last < name.length) out.push({ text: name.slice(last), word: false });
  return out;
}

/** Karşılaştırma için adın kelimeleri (emoji ve ayraçsız, düz yazı, küçük harf, ASCII). */
export function nameWords(name: string): string[] {
  return tokenizeName(name)
    .filter((t) => t.word)
    .map((t) => foldKey(t.text));
}

/** Ad yalnız emoji, süs karakteri, sayı ya da işaretten mi oluşuyor (tek bir harf bile yok). */
export function isDecorativeName(name: string): boolean {
  return !tokenizeName(name).some((t) => t.word && HAS_LETTER.test(plainText(t.text)));
}

/** Kanal türü bu aracın tür tablosunda var mı. Yoksa Discord'un yeni ya da özel bir türüdür. */
export function isKnownChannelType(type: number): boolean {
  return CHANNEL_TYPE_TR[type] !== undefined;
}

type UnitKind = 'en' | 'kept' | 'tr' | 'number' | 'unknown';

interface Unit {
  /** İlk ve son token indeksi (dahil). */
  first: number;
  last: number;
  source: string;
  /** Kaynağın düz (süssüz) okunuşu: gerekçelerde gösterilir. */
  plain: string;
  /** Birimin kelimelerinin düz okunuşu (yazım tespiti için). */
  plainWords: string[];
  font: WordFont;
  kind: UnitKind;
  entry: Entry | null;
}

function classify(word: string): { kind: UnitKind; entry: Entry | null } {
  const plain = plainText(word);
  if (/^\p{N}+$/u.test(plain)) return { kind: 'number', entry: null };
  // İngilizce anahtar için yerel olmayan küçültme: Türkçe yerelde "INFO" -> "ınfo" olurdu.
  const key = plain.toLowerCase();
  if (KEPT.has(key)) return { kind: 'kept', entry: null };
  const entry = DICTIONARY.get(key);
  if (entry) return { kind: 'en', entry };
  if (TURKISH_CHARS.test(plain) || TR_LEXICON.has(foldKey(plain))) return { kind: 'tr', entry: null };
  return { kind: 'unknown', entry: null };
}

/** Kelimeleri birimlere ayırır: önce 4, 3 ve 2 kelimelik gruplar, sonra tek kelimeler. */
function buildUnits(tokens: readonly NameToken[]): Unit[] {
  const wordAt = tokens.flatMap((t, i) => (t.word ? [i] : []));
  const units: Unit[] = [];
  const unitOf = (first: number, last: number, kind: UnitKind, entry: Entry | null): Unit => {
    const slice = tokens.slice(first, last + 1);
    const words = slice.filter((t) => t.word).map((t) => t.text);
    const source = slice.map((t) => t.text).join('');
    return { first, last, source, plain: displayPlain(source), plainWords: words.map(plainText), font: unitFont(words), kind, entry };
  };
  let k = 0;
  while (k < wordAt.length) {
    let unit: Unit | null = null;
    for (let len = Math.min(MAX_PHRASE_WORDS, wordAt.length - k); len >= 2 && !unit; len--) {
      const idx = wordAt.slice(k, k + len);
      const first = idx[0];
      const last = idx[idx.length - 1];
      if (first === undefined || last === undefined) break;
      const between = tokens.slice(first + 1, last).filter((t) => !t.word);
      if (!between.every((t) => PLAIN_SEP.test(t.text))) continue;
      const key = idx.map((i) => plainText(tokens[i]?.text ?? '').toLowerCase()).join(' ');
      const entry = DICTIONARY.get(key);
      if (KEPT.has(key)) unit = unitOf(first, last, 'kept', null);
      else if (entry) unit = unitOf(first, last, 'en', entry);
      if (unit) k += len;
    }
    if (!unit) {
      const i = wordAt[k] ?? 0;
      const { kind, entry } = classify(tokens[i]?.text ?? '');
      unit = unitOf(i, i, kind, entry);
      k += 1;
    }
    units.push(unit);
  }
  return units;
}

function caseOf(words: readonly string[]): NameCase {
  const cased = words.filter((w) => w.toLocaleUpperCase('tr') !== w.toLocaleLowerCase('tr'));
  const firstWord = cased[0];
  if (firstWord === undefined) return 'mixed';
  const isUpper = (w: string): boolean => w === w.toLocaleUpperCase('tr');
  const isLower = (w: string): boolean => w === w.toLocaleLowerCase('tr');
  const initialUpper = (w: string): boolean => {
    const c = w.charAt(0);
    return c === c.toLocaleUpperCase('tr') && c !== c.toLocaleLowerCase('tr');
  };
  if (cased.every(isUpper) && cased.join('').length > 1) return 'upper';
  if (cased.every(isLower)) return 'lower';
  if (cased.every(initialUpper)) return 'title';
  if (initialUpper(firstWord) && cased.slice(1).every(isLower)) return 'sentence';
  return 'mixed';
}

const capitalize = (w: string): string => w.charAt(0).toLocaleUpperCase('tr') + w.slice(1);

/** Türkçe karşılığı (küçük harf, boşluklu) adın yazımına ve ayraç stiline göre biçimler. */
function renderPhrase(phrase: string, nameCase: NameCase, firstUnit: boolean, joiner: string): string {
  const words = phrase.split(' ');
  const cased = words.map((w, i) => {
    if (nameCase === 'upper') return w.toLocaleUpperCase('tr');
    if (nameCase === 'title') return capitalize(w);
    if (nameCase === 'sentence' && firstUnit && i === 0) return capitalize(w);
    return w;
  });
  return cased.join(joiner);
}

function joinTerms(items: readonly string[]): string {
  return [...new Set(items)].join(', ');
}

type SuggestionBase = Pick<NamingSuggestion, 'channelId' | 'type' | 'currentName' | 'parentName'>;

function noSuggestion(base: SuggestionBase, skip: NamingSkip, reason: string): NamingSuggestion {
  return { ...base, suggestedName: null, changed: false, reason, keptTerms: [], confidence: 'low', skip };
}

/**
 * Tek bir kanal ya da kategori için Türkçe ad önerisi.
 * categoryCase: adın kendi yazımı belirsizse kategorilerde kullanılacak sunucu stili.
 */
export function suggestChannelName(
  channel: Pick<ChannelInfo, 'id' | 'name' | 'type' | 'parentName'>,
  categoryCase: NamingStyle['categoryCase'] = 'mixed',
): NamingSuggestion {
  const current = channel.name;
  const base: SuggestionBase = { channelId: channel.id, type: channel.type, currentName: current, parentName: channel.parentName };

  if (!isKnownChannelType(channel.type)) {
    return noSuggestion(
      base,
      'unknown-type',
      `Kanal türü ${channel.type} bu araç tarafından tanınmıyor; Discord'un yeni ya da özel bir kanal türü olabilir. Ad önerilmez, kanala dokunmadan bırak.`,
    );
  }

  const textLike = discordNormalizesName(channel.type);
  const tokens = tokenizeName(current);
  const units = buildUnits(tokens);

  if (!units.some((u) => HAS_LETTER.test(u.plain))) {
    return noSuggestion(base, 'decorative', 'Ad yalnız emoji, süs karakteri ya da sayıdan oluşuyor; çevrilecek kelime yok, öneri yok.');
  }

  // Yazım: metin kanalları her zaman küçük harf; diğerleri adın kendi yazımını korur (süslü yazı düz okunuşuyla).
  let nameCase: NameCase = 'lower';
  if (!textLike) {
    const relevant = units.filter((u) => u.kind !== 'kept' && u.kind !== 'number');
    nameCase = caseOf((relevant.length > 0 ? relevant : units).flatMap((u) => u.plainWords));
    if (nameCase === 'mixed') nameCase = isCategory(channel.type) && categoryCase !== 'mixed' ? categoryCase : 'title';
  }

  // Çok kelimeli Türkçe karşılığın kelimeleri: metin kanalında tire (ya da adın kullandığı alt çizgi), diğerlerinde boşluk.
  const innerSeps = tokens.filter((t, i) => !t.word && i > 0 && i < tokens.length - 1).map((t) => t.text);
  const joiner = textLike ? (innerSeps.includes('_') && !innerSeps.includes('-') ? '_' : '-') : ' ';

  // İsim tamlaması: son kelime, önündeki isimle tamlama eki alır (raid-signups -> raid-kayıtları).
  const content = units.filter((u) => u.kind !== 'number');
  const lastContent = content[content.length - 1];
  const prevContent = content[content.length - 2];
  const headUnit = lastContent && prevContent && !prevContent.entry?.adj ? lastContent : null;

  const translations: string[] = [];
  const kept: string[] = [];
  const unknown: string[] = [];
  const alternatives: string[] = [];
  const fontNotes: string[] = [];
  const fontsUsed = new Set<string>();
  let medium = false;
  let out = '';
  let cursor = 0;
  units.forEach((u, index) => {
    out += tokens
      .slice(cursor, u.first)
      .map((t) => t.text)
      .join('');
    cursor = u.last + 1;
    if (u.kind === 'en' && u.entry) {
      const entry = u.entry;
      const phrase = u === headUnit && entry.head ? entry.head : entry.tr;
      if (u.font.kind === 'other') {
        out += u.source;
        fontNotes.push(`Bu süslü yazı tipi desteklenmediği için kelime olduğu gibi bırakıldı: ${u.plain}`);
        medium = true;
        return;
      }
      if (u.font.kind === 'plain') {
        const rendered = renderPhrase(phrase, nameCase, index === 0, joiner);
        out += rendered;
        translations.push(`${u.source} = ${rendered}`);
        if (entry.medium) medium = true;
        if (entry.alt) alternatives.push(renderPhrase(entry.alt, nameCase, index === 0, joiner));
        return;
      }
      // Süslü yazı: Discord bu harfleri küçültmez, bu yüzden kelimenin kendi yazımı kullanılır.
      const font = u.font.font;
      const own = caseOf(u.plainWords);
      const unitCase: NameCase = own === 'mixed' ? nameCase : own;
      const rendered = renderPhrase(phrase, unitCase, index === 0, joiner);
      let encoded = encodeIn(font, rendered);
      let used = rendered;
      if (encoded.out === null && entry.fontSafe) {
        const safe = renderPhrase(entry.fontSafe, unitCase, index === 0, joiner);
        const safeEncoded = encodeIn(font, safe);
        if (safeEncoded.out !== null) {
          fontNotes.push(`${rendered} bu yazı tipiyle yazılamıyor (${encoded.missing.join(', ')} yok), bu yüzden ${safe} seçildi; istersen ad olduğu gibi kalabilir`);
          encoded = safeEncoded;
          used = safe;
          medium = true;
        }
      }
      if (encoded.out === null) {
        out += u.source;
        fontNotes.push(`Türkçe karşılığı (${rendered}) bu yazı tipiyle yazılamıyor (${encoded.missing.join(', ')} yok); kelime olduğu gibi bırakıldı: ${u.plain}`);
        medium = true;
        return;
      }
      out += encoded.out;
      fontsUsed.add(font.label);
      translations.push(`${u.plain} = ${used}`);
      if (entry.medium) medium = true;
      if (entry.alt) {
        const alt = encodeIn(font, renderPhrase(entry.alt, unitCase, index === 0, joiner)).out;
        if (alt !== null && alt !== encoded.out) alternatives.push(alt);
      }
      return;
    }
    out += u.source;
    if (u.kind === 'kept') kept.push(u.font.kind === 'plain' ? u.source : u.plain);
    else if (u.kind === 'unknown' && HAS_LETTER.test(u.plain)) unknown.push(u.font.kind === 'plain' ? u.source : u.plain);
  });
  out += tokens
    .slice(cursor)
    .map((t) => t.text)
    .join('');

  const suggestedName = textLike ? normalizeChannelName(out, channel.type) : out;
  const changed = suggestedName !== current;
  const known = units.some((u) => u.kind === 'en' || u.kind === 'kept' || u.kind === 'tr');
  const confidence: Confidence = unknown.length > 0 ? 'low' : medium ? 'medium' : 'high';

  if (!changed && !known) {
    return noSuggestion(base, 'unknown-words', `Sözlükte karşılığı bulunamadı; bu ad için öneri yok: ${joinTerms(unknown)}.`);
  }

  const reason: string[] = [];
  if (changed) {
    reason.push(`Türkçe karşılık: ${translations.join(', ')}`);
    if (fontsUsed.size > 0) reason.push(`Süslü yazı tipi korundu (${[...fontsUsed].join(', ')})`);
    reason.push(...fontNotes);
    if (kept.length > 0) reason.push(`Korunan terim: ${joinTerms(kept)}`);
    if (unknown.length > 0) reason.push(`Sözlükte olmayan kelime olduğu gibi bırakıldı: ${joinTerms(unknown)}`);
    if (alternatives.length > 0) reason.push(`Alternatif: ${joinTerms(alternatives)}`);
    if (TURKISH_CHARS.test(suggestedName)) reason.push(`ASCII: ${asciiFold(suggestedName)}`);
    // Ad zaten uzunsa structure.long-names söyler; burada yalnız önerinin uzattığı ad uyarılır.
    if ([...suggestedName].length > 25 && [...suggestedName].length > [...current].length) reason.push('25 karakteri aşıyor, mobilde kısaltılabilir');
  } else if (unknown.length > 0) {
    reason.push(`Sözlükte karşılığı bulunamadı, ad olduğu gibi bırakıldı: ${joinTerms(unknown)}`);
    if (kept.length > 0) reason.push(`Korunan terim: ${joinTerms(kept)}`);
  } else if (fontNotes.length > 0) {
    reason.push(...fontNotes);
    if (kept.length > 0) reason.push(`Korunan terim: ${joinTerms(kept)}`);
  } else if (translations.length > 0) {
    reason.push('Ad zaten uygun');
  } else if (kept.length > 0 && units.every((u) => u.kind === 'kept' || u.kind === 'number' || !HAS_LETTER.test(u.plain))) {
    reason.push(`Oyun ve Discord terimi olduğu gibi kalır: ${joinTerms(kept)}`);
  } else {
    reason.push(kept.length > 0 ? `Ad zaten Türkçe; korunan terim: ${joinTerms(kept)}` : 'Ad zaten Türkçe');
  }

  return { ...base, suggestedName, changed, reason: `${reason.join('. ')}.`, keptTerms: [...new Set(kept)], confidence, skip: null };
}

// ------------------------------------------------------------------ şablon kalıntıları

/**
 * Hazır sunucu şablonlarının bıraktığı tanıtım (credit) adları: "made by ...", davet bağlantısı,
 * "credits appreciated", "not required". Ad süslü yazıyla yazılmış olabilir; düz okunuşuyla bakılır.
 */
const MADE_BY = /\b(?:made|template|designed|created|built)\s+by\b/u;
const CREDITS = /\bcredits?\s+(?:appreciated|required|welcome|to)\b/u;
const CREDIT_PATTERNS: readonly RegExp[] = [
  MADE_BY,
  CREDITS,
  /\bnot\s+required\b/u,
  /(?:discord(?:app)?\.(?:gg|com\/invite)|\.gg)\/[a-z0-9-]+/u,
];

/**
 * Kanal konusunda şablon tanıtım metni. Davet bağlantısı tek başına yetmez (sunucunun kendi daveti
 * olabilir), "not required" da konu metninde sıradan bir ifade olabilir.
 */
const CREDIT_TEXT_PATTERNS: readonly RegExp[] = [MADE_BY, CREDITS, /\bmore\s+templates?\b|\btemplates?\s+by\b/u];

export function isTemplateCreditName(name: string): boolean {
  const plain = plainText(name).toLowerCase();
  return CREDIT_PATTERNS.some((re) => re.test(plain));
}

function isTemplateCreditText(text: string): boolean {
  const plain = plainText(text).toLowerCase();
  return CREDIT_TEXT_PATTERNS.some((re) => re.test(plain));
}

export interface TemplateLeftovers {
  /** Şablonun tanıtım rolleri (managed roller hariç). */
  roles: RoleInfo[];
  /** Tanıtım kanalları ve yalnız onları içeren kategoriler (kenar çubuğu sırasıyla). */
  channels: ChannelInfo[];
  /** Kendisi kalıntı olmayan ama konusu şablonun tanıtım metnini taşıyan kanallar. */
  topicChannels: ChannelInfo[];
}

/** Şablondan kalan tanıtım öğeleri. Yalnız adlara ve konulara bakar; hiçbir şeyi silmez. */
export function templateLeftovers(snapshot: Snapshot): TemplateLeftovers {
  const credit = new Set(snapshot.channels.filter((c) => !isCategory(c.type) && isTemplateCreditName(c.name)).map((c) => c.id));
  const categories = snapshot.channels.filter((cat) => {
    if (!isCategory(cat.type)) return false;
    const kids = snapshot.channels.filter((c) => c.parentId === cat.id);
    return kids.every((c) => credit.has(c.id)) && (kids.length > 0 || isTemplateCreditName(cat.name));
  });
  const leftover = new Set([...credit, ...categories.map((c) => c.id)]);
  const categoryNames = new Set(categories.map((c) => c.name.trim()));
  const roles = snapshot.roles.filter(
    (r) => !r.isEveryone && !r.managed && (isTemplateCreditName(r.name) || (isDecorativeName(r.name) && categoryNames.has(r.name.trim()))),
  );
  return {
    roles,
    channels: snapshot.channels.filter((c) => leftover.has(c.id)),
    topicChannels: snapshot.channels.filter((c) => !leftover.has(c.id) && c.topic !== null && isTemplateCreditText(c.topic)),
  };
}

// ------------------------------------------------------------------ stil ve sunucu geneli

/** Uzun süs dizilerini kısaltır: "════════" -> "═══" (farklı uzunluktaki aynı ayraç tek ayraç sayılır). */
function collapseRuns(piece: string): string {
  return piece.replace(/(.)\1{3,}/gu, '$1$1$1');
}

const MAX_SEPARATORS = 8;

/**
 * Sunucunun mevcut adlandırma stili: emoji önekleri, ayraçlar, Türkçe karakter, kategori yazımı, süslü yazı tipleri.
 * ignore: stile katılmayacak kanallar (şablon kalıntıları).
 */
export function detectNamingStyle(channels: readonly ChannelInfo[], ignore: ReadonlySet<string> = new Set()): NamingStyle {
  const separators = new Map<string, number>();
  const fonts = new Map<string, number>();
  let emojiPrefixed = 0;
  let usesTurkishChars = false;
  for (const c of channels) {
    const tokens = tokenizeName(c.name);
    const first = tokens[0];
    if (first && !first.word && HAS_EMOJI.test(first.text)) emojiPrefixed++;
    if (TURKISH_CHARS.test(c.name)) usesTurkishChars = true;
    if (ignore.has(c.id)) continue;
    const used = new Set<string>();
    for (const t of tokens) {
      if (t.word) {
        const f = wordFont(t.text);
        if (f.kind === 'font') used.add(f.font.label);
        continue;
      }
      const bare = t.text.replace(EMOJI_CHARS, '');
      if (bare.length === 0) continue;
      const pieces = bare.split(/\s+/u).filter(Boolean).map(collapseRuns);
      for (const sep of pieces.length > 0 ? pieces : [' ']) separators.set(sep, (separators.get(sep) ?? 0) + 1);
    }
    for (const label of used) fonts.set(label, (fonts.get(label) ?? 0) + 1);
  }

  const categories = channels.filter((c) => isCategory(c.type) && !ignore.has(c.id));
  const caseCounts = new Map<NamingStyle['categoryCase'], number>();
  for (const cat of categories) {
    const raw = caseOf(nameWordsRaw(cat.name).map(plainText));
    const c: NamingStyle['categoryCase'] = raw === 'sentence' ? 'title' : raw;
    caseCounts.set(c, (caseCounts.get(c) ?? 0) + 1);
  }
  let categoryCase: NamingStyle['categoryCase'] = 'mixed';
  for (const [c, n] of caseCounts) {
    if (c !== 'mixed' && n * 3 >= categories.length * 2) categoryCase = c;
  }

  const firstOf = (pred: (c: ChannelInfo) => boolean): string | undefined => channels.find((c) => !ignore.has(c.id) && pred(c))?.name;
  const examples = [
    firstOf((c) => HAS_EMOJI.test(c.name)),
    firstOf((c) => isCategory(c.type)),
    firstOf((c) => discordNormalizesName(c.type)),
    firstOf((c) => discordNormalizesName(c.type) && /[^\p{L}\p{N}]/u.test(c.name)),
    firstOf((c) => isVoiceLike(c.type)),
  ].filter((n): n is string => n !== undefined);

  return {
    emojiPrefixed,
    total: channels.length,
    separators: [...separators.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_SEPARATORS)
      .map(([s]) => s),
    usesTurkishChars,
    categoryCase,
    fonts: [...fonts.entries()].sort((a, b) => b[1] - a[1]).map(([label, names]) => ({ label, names })),
    examples: [...new Set(examples)].slice(0, 5),
  };
}

function nameWordsRaw(name: string): string[] {
  return tokenizeName(name)
    .filter((t) => t.word)
    .map((t) => t.text);
}

/** Her kanal ve kategori için öneri (sunucu stiliyle). Şablon kalıntıları ad önerisi almaz. */
export function analyzeNaming(snapshot: Snapshot): { style: NamingStyle; naming: NamingSuggestion[] } {
  const leftovers = new Set(templateLeftovers(snapshot).channels.map((c) => c.id));
  const style = detectNamingStyle(snapshot.channels, leftovers);
  const naming = snapshot.channels.map((c) =>
    leftovers.has(c.id)
      ? noSuggestion(
          { channelId: c.id, type: c.type, currentName: c.name, parentName: c.parentName },
          'template',
          'Şablondan kalan tanıtım (credit) öğesi; yeniden adlandırma önerilmez, ayrı bir planla silinmesi önerilir (structure.template-leftovers).',
        )
      : suggestChannelName(c, style.categoryCase),
  );
  return { style, naming };
}

export function namingFindings(snapshot: Snapshot, naming: readonly NamingSuggestion[]): Finding[] {
  const changed = naming.filter((n) => n.changed);
  if (changed.length === 0) return [];
  const sample = changed
    .slice(0, 4)
    .map((n) => `${n.currentName} -> ${n.suggestedName ?? ''}`)
    .join(', ');
  const byId = new Map(snapshot.channels.map((c) => [c.id, c]));
  const styledNote = changed.some((n) => n.reason.includes('Süslü yazı tipi korundu'))
    ? ' Süslü yazıyla (𝐀𝐁𝐂 gibi) yazılmış adların önerisi aynı yazı tipiyle yazıldı; bu yazı tiplerinde Türkçe harf olmadığı için gerekirse A-Z ile yazılabilen bir karşılık seçildi.'
    : '';
  return [
    {
      id: 'naming.english-names',
      severity: 'low',
      area: 'naming',
      title: `${changed.length} kanal ve kategori adı için Türkçe öneri var`,
      detail:
        `${naming.length} addan ${changed.length} tanesi İngilizce ya da İngilizce kelime içeriyor. Örnek: ${sample}. ` +
        `Emoji önekleri, ayraçlar ve oyun terimleri (PvP, BG, Raid, LFG, AFK, Officer gibi) korunarak öneri üretildi.${styledNote}`,
      targets: changed.map((n) => {
        const ch = byId.get(n.channelId);
        return { type: ch && isCategory(ch.type) ? 'category' : 'channel', id: n.channelId, name: n.currentName };
      }),
      recommendation:
        'Ad önerileri tablosunu gözden geçir; beğendiklerini bir plana channel.update işlemi olarak ekle ve önce kuru çalıştır. ' +
        'Yeniden adlandırma geri alınabilir. Türkçe karakter istemezsen her önerinin ASCII biçimi notta yazıyor.',
      needsOwner: false,
    },
  ];
}
