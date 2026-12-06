import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { registerSecret } from '../util/redact.ts';

/** Proje kökü: src/config/ klasörünün iki üstü. */
export const PROJECT_ROOT = path.resolve(import.meta.dirname, '..', '..');

export interface AppPaths {
  root: string;
  data: string;
  backups: string;
  plans: string;
  reports: string;
  runs: string;
  audit: string;
  content: string;
  state: string;
}

export interface AppConfig {
  /** Bot tokenı. Hiçbir zaman loglanmaz, yazdırılmaz. */
  token: string;
  /** Yönetilen tek sunucu. null ise yalnız health komutu çalışır (keşif modu). */
  guildId: string | null;
  /** İkinci kilit: yazma işlemlerinden önce sunucu adı bununla karşılaştırılır. */
  expectedGuildName: string | null;
  maxRateLimitWaitMs: number;
  paths: AppPaths;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const SNOWFLAKE = /^\d{17,20}$/;
/** Bot tokenı üç parçalıdır: base64(bot id) . zaman damgası . imza */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{18,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}$/;

export function isSnowflake(value: string): boolean {
  return SNOWFLAKE.test(value);
}

export function buildPaths(root: string = PROJECT_ROOT): AppPaths {
  const data = path.join(root, 'data');
  return {
    root,
    data,
    backups: path.join(data, 'backups'),
    plans: path.join(data, 'plans'),
    reports: path.join(data, 'reports'),
    runs: path.join(data, 'runs'),
    audit: path.join(data, 'audit'),
    content: path.join(data, 'content'),
    state: path.join(data, 'state'),
  };
}

/**
 * .env metni. Windows'ta sık görülen kodlamalar da çözülür: BOM'lu UTF-8 (PowerShell 5.1
 * `Set-Content -Encoding UTF8`) ve UTF-16 (PowerShell 5.1 `>` yönlendirmesi, Not Defteri "Unicode").
 * Node'un process.loadEnvFile işlevi BOM'u ilk anahtarın parçası sayar (anahtar U+FEFF ile başlar,
 * DISCORD_TOKEN bulunamaz) ve UTF-16'yı hiç okuyamaz; bu durumda token "tanımlı değil" görünürdü.
 */
export function decodeEnvText(buf: Buffer): string {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2, buf.length - (buf.length % 2))).swap16().toString('utf16le');
  return buf.toString('utf8');
}

/** .env dosyasını (varsa) process.env içine yükler. Ortamda zaten tanımlı değerler korunur. */
export function loadDotEnv(root: string = PROJECT_ROOT): boolean {
  const file = path.join(root, '.env');
  if (!existsSync(file)) return false;
  // Ayrıştırıcı process.loadEnvFile ile aynıdır (util.parseEnv); fark yalnız kodlamanın çözülmesi.
  for (const [key, value] of Object.entries(parseEnv(decodeEnvText(readFileSync(file))))) {
    if (value !== undefined && process.env[key] === undefined) process.env[key] = value;
  }
  return true;
}

export interface LoadConfigOptions {
  /** true ise guildId boş olabilir (health keşif modu). */
  allowMissingGuild?: boolean;
  root?: string;
}

/**
 * Yapılandırmayı doğrular. Hata mesajları Türkçe ve çözüm odaklıdır;
 * tokenın kendisi hiçbir mesajda geçmez.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, options: LoadConfigOptions = {}): AppConfig {
  const token = (env['DISCORD_TOKEN'] ?? '').trim();
  if (!token) {
    throw new ConfigError(
      'DISCORD_TOKEN tanımlı değil. Proje kökündeki .env dosyasına DISCORD_TOKEN=... satırını ekle ' +
        '(Developer Portal > uygulaman > Bot > Reset Token). Ayrıntı: README.md',
    );
  }
  if (/^bot\s/i.test(token)) {
    throw new ConfigError('DISCORD_TOKEN başında "Bot " öneki olmadan yazılmalı.');
  }
  if (!TOKEN_SHAPE.test(token)) {
    throw new ConfigError(
      'DISCORD_TOKEN biçimi bot tokenına benzemiyor (üç parça, noktayla ayrılmış olmalı). ' +
        'Client Secret ya da Public Key yapıştırılmış olabilir; Bot sekmesindeki tokenı kullan.',
    );
  }
  registerSecret(token);

  const rawGuild = (env['DISCORD_GUILD_ID'] ?? '').trim();
  let guildId: string | null = null;
  if (rawGuild) {
    if (!isSnowflake(rawGuild)) {
      // Yanlış satıra yapıştırılmış gizli bir değer (ör. Client Secret) konsola ve HEALTH raporuna yazılmasın:
      // değer yalnız rakamlardan oluşuyorsa (yazım hatası) gösterilir.
      const shown = /^\d+$/.test(rawGuild)
        ? `"${rawGuild}"`
        : `${rawGuild.length} karakterlik değer rakam dışı karakter içeriyor (güvenlik için gösterilmiyor)`;
      throw new ConfigError(`DISCORD_GUILD_ID geçerli bir Discord ID değil: ${shown}; 17-20 haneli sayı olmalı.`);
    }
    guildId = rawGuild;
  } else if (!options.allowMissingGuild) {
    throw new ConfigError(
      'DISCORD_GUILD_ID tanımlı değil. `npm run health` botun bulunduğu sunucuları listeler; ' +
        'doğru ID\'yi .env dosyasına DISCORD_GUILD_ID=... olarak yaz.',
    );
  }

  const expected = (env['EXPECTED_GUILD_NAME'] ?? '').trim();
  const rawWait = (env['MAX_RATE_LIMIT_WAIT_MS'] ?? '').trim();
  let maxRateLimitWaitMs = 120_000;
  if (rawWait) {
    const n = Number(rawWait);
    if (!Number.isInteger(n) || n < 1_000 || n > 900_000) {
      throw new ConfigError('MAX_RATE_LIMIT_WAIT_MS 1000 ile 900000 arasında bir tam sayı olmalı.');
    }
    maxRateLimitWaitMs = n;
  }

  return {
    token,
    guildId,
    expectedGuildName: expected || null,
    maxRateLimitWaitMs,
    paths: buildPaths(options.root),
  };
}

/** Tokensız, yalnız güvenli alanları içeren özet (raporlarda kullanılabilir). */
export function describeConfig(config: AppConfig): Record<string, string> {
  return {
    DISCORD_TOKEN: 'tanımlı (biçim geçerli, değer gizli)',
    DISCORD_GUILD_ID: config.guildId ?? '(boş)',
    EXPECTED_GUILD_NAME: config.expectedGuildName ?? '(boş)',
    MAX_RATE_LIMIT_WAIT_MS: String(config.maxRateLimitWaitMs),
  };
}
