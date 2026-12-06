import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GuildFeature, GuildOnboardingMode, GuildOnboardingPromptType } from 'discord.js';
import type {
  RESTPatchAPIChannelJSONBody,
  RESTPostAPIGuildRoleJSONBody,
  RESTPutAPIChannelPermissionJSONBody,
  RESTPutAPIGuildOnboardingJSONBody,
} from 'discord.js';
import { describe, expect, it } from 'vitest';
import { MemoryAuditLogger } from '../src/audit/logger.ts';
import { buildPaths, type AppPaths } from '../src/config/env.ts';
import { describeError } from '../src/discord/errors.ts';
import { executePlan } from '../src/executor/execute.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import { compareRoleHierarchy } from '../src/inventory/tree.ts';
import type { Snapshot } from '../src/inventory/types.ts';
import { analyzePlan } from '../src/planner/analyze.ts';
import { computeStateFingerprint } from '../src/planner/fingerprint.ts';
import { collectLookups } from '../src/planner/lookups.ts';
import { parsePlan } from '../src/planner/plan.ts';
import type { DryRunResult, OpAnalysis, PlanBundle, RunJournal, ValidationReport } from '../src/planner/types.ts';
import { buildRollbackPlan } from '../src/rollback/rollback.ts';
import { MemoryMessageRegistry } from '../src/state/messageRegistry.ts';
import { isoLocal } from '../src/util/fs.ts';
import { validateRun } from '../src/validation/validate.ts';
import { discordError, type CallRecord, type FakeDiscordApi } from './fakes/fakeApi.ts';
import { buildFixtureApi, IDS } from './fakes/fixture.ts';
import { before, sf } from './fakes/ids.ts';

/**
 * Yürütücünün Discord'a gerçekte ne gönderdiği (v10 alanları, discord-api-types) ve sahte API'nin
 * gerçekçiliği. Sahte API belgelenmemiş alanı 400 / 50035 ile reddeder; bu yüzden buradaki her uygulama
 * aynı zamanda gövde sözleşmesinin testidir.
 */

const C = IDS.channels;
const K = IDS.categories;
const R = IDS.roles;

// ---------------------------------------------------------------- yardımcılar

interface Harness {
  api: FakeDiscordApi;
  registry: MemoryMessageRegistry;
  logger: MemoryAuditLogger;
  paths: AppPaths;
}

function harness(api: FakeDiscordApi = buildFixtureApi()): Harness {
  return { api, registry: new MemoryMessageRegistry(), logger: new MemoryAuditLogger(), paths: buildPaths(mkdtempSync(path.join(tmpdir(), 'dm-rest-'))) };
}

let planSeq = 0;
function planJson(operations: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  planSeq++;
  return { schemaVersion: 1, id: `2026-11-16_rest-${planSeq}`, title: 'REST sözleşmesi', guildId: IDS.guild, createdAt: '2026-11-16T12:00:00+03:00', operations, ...extra };
}

interface Dry {
  bundle: PlanBundle;
  result: DryRunResult;
}

/** Gerçek planlayıcı: parsePlan, captureSnapshot, collectLookups, analyzePlan. */
async function dryRun(h: Harness, json: unknown): Promise<Dry> {
  const bundle = parsePlan(json, path.join(h.paths.plans, 'plan.json'), h.paths);
  const snapshot = await captureSnapshot(h.api);
  const lookups = await collectLookups(h.api, bundle, snapshot, h.registry);
  return { bundle, result: analyzePlan(bundle, snapshot, lookups) };
}

/** Planlayıcıyı atlayan kuru çalıştırma: yürütücünün kendi savunmasını sınamak için. */
async function bypassDryRun(h: Harness, json: unknown): Promise<Dry> {
  const bundle = parsePlan(json, path.join(h.paths.plans, 'plan.json'), h.paths);
  const snapshot = await captureSnapshot(h.api);
  const lookups = await collectLookups(h.api, bundle, snapshot, h.registry);
  const ops: OpAnalysis[] = bundle.plan.operations.map((op, index) => ({
    index,
    op,
    summary: `${op.op} (adım ${index + 1})`,
    target: { type: 'channel', id: null, name: null },
    current: null,
    desired: {},
    noop: false,
    risk: 'low',
    riskReasons: [],
    requiredPermissions: [],
    blockers: [],
    warnings: [],
    reversibility: 'full',
    rollbackNote: '',
    verification: '',
  }));
  const result: DryRunResult = {
    schemaVersion: 1,
    planId: bundle.plan.id,
    planTitle: bundle.plan.title,
    planFile: bundle.file,
    planHash: bundle.hash,
    confirmCode: bundle.hash.slice(0, 8),
    guildId: snapshot.guild.id,
    guildName: snapshot.guild.name,
    createdAt: isoLocal(),
    stateFingerprint: computeStateFingerprint(bundle, snapshot, lookups),
    ops,
    totals: { ops: ops.length, noop: 0, low: ops.length, medium: 0, high: 0, blocked: 0 },
    highRisk: false,
    problems: [],
    valid: true,
  };
  return { bundle, result };
}

/** CLI apply gibi: taze anlık görüntüyle yürütür. `beforeRun` hata enjeksiyonu için (okumalar bittikten sonra). */
async function apply(h: Harness, dry: Dry, beforeRun?: () => void): Promise<RunJournal> {
  const snapshot = await captureSnapshot(h.api);
  const lookups = await collectLookups(h.api, dry.bundle, snapshot, h.registry);
  beforeRun?.();
  return executePlan({
    api: h.api,
    bundle: dry.bundle,
    dryRun: dry.result,
    snapshot,
    lookups,
    registry: h.registry,
    logger: h.logger,
    paths: h.paths,
    preBackupFile: `2026-11-16_120000_${IDS.guild}.json`,
    confirmCode: dry.result.confirmCode,
    allowHighRisk: true,
  });
}

async function validate(h: Harness, run: RunJournal, dry: Dry): Promise<ValidationReport> {
  h.api.lockWrites();
  return validateRun({ api: h.api, journal: run, snapshot: await captureSnapshot(h.api), registry: h.registry, contents: dry.bundle.contents });
}

/** Geri alma planı JSON'dan geçirilip gerçek planlayıcıyla kuru çalıştırılır ve uygulanır. */
async function rollback(h: Harness, run: RunJournal): Promise<RunJournal> {
  const build = buildRollbackPlan(run, new Date());
  const dry = await dryRun(h, JSON.parse(JSON.stringify(build.plan)) as unknown);
  expect(dry.result.problems).toEqual([]);
  expect(dry.result.ops.flatMap((o) => o.blockers)).toEqual([]);
  return apply(h, dry);
}

function structure(s: Snapshot): unknown {
  return { guild: s.guild, roles: s.roles, channels: s.channels.map(({ lastMessageId: _ignored, ...rest }) => rest), webhooks: s.webhooks, onboarding: s.onboarding };
}

const sent = (h: Harness, method: string): CallRecord[] => h.api.mutationCalls.filter((c) => c.method === method);

const overwritesOf = (h: Harness, id: string): unknown => structuredClone(h.api.channel(id)?.permission_overwrites);

// ---------------------------------------------------------------- PATCH /channels/{id}

describe('PATCH /channels/{id}: lockPermissions', () => {
  it('lock_permissions gönderilmez; kategorinin izinleri permission_overwrites ile açıkça yazılır ve geri alma birebir döner', async () => {
    const h = harness();
    const original = structure(await captureSnapshot(h.api));
    const officers = overwritesOf(h, K.officers);

    const inPlace = await apply(h, await dryRun(h, planJson([{ op: 'channel.update', id: C.officerLogs, set: { lockPermissions: true } }])));
    expect(inPlace.status).toBe('completed');
    const move = await apply(h, await dryRun(h, planJson([{ op: 'channel.update', id: C.chat, set: { parentId: K.officers, lockPermissions: true } }])));
    expect(move.status).toBe('completed');

    const bodies = sent(h, 'modifyChannel').map((c) => c.args[1]);
    expect(bodies).toEqual([{ permission_overwrites: officers }, { parent_id: K.officers, permission_overwrites: officers }]);
    expect(overwritesOf(h, C.officerLogs)).toEqual(officers);
    expect(h.api.channel(C.chat)).toMatchObject({ parent_id: K.officers, permission_overwrites: officers });

    expect((await rollback(h, move)).status).toBe('completed');
    expect((await rollback(h, inPlace)).status).toBe('completed');
    expect(structure(await captureSnapshot(h.api))).toEqual(original);
  });

  it('sahte API belgelenmemiş alanı reddeder: lock_permissions izinleri sessizce eşitlemez, taşıma izinlere dokunmaz', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    const before = structuredClone(api.channel(C.chat));
    const body = { parent_id: K.officers, lock_permissions: true } as unknown as RESTPatchAPIChannelJSONBody;
    const err = await api.modifyChannel(C.chat, body, 'test').catch((e: unknown) => e);
    expect(describeError(err)).toContain('lock_permissions: belgelenmemiş alan');
    expect(api.channel(C.chat)).toEqual(before);

    await api.modifyChannel(C.chat, { parent_id: K.officers }, 'test');
    expect(api.channel(C.chat)).toMatchObject({ parent_id: K.officers, permission_overwrites: before?.permission_overwrites });
  });
});

// ---------------------------------------------------------------- PATCH /guilds/{id}/channels

describe('PATCH /guilds/{id}/channels: kanal sırası', () => {
  it('kategori değişmeden lockPermissions: lock_permissions gönderilmez, izinler açıkça eşitlenir (Discord yalnız taşımada eşitler)', async () => {
    const h = harness();
    h.api.strictLockPermissions = true;
    const original = structure(await captureSnapshot(h.api));
    const officers = overwritesOf(h, K.officers);
    const dry = await dryRun(h, planJson([{ op: 'channel.positions', items: [{ id: C.officerLogs, position: 1, parentId: K.officers, lockPermissions: true }] }]));
    expect(dry.result.valid).toBe(true);

    const run = await apply(h, dry);
    expect(run.status).toBe('completed');
    expect(sent(h, 'setChannelPositions').map((c) => c.args[0])).toEqual([[{ id: C.officerLogs, position: 1, parent_id: K.officers }]]);
    expect(sent(h, 'modifyChannel').map((c) => [c.args[0], c.args[1]])).toEqual([[C.officerLogs, { permission_overwrites: officers }]]);
    expect(overwritesOf(h, C.officerLogs)).toEqual(officers);
    expect(run.steps[0]?.inverse).toEqual([{ op: 'overwrite.delete', channelId: C.officerLogs, target: '@everyone' }]);
    expect((await validate(h, run, dry)).ok).toBe(true);

    expect((await rollback(h, run)).status).toBe('completed');
    expect(structure(await captureSnapshot(h.api))).toEqual(original);
  });

  it('başka kategoriye taşımada lock_permissions parent_id ile gider; geri alma eski kategori, sıra ve izinleri yazar', async () => {
    const h = harness();
    h.api.strictLockPermissions = true;
    const original = structure(await captureSnapshot(h.api));
    const dry = await dryRun(h, planJson([{ op: 'channel.positions', items: [{ id: C.chat, position: 2, parentId: K.officers, lockPermissions: true }] }]));
    const run = await apply(h, dry);
    expect(run.status).toBe('completed');
    expect(sent(h, 'setChannelPositions').map((c) => c.args[0])).toEqual([[{ id: C.chat, position: 2, parent_id: K.officers, lock_permissions: true }]]);
    expect(sent(h, 'modifyChannel')).toEqual([]);
    expect(h.api.channel(C.chat)).toMatchObject({ parent_id: K.officers, position: 2, permission_overwrites: overwritesOf(h, K.officers) });
    expect((await validate(h, run, dry)).ok).toBe(true);
    expect((await rollback(h, run)).status).toBe('completed');
    expect(structure(await captureSnapshot(h.api))).toEqual(original);
  });

  it('parentId olmadan lockPermissions yürütücüye ulaşırsa hiçbir istek gönderilmeden reddedilir (sessiz "uygulandı" yok)', async () => {
    const h = harness();
    const run = await apply(h, await bypassDryRun(h, planJson([{ op: 'channel.positions', items: [{ id: C.officerLogs, position: 1, lockPermissions: true }] }])));
    expect(run.status).toBe('failed');
    expect(run.steps[0]?.error).toContain('channel.update');
    expect(h.api.mutationCalls).toEqual([]);
  });

  it('sıra uygulandıktan sonra son durum okunamazsa adım kısmi kalır, ters işlem kaydedilir ve geri alma eski sırayı yazar', async () => {
    const h = harness();
    const original = structure(await captureSnapshot(h.api));
    const dry = await dryRun(h, planJson([{ op: 'channel.positions', items: [{ id: C.guides, position: 4 }, { id: C.lfg, position: 1 }] }]));
    expect(dry.result.valid).toBe(true);
    // İşlem içindeki ilk okuma geçer, PATCH uygulanır, ikinci okuma 500 alır.
    const run = await apply(h, dry, () => h.api.failNext('getChannels', discordError(500, 0, 'Internal Server Error', 'GET', `/guilds/${IDS.guild}/channels`), 1, 1));
    expect(h.api.channel(C.guides)?.position).toBe(4);
    expect(run.status).toBe('partial');
    const step = run.steps[0];
    expect(step?.status).toBe('failed');
    expect(step?.error).toMatch(/^Kanal sırası değişti ama son durum okunamadı: HTTP 500/);
    expect(step?.reversibility).toBe('partial');
    expect(step?.inverse).toEqual([{ op: 'channel.positions', items: [{ id: C.guides, position: 1 }, { id: C.lfg, position: 4 }] }]);

    expect((await rollback(h, run)).status).toBe('completed');
    expect(structure(await captureSnapshot(h.api))).toEqual(original);
  });

  it('sahte API sırayı bütün olarak uygular: bilinmeyen kanal varsa hiçbir kanal yer değiştirmez', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    const err = await api
      .setChannelPositions(
        [
          { id: C.guides, position: 9 },
          { id: before(sf(7)), position: 0 },
        ],
        'test',
      )
      .catch((e: unknown) => e);
    expect(describeError(err)).toMatch(/Kanal bulunamadı/);
    expect(api.channel(C.guides)?.position).toBe(1);
  });
});

// ---------------------------------------------------------------- roller: eşit position

describe('roller: eşit position (şablonla kurulan sunucularda rollerin çoğu position 1)', () => {
  it('POST /roles yeni rolü position 1e koyar ve diğer rollerin position değerini değiştirmez; eşitlikte eski rol üstte', async () => {
    const h = harness();
    const before = new Map(h.api.state.roles.map((r) => [r.id, r.position]));
    const run = await apply(h, await dryRun(h, planJson([{ op: 'role.create', ref: 'raidteam', name: 'Raid Team', permissions: [] }])));
    const id = run.refs['raidteam'] ?? '';
    expect(h.api.role(id)?.position).toBe(1);
    expect(h.api.state.roles.filter((r) => r.id !== id).map((r) => [r.id, r.position])).toEqual([...before.entries()]);
    const order = [...h.api.state.roles].sort(compareRoleHierarchy).map((r) => r.id);
    expect(order.slice(-3)).toEqual([R.recruit, id, IDS.guild]);
  });

  it('eşit position grubundan taşınan rol geri alınınca sıra ve position değerleri birebir geri gelir', async () => {
    const h = harness();
    for (const id of [R.raidLeader, R.member, R.pvp, R.pve, R.booster, R.muted, R.recruit]) {
      const role = h.api.role(id);
      if (role) role.position = 1;
    }
    const original = structure(await captureSnapshot(h.api));
    const order = (): string[] => [...h.api.state.roles].sort(compareRoleHierarchy).map((r) => r.id);
    const startOrder = order();
    const dry = await dryRun(h, planJson([{ op: 'role.positions', items: [{ id: R.raidLeader, position: 2 }] }]));
    expect(dry.result.valid).toBe(true);
    const run = await apply(h, dry);
    expect(run.status).toBe('completed');
    expect(order().indexOf(R.raidLeader)).toBeLessThan(order().indexOf(R.recruit));
    expect(run.steps[0]?.inverse).toEqual([{ op: 'role.positions', items: [{ id: R.raidLeader, position: 1 }] }]);
    expect((await rollback(h, run)).status).toBe('completed');
    expect(order()).toEqual(startOrder);
    expect(structure(await captureSnapshot(h.api))).toEqual(original);
  });
});

// ---------------------------------------------------------------- PUT /guilds/{id}/onboarding

const PROMPT_ID = sf(91, 1);
const PVP_OPTION = sf(91, 2);
const PVE_OPTION = sf(91, 3);

/** Topluluk sunucusu ve Discord'un GET yanıtı biçiminde (emoji nesnesiyle) mevcut bir soru. */
function communityApi(): FakeDiscordApi {
  const api = buildFixtureApi();
  api.state.guild.features = [GuildFeature.Community];
  api.state.guild.rules_channel_id = C.rules;
  api.state.guild.public_updates_channel_id = C.officerChat;
  api.state.onboarding = {
    guild_id: IDS.guild,
    enabled: false,
    mode: GuildOnboardingMode.OnboardingDefault,
    default_channel_ids: [C.chat],
    prompts: [
      {
        id: PROMPT_ID,
        title: 'Ne oynuyorsun?',
        type: GuildOnboardingPromptType.MultipleChoice,
        single_select: false,
        required: false,
        in_onboarding: true,
        options: [
          { id: PVP_OPTION, title: 'PvP', description: null, role_ids: [R.pvp], channel_ids: [C.pvpBg], emoji: { id: null, name: '🗡' } },
          { id: PVE_OPTION, title: 'PvE', description: 'Raid ve dungeon', role_ids: [R.pve], channel_ids: [], emoji: { id: null, name: '🐉' } },
        ],
      },
    ],
  };
  return api;
}

describe('PUT /guilds/{id}/onboarding', () => {
  it('soru başlığı değişince eski soru ve seçenek kimlikleri kaybolur: geri alma kısmi işaretlenir', async () => {
    const h = harness(communityApi());
    const dry = await dryRun(
      h,
      planJson([{ op: 'onboarding.set', prompts: [{ title: 'Hangi içeriği oynuyorsun?', options: [{ title: 'PvP', roleIds: [R.pvp] }, { title: 'PvE', roleIds: [R.pve] }] }] }]),
    );
    expect(dry.result.valid).toBe(true);
    const run = await apply(h, dry);
    expect(run.status).toBe('completed');
    const ids = h.api.state.onboarding.prompts.flatMap((p) => [p.id, ...p.options.map((o) => o.id)]);
    expect(ids).not.toContain(PROMPT_ID);
    expect(ids).not.toContain(PVP_OPTION);
    expect(run.steps[0]?.reversibility).toBe('partial');
    expect(buildRollbackPlan(run, new Date()).plan.operations[0]?.note).toContain('kısmi geri alma');
  });

  it('yalnız varsayılan kanallar ve mod değişince soru ve seçenek kimlikleri ile emoji korunur; gövdede emoji nesnesi yok', async () => {
    const h = harness(communityApi());
    const dry = await dryRun(h, planJson([{ op: 'onboarding.set', defaultChannelIds: [C.chat, C.gameChat] }, { op: 'onboarding.set', mode: 1 }]));
    expect(dry.result.valid).toBe(true);
    const run = await apply(h, dry);
    expect(run.status).toBe('completed');
    expect(run.steps.map((s) => s.reversibility)).toEqual(['full', 'full']);

    const bodies = sent(h, 'modifyOnboarding').map((c) => c.args[0] as RESTPutAPIGuildOnboardingJSONBody);
    expect(bodies.flatMap((b) => (b.prompts ?? []).flatMap((p) => p.options)).filter((o) => 'emoji' in o)).toEqual([]);
    expect(bodies[1]?.prompts?.[0]?.options.map((o) => [o.id, o.emoji_name])).toEqual([
      [PVP_OPTION, '🗡'],
      [PVE_OPTION, '🐉'],
    ]);
    const ob = h.api.state.onboarding;
    expect(ob).toMatchObject({ mode: 1, default_channel_ids: [C.chat, C.gameChat] });
    expect(ob.prompts.map((p) => [p.id, p.options.map((o) => [o.id, o.emoji.name])])).toEqual([
      [
        PROMPT_ID,
        [
          [PVP_OPTION, '🗡'],
          [PVE_OPTION, '🐉'],
        ],
      ],
    ]);
  });

  it('aynı başlıklı iki soru ya da seçenek aynı kimliği paylaşmaz (Discord isteği reddeder)', async () => {
    const h = harness(communityApi());
    const dry = await bypassDryRun(
      h,
      planJson([
        {
          op: 'onboarding.set',
          prompts: [
            { title: 'Ne oynuyorsun?', options: [{ title: 'PvP', roleIds: [R.pvp] }, { title: 'PvP', roleIds: [R.pvp], channelIds: [C.pvpBg] }] },
            { title: 'Ne oynuyorsun?', options: [{ title: 'PvE', roleIds: [R.pve] }] },
          ],
        },
      ]),
    );
    const run = await apply(h, dry);
    expect(run.steps[0]?.error).toBeNull();
    expect(run.status).toBe('completed');
    const body = sent(h, 'modifyOnboarding')[0]?.args[0] as RESTPutAPIGuildOnboardingJSONBody;
    const promptIds = (body.prompts ?? []).map((p) => p.id);
    expect(promptIds[0]).toBe(PROMPT_ID);
    expect(new Set(promptIds).size).toBe(2);
    expect(body.prompts?.[0]?.options.map((o) => o.id)).toEqual([PVP_OPTION, undefined]);
  });

  it('sahte API: soru kimliği yeni soruda da zorunlu, yeni kimliği Discord verir; seçenekte emoji nesnesi reddedilir', async () => {
    const api = communityApi();
    api.unlockWrites('test');
    const put = (body: unknown): Promise<unknown> => api.modifyOnboarding(body as RESTPutAPIGuildOnboardingJSONBody, 'test').catch((e: unknown) => e);
    expect(describeError(await put({ prompts: [{ title: 'Sınıf', options: [{ title: 'Mage', role_ids: [R.pve] }] }] }))).toContain('prompts.0.id: kimlik zorunlu');
    expect(describeError(await put({ prompts: [{ id: PROMPT_ID, title: 'Sınıf', options: [{ title: 'Mage', role_ids: [R.pve], emoji: { name: '🔥' } }] }] }))).toContain(
      'prompts.0.options.0.emoji: belgelenmemiş alan',
    );
    await put({ prompts: [{ id: sf(92, 1), title: 'Sınıf', options: [{ title: 'Mage', role_ids: [R.pve], emoji_name: '🔥' }] }] });
    const prompt = api.state.onboarding.prompts[0];
    expect(prompt?.id).not.toBe(sf(92, 1));
    expect(prompt?.options[0]?.emoji).toEqual({ id: null, name: '🔥' });
  });
});

// ---------------------------------------------------------------- PATCH /guilds/{id}/welcome-screen

describe('PATCH /guilds/{id}/welcome-screen', () => {
  it('enabled sunucu özelliklerinde WELCOME_SCREEN_ENABLED olarak görünür; kapatmanın ters işlemi yeniden açar', async () => {
    const h = harness(communityApi());
    const on = await apply(
      h,
      await dryRun(h, planJson([{ op: 'welcome-screen.set', enabled: true, description: 'Hoş geldin', welcomeChannels: [{ channelId: C.rules, description: 'Önce kuralları oku', emojiName: '📜' }] }])),
    );
    expect(on.status).toBe('completed');
    expect(h.api.state.guild.features).toContain(GuildFeature.WelcomeScreenEnabled);
    expect(on.steps[0]?.inverse).toEqual([{ op: 'welcome-screen.set', enabled: false, description: null, welcomeChannels: [] }]);

    const off = await apply(h, await dryRun(h, planJson([{ op: 'welcome-screen.set', enabled: false }])));
    expect(off.status).toBe('completed');
    expect(h.api.state.guild.features).not.toContain(GuildFeature.WelcomeScreenEnabled);
    expect(off.steps[0]?.inverse).toEqual([{ op: 'welcome-screen.set', enabled: true }]);
  });
});

// ---------------------------------------------------------------- gövde sözleşmesi

describe('istek gövdeleri: yalnız Discord v10 alanları', () => {
  it('her işlem türünün gövdesi belgelenmiş alanlarla gider; bahsetme, renk, izin türü ve sunucu alanları doğru adla', async () => {
    const h = harness();
    const dry = await bypassDryRun(
      h,
      planJson([
        {
          op: 'channel.create',
          ref: 'arsiv',
          name: 'Duyuru Arşivi',
          type: 'text',
          parentId: K.community,
          topic: 'Eski duyurular',
          rateLimitPerUser: 10,
          position: 5,
          permissionOverwrites: [
            { target: '@everyone', deny: ['SendMessages'] },
            { target: R.officer, allow: ['SendMessages'] },
          ],
        },
        { op: 'channel.create', name: 'Raid Ses', type: 'voice', parentId: K.voice, bitrate: 64000, userLimit: 25 },
        { op: 'channel.update', id: C.chat, set: { name: 'Sohbet', topic: 'Genel sohbet', rateLimitPerUser: 5, nsfw: false } },
        { op: 'channel.update', id: C.raidVoice, set: { bitrate: 96000, userLimit: 20 } },
        { op: 'overwrite.set', channelId: C.media, target: R.muted, deny: ['SendMessages', 'AddReactions'] },
        { op: 'overwrite.set', channelId: C.media, target: IDS.owner, type: 'member', allow: ['ManageMessages'] },
        { op: 'channel.positions', items: [{ id: C.screenshots, position: 2 }, { id: C.media, position: 1 }] },
        { op: 'role.create', ref: 'raidteam', name: 'Raid Team', color: '#a335ee', hoist: true, mentionable: true, permissions: ['Connect'] },
        { op: 'role.update', id: R.member, set: { name: 'Üye', color: '#2ecc71', hoist: true, permissions: ['ViewChannel'] } },
        { op: 'role.positions', items: [{ id: R.pve, position: 5 }, { id: R.pvp, position: 4 }] },
        {
          op: 'message.send',
          key: 'arsiv.giris',
          channelId: '$ref:arsiv',
          content: 'Arşiv açıldı @everyone',
          embeds: [{ title: 'Bilgi', description: 'Ayrıntılar', url: 'https://example.com/bilgi', color: '#c9a227', fields: [{ name: 'Kural', value: 'Saygı', inline: true }], footer: { text: 'Example Guild' } }],
          pin: true,
          allowMentions: { everyone: true, roles: [R.officer] },
        },
        { op: 'message.edit', channelId: '$ref:arsiv', key: 'arsiv.giris', content: 'Arşiv açıldı' },
        { op: 'webhook.create', ref: 'kanca', channelId: C.announcements, name: 'Yama Notları' },
        { op: 'webhook.update', id: sf(81, 1), set: { name: 'Patch', channelId: C.chat } },
        {
          op: 'guild.update',
          set: { description: 'Oyun topluluğu', systemChannelId: C.chat, systemChannelFlags: 4, afkChannelId: C.afk, afkTimeout: 900, verificationLevel: 2, preferredLocale: 'tr' },
        },
      ]),
    );
    const run = await apply(h, dry);
    expect(run.steps.filter((s) => s.error).map((s) => [s.index, s.error])).toEqual([]);
    expect(run.status).toBe('completed');

    expect(sent(h, 'createChannel')[0]?.args[0]).toEqual({
      name: 'duyuru-arşivi',
      type: 0,
      parent_id: K.community,
      topic: 'Eski duyurular',
      rate_limit_per_user: 10,
      position: 5,
      permission_overwrites: [
        { id: IDS.guild, type: 0, allow: '0', deny: '2048' },
        { id: R.officer, type: 0, allow: '2048', deny: '0' },
      ],
    });
    expect(sent(h, 'createChannel')[1]?.args[0]).toEqual({ name: 'Raid Ses', type: 2, parent_id: K.voice, bitrate: 64000, user_limit: 25 });
    expect(sent(h, 'setChannelOverwrite')[1]?.args[2]).toEqual({ type: 1, allow: '8192', deny: '0' });
    expect(sent(h, 'createRole')[0]?.args[0]).toEqual({
      permissions: '1048576',
      name: 'Raid Team',
      colors: { primary_color: 0xa335ee, secondary_color: null, tertiary_color: null },
      hoist: true,
      mentionable: true,
    });
    expect(sent(h, 'createMessage')[0]?.args[1]).toMatchObject({ allowed_mentions: { parse: ['everyone'], roles: [R.officer] } });
    expect(sent(h, 'editMessage')[0]?.args[2]).toEqual({ content: 'Arşiv açıldı' });
    expect(sent(h, 'modifyGuild')[0]?.args[0]).toEqual({
      description: 'Oyun topluluğu',
      system_channel_id: C.chat,
      system_channel_flags: 4,
      afk_channel_id: C.afk,
      afk_timeout: 900,
      verification_level: 2,
      preferred_locale: 'tr',
    });
    // Token hiçbir kayda girmez.
    expect(JSON.stringify(run)).not.toContain('token');
  });

  it('sahte API: bigint gövde REST katmanındaki gibi istek çıkmadan hata verir; yetki bitleri ondalık string olmalı', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    await expect(api.createRole({ name: 'x', permissions: 8n } as unknown as RESTPostAPIGuildRoleJSONBody, 'test')).rejects.toThrow(TypeError);
    const err = await api.setChannelOverwrite(C.chat, R.member, { type: 0, allow: 1024 } as unknown as RESTPutAPIChannelPermissionJSONBody, 'test').catch((e: unknown) => e);
    expect(describeError(err)).toContain('allow: yetki bit dizisi ondalık string olmalı');
    expect(api.channel(C.chat)?.permission_overwrites).toEqual([]);
  });
});
