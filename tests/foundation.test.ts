import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DiscordAPIError, RateLimitError } from 'discord.js';
import { afterEach, describe, expect, it } from 'vitest';
import { writeBackup, loadBackup } from '../src/backup/backup.ts';
import { buildPaths, ConfigError, loadConfig } from '../src/config/env.ts';
import { describeError, GuildGuardError, ReadOnlyError } from '../src/discord/errors.ts';
import { channelPermissions, has, overwriteChange, P, basePermissions } from '../src/discord/permissions.ts';
import { DiscordRestApi } from '../src/discord/rest.ts';
import { normalizeChannelName } from '../src/discord/channelTypes.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import { SecretLeakError, writeJson } from '../src/util/fs.ts';
import { clearSecretsForTests, containsSecret, redact, redactDeep, registerSecret } from '../src/util/redact.ts';
import { buildFixtureApi, IDS } from './fakes/fixture.ts';
import { before, sf } from './fakes/ids.ts';

// Çalışma anında birleştirilir: kaynakta token biçimli düz bir dizi olmasın (config-check bunu sızıntı sayar).
const FAKE_TOKEN = ['MTMwMDAwMDAwMDAwMDAwMDAx', 'GaBcDe', 'abcdefghijklmnopqrstuvwxyz0123456789AB'].join('.');

afterEach(() => clearSecretsForTests());

describe('config', () => {
  it('token yoksa çözüm öneren Türkçe hata verir ve tokenı sızdırmaz', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/DISCORD_TOKEN tanımlı değil/);
  });

  it('"Bot " önekini ve bot tokenına benzemeyen değeri reddeder', () => {
    expect(() => loadConfig({ DISCORD_TOKEN: `Bot ${FAKE_TOKEN}` })).toThrow(/öneki/);
    expect(() => loadConfig({ DISCORD_TOKEN: 'client-secret-like-value' })).toThrow(/biçimi/);
  });

  it('geçersiz guild ID reddedilir, eksik guild ID yalnız keşif modunda kabul edilir', () => {
    expect(() => loadConfig({ DISCORD_TOKEN: FAKE_TOKEN, DISCORD_GUILD_ID: '12345' })).toThrow(/geçerli bir Discord ID değil/);
    expect(() => loadConfig({ DISCORD_TOKEN: FAKE_TOKEN })).toThrow(/DISCORD_GUILD_ID tanımlı değil/);
    const cfg = loadConfig({ DISCORD_TOKEN: FAKE_TOKEN }, { allowMissingGuild: true });
    expect(cfg.guildId).toBeNull();
  });

  it('yüklenen token maskeleme listesine girer', () => {
    loadConfig({ DISCORD_TOKEN: FAKE_TOKEN, DISCORD_GUILD_ID: IDS.guild });
    expect(redact(`hata: ${FAKE_TOKEN}`)).not.toContain(FAKE_TOKEN);
    expect(containsSecret(`x ${FAKE_TOKEN}`)).toBe(true);
  });
});

describe('redact', () => {
  it('token biçimli dizileri, webhook URL ve token alanlarını maskeler', () => {
    const hookUrl = ['https://discord.com/api', 'webhooks', '123', 'very-secret-token_value'].join('/');
    const obj = redactDeep({ token: 'abc', nested: { url: hookUrl, note: FAKE_TOKEN } });
    expect(JSON.stringify(obj)).not.toContain('very-secret');
    expect(JSON.stringify(obj)).not.toContain(FAKE_TOKEN);
    expect(obj).not.toHaveProperty('token');
  });

  it('gizli bilgi içeren JSON diske yazılmaz', () => {
    registerSecret(FAKE_TOKEN);
    const dir = mkdtempSync(path.join(tmpdir(), 'dm-'));
    expect(() => writeJson(path.join(dir, 'x.json'), { leak: FAKE_TOKEN })).toThrow(SecretLeakError);
  });
});

describe('permissions', () => {
  it('kanal izinleri @everyone, rol ve üye sırasıyla uygulanır', () => {
    const everyone = '1';
    const base = P.ViewChannel | P.SendMessages;
    const perms = channelPermissions({
      base,
      everyoneRoleId: everyone,
      memberRoleIds: ['2'],
      overwrites: [
        { id: everyone, type: 0, allow: '0', deny: P.ViewChannel.toString() },
        { id: '2', type: 0, allow: P.ViewChannel.toString(), deny: '0' },
      ],
    });
    expect(has(perms, P.ViewChannel)).toBe(true);
  });

  it('Administrator tüm yetkileri verir, sahip her zaman tam yetkilidir', () => {
    const roles = [{ id: 'e', permissions: '0' }, { id: 'a', permissions: P.Administrator.toString() }];
    expect(has(basePermissions({ everyoneRoleId: 'e', roles, memberRoleIds: ['a'], isOwner: false }), P.BanMembers)).toBe(true);
    expect(has(basePermissions({ everyoneRoleId: 'e', roles, memberRoleIds: [], isOwner: true }), P.ManageGuild)).toBe(true);
  });

  it('deny kaldırmak ve allow eklemek genişletmedir', () => {
    expect(overwriteChange({ allow: '0', deny: '1024' }, { allow: '0', deny: '0' }).isExpansion).toBe(true);
    expect(overwriteChange({ allow: '1024', deny: '0' }, { allow: '0', deny: '0' }).isExpansion).toBe(false);
    expect(overwriteChange(null, { allow: '0', deny: '2048' }).isExpansion).toBe(false);
  });

  it('metin kanalı adları Discord gibi normalize edilir (Türkçe İ dahil)', () => {
    expect(normalizeChannelName('Hoş Geldin', 0)).toBe('hoş-geldin');
    expect(normalizeChannelName('İlanlar', 0)).toBe('ilanlar');
    expect(normalizeChannelName('Genel Ses', 2)).toBe('Genel Ses');
  });
});

describe('inspector + backup', () => {
  it('fixture sunucusundan doğru snapshot üretir', async () => {
    const api = buildFixtureApi();
    const snap = await captureSnapshot(api);
    expect(api.mutationCalls).toHaveLength(0);
    expect(snap.guild.name).toBe('Example Guild');
    expect(snap.channels.filter((c) => c.type === 4)).toHaveLength(5);
    expect(snap.bot.highestRole?.id).toBe(IDS.roles.manager);
    expect(snap.bot.isAdministrator).toBe(true);
    const officerLogs = snap.channels.find((c) => c.id === IDS.channels.officerLogs);
    expect(officerLogs?.permissionsSynced).toBe(false);
    expect(officerLogs?.everyoneCanView).toBe(true);
    const officerChat = snap.channels.find((c) => c.id === IDS.channels.officerChat);
    expect(officerChat?.permissionsSynced).toBe(true);
    expect(officerChat?.everyoneCanView).toBe(false);
    const officer = snap.roles.find((r) => r.id === IDS.roles.officer);
    expect(officer?.botCanManage).toBe(false);
    expect(snap.roles.find((r) => r.id === IDS.roles.member)?.botCanManage).toBe(true);
    expect(snap.pins[IDS.channels.rules]).toHaveLength(1);
    expect(snap.pins[IDS.channels.rules]?.[0]?.content).toBeNull();
    // ilk kanal kategorisiz değil, WELCOME kategorisi ve altındaki #hello
    expect(snap.channels[0]?.id).toBe(IDS.categories.welcome);
    expect(snap.channels[1]?.id).toBe(IDS.channels.hello);
  });

  it('eşit konumlu rollerde Discord kuralı uygulanır: eski (küçük ID) rol üstte', async () => {
    // Şablonla kurulan sunucularda görülen durum: tüm rollerin position değeri 1, bot rolü en yeni.
    const api = buildFixtureApi();
    for (const r of api.state.roles) if (r.id !== IDS.guild) r.position = 1;
    const newest = before(sf(5));
    const botRole = api.state.roles.find((r) => r.id === IDS.roles.manager);
    if (botRole) botRole.id = newest;
    api.state.members[IDS.bot] = { roles: [newest] };
    const snap = await captureSnapshot(api);
    expect(snap.bot.highestRole?.rank).toBe(snap.roles.length - 1);
    expect(snap.roles.filter((r) => !r.isEveryone).every((r) => !r.botCanManage)).toBe(true);
    expect(snap.roles.at(-1)?.isEveryone).toBe(true);
    // Bot rolü en eski ID'ye sahip olsaydı eşitlikte en üstte sayılırdı.
    const bot = api.state.roles.find((r) => r.id === newest);
    if (bot) bot.id = before(sf(4));
    api.state.members[IDS.bot] = { roles: [before(sf(4))] };
    const snap2 = await captureSnapshot(api);
    expect(snap2.bot.highestRole?.rank).toBe(1);
    expect(snap2.roles.find((r) => r.id === IDS.roles.member)?.botCanManage).toBe(true);
  });

  it('yedekte webhook tokenı yoktur ve bütünlük kontrolü çalışır', async () => {
    const api = buildFixtureApi();
    const snap = await captureSnapshot(api);
    const root = mkdtempSync(path.join(tmpdir(), 'dm-backup-'));
    const paths = buildPaths(root);
    const entry = writeBackup(snap, paths, 'test');
    const text = readFileSync(path.join(paths.backups, entry.file), 'utf8');
    expect(text).not.toContain('fixture-webhook-token');
    expect(loadBackup(paths).entry.sha256).toBe(entry.sha256);
    expect(readFileSync(path.join(paths.reports, 'BACKUP_MANIFEST.md'), 'utf8')).toContain(entry.file);
  });
});

describe('fake api kuralları', () => {
  it('salt okunur kilit yazmayı engeller', async () => {
    const api = buildFixtureApi();
    await expect(api.modifyChannel(IDS.channels.hello, { name: 'x' }, 'test')).rejects.toThrow(ReadOnlyError);
  });

  it('başka sunucunun kanalı reddedilir', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    await expect(api.modifyChannel(IDS.foreignChannel, { name: 'x' }, 'test')).rejects.toThrow(GuildGuardError);
  });
});

// ---------------------------------------------------------------- gerçek REST istemcisi, sahte HTTP ile

interface FakeInit {
  method?: string;
  body?: unknown;
}
type Handler = (url: string, init: FakeInit) => Response | Promise<Response>;
type MakeRequest = NonNullable<ConstructorParameters<typeof DiscordRestApi>[0]['makeRequest']>;

function restWith(handler: Handler, extra: Partial<ConstructorParameters<typeof DiscordRestApi>[0]> = {}): { api: DiscordRestApi; urls: string[] } {
  const urls: string[] = [];
  const makeRequest = (async (url: string, init: FakeInit) => {
    urls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    return handler(url, init);
  }) as unknown as MakeRequest;
  const api = new DiscordRestApi({
    token: FAKE_TOKEN,
    guildId: IDS.guild,
    maxRateLimitWaitMs: 2_000,
    makeRequest,
    restOverrides: { offset: 0 },
    ...extra,
  });
  return { api, urls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('DiscordRestApi', () => {
  it('kısa 429 sonrası bekler ve tekrar dener', async () => {
    let n = 0;
    const { api } = restWith(() => {
      n++;
      if (n === 1) return json(429, { message: 'You are being rate limited.', retry_after: 0.05, global: false }, { 'retry-after': '0.05', 'x-ratelimit-scope': 'user' });
      return json(200, { id: IDS.bot, username: 'Server Manager' });
    });
    const user = await api.getCurrentUser();
    expect(user.id).toBe(IDS.bot);
    expect(n).toBe(2);
    expect(api.stats.rateLimited).toBeGreaterThanOrEqual(1);
  });

  it('bekleme sınırını aşan rate limitte sessizce beklemez, RateLimitError fırlatır', async () => {
    const { api } = restWith(() =>
      json(429, { message: 'You are being rate limited.', retry_after: 30, global: false }, { 'retry-after': '30', 'x-ratelimit-scope': 'user' }),
    );
    await expect(api.getCurrentUser()).rejects.toBeInstanceOf(RateLimitError);
  });

  it('403 yanıtı DiscordAPIError olur ve Türkçe açıklanır', async () => {
    const { api } = restWith(() => json(403, { message: 'Missing Permissions', code: 50013 }));
    const err = await api.getGuild().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DiscordAPIError);
    expect(describeError(err)).toMatch(/Yetki eksik/);
  });

  it('salt okunur modda yazma hiç istek göndermez', async () => {
    const { api, urls } = restWith(() => json(200, {}));
    await expect(api.modifyChannel(IDS.channels.hello, { name: 'x' }, 'r')).rejects.toThrow(ReadOnlyError);
    await expect(api.createRole({ name: 'x' }, 'r')).rejects.toThrow(ReadOnlyError);
    expect(urls).toHaveLength(0);
  });

  it('başka sunucunun kanalına yazma kanal sorgusundan sonra durdurulur', async () => {
    const { api, urls } = restWith((url) => {
      if (url.endsWith(`/channels/${IDS.foreignChannel}`)) return json(200, { id: IDS.foreignChannel, type: 0, guild_id: IDS.foreignGuild });
      return json(200, {});
    });
    api.unlockWrites('test');
    await expect(api.modifyChannel(IDS.foreignChannel, { name: 'x' }, 'r')).rejects.toThrow(GuildGuardError);
    expect(urls).toEqual([`GET /api/v10/channels/${IDS.foreignChannel}`]);
  });

  it('art arda 401/403 sonrası devre kesici istekleri durdurur', async () => {
    const { api, urls } = restWith(() => json(403, { message: 'Missing Access', code: 50001 }), { authFailureLimit: 2 });
    await api.getGuild().catch(() => undefined);
    await api.getGuild().catch(() => undefined);
    await expect(api.getGuild()).rejects.toThrow(/istekler durduruldu/);
    expect(urls).toHaveLength(2);
  });

  it('mesaj gönderiminde varsayılan olarak hiçbir ping çalışmaz', async () => {
    let body: unknown;
    const { api } = restWith((url, init) => {
      if (url.endsWith(`/channels/${IDS.channels.chat}`)) return json(200, { id: IDS.channels.chat, type: 0, guild_id: IDS.guild });
      body = JSON.parse(String(init.body));
      return json(200, { id: '1', content: 'x' });
    });
    api.unlockWrites('test');
    await api.createMessage(IDS.channels.chat, { content: '@everyone selam' });
    expect(body).toMatchObject({ allowed_mentions: { parse: [] } });
  });
});
