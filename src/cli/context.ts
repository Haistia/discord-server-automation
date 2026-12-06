import { AuditLogger } from '../audit/logger.ts';
import { loadConfig, loadDotEnv, type AppConfig, type AppPaths, type LoadConfigOptions } from '../config/env.ts';
import type { DiscordApi } from '../discord/api.ts';
import { DiscordRestApi } from '../discord/rest.ts';
import type { Snapshot } from '../inventory/types.ts';
import { log } from '../util/log.ts';

export interface Context {
  config: AppConfig;
  /** Gerçekte DiscordRestApi; testlerde aynı arayüzü uygulayan sahte istemci verilebilir. */
  api: DiscordApi;
  logger: AuditLogger;
  paths: AppPaths;
}

/** .env'i yükler, yapılandırmayı doğrular, salt okunur bir REST istemcisi kurar. */
export function createContext(options: LoadConfigOptions = {}): Context {
  loadDotEnv(options.root);
  const config = loadConfig(process.env, options);
  const api = new DiscordRestApi({
    token: config.token,
    guildId: config.guildId ?? '0',
    maxRateLimitWaitMs: config.maxRateLimitWaitMs,
    onRateLimit: (notice) => {
      if (notice.retryAfterMs >= 1000) {
        log.warn(`Rate limit (${notice.route}): ${Math.ceil(notice.retryAfterMs / 1000)} sn bekleniyor`);
      }
    },
  });
  return { config, api, logger: new AuditLogger(config.paths.audit), paths: config.paths };
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLocaleLowerCase('tr') === b.trim().toLocaleLowerCase('tr');
}

/**
 * Sunucu kimliği kontrolü. Okuma komutlarında uyarı, yazma komutlarında engel olarak kullanılır.
 * Dönen liste boşsa kimlik doğrulanmıştır.
 */
export function guildIdentityProblems(config: AppConfig, snapshot: Snapshot): string[] {
  const problems: string[] = [];
  if (config.guildId && snapshot.guild.id !== config.guildId) {
    problems.push(`Okunan sunucu ID'si (${snapshot.guild.id}) yapılandırmadaki ID ile aynı değil (${config.guildId}).`);
  }
  if (config.expectedGuildName && !sameName(snapshot.guild.name, config.expectedGuildName)) {
    problems.push(
      `Sunucu adı "${snapshot.guild.name}", beklenen "${config.expectedGuildName}". Yanlış sunucu olabilir; ` +
        'sunucunun adı bilerek değiştiyse .env içindeki EXPECTED_GUILD_NAME değerini güncelle.',
    );
  }
  return problems;
}
