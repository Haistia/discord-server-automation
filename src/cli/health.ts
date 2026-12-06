import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { AuditLogger } from '../audit/logger.ts';
import { ConfigError, decodeEnvText, loadConfig, loadDotEnv, PROJECT_ROOT, buildPaths, type AppConfig } from '../config/env.ts';
import { describeError, isDiscordError } from '../discord/errors.ts';
import { testGatewayIdentify, testGatewayRaw } from '../discord/gateway.ts';
import { checkDns, checkHttp, checkTls, detectBypassTools, proxyEnv } from '../discord/netdiag.ts';
import { ALL_PERMISSIONS, basePermissions, bitsToNames, has, P } from '../discord/permissions.ts';
import { DiscordRestApi } from '../discord/rest.ts';
import { compareRoleHierarchy } from '../inventory/tree.ts';
import { TOOL_DISPLAY_NAME } from '../meta.ts';
import { isoLocal, today, writeJson, writeText } from '../util/fs.ts';
import { log } from '../util/log.ts';

/**
 * Phase 0: bağlantı ve ortam denetimi. Tamamen salt okunur; Discord'da hiçbir şey değişmez.
 * Ağ testleri token gerektirmez; token yoksa onlar yine çalışır ve eksik adımlar raporlanır.
 */

type Status = 'ok' | 'warn' | 'fail' | 'info';

interface Check {
  group: string;
  name: string;
  status: Status;
  detail: string;
  fix?: string;
}

const checks: Check[] = [];

function add(group: string, name: string, status: Status, detail: string, fix?: string): void {
  checks.push({ group, name, status, detail, ...(fix ? { fix } : {}) });
  const line = `${name}: ${detail}`;
  if (status === 'ok') log.ok(line);
  else if (status === 'warn') log.warn(line);
  else if (status === 'fail') log.fail(line);
  else log.info(`.. ${line}`);
  if (fix && status !== 'ok') log.info(`     -> ${fix}`);
}

function version(pkg: string): string {
  try {
    const file = path.join(PROJECT_ROOT, 'node_modules', pkg, 'package.json');
    return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version;
  } catch {
    return 'bulunamadı';
  }
}

/**
 * .env içinde bir anahtarı ayarlar (yoksa ekler). Token satırına dokunmaz, hiçbir değeri yazdırmaz.
 * BOM'lu ya da UTF-16 dosya önce çözülür ve UTF-8 olarak geri yazılır: UTF-16 dosyanın sonuna UTF-8
 * satır eklemek dosyayı bozar, BOM'u korumak ise token satırını Node için okunmaz bırakır.
 */
export function setEnvValue(key: string, value: string, file: string = path.join(PROJECT_ROOT, '.env')): void {
  const text = existsSync(file) ? decodeEnvText(readFileSync(file)) : '';
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  const next = re.test(text) ? text.replace(re, line) : `${text.replace(/\s*$/, '')}\n${line}\n`;
  writeText(file, next, { secretScan: false });
}

async function environment(): Promise<void> {
  log.title('1) Ortam');
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 18);
  add('ortam', 'Node.js', nodeOk ? 'ok' : 'fail', `v${process.versions.node}`, nodeOk ? undefined : 'Node 22.18 veya üstü gerekli (yerleşik TypeScript çalıştırma için).');
  const ua = process.env['npm_config_user_agent'] ?? '';
  const npmVersion = /npm\/(\S+)/.exec(ua)?.[1];
  add('ortam', 'npm', 'info', npmVersion ? `v${npmVersion}` : 'npm run dışında çalıştırıldı');
  add('ortam', 'Paketler', 'info', `discord.js ${version('discord.js')}, @discordjs/rest ${version('@discordjs/rest')}, zod ${version('zod')}`);
  add('ortam', 'Platform', 'info', `${process.platform} ${process.arch}`);
  const tools = await detectBypassTools();
  add('ortam', 'DPI/tünel araçları', 'info', tools.length ? `çalışıyor: ${tools.join(', ')}` : 'çalışan bilinen araç görünmüyor');
  const proxies = proxyEnv();
  add('ortam', 'Proxy değişkenleri', 'info', proxies.length ? proxies.join(', ') : 'yok (Node doğrudan bağlanır)');
}

async function network(): Promise<string> {
  log.title('2) Ağ (token gerektirmez)');
  for (const host of ['discord.com', 'gateway.discord.gg']) {
    const dns = await checkDns(host);
    if (dns.systemError) add('ağ', `DNS ${host}`, 'fail', dns.systemError, 'DNS çözümlemesi yok: Zapret/SplitWire DNS ayarını ya da ağ bağlantısını kontrol et.');
    else
      add(
        'ağ',
        `DNS ${host}`,
        dns.suspicious ? 'warn' : 'ok',
        `${dns.system.slice(0, 3).join(', ')}${dns.viaCloudflare.length ? ` (1.1.1.1: ${dns.viaCloudflare.slice(0, 2).join(', ')})` : ''}`,
        dns.suspicious ? 'Sistem DNS yanıtı 1.1.1.1 ile örtüşmüyor ya da özel IP: DNS yönlendirmesi/engeli olabilir.' : undefined,
      );
  }
  for (const host of ['discord.com', 'gateway.discord.gg']) {
    const t = await checkTls(host);
    add('ağ', `TLS ${host}`, t.ok ? 'ok' : 'fail', t.ok ? `${t.protocol}, ${t.ms} ms${t.issuer ? `, sertifika: ${t.issuer}` : ''}` : (t.error ?? 'başarısız'), t.ok ? undefined : 'TLS el sıkışması kesiliyor: DPI engeli olabilir, Zapret bu alan adı için çalışıyor mu kontrol et.');
  }
  const http = await checkHttp('https://discord.com/api/v10/gateway');
  add('ağ', 'REST GET /gateway', http.ok ? 'ok' : 'fail', http.ok ? `HTTP ${http.status}, ${http.ms} ms` : (http.error ?? `HTTP ${http.status}`));
  let gatewayUrl = 'wss://gateway.discord.gg';
  if (http.ok) {
    try {
      const res = await fetch('https://discord.com/api/v10/gateway', { signal: AbortSignal.timeout(10_000) });
      gatewayUrl = ((await res.json()) as { url?: string }).url ?? gatewayUrl;
    } catch {
      // varsayılan URL ile devam
    }
  }
  const ws = await testGatewayRaw(gatewayUrl);
  add(
    'ağ',
    'Gateway WebSocket (HELLO)',
    ws.ok ? 'ok' : 'fail',
    ws.ok ? `${ws.latencyMs} ms, heartbeat ${ws.heartbeatIntervalMs} ms (${gatewayUrl})` : (ws.error ?? 'başarısız'),
    ws.ok ? undefined : 'REST çalışıp WebSocket çalışmıyorsa DPI aracı yalnız HTTPS trafiğini işliyor olabilir; Zapret hostlist/strateji ayarında gateway.discord.gg olmalı. Sistem ayarı değiştirilmedi.',
  );
  return gatewayUrl;
}

async function identity(config: AppConfig): Promise<AppConfig | null> {
  log.title('3) Bot kimliği (REST + Gateway)');
  const api = new DiscordRestApi({ token: config.token, guildId: config.guildId ?? '0', maxRateLimitWaitMs: config.maxRateLimitWaitMs });
  try {
    const [user, app] = await Promise.all([api.getCurrentUser(), api.getCurrentApplication()]);
    add('kimlik', 'Bot', 'ok', `${user.username} (ID ${user.id})`);
    add('kimlik', 'Uygulama', app.bot_public ? 'warn' : 'ok', `${app.name}, Public Bot: ${app.bot_public ? 'AÇIK' : 'kapalı'}`, app.bot_public ? 'Botu başkalarının ekleyememesi için Developer Portal > Bot > Public Bot kapatılmalı.' : undefined);
    const flags = app.flags ?? 0;
    const st = (full: number, limited: number): string => ((flags & full) === full ? 'açık' : (flags & limited) === limited ? 'sınırlı' : 'kapalı');
    add('kimlik', 'Ayrıcalıklı intent', 'info', `Presence ${st(1 << 12, 1 << 13)}, Server Members ${st(1 << 14, 1 << 15)}, Message Content ${st(1 << 18, 1 << 19)} (yapılandırma işleri için hiçbiri gerekmez)`);
  } catch (err) {
    const invalid = isDiscordError(err) && err.status === 401;
    add('kimlik', 'REST kimlik doğrulama', 'fail', describeError(err), invalid ? 'Token geçersiz ya da sıfırlanmış: Developer Portal > Bot > Reset Token ile yenisini al, .env içine yaz.' : undefined);
    return null;
  }

  const guilds = await api.getCurrentUserGuilds();
  add('kimlik', 'Botun sunucuları', guilds.length ? 'ok' : 'fail', guilds.map((g) => `${g.name} (${g.id})`).join(', ') || 'hiçbiri', guilds.length ? undefined : 'Bot hiçbir sunucuda değil: OAuth2 davet bağlantısıyla sunucuya ekle.');
  let guildId = config.guildId;
  if (!guildId) {
    const expected = config.expectedGuildName?.toLocaleLowerCase('tr');
    const candidates = expected ? guilds.filter((g) => g.name.trim().toLocaleLowerCase('tr') === expected) : guilds;
    if (candidates.length === 1 && candidates[0]) {
      guildId = candidates[0].id;
      setEnvValue('DISCORD_GUILD_ID', guildId);
      add('kimlik', 'Sunucu ID tespiti', 'ok', `${candidates[0].name} bulundu; DISCORD_GUILD_ID=${guildId} .env dosyasına yazıldı`);
    } else {
      add('kimlik', 'Sunucu ID tespiti', 'fail', candidates.length ? 'birden fazla aday sunucu var' : 'beklenen adda sunucu yok', 'Doğru sunucunun ID\'sini .env içine DISCORD_GUILD_ID=... olarak yaz.');
      return null;
    }
  } else if (!guilds.some((g) => g.id === guildId)) {
    add('kimlik', 'Hedef sunucu', 'fail', `bot ${guildId} ID'li sunucuda değil`, 'DISCORD_GUILD_ID yanlış olabilir ya da bot sunucudan çıkarılmış.');
    return null;
  }

  const gwBot = await api.getGatewayBot().catch(() => null);
  if (gwBot) add('kimlik', 'Gateway oturum hakkı', 'info', `${gwBot.session_start_limit.remaining}/${gwBot.session_start_limit.total} (günlük), önerilen shard: ${gwBot.shards}`);
  const gw = await testGatewayIdentify(config.token, guildId);
  add(
    'kimlik',
    'Gateway IDENTIFY (Guilds intent)',
    gw.ok && gw.guildVisible !== false ? 'ok' : 'fail',
    gw.ok ? `READY ${gw.latencyMs} ms, ${gw.guildCount} sunucu, hedef sunucu ${gw.guildVisible ? 'görünür' : 'GÖRÜNMÜYOR'}` : (gw.error ?? 'başarısız'),
    gw.ok ? undefined : 'HELLO testi geçip bu adım düşüyorsa token/intent sorunudur; HELLO da düşüyorsa ağ sorunudur.',
  );
  return { ...config, guildId };
}

async function guild(config: AppConfig & { guildId: string }): Promise<void> {
  log.title('4) Sunucu ve yetkiler');
  const api = new DiscordRestApi({ token: config.token, guildId: config.guildId, maxRateLimitWaitMs: config.maxRateLimitWaitMs });
  const g = await api.getGuild();
  const nameOk = !config.expectedGuildName || g.name.trim().toLocaleLowerCase('tr') === config.expectedGuildName.trim().toLocaleLowerCase('tr');
  add('sunucu', 'Sunucu', nameOk ? 'ok' : 'warn', `${g.name} (ID ${g.id}), yaklaşık ${g.approximate_member_count ?? '?'} üye`, nameOk ? undefined : 'Ad EXPECTED_GUILD_NAME ile eşleşmiyor: yazma komutları bu durumda çalışmaz.');
  const me = await api.getCurrentUser();
  const member = await api.getMember(me.id);
  const roles = g.roles;
  const base = basePermissions({ everyoneRoleId: g.id, roles, memberRoleIds: member.roles, isOwner: g.owner_id === me.id });
  const admin = has(base, P.Administrator) || base === ALL_PERMISSIONS;
  add('sunucu', 'Bot yetkisi', admin ? 'ok' : 'warn', admin ? 'Yönetici (Administrator)' : bitsToNames(base).join(', '));
  // Discord sırası: position azalan, eşitlikte eski (küçük ID) rol üstte. @everyone sayılmaz.
  const ordered = roles.filter((r) => r.id !== g.id).sort(compareRoleHierarchy);
  const topIndex = ordered.findIndex((r) => member.roles.includes(r.id));
  const top = topIndex >= 0 ? ordered[topIndex] : undefined;
  const above = topIndex >= 0 ? ordered.slice(0, topIndex) : ordered;
  const total = ordered.length;
  const preview = above.length > 10 ? `${above.slice(0, 10).map((r) => r.name).join(', ')} ve ${above.length - 10} rol daha` : above.map((r) => r.name).join(', ');
  const tied = top ? above.filter((r) => r.position === top.position).length : 0;
  add(
    'sunucu',
    'Bot rolü hiyerarşisi',
    above.length ? 'warn' : 'ok',
    `"${top?.name ?? '?'}" yukarıdan ${topIndex + 1}. sırada (${total} rol)${above.length ? `; üstündeki ${above.length} rolü yönetemez: ${preview}` : '; en üstte'}${tied ? `. ${tied} rolün konum değeri botla aynı (${top?.position}); Discord eşitlikte eski rolü üstte sayar` : ''}`,
    above.length ? 'Yönetici yetkisi hiyerarşiyi aşmaz. Rolleri düzenlemek için Sunucu Ayarları > Roller bölümünde botun rolünü yukarı sürükle (sahibin rolünün hemen altı yeterli).' : undefined,
  );
  add('sunucu', 'Topluluk (Community)', 'info', g.features.includes('COMMUNITY' as never) ? 'açık' : 'kapalı (Onboarding ve karşılama ekranı için gerekir)');
}

export async function run(_argv: string[]): Promise<number> {
  checks.length = 0;
  log.title(`${TOOL_DISPLAY_NAME}: bağlantı ve ortam denetimi (salt okuma)`);
  log.blank();
  await environment();
  log.blank();
  await network();
  log.blank();

  loadDotEnv();
  let config: AppConfig | null = null;
  try {
    config = loadConfig(process.env, { allowMissingGuild: true });
  } catch (err) {
    log.title('3) Bot kimliği');
    const hasEnv = existsSync(path.join(PROJECT_ROOT, '.env'));
    add('kimlik', 'Token', 'fail', err instanceof ConfigError ? err.message : describeError(err), hasEnv ? '.env dosyasındaki DISCORD_TOKEN satırını doldur.' : '.env.example dosyasını .env olarak kopyala ve DISCORD_TOKEN değerini yaz.');
  }

  if (config) {
    const resolved = await identity(config);
    log.blank();
    if (resolved?.guildId) await guild({ ...resolved, guildId: resolved.guildId });
  }

  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  log.blank();
  log.title(`Sonuç: ${fails ? `${fails} hata` : 'hata yok'}, ${warns} uyarı`);
  const paths = config?.paths ?? buildPaths();
  const reportFile = path.join(paths.reports, `${today()}_HEALTH.json`);
  writeJson(reportFile, { generatedAt: isoLocal(), checks });
  log.info(`Rapor: ${path.relative(PROJECT_ROOT, reportFile)}`);
  new AuditLogger(paths.audit).write({ kind: 'health', action: 'health', result: fails ? 'failed' : 'ok', message: `${fails} hata, ${warns} uyarı` });
  return fails ? 1 : 0;
}
