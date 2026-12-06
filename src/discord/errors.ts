import { DiscordAPIError, HTTPError, RateLimitError } from 'discord.js';
import { errorMessage } from '../util/fs.ts';
import { redact } from '../util/redact.ts';

/** Yapılandırılan sunucu dışındaki bir nesneye dokunma girişimi. */
export class GuildGuardError extends Error {
  override name = 'GuildGuardError';
}

/** Salt okunur oturumda yazma girişimi (health/audit/backup/plan asla yazamaz). */
export class ReadOnlyError extends Error {
  override name = 'ReadOnlyError';
}

/** Çok sayıda 401/403 sonrası istekleri durduran devre kesici. */
export class CircuitOpenError extends Error {
  override name = 'CircuitOpenError';
}

/**
 * Yazma isteği gönderildi ama yanıt alınamadı (zaman aşımı, bağlantı kopması ya da 5xx): Discord
 * isteği işlemiş olabilir. Çift kanal, rol ya da mesaj oluşmaması için böyle bir istek kendiliğinden
 * tekrarlanmaz; asıl hata `cause` içinde durur.
 */
export class UncertainWriteError extends Error {
  override name = 'UncertainWriteError';
  readonly action: string;
  /** HTTP yöntemi (küçük harf): post ve delete hiç tekrarlanmaz, patch ve put birkaç kez denenmiştir. */
  readonly method: string;

  constructor(action: string, method: string, cause: unknown) {
    super(`"${action}" isteğinin sonucu bilinmiyor`, { cause });
    this.action = action;
    this.method = method;
  }
}

/**
 * Discord JSON hata kodları (yalnız resmi belgede yer alan ve burada sık görülenler).
 * Bilinmeyen kodlarda Discord'un kendi mesajı gösterilir.
 */
const CODE_TR: Record<number, string> = {
  10003: 'Kanal bulunamadı (Unknown Channel)',
  10004: 'Sunucu bulunamadı ya da bot bu sunucuda değil (Unknown Guild)',
  10007: 'Üye bulunamadı (Unknown Member)',
  10008: 'Mesaj bulunamadı (Unknown Message)',
  10011: 'Rol bulunamadı (Unknown Role)',
  10013: 'Kullanıcı bulunamadı (Unknown User)',
  10015: 'Webhook bulunamadı (Unknown Webhook)',
  20028: 'Bu kanal yazma hız sınırına takıldı',
  20029: 'Sunucu genelinde yazma hız sınırına takıldı',
  30003: 'Bu kanalda sabitleme sınırına ulaşıldı',
  30005: 'Sunucu rol sayısı sınırına ulaşıldı',
  30013: 'Sunucu kanal sayısı sınırına ulaşıldı',
  40001: 'Yetkisiz: token geçersiz olabilir',
  50001: 'Erişim yok (Missing Access): bot bu kanalı ya da kaynağı göremiyor',
  50005: 'Başka bir kullanıcının mesajı düzenlenemez',
  50013: 'Yetki eksik (Missing Permissions): bot rolü yetersiz ya da hedef rol hiyerarşide yukarıda',
  50021: 'Sistem mesajında bu işlem yapılamaz',
  50024: 'Bu kanal türünde bu işlem yapılamaz',
  50028: 'Geçersiz rol',
  50035: 'Geçersiz istek gövdesi (Invalid Form Body)',
  50074: 'Topluluk sunucusu için zorunlu bir kanal silinemez',
};

interface FieldError {
  code?: string;
  message?: string;
}

/** 50035 hatalarındaki alan hatalarını "name: ..." biçiminde düzleştirir. */
function flattenFormErrors(errors: unknown, prefix = ''): string[] {
  if (!errors || typeof errors !== 'object') return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(errors as Record<string, unknown>)) {
    if (key === '_errors' && Array.isArray(value)) {
      for (const e of value as FieldError[]) out.push(`${prefix || '(gövde)'}: ${e.message ?? e.code ?? '?'}`);
    } else {
      out.push(...flattenFormErrors(value, prefix ? `${prefix}.${key}` : key));
    }
  }
  return out;
}

const NETWORK_CODES: Record<string, string> = {
  ENOTFOUND: 'DNS çözümlenemedi',
  EAI_AGAIN: 'DNS geçici olarak yanıt vermiyor',
  ECONNRESET: 'Bağlantı karşı taraftan ya da yoldaki bir filtreden kesildi (DPI engeli olabilir)',
  ECONNREFUSED: 'Bağlantı reddedildi',
  ETIMEDOUT: 'Bağlantı zaman aşımına uğradı',
  UND_ERR_CONNECT_TIMEOUT: 'Bağlantı kurulamadı (zaman aşımı)',
  UND_ERR_SOCKET: 'Soket hatası',
  CERT_HAS_EXPIRED: 'TLS sertifikası geçersiz',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS sertifikası doğrulanamadı (araya giren bir proxy olabilir)',
};

function networkCode(err: unknown): string | null {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && code in NETWORK_CODES) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

export function isDiscordError(err: unknown, code?: number): err is DiscordAPIError {
  return err instanceof DiscordAPIError && (code === undefined || err.code === code);
}

/** Her hata türü için kısa, maskeli, Türkçe açıklama. */
export function describeError(err: unknown): string {
  if (err instanceof UncertainWriteError) {
    const note =
      err.method === 'post'
        ? 'çift kayıt oluşmasın diye kendiliğinden tekrarlanmadı'
        : err.method === 'delete'
          ? 'kendiliğinden tekrarlanmadı'
          : 'yeniden denemeler de yanıt almadı';
    return (
      `${describeError(err.cause)}. "${err.action}" isteği Discord'a ulaşmış olabilir; ${note}. ` +
      'Tekrar denemeden önce sunucudaki sonucu kontrol et (npm run plan ile yeniden kuru çalıştır).'
    );
  }
  if (err instanceof DiscordAPIError) {
    const code = typeof err.code === 'number' ? err.code : Number(err.code);
    const base = CODE_TR[code] ?? redact(err.message);
    const fields = code === 50035 ? flattenFormErrors((err.rawError as { errors?: unknown }).errors) : [];
    const where = `${err.method.toUpperCase()} ${redact(new URL(err.url).pathname)}`;
    return `HTTP ${err.status} / kod ${err.code}: ${base}${fields.length ? ` [${fields.join('; ')}]` : ''} (${where})`;
  }
  if (err instanceof RateLimitError) {
    const sec = Math.ceil(err.timeToReset / 1000);
    return `Rate limit: ${err.method.toUpperCase()} ${err.route} için ${sec} sn beklemek gerekiyor; bekleme sınırı aşıldığı için durduruldu. ${sec} sn sonra tekrar dene.`;
  }
  if (err instanceof HTTPError) {
    return `HTTP ${err.status} hatası (${err.method.toUpperCase()} ${redact(new URL(err.url).pathname)})`;
  }
  const net = networkCode(err);
  if (net) return `Ağ hatası (${net}): ${NETWORK_CODES[net]}`;
  if (err instanceof Error && err.name === 'AbortError') return 'İstek zaman aşımına uğradı (15 sn)';
  return errorMessage(err);
}
