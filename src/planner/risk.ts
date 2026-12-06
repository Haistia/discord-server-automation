import { bitsToNames, labelOf } from '../discord/permissions.ts';
import type { Risk } from './types.ts';

/**
 * Risk kuralları. Analiz her işlem için "olgular" üretir (ne değişiyor), bu dosya
 * olguları risk seviyesine ve Türkçe gerekçeye çevirir. Kurallar yalnız burada durur:
 *
 * DÜŞÜK : ad, konu, yavaş mod, bit hızı, kullanıcı sınırı; tehlikeli izin içermeyen kanal,
 *         kategori ve rol oluşturma; rol görünümü; bildirimsiz mesaj; sabitleme; karşılama ekranı.
 * ORTA  : kanal taşıma ve sıralama; rol sıralama; yalnız kısıtlayan yetki değişikliği;
 *         rolü etiketlenebilir yapma; botun kendi mesajını düzenleme ya da silme; sabitten
 *         kaldırma; webhook oluşturma/değiştirme; sunucu adı, kanal, bildirim ve dil ayarları;
 *         onboarding; NSFW açma.
 * YÜKSEK: her silme (botun kendi mesajı hariç); her yetki genişlemesi; yönetim ya da kritik
 *         yetki veren oluşturma; doğrulama seviyesi ya da içerik filtresi düşürme; sunucu
 *         özelliklerini değiştirme; @everyone bildirimi; acknowledge ile açılan her işlem.
 */

export const RISK_RANK: Readonly<Record<Risk, number>> = { low: 0, medium: 1, high: 2 };

/** Terminal ve rapor etiketleri. */
export const RISK_LABEL: Readonly<Record<Risk, string>> = { low: 'DÜŞÜK', medium: 'ORTA', high: 'YÜKSEK' };
export const NOOP_LABEL = 'ZATEN UYGUN';
export const NOOP_REASON = 'Canlı durum zaten hedefle aynı; istek gönderilmez.';

export function maxRisk(a: Risk, b: Risk): Risk {
  return RISK_RANK[b] > RISK_RANK[a] ? b : a;
}

/** İlk harfi Türkçe kurala göre büyütür ("içerik" -> "İçerik"). */
function capitalize(text: string): string {
  return text.charAt(0).toLocaleUpperCase('tr') + text.slice(1);
}

/** Yetki bitlerini "Kanalı Görüntüle (ViewChannel), ..." biçiminde yazar. */
export function permissionText(bits: bigint): string {
  const names = bitsToNames(bits);
  return names.length > 0 ? names.map(labelOf).join(', ') : '(yok)';
}

export type ChannelField = 'name' | 'topic' | 'rateLimitPerUser' | 'bitrate' | 'userLimit';

export type RiskFact =
  | { kind: 'channel-field'; field: ChannelField }
  | { kind: 'nsfw'; on: boolean }
  | { kind: 'channel-move' }
  | { kind: 'positions'; what: 'channel' | 'role' }
  | { kind: 'create'; what: 'channel' | 'category' | 'role' }
  | { kind: 'webhook'; action: 'create' | 'update' }
  /** Oluşturulan kanal ya da rolde yönetim/kritik yetki veriliyor. */
  | { kind: 'dangerous-grant'; subject: string; bits: bigint }
  /** Mevcut yetkiye göre genişleme (allow eklenmesi, deny kaldırılması, rol yetkisi eklenmesi). */
  | { kind: 'permission-expansion'; subject: string; bits: bigint }
  | { kind: 'permission-restriction'; subject: string; bits: bigint }
  | { kind: 'role-look' }
  | { kind: 'mentionable'; on: boolean }
  | { kind: 'delete'; what: 'channel' | 'category' | 'role' | 'webhook' | 'own-message' | 'foreign-message' }
  | { kind: 'message-send'; everyone: boolean; roles: number }
  | { kind: 'message-edit' }
  | { kind: 'pin'; on: boolean }
  | { kind: 'guild-field'; label: string }
  | { kind: 'guild-safety'; label: string; from: number; to: number }
  | { kind: 'guild-features'; added: string[]; removed: string[] }
  | { kind: 'onboarding' }
  | { kind: 'welcome-screen' }
  | { kind: 'acknowledged'; ack: string; detail: string };

export interface RatedFact {
  level: Risk;
  reason: string;
}

const FIELD_TR: Record<ChannelField, string> = {
  name: 'Ad değişikliği',
  topic: 'Konu değişikliği',
  rateLimitPerUser: 'Yavaş mod değişikliği',
  bitrate: 'Ses kalitesi (bit hızı) değişikliği',
  userLimit: 'Kullanıcı sınırı değişikliği',
};

const DELETE_TR: Record<Extract<RiskFact, { kind: 'delete' }>['what'], RatedFact> = {
  channel: { level: 'high', reason: 'Kanal silme geri alınamaz (mesaj geçmişi kaybolur)' },
  category: { level: 'high', reason: 'Kategori silme geri alınamaz' },
  role: { level: 'high', reason: 'Rol silme geri alınamaz (üyelerden rol düşer)' },
  webhook: { level: 'high', reason: "Webhook silme geri alınamaz (URL'yi kullanan servisler durur)" },
  'own-message': { level: 'medium', reason: 'Botun kendi mesajı siliniyor' },
  'foreign-message': { level: 'high', reason: 'Başka bir kullanıcının mesajı siliniyor' },
};

export function rateFact(f: RiskFact): RatedFact {
  switch (f.kind) {
    case 'channel-field':
      return { level: 'low', reason: FIELD_TR[f.field] };
    case 'nsfw':
      return f.on
        ? { level: 'medium', reason: 'Kanal yaş sınırlı (NSFW) olarak işaretleniyor' }
        : { level: 'low', reason: 'Yaş sınırı (NSFW) kaldırılıyor' };
    case 'channel-move':
      return { level: 'medium', reason: 'Kanal başka bir kategoriye taşınıyor' };
    case 'positions':
      return f.what === 'channel'
        ? { level: 'medium', reason: 'Kanal sırası değişiyor' }
        : { level: 'medium', reason: 'Rol sırası değişiyor (rol hiyerarşisi etkilenir)' };
    case 'create':
      return {
        level: 'low',
        reason: f.what === 'category' ? 'Yeni kategori oluşturuluyor' : f.what === 'role' ? 'Yeni rol oluşturuluyor' : 'Yeni kanal oluşturuluyor',
      };
    case 'webhook':
      return f.action === 'create'
        ? { level: 'medium', reason: "Webhook oluşturuluyor: URL'yi bilen herkes kanala mesaj gönderebilir" }
        : { level: 'medium', reason: 'Webhook ayarı değişiyor' };
    case 'dangerous-grant':
      return { level: 'high', reason: `${f.subject} için yönetim ya da kritik yetki veriliyor: ${permissionText(f.bits)}` };
    case 'permission-expansion':
      return { level: 'high', reason: `Yetki genişliyor (${f.subject}): ${permissionText(f.bits)}` };
    case 'permission-restriction':
      return { level: 'medium', reason: `Yetki yalnız kısıtlanıyor (${f.subject}): ${permissionText(f.bits)}` };
    case 'role-look':
      return { level: 'low', reason: 'Rol görünümü (ad, renk, ayrı gösterim, emoji) değişiyor' };
    case 'mentionable':
      return f.on
        ? { level: 'medium', reason: 'Rol herkes tarafından etiketlenebilir olacak (toplu bildirim riski)' }
        : { level: 'low', reason: 'Rolün herkes tarafından etiketlenmesi kapatılıyor' };
    case 'delete':
      return DELETE_TR[f.what];
    case 'message-send':
      if (f.everyone) return { level: 'high', reason: 'Mesaj @everyone/@here bildirimi gönderecek' };
      if (f.roles > 0) return { level: 'medium', reason: `Mesaj ${f.roles} role bildirim gönderecek` };
      return { level: 'low', reason: 'Mesaj gönderimi (bildirimler kapalı)' };
    case 'message-edit':
      return { level: 'medium', reason: 'Botun kendi mesajı düzenleniyor' };
    case 'pin':
      return f.on ? { level: 'low', reason: 'Mesaj sabitleniyor' } : { level: 'medium', reason: 'Mesaj sabitten kaldırılıyor' };
    case 'guild-field':
      return { level: 'medium', reason: `Sunucu ayarı değişiyor: ${f.label}` };
    case 'guild-safety':
      return f.to < f.from
        ? { level: 'high', reason: `${capitalize(f.label)} düşürülüyor (${f.from} -> ${f.to})` }
        : { level: 'medium', reason: `${capitalize(f.label)} yükseltiliyor (${f.from} -> ${f.to})` };
    case 'guild-features': {
      const parts = [f.added.length ? `eklenen: ${f.added.join(', ')}` : '', f.removed.length ? `kaldırılan: ${f.removed.join(', ')}` : ''];
      return { level: 'high', reason: `Sunucu özellikleri değişiyor (${parts.filter(Boolean).join('; ')})` };
    }
    case 'onboarding':
      return { level: 'medium', reason: 'Onboarding (katılım soruları ve otomatik roller) değişiyor' };
    case 'welcome-screen':
      return { level: 'low', reason: 'Karşılama ekranı değişiyor' };
    case 'acknowledged':
      return { level: 'high', reason: `Normalde engellenen işlem "${f.ack}" onayıyla açıldı: ${f.detail}` };
  }
}

/** Olgulardan işlemin risk seviyesi ve gerekçeleri (en yüksek seviye önce). */
export function assessRisk(facts: readonly RiskFact[]): { risk: Risk; reasons: string[] } {
  if (facts.length === 0) return { risk: 'low', reasons: ['Belirgin bir risk yok'] };
  const rated = facts.map(rateFact);
  const risk = rated.reduce<Risk>((acc, r) => maxRisk(acc, r.level), 'low');
  const ordered = rated.slice().sort((a, b) => RISK_RANK[b.level] - RISK_RANK[a.level]);
  return { risk, reasons: [...new Set(ordered.map((r) => r.reason))] };
}
