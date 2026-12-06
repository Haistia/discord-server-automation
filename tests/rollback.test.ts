import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryAuditLogger } from '../src/audit/logger.ts';
import { buildPaths, type AppPaths } from '../src/config/env.ts';
import { executePlan } from '../src/executor/execute.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import type { Snapshot } from '../src/inventory/types.ts';
import { computeStateFingerprint } from '../src/planner/fingerprint.ts';
import { PlanSchema, type Plan, type PlanInput } from '../src/planner/schema.ts';
import type { DryRunResult, OpAnalysis, PlanBundle, PlanLookups, RunJournal, RunStep } from '../src/planner/types.ts';
import { buildRollbackPlan } from '../src/rollback/rollback.ts';
import { MemoryMessageRegistry } from '../src/state/messageRegistry.ts';
import { isoLocal, sha256, stableStringify } from '../src/util/fs.ts';
import { discordError, type FakeDiscordApi } from './fakes/fakeApi.ts';
import { buildFixtureApi, IDS } from './fakes/fixture.ts';

const C = IDS.channels;
const K = IDS.categories;
const R = IDS.roles;

// ---------------------------------------------------------------- yardımcılar (planlayıcıdan bağımsız)

type PlanSpec = Pick<PlanInput, 'operations'> & Partial<Omit<PlanInput, 'operations'>>;

interface Harness {
  api: FakeDiscordApi;
  registry: MemoryMessageRegistry;
  logger: MemoryAuditLogger;
  paths: AppPaths;
}

function harness(): Harness {
  return {
    api: buildFixtureApi(),
    registry: new MemoryMessageRegistry(),
    logger: new MemoryAuditLogger(),
    paths: buildPaths(mkdtempSync(path.join(tmpdir(), 'dm-rollback-'))),
  };
}

function bundleOf(plan: Plan): PlanBundle {
  const contents: Record<string, string> = {};
  return { plan, file: `${plan.id}.json`, contents, hash: sha256(stableStringify({ plan, contents })) };
}

function dryRunOf(bundle: PlanBundle, snapshot: Snapshot, lookups: PlanLookups, noop: number[]): DryRunResult {
  const ops: OpAnalysis[] = bundle.plan.operations.map((op, index) => ({
    index,
    op,
    summary: `${op.op} (adım ${index + 1})`,
    target: { type: 'channel', id: null, name: null },
    current: null,
    desired: {},
    noop: noop.includes(index),
    risk: 'low',
    riskReasons: [],
    requiredPermissions: [],
    blockers: [],
    warnings: [],
    reversibility: 'full',
    rollbackNote: '',
    verification: '',
  }));
  return {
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
    totals: { ops: ops.length, noop: noop.length, low: ops.length, medium: 0, high: 0, blocked: 0 },
    highRisk: false,
    problems: [],
    valid: true,
  };
}

/** Planı (değişiklik ya da geri alma) taze snapshot ile kuru çalıştırıp sahte sunucuya uygular. */
async function apply(h: Harness, plan: Plan, noop: number[] = []): Promise<RunJournal> {
  const bundle = bundleOf(plan);
  const snapshot = await captureSnapshot(h.api);
  const lookups: PlanLookups = { messages: {}, registry: Object.fromEntries(h.registry.all().map((e) => [e.key, e])) };
  const dryRun = dryRunOf(bundle, snapshot, lookups, noop);
  return executePlan({
    api: h.api,
    bundle,
    dryRun,
    snapshot,
    lookups,
    registry: h.registry,
    logger: h.logger,
    paths: h.paths,
    preBackupFile: `2026-11-16_120000_${IDS.guild}.json`,
    confirmCode: dryRun.confirmCode,
    allowHighRisk: true,
  });
}

function planOf(spec: PlanSpec): Plan {
  return PlanSchema.parse({ schemaVersion: 1, id: '2026-11-16_kurulum', title: 'Kurulum planı', guildId: IDS.guild, createdAt: isoLocal(), ...spec });
}

/** Karşılaştırılabilir sunucu yapısı. lastMessageId mesaj silinse de geri dönmediği için dışarıda. */
function structure(s: Snapshot): unknown {
  return {
    guild: s.guild,
    roles: s.roles,
    channels: s.channels.map(({ lastMessageId: _ignored, ...rest }) => rest),
    pins: s.pins,
    webhooks: s.webhooks,
    onboarding: s.onboarding,
  };
}

const NOW = new Date(2026, 10, 16, 15, 30, 0);

// ---------------------------------------------------------------- uçtan uca geri alma

describe('buildRollbackPlan + executePlan', () => {
  it('yeniden adlandırma, oluşturma, izin ve mesaj geri alınınca sunucu ilk haline döner', async () => {
    const h = harness();
    const original = structure(await captureSnapshot(h.api));
    const forward = await apply(
      h,
      planOf({
        operations: [
          { op: 'channel.update', id: C.rules, set: { name: 'Kurallar', topic: 'Sunucu kuralları' } },
          { op: 'channel.create', ref: 'arsiv', name: 'Duyuru Arşivi', type: 'text', parentId: K.welcome },
          { op: 'overwrite.set', channelId: C.rules, target: '@everyone', deny: ['SendMessages', 'AddReactions'] },
          { op: 'overwrite.set', channelId: '$ref:arsiv', target: R.member, allow: ['ViewChannel'], deny: ['SendMessages'] },
          { op: 'message.send', key: 'kurallar.ozet', channelId: C.rules, content: 'Kurallar: saygı, spam yok.', pin: true },
          { op: 'message.send', key: 'arsiv.giris', channelId: '$ref:arsiv', content: 'Arşiv kanalı açıldı.' },
        ],
      }),
    );
    expect(forward.status).toBe('completed');
    const archiveId = forward.refs['arsiv'] ?? '';
    expect(h.api.channel(C.rules)?.name).toBe('kurallar');
    expect(h.api.channel(archiveId)?.permission_overwrites).toHaveLength(1);
    expect(structure(await captureSnapshot(h.api))).not.toEqual(original);

    const build = buildRollbackPlan(forward, NOW);
    expect(build.irreversible).toEqual([]);
    expect(build.skipped).toEqual([]);
    expect(build.plan).toMatchObject({
      schemaVersion: 1,
      kind: 'rollback',
      rollbackOf: forward.runId,
      author: 'tool',
      acknowledge: [],
      guildId: IDS.guild,
      title: 'Geri alma: Kurulum planı',
    });
    expect(build.plan.id).toMatch(/^2026-11-16_geri-al-kurulum-\d{6}$/);
    // Ters sıra: önce mesajlar silinir, en son yeniden adlandırma geri alınır; hiçbir yerde $ref yok.
    expect(build.plan.operations.map((o) => o.op)).toEqual([
      'message.delete',
      'message.delete',
      'overwrite.delete',
      'overwrite.set',
      'channel.delete',
      'channel.update',
    ]);
    expect(JSON.stringify(build.plan.operations)).not.toContain('$ref');
    expect(build.plan.operations.at(-1)).toMatchObject({ op: 'channel.update', id: C.rules, set: { name: 'rules', topic: null } });
    expect(build.plan.operations[3]).toMatchObject({ op: 'overwrite.set', channelId: C.rules, target: '@everyone', allow: [], deny: ['SendMessages'] });
    expect(build.plan.operations[0]?.note).toMatch(/^Geri alma: #6 /);

    const back = await apply(h, build.plan);
    expect(back.status).toBe('completed');
    expect(back.kind).toBe('rollback');
    expect(back.rollbackOf).toBe(forward.runId);
    expect(structure(await captureSnapshot(h.api))).toEqual(original);
    expect(h.api.channel(archiveId)).toBeUndefined();
    expect(h.api.state.messages[C.rules]?.map((m) => m.author.id)).toEqual([IDS.owner]);
    expect(h.registry.all()).toEqual([]);
  });

  it('lockPermissions ile eşitlenen ve kategoriye taşınan kanalların izinleri birebir geri gelir', async () => {
    const h = harness();
    const original = structure(await captureSnapshot(h.api));
    const forward = await apply(
      h,
      planOf({
        operations: [
          { op: 'channel.update', id: C.officerLogs, set: { lockPermissions: true } },
          { op: 'channel.update', id: C.chat, set: { parentId: K.officers, lockPermissions: true } },
        ],
      }),
    );
    expect(forward.status).toBe('completed');
    const officers = h.api.channel(K.officers)?.permission_overwrites;
    expect(h.api.channel(C.officerLogs)?.permission_overwrites).toEqual(officers);
    expect(h.api.channel(C.chat)).toMatchObject({ parent_id: K.officers, permission_overwrites: officers });
    expect(forward.steps[0]?.inverse).toEqual([{ op: 'overwrite.delete', channelId: C.officerLogs, target: '@everyone' }]);
    expect(forward.steps[1]?.inverse).toEqual([
      { op: 'channel.update', id: C.chat, set: { parentId: K.community } },
      { op: 'overwrite.delete', channelId: C.chat, target: '@everyone' },
      { op: 'overwrite.delete', channelId: C.chat, target: R.officer },
    ]);

    const back = await apply(h, buildRollbackPlan(forward, NOW).plan);
    expect(back.status).toBe('completed');
    expect(structure(await captureSnapshot(h.api))).toEqual(original);
  });

  it('sunucu ayarları, onboarding ve karşılama ekranı önceki haline döner', async () => {
    const h = harness();
    const guildBefore = structuredClone(h.api.state.guild);
    const onboardingBefore = structuredClone(h.api.state.onboarding);
    const forward = await apply(
      h,
      planOf({
        operations: [
          { op: 'guild.update', set: { preferredLocale: 'tr', description: 'Oyun topluluğu', systemChannelId: C.announcements } },
          {
            op: 'onboarding.set',
            prompts: [
              {
                title: 'Ne oynuyorsun?',
                options: [
                  { title: 'PvP', roleIds: [R.pvp], channelIds: [C.pvpBg] },
                  { title: 'PvE', roleIds: [R.pve], emojiName: '🐉' },
                ],
              },
            ],
          },
          {
            op: 'welcome-screen.set',
            enabled: true,
            description: 'Example Guild sunucusuna hoş geldin',
            welcomeChannels: [{ channelId: C.rules, description: 'Önce kuralları oku' }],
          },
        ],
      }),
    );
    expect(forward.status).toBe('completed');
    expect(h.api.state.guild).toMatchObject({ preferred_locale: 'tr', system_channel_id: C.announcements });
    expect(h.api.state.onboarding.prompts[0]?.options.map((o) => o.role_ids)).toEqual([[R.pvp], [R.pve]]);
    expect(forward.steps[0]?.inverse).toEqual([{ op: 'guild.update', set: { preferredLocale: 'en-US', description: null, systemChannelId: C.hello } }]);
    expect(forward.steps[1]?.inverse).toEqual([{ op: 'onboarding.set', enabled: false, mode: 0, defaultChannelIds: [], prompts: [] }]);
    // Açık/kapalı bilgisi sunucu özelliklerinden okunur. Önceden ekran yoktu: geri dönüşte boş bir ekran kalır, bu yüzden kısmi.
    expect(forward.steps[2]?.inverse).toEqual([{ op: 'welcome-screen.set', enabled: false, description: null, welcomeChannels: [] }]);
    expect(forward.steps[2]?.reversibility).toBe('partial');

    const build = buildRollbackPlan(forward, NOW);
    const back = await apply(h, build.plan);
    expect(back.status).toBe('completed');
    expect(h.api.state.guild).toEqual(guildBefore);
    expect(h.api.state.onboarding).toEqual(onboardingBefore);
    expect(h.api.state.welcomeScreen).toEqual({ description: null, welcome_channels: [] });
  });
});

// ---------------------------------------------------------------- listeler ve hatalar

describe('buildRollbackPlan: geri alınamayan ve atlanan adımlar', () => {
  it('silme adımları geri alınamaz listesine girer, diğerleri ters sırada plana eklenir', async () => {
    const h = harness();
    const ownerMessageId = h.api.state.messages[C.announcements]?.[0]?.id ?? '';
    const forward = await apply(
      h,
      planOf({
        operations: [
          { op: 'channel.update', id: C.chat, set: { name: 'sohbet' } },
          { op: 'channel.delete', id: C.media },
          { op: 'role.delete', id: R.recruit },
          { op: 'message.delete', channelId: C.announcements, messageId: ownerMessageId },
          { op: 'channel.update', id: C.screenshots, set: { name: 'ekran-goruntuleri' } },
        ],
      }),
    );
    expect(forward.status).toBe('completed');
    expect(forward.steps[1]?.before).toMatchObject({ id: C.media, name: 'media' });
    // Başkasının mesajı silinirken içeriği kayda girmez.
    expect(forward.steps[3]?.before).toMatchObject({ id: ownerMessageId, authorIsSelf: false });
    expect(forward.steps[3]?.before).not.toHaveProperty('content');

    const build = buildRollbackPlan(forward, NOW);
    expect(build.irreversible.map((i) => i.index)).toEqual([3, 2, 1]);
    expect(build.irreversible.map((i) => i.reason)).toEqual([
      expect.stringMatching(/Silinen mesaj geri getirilemez/) as unknown,
      expect.stringMatching(/Silinen rol geri getirilemez/) as unknown,
      expect.stringMatching(/Silinen kanal geri getirilemez/) as unknown,
    ]);
    expect(build.skipped).toEqual([]);
    expect(build.plan.operations.map((o) => (o.op === 'channel.update' ? o.set.name : o.op))).toEqual(['screenshots', 'chat']);
    expect(build.plan.description).toMatch(/Geri alınamayan adım: 3/);
  });

  it('başarısız, atlanan ve çalıştırılmayan adımlar skipped listesine girer', async () => {
    const h = harness();
    const plan = planOf({
      operations: [
        { op: 'overwrite.set', channelId: C.lfg, target: '@everyone', deny: ['MentionEveryone'] },
        { op: 'channel.update', id: C.guides, set: { name: 'guides' } },
        { op: 'channel.update', id: C.raidSignups, set: { name: 'raid-kayit' } },
        { op: 'channel.update', id: C.pvpBg, set: { name: 'pvp' } },
      ],
    });
    h.api.failNext('modifyChannel', discordError(403, 50013, 'Missing Permissions', 'PATCH', `/channels/${C.raidSignups}`));
    const forward = await apply(h, plan, [1]);
    expect(forward.steps.map((s) => s.status)).toEqual(['applied', 'skipped-noop', 'failed', 'not-run']);

    const build = buildRollbackPlan(forward, NOW);
    expect(build.skipped.map((s) => [s.index, s.reason])).toEqual([
      [3, 'Hiç çalıştırılmadı.'],
      [2, 'Adım başarısız oldu; sunucuda değişiklik yapılmadı.'],
      [1, 'Değişiklik gerekmediği için uygulanmamıştı.'],
    ]);
    expect(build.irreversible).toEqual([]);
    expect(build.plan.operations).toHaveLength(1);
    expect(build.plan.operations[0]).toMatchObject({ op: 'overwrite.set', channelId: C.lfg, target: '@everyone', type: 'role', allow: ['MentionEveryone'], deny: [] });
    expect(build.plan.operations[0]?.note).toMatch(/#1 /);

    const back = await apply(h, build.plan);
    expect(back.status).toBe('completed');
    expect(h.api.channel(C.lfg)?.permission_overwrites).toEqual([{ id: IDS.guild, type: 0, allow: (1n << 17n).toString(), deny: '0' }]);
  });

  it('geri alınacak bir şey yoksa açık bir Türkçe hata verir; yarıda kesilen adım ayrıca belirtilir', () => {
    const step = (over: Partial<RunStep>): RunStep => ({
      index: 0,
      op: { op: 'channel.delete', id: C.media },
      summary: 'Kanal sil: #media',
      status: 'applied',
      startedAt: '2026-11-16T12:00:00+03:00',
      finishedAt: '2026-11-16T12:00:01+03:00',
      before: null,
      after: null,
      createdId: null,
      inverse: null,
      reversibility: 'none',
      error: null,
      ...over,
    });
    const journal: RunJournal = {
      schemaVersion: 1,
      runId: '2026-11-16_120000_temizlik',
      kind: 'apply',
      planId: '2026-11-16_temizlik',
      planTitle: 'Temizlik',
      planHash: 'a'.repeat(64),
      planFile: 'temizlik.json',
      rollbackOf: null,
      guildId: IDS.guild,
      startedAt: '2026-11-16T12:00:00+03:00',
      finishedAt: null,
      preBackupFile: 'yedek.json',
      status: 'aborted',
      steps: [
        step({}),
        step({ index: 1, op: { op: 'channel.update', id: C.chat, set: { name: 'sohbet' } }, summary: 'Kanal adı: #chat -> #sohbet', status: 'not-run', finishedAt: null }),
      ],
      refs: {},
      validation: null,
    };
    expect(() => buildRollbackPlan(journal, NOW)).toThrow(/geri alınabilecek bir değişiklik yok; 1 adım geri alınamaz/);
    expect(() => buildRollbackPlan({ ...journal, steps: [step({ status: 'skipped-noop' })] }, NOW)).toThrow(/geri alınacak bir değişiklik yok/);

    // Uygulanmış bir adım varsa plan çıkar; yarıda kesilen adım elle kontrol için işaretlenir.
    const rename = step({
      index: 2,
      op: { op: 'channel.update', id: C.hello, set: { name: 'merhaba' } },
      summary: 'Kanal adı: #hello -> #merhaba',
      inverse: [{ op: 'channel.update', id: C.hello, set: { name: 'hello' } }],
      reversibility: 'full',
    });
    const build = buildRollbackPlan({ ...journal, steps: [...journal.steps, rename] }, NOW);
    expect(build.plan.operations).toEqual([{ op: 'channel.update', id: C.hello, set: { name: 'hello' }, note: 'Geri alma: #3 Kanal adı: #hello -> #merhaba' }]);
    expect(build.skipped).toEqual([{ index: 1, summary: 'Kanal adı: #chat -> #sohbet', reason: expect.stringMatching(/yarıda kesildi/) as unknown }]);
    expect(build.irreversible).toEqual([{ index: 0, summary: 'Kanal sil: #media', reason: expect.stringMatching(/Silinen kanal/) as unknown }]);
    expect(build.plan.id).toBe('2026-11-16_geri-al-temizlik-120000');

    // Elle bozulmuş bir ters işlem plana girmez, geri alınamaz olarak listelenir.
    const broken = step({ index: 3, summary: 'Bozuk kayıt', op: { op: 'channel.update', id: C.chat, set: { name: 'x' } }, inverse: [{ op: 'channel.update', id: 'yok', set: {} }] });
    const withBroken = buildRollbackPlan({ ...journal, steps: [rename, broken] }, NOW);
    expect(withBroken.irreversible).toEqual([{ index: 3, summary: 'Bozuk kayıt', reason: expect.stringMatching(/plan şemasına uymuyor/) as unknown }]);
  });
});
