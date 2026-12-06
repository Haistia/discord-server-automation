import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryAuditLogger } from '../src/audit/logger.ts';
import { BackupIntegrityError, loadBackup } from '../src/backup/backup.ts';
import { applyPlanFile } from '../src/cli/apply.ts';
import { scanForSecrets } from '../src/cli/configCheck.ts';
import type { Context } from '../src/cli/context.ts';
import { dryRunPlanFile } from '../src/cli/planFlow.ts';
import { setEnvValue } from '../src/cli/health.ts';
import { buildPaths, ConfigError, loadConfig, loadDotEnv, type AppConfig, type AppPaths } from '../src/config/env.ts';
import { describeError } from '../src/discord/errors.ts';
import { DiscordRestApi } from '../src/discord/rest.ts';
import { dryRunPath, readDryRun } from '../src/planner/dryrun.ts';
import type { DryRunResult } from '../src/planner/types.ts';
import { sha256 } from '../src/util/fs.ts';
import { clearSecretsForTests, containsSecret, redact } from '../src/util/redact.ts';
import type { FakeDiscordApi } from './fakes/fakeApi.ts';
import { buildFixtureApi, IDS } from './fakes/fixture.ts';
import { sf } from './fakes/ids.ts';

/**
 * Güvenlik ve onay kapıları için sertleştirme testleri: tekrar gönderilen yazma istekleri, elle
 * değiştirilmiş kuru çalıştırma kaydı, sızıntı taraması, maskeleme kapsamı ve yedek yolu.
 */

// Sahte gizli değerler çalışma anında birleştirilir: kaynak dosyada token biçimli bir dizi durmasın
// (config-check repo genelinde tarar ve sabit yazılmış sahte tokenı da sızıntı sayar).
const FAKE_TOKEN = ['MTMwMDAwMDAwMDAwMDAwMDAx', 'GaBcDe', 'abcdefghijklmnopqrstuvwxyz0123456789AB'].join('.');
const WEBHOOK_TOKEN = 'Zx9_-' + 'q'.repeat(63);
const C = IDS.channels;
const K = IDS.categories;

afterEach(() => clearSecretsForTests());

// ---------------------------------------------------------------- gerçek REST istemcisi, sahte HTTP ile

interface FakeInit {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}
type Handler = (url: string, init: FakeInit) => Response | Promise<Response>;
type RestOptions = ConstructorParameters<typeof DiscordRestApi>[0];
type MakeRequest = NonNullable<RestOptions['makeRequest']>;

function restWith(handler: Handler, extra: Partial<RestOptions> = {}): { api: DiscordRestApi; calls: string[] } {
  const calls: string[] = [];
  const makeRequest = (async (url: string, init: FakeInit) => {
    calls.push(`${(init.method ?? 'GET').toUpperCase()} ${new URL(url).pathname}`);
    return handler(url, init);
  }) as unknown as MakeRequest;
  const api = new DiscordRestApi({
    token: FAKE_TOKEN,
    guildId: IDS.guild,
    maxRateLimitWaitMs: 2_000,
    makeRequest,
    ...extra,
    restOverrides: { offset: 0, ...extra.restOverrides },
  });
  return { api, calls };
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const channelOf = (id: string): Response => json(200, { id, type: 0, guild_id: IDS.guild, name: 'x', position: 0, permission_overwrites: [] });
const method = (init: FakeInit): string => (init.method ?? 'GET').toUpperCase();
const count = (calls: string[], prefix: string): number => calls.filter((c) => c.startsWith(prefix)).length;

function connectionReset(): Error {
  return Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
}

describe('DiscordRestApi: sonucu belirsiz yazma isteği kendiliğinden yeniden gönderilmez', () => {
  it('5xx yanıtından sonra mesaj ikinci kez gönderilmez (çift mesaj olmaz)', async () => {
    const { api, calls } = restWith((_url, init) => {
      if (method(init) === 'GET') return channelOf(C.chat);
      return count(calls, 'POST') === 1 ? new Response('upstream error', { status: 502 }) : json(200, { id: '1', content: 'x' });
    });
    api.unlockWrites('test');
    const err = await api.createMessage(C.chat, { content: 'Kurallar' }).catch((e: unknown) => e);
    expect(count(calls, 'POST')).toBe(1);
    expect(err).toBeInstanceOf(Error);
    expect(describeError(err)).toMatch(/HTTP 502/);
    expect(describeError(err)).toMatch(/ulaşmış olabilir/);
  });

  it('bağlantı koptuğunda (ECONNRESET) kanal oluşturma tekrar gönderilmez', async () => {
    const { api, calls } = restWith((_url, init) => {
      if (count(calls, 'POST') === 1) throw connectionReset();
      return json(201, { id: sf(7, 1), type: 0, guild_id: IDS.guild, name: init.method });
    });
    api.unlockWrites('test');
    const err = await api.createChannel({ name: 'raid' }, 'test').catch((e: unknown) => e);
    expect(count(calls, 'POST')).toBe(1);
    expect(describeError(err)).toMatch(/ECONNRESET/);
    expect(describeError(err)).toMatch(/ulaşmış olabilir/);
  });

  it('zaman aşımında rol oluşturma tekrar gönderilmez', async () => {
    const { api, calls } = restWith(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
        }),
      { restOverrides: { timeout: 30 } },
    );
    api.unlockWrites('test');
    const err = await api.createRole({ name: 'Raider' }, 'test').catch((e: unknown) => e);
    expect(calls).toEqual([`POST /api/v10/guilds/${IDS.guild}/roles`]);
    expect(describeError(err)).toMatch(/zaman aşımı/);
  });

  it('silme 5xx sonrası tekrarlanmaz (ikinci deneme yanıltıcı "bulunamadı" hatası üretmez)', async () => {
    const { api, calls } = restWith((_url, init) => {
      if (method(init) === 'GET') return channelOf(C.chat);
      return new Response('upstream error', { status: 503 });
    });
    api.unlockWrites('test');
    await expect(api.deleteMessage(C.chat, sf(8, 1), 'test')).rejects.toThrow();
    expect(count(calls, 'DELETE')).toBe(1);
  });

  it('okuma ve tekrarlanması zararsız PATCH isteği 5xx sonrası yine yeniden denenir', async () => {
    // discord.js "@me" parçasını "%40me" olarak kodlar.
    const me = 'GET /api/v10/users/%40me';
    const { api, calls } = restWith((url, init) => {
      if (method(init) === 'GET' && url.includes('/users/')) {
        return count(calls, me) === 1 ? new Response('x', { status: 502 }) : json(200, { id: IDS.bot, username: 'Server Manager' });
      }
      if (method(init) === 'GET') return channelOf(C.chat);
      return count(calls, 'PATCH') === 1 ? new Response('x', { status: 502 }) : channelOf(C.chat);
    });
    expect((await api.getCurrentUser()).id).toBe(IDS.bot);
    expect(count(calls, me)).toBe(2);
    api.unlockWrites('test');
    await api.modifyChannel(C.chat, { name: 'sohbet' }, 'test');
    expect(count(calls, 'PATCH')).toBe(2);
  });

  it('PATCH en fazla 2 kez yeniden denenir; yine yanıt yoksa sonucun belirsiz olduğu doğru anlatılır', async () => {
    const { api, calls } = restWith((_url, init) => (method(init) === 'GET' ? channelOf(C.chat) : new Response('x', { status: 504 })));
    api.unlockWrites('test');
    const err = await api.modifyChannel(C.chat, { name: 'sohbet' }, 'test').catch((e: unknown) => e);
    expect(count(calls, 'PATCH')).toBe(3);
    expect(describeError(err)).toMatch(/HTTP 504/);
    expect(describeError(err)).toMatch(/yeniden denemeler de yanıt almadı/);
  });

  it('allowed_mentions açıkça undefined verilse bile ping koruması kalkmaz', async () => {
    let sent: unknown;
    const { api } = restWith((_url, init) => {
      if (method(init) === 'GET') return channelOf(C.chat);
      sent = JSON.parse(String(init.body));
      return json(200, { id: '1', content: '@everyone' });
    });
    api.unlockWrites('test');
    await api.createMessage(C.chat, { content: '@everyone baskın başlıyor', allowed_mentions: undefined });
    expect(sent).toMatchObject({ allowed_mentions: { parse: [] } });
    await api.editMessage(C.chat, sf(8, 1), { content: '@everyone', allowed_mentions: undefined });
    expect(sent).toMatchObject({ allowed_mentions: { parse: [] } });
  });
});

// ---------------------------------------------------------------- onay kapısı: elle değiştirilmiş kuru çalıştırma kaydı

function makeCtx(api: FakeDiscordApi): Context {
  const paths = buildPaths(mkdtempSync(path.join(tmpdir(), 'dm-harden-')));
  const config: AppConfig = { token: FAKE_TOKEN, guildId: IDS.guild, expectedGuildName: 'Example Guild', maxRateLimitWaitMs: 120_000, paths };
  return { config, api, logger: new MemoryAuditLogger(), paths };
}

function writePlan(paths: AppPaths, id: string, operations: unknown[], extra: Record<string, unknown> = {}): string {
  mkdirSync(paths.plans, { recursive: true });
  const file = path.join(paths.plans, `${id}.json`);
  const plan = { schemaVersion: 1, id, title: 'Sertleştirme testi', guildId: IDS.guild, createdAt: '2026-11-16T12:00:00+03:00', operations, ...extra };
  writeFileSync(file, JSON.stringify(plan, null, 2), 'utf8');
  return file;
}

/** Diskteki kuru çalıştırma kaydını elle düzenler (bir kullanıcının ya da ajanın yapabileceği gibi). */
function tamper(paths: AppPaths, planId: string, edit: (d: DryRunResult) => void): void {
  const file = dryRunPath(paths, planId);
  const data = JSON.parse(readFileSync(file, 'utf8')) as DryRunResult;
  edit(data);
  writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

describe('apply onay kapısı: kuru çalıştırma kaydı taze analizle doğrulanır', () => {
  it('değiştirilmemiş kayıtla normal akış uygular ve yazma kilidini kapatır', async () => {
    const api = buildFixtureApi();
    const ctx = makeCtx(api);
    const file = writePlan(ctx.paths, '2026-11-16_kural-adi', [{ op: 'channel.update', id: C.rules, set: { name: 'kurallar' } }]);
    const { result } = await dryRunPlanFile(ctx, file);
    expect(result.valid).toBe(true);
    expect(await applyPlanFile(ctx, file, { confirm: result.confirmCode, allowHighRisk: false })).toBe(0);
    expect(api.channel(C.rules)?.name).toBe('kurallar');
    expect(api.writesUnlocked).toBe(false);
  });

  it('highRisk elle false yapılırsa --high-risk olmadan silme yapılmaz', async () => {
    const api = buildFixtureApi();
    const ctx = makeCtx(api);
    const file = writePlan(ctx.paths, '2026-11-16_medya-sil', [{ op: 'channel.delete', id: C.media }]);
    const { result } = await dryRunPlanFile(ctx, file);
    expect(result.valid).toBe(true);
    expect(result.highRisk).toBe(true);
    tamper(ctx.paths, result.planId, (d) => {
      d.highRisk = false;
      for (const o of d.ops) o.risk = 'low';
      d.totals.high = 0;
      d.totals.low = d.ops.length;
    });
    expect(await applyPlanFile(ctx, file, { confirm: result.confirmCode, allowHighRisk: false })).toBe(3);
    expect(api.mutationCalls).toHaveLength(0);
    expect(api.channel(C.media)).toBeDefined();
  });

  it('geçersiz plan (onaysız toplu silme) kayıtta valid:true yapılsa da uygulanmaz', async () => {
    const api = buildFixtureApi();
    const ctx = makeCtx(api);
    const ids = [C.screenshots, C.media, C.botCommands, C.guides, C.pvpBg];
    const file = writePlan(ctx.paths, '2026-11-16_toplu-sil', ids.map((id) => ({ op: 'channel.delete', id })));
    const { result } = await dryRunPlanFile(ctx, file);
    expect(result.valid).toBe(false);
    expect(result.problems.join(' ')).toContain('mass-deletion');
    tamper(ctx.paths, result.planId, (d) => {
      d.valid = true;
      d.problems = [];
    });
    expect(await applyPlanFile(ctx, file, { confirm: result.confirmCode, allowHighRisk: true })).toBe(3);
    expect(api.mutationCalls).toHaveLength(0);
    for (const id of ids) expect(api.channel(id)).toBeDefined();
  });

  it('oluşturma adımı elle "zaten var" yapılıp ref başka kanala bağlanamaz', async () => {
    const api = buildFixtureApi();
    const ctx = makeCtx(api);
    const file = writePlan(ctx.paths, '2026-11-16_gizli-oda', [
      { op: 'channel.create', ref: 'gizli', name: 'gizli-oda', type: 'text', parentId: K.game },
      { op: 'overwrite.set', channelId: '$ref:gizli', target: '@everyone', deny: ['ViewChannel'] },
    ]);
    const { result } = await dryRunPlanFile(ctx, file);
    expect(result.valid).toBe(true);
    const before = JSON.stringify(api.channel(C.chat)?.permission_overwrites);
    tamper(ctx.paths, result.planId, (d) => {
      const first = d.ops[0];
      if (!first) throw new Error('işlem yok');
      first.noop = true;
      first.desired['existingId'] = C.chat;
    });
    expect(await applyPlanFile(ctx, file, { confirm: result.confirmCode, allowHighRisk: true })).toBe(3);
    expect(api.mutationCalls).toHaveLength(0);
    expect(JSON.stringify(api.channel(C.chat)?.permission_overwrites)).toBe(before);
  });

  it('onay kodu kayıtta değiştirilirse plan hash\'ine bağlı olmayan kod kabul edilmez', async () => {
    const api = buildFixtureApi();
    const ctx = makeCtx(api);
    const file = writePlan(ctx.paths, '2026-11-16_kod-degisti', [{ op: 'channel.update', id: C.rules, set: { name: 'kurallar' } }]);
    const { result } = await dryRunPlanFile(ctx, file);
    tamper(ctx.paths, result.planId, (d) => {
      d.confirmCode = 'deadbeef';
    });
    expect(await applyPlanFile(ctx, file, { confirm: 'deadbeef', allowHighRisk: false })).toBe(3);
    expect(api.mutationCalls).toHaveLength(0);
  });

  it('ileri tarihli kuru çalıştırma zamanı 24 saat sınırını aşmak için kullanılamaz', async () => {
    const api = buildFixtureApi();
    const ctx = makeCtx(api);
    const file = writePlan(ctx.paths, '2026-11-16_gelecek', [{ op: 'channel.update', id: C.rules, set: { name: 'kurallar' } }]);
    const { result } = await dryRunPlanFile(ctx, file);
    tamper(ctx.paths, result.planId, (d) => {
      d.createdAt = '2099-01-01T00:00:00+03:00';
    });
    expect(await applyPlanFile(ctx, file, { confirm: result.confirmCode, allowHighRisk: false })).toBe(3);
    expect(api.mutationCalls).toHaveLength(0);
  });

  it('kuru çalıştırmadan sonra düzenlenen plan "kayıt elle değiştirilmiş" denmeden, hash farkıyla reddedilir', async () => {
    const api = buildFixtureApi();
    const ctx = makeCtx(api);
    const logger = ctx.logger; // makeCtx bellek içi günlükçü verir; yazılanlar `written` içinde
    const id = '2026-11-16_sonradan-duzenlendi';
    const file = writePlan(ctx.paths, id, [{ op: 'channel.update', id: C.rules, set: { name: 'kurallar' } }]);
    const { result } = await dryRunPlanFile(ctx, file);
    writePlan(ctx.paths, id, [{ op: 'channel.update', id: C.rules, set: { name: 'sunucu-kurallari' } }]);
    expect(await applyPlanFile(ctx, file, { confirm: result.confirmCode, allowHighRisk: false })).toBe(3);
    expect(api.mutationCalls).toHaveLength(0);
    const refusal = logger.written.at(-1);
    expect(refusal).toMatchObject({ action: 'refused', result: 'blocked' });
    expect(refusal?.message).toContain('hash farklı');
    expect(refusal?.message).not.toContain('elle değiştirilmiş');
  });

  it('alanı eksik (bozuk) kayıt çökme yerine "geçerli kayıt yok" olarak reddedilir', async () => {
    const api = buildFixtureApi();
    const ctx = makeCtx(api);
    const file = writePlan(ctx.paths, '2026-11-16_bozuk-kayit', [{ op: 'channel.update', id: C.rules, set: { name: 'kurallar' } }]);
    const { result } = await dryRunPlanFile(ctx, file);
    tamper(ctx.paths, result.planId, (d) => {
      delete (d as Partial<DryRunResult>).confirmCode;
      const first = d.ops[0] as Partial<DryRunResult['ops'][number]> | undefined;
      if (first) delete first.blockers;
    });
    expect(readDryRun(ctx.paths, result.planId)).toBeNull();
    await expect(applyPlanFile(ctx, file, { confirm: result.confirmCode, allowHighRisk: false })).resolves.toBe(3);
    expect(api.mutationCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- config-check sızıntı taraması

function tempRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'dm-scan-'));
}

function put(root: string, rel: string, content: string | Buffer): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

const relLeaks = (root: string): string[] =>
  scanForSecrets(root)
    .leaks.map((f) => path.relative(root, f).split(path.sep).join('/'))
    .sort();

describe('config-check sızıntı taraması', () => {
  it('uzantıya bakmadan .env kopyalarını, günlükleri ve HTML raporları da tarar; asıl .env ve node_modules hariç', () => {
    const root = tempRoot();
    put(root, '.env', `DISCORD_TOKEN=${FAKE_TOKEN}\n`);
    put(root, '.env.local', `DISCORD_TOKEN=${FAKE_TOKEN}\n`);
    put(root, '.env.4242.tmp', `DISCORD_TOKEN=${FAKE_TOKEN}\n`);
    put(root, 'apply.log', `hata ayıklama: ${FAKE_TOKEN}\n`);
    put(root, 'data/reports/rapor.html', `<p>https://discord.com/api/webhooks/1234567890/${WEBHOOK_TOKEN}</p>`);
    put(root, 'data/.env', `DISCORD_TOKEN=${FAKE_TOKEN}\n`);
    put(root, 'node_modules/paket/index.js', `const t = '${FAKE_TOKEN}';`);
    put(root, 'src/temiz.ts', 'export const x = 1;\n');
    expect(relLeaks(root)).toEqual(['.env.4242.tmp', '.env.local', 'apply.log', 'data/.env', 'data/reports/rapor.html']);
  });

  it('Windows PowerShell 5.1 yönlendirmesiyle yazılmış UTF-16 dosyadaki tokenı bulur', () => {
    const root = tempRoot();
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`DISCORD_TOKEN=${FAKE_TOKEN}\r\n`, 'utf16le')]);
    put(root, 'notlar.txt', utf16);
    put(root, 'temiz.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('merhaba\r\n', 'utf16le')]));
    expect(relLeaks(root)).toEqual(['notlar.txt']);
  });

  it('ikili dosyaya gömülü tokenı da bulur', () => {
    const root = tempRoot();
    put(root, 'state.db', Buffer.concat([Buffer.from([0x53, 0x51, 0, 0, 1, 2, 0]), Buffer.from(FAKE_TOKEN, 'latin1'), Buffer.from([0, 0, 9])]));
    put(root, 'logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]));
    expect(relLeaks(root)).toEqual(['state.db']);
  });

  it('bağlantı (junction/symlink) döngüsünde takılmaz ve bağlantıyı izlemez', () => {
    const root = tempRoot();
    put(root, 'a/temiz.txt', 'merhaba');
    const outside = tempRoot();
    put(outside, 'baska-proje.log', FAKE_TOKEN);
    try {
      symlinkSync(root, path.join(root, 'a', 'dongu'), 'junction');
      symlinkSync(outside, path.join(root, 'disari'), 'junction');
    } catch {
      return; // bu sistemde bağlantı oluşturulamıyor
    }
    expect(relLeaks(root)).toEqual([]);
  });
});

// ---------------------------------------------------------------- maskeleme kapsamı

describe('maskeleme: webhook adresi biçimleri ve doğrusal tarama', () => {
  const variants = [
    `https://discord.com/api/webhooks/1234567890/${WEBHOOK_TOKEN}`,
    `http://discord.com/api/webhooks/1234567890/${WEBHOOK_TOKEN}`,
    `discord.com/api/webhooks/1234567890/${WEBHOOK_TOKEN}`,
    `https://DISCORD.COM/api/webhooks/1234567890/${WEBHOOK_TOKEN}`,
    `https://discord.com:443/api/webhooks/1234567890/${WEBHOOK_TOKEN}`,
    `https://canary.discordapp.com/api/v10/webhooks/1234567890/${WEBHOOK_TOKEN}`,
    `https://ptb.discord.com/api/v9/webhooks/1234567890/${WEBHOOK_TOKEN}?wait=true`,
    `/api/v10/webhooks/${sf(123456789, 12345678)}/${WEBHOOK_TOKEN}`,
  ];

  it.each(variants)('%s yazmadan önce yakalanır ve maskelenir', (url) => {
    const text = `Webhook adresi: ${url} (paylaşma)`;
    expect(containsSecret(text)).toBe(true);
    expect(redact(text)).not.toContain(WEBHOOK_TOKEN);
    expect(containsSecret(redact(text))).toBe(false);
  });

  it('webhook olmayan Discord adresleri ve kanal bağlantıları dokunulmadan kalır', () => {
    const text = `Kanal: https://discord.com/channels/${IDS.guild}/${IDS.channels.rules} ve https://discord.gg/abc`;
    expect(containsSecret(text)).toBe(false);
    expect(redact(text)).toBe(text);
  });

  it('bot tokenı nerede geçerse geçsin maskelenir (önek, nokta ve tırnak bitişikliği)', () => {
    for (const text of [`x${FAKE_TOKEN}`, `a.b.${FAKE_TOKEN}`, `"${FAKE_TOKEN}"`, `Bot ${FAKE_TOKEN}`]) {
      expect(containsSecret(text)).toBe(true);
      expect(redact(text)).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789AB');
    }
  });

  it('uzun base64url dizisinde tarama ve maskeleme doğrusal kalır (takılmaz)', () => {
    const blob = 'A'.repeat(200_000);
    const t0 = performance.now();
    expect(containsSecret(blob)).toBe(false);
    expect(redact(blob)).toBe(blob);
    expect(containsSecret(`${blob}.GaBcDe.${'b'.repeat(30)}`)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
});

// ---------------------------------------------------------------- yapılandırma hataları

describe('loadConfig: hata mesajı yanlış yere yapıştırılmış gizli değeri geri yazmaz', () => {
  it('rakam dışı DISCORD_GUILD_ID değeri (ör. Client Secret) mesajda geçmez; rakamlı yazım hatası gösterilir', () => {
    // Yanlış satıra yapıştırılmış bir Client Secret yerine sahte değer: rakam dışı karakterler içerir.
    const pasted = 'NotARealClientSecret-pasted-by-mistake';
    let message = '';
    try {
      loadConfig({ DISCORD_TOKEN: FAKE_TOKEN, DISCORD_GUILD_ID: pasted });
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      message = (err as Error).message;
    }
    expect(message).toMatch(/geçerli bir Discord ID değil/);
    expect(message).not.toContain(pasted);
    expect(message).not.toContain(pasted.slice(0, 8));
    expect(() => loadConfig({ DISCORD_TOKEN: FAKE_TOKEN, DISCORD_GUILD_ID: '12345' })).toThrow(/"12345"/);
  });
});

describe('.env okuma ve yazma: Windows kodlamaları', () => {
  const KEYS = ['DISCORD_TOKEN', 'DISCORD_GUILD_ID', 'EXPECTED_GUILD_NAME'];
  const saved = new Map<string, string | undefined>();

  afterEach(() => {
    for (const k of KEYS) {
      const v = saved.get(k);
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
    saved.clear();
  });

  function freshEnv(): void {
    for (const k of KEYS) {
      saved.set(k, process.env[k]);
      Reflect.deleteProperty(process.env, k);
    }
  }

  const body = (): string => `DISCORD_TOKEN=${FAKE_TOKEN}\r\nDISCORD_GUILD_ID=\r\nEXPECTED_GUILD_NAME=Example Guild\r\n`;
  const encodings: [string, () => Buffer][] = [
    ['UTF-8 BOM (PowerShell 5.1 Set-Content -Encoding UTF8)', () => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body(), 'utf8')])],
    ['UTF-16LE (PowerShell 5.1 > yönlendirmesi)', () => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body(), 'utf16le')])],
  ];

  it.each(encodings)('%s ile kaydedilmiş .env okunur', (_name, bytes) => {
    freshEnv();
    const root = tempRoot();
    put(root, '.env', bytes());
    expect(loadDotEnv(root)).toBe(true);
    const cfg = loadConfig(process.env, { allowMissingGuild: true, root });
    expect(cfg.token).toBe(FAKE_TOKEN);
    expect(cfg.expectedGuildName).toBe('Example Guild');
  });

  it('ortamda zaten tanımlı değer .env ile ezilmez', () => {
    freshEnv();
    const root = tempRoot();
    put(root, '.env', Buffer.from(body(), 'utf8'));
    process.env['EXPECTED_GUILD_NAME'] = 'Ortamdan';
    loadDotEnv(root);
    expect(loadConfig(process.env, { allowMissingGuild: true, root }).expectedGuildName).toBe('Ortamdan');
  });

  it.each(encodings)('health sunucu ID yazarken %s .env dosyasını bozmaz, token satırı aynen kalır', (_name, bytes) => {
    const root = tempRoot();
    const file = path.join(root, '.env');
    put(root, '.env', bytes());
    setEnvValue('DISCORD_GUILD_ID', IDS.guild, file);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('\u0000');
    expect(text.split(/\r?\n/)).toEqual([`DISCORD_TOKEN=${FAKE_TOKEN}`, `DISCORD_GUILD_ID=${IDS.guild}`, 'EXPECTED_GUILD_NAME=Example Guild', '']);
  });
});

// ---------------------------------------------------------------- yedek yolu

describe('loadBackup: index.json içindeki dosya adı yedek klasörü dışına çıkamaz', () => {
  it('"../" içeren kayıt reddedilir', () => {
    const paths = buildPaths(tempRoot());
    const outsideText = JSON.stringify({ guild: { id: IDS.guild, name: 'sahte' } });
    put(paths.data, 'disarida.json', outsideText);
    put(
      paths.backups,
      'index.json',
      JSON.stringify([
        {
          file: '../disarida.json',
          createdAt: '2026-11-16T12:00:00+03:00',
          reason: 'test',
          sha256: sha256(outsideText),
          bytes: outsideText.length,
          guildId: IDS.guild,
          guildName: 'sahte',
          counts: { categories: 0, channels: 0, roles: 0, overwrites: 0, webhooks: null, integrations: null, pinnedMessages: 0 },
          unavailable: [],
        },
      ]),
    );
    expect(() => loadBackup(paths)).toThrow(BackupIntegrityError);
    expect(() => loadBackup(paths, '../disarida.json')).toThrow(BackupIntegrityError);
  });
});
