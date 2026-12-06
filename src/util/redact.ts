/**
 * Gizli bilgi maskeleme. Token config yüklenirken kaydedilir; her log, rapor ve
 * hata mesajı yazılmadan önce buradan geçer. Ek olarak token biçimindeki her dizi
 * ve webhook URL'leri de maskelenir (savunma katmanı).
 */
const secrets = new Set<string>();

export const REDACTED = '[GIZLI]';

/**
 * Bot tokenı biçimi: base64url(bot id) . zaman . imza. Geriye bakış, eşleşmeyi bir dizinin başından
 * başlatır; onsuz uzun bir base64url dizisinde (ör. 200 bin karakter) arama karesel büyür ve dakikalarca
 * sürer. Eşleşen metin aynıdır: dizinin ortasından başlayan her eşleşme dizinin başından da başlar.
 */
const TOKEN_LIKE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{18,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}/g;
/**
 * Webhook adresi: http/https ya da şemasız, discord.com / discordapp.com (ptb, canary, www), isteğe bağlı
 * port ve API sürümü, büyük/küçük harf duyarsız. Alt alan adları açıkça sayılır (doğrusal arama için).
 */
const WEBHOOK_URL =
  /(?:https?:\/\/)?(?:(?:ptb|canary|www)\.)?discord(?:app)?\.com(?::\d{1,5})?\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]+/gi;
/** Alan adı olmadan yalnız yol (ör. hata mesajındaki /api/v10/webhooks/<id>/<token>). */
const WEBHOOK_PATH = /\/webhooks\/\d{17,20}\/[A-Za-z0-9_-]{30,}/g;

/** Nesne içinde bu adlı alanlar tamamen düşürülür. */
const SECRET_KEYS = new Set(['token', 'authorization', 'access_token', 'refresh_token', 'client_secret', 'secret']);

export function registerSecret(value: string): void {
  if (value && value.length >= 8) secrets.add(value);
}

/** Yalnız testler için. */
export function clearSecretsForTests(): void {
  secrets.clear();
}

export function redact(input: string): string {
  let out = input;
  for (const s of secrets) {
    if (out.includes(s)) out = out.split(s).join(REDACTED);
  }
  return out
    .replace(WEBHOOK_URL, `https://discord.com/api/webhooks/${REDACTED}`)
    .replace(WEBHOOK_PATH, `/webhooks/${REDACTED}`)
    .replace(TOKEN_LIKE, REDACTED);
}

/** Derin kopya alır; gizli alanları düşürür, string değerleri maskeler. */
export function redactDeep<T>(value: T): T {
  return walk(value) as T;
}

function walk(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(walk);
  if (value && typeof value === 'object') {
    if (value instanceof Error) {
      return { name: value.name, message: redact(value.message) };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEYS.has(k.toLowerCase())) continue;
      out[k] = walk(v);
    }
    return out;
  }
  return value;
}

/** Bir metinde gizli bilgi kalıp kalmadığını söyler (yazmadan önce son kontrol). */
export function containsSecret(text: string): boolean {
  for (const s of secrets) if (text.includes(s)) return true;
  return [TOKEN_LIKE, WEBHOOK_URL, WEBHOOK_PATH].some((re) => {
    re.lastIndex = 0;
    const hit = re.test(text);
    re.lastIndex = 0;
    return hit;
  });
}
