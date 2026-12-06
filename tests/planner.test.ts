import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPaths, type AppPaths } from '../src/config/env.ts';
import { P } from '../src/discord/permissions.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import type { Snapshot } from '../src/inventory/types.ts';
import { analyzePlan } from '../src/planner/analyze.ts';
import { dryRunPath, readDryRun, writeDryRun } from '../src/planner/dryrun.ts';
import { collectLookups } from '../src/planner/lookups.ts';
import { loadPlan, parsePlan, PlanValidationError } from '../src/planner/plan.ts';
import { renderDryRun, renderDryRunMarkdown } from '../src/planner/render.ts';
import type { DryRunResult, OpAnalysis } from '../src/planner/types.ts';
import { MemoryMessageRegistry } from '../src/state/messageRegistry.ts';
import { FakeDiscordApi, type FakeState } from './fakes/fakeApi.ts';
import { buildFixtureApi, buildFixtureState, IDS } from './fakes/fixture.ts';
import { before, sf } from './fakes/ids.ts';

const NOW = new Date('2026-11-16T12:00:00+03:00');
const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const C = IDS.channels;
const R = IDS.roles;
/** Uzun ve orta tire: hiçbir çıktıda geçmemeli. */
const DASHES = [0x2013, 0x2014].map((code) => String.fromCharCode(code));

function tempPaths(files: Record<string, string> = {}): AppPaths {
  const paths = buildPaths(mkdtempSync(path.join(tmpdir(), 'dm-plan-')));
  for (const [rel, text] of Object.entries(files)) writeContent(paths, rel, text);
  return paths;
}

function writeContent(paths: AppPaths, rel: string, text: string): void {
  const file = path.join(paths.content, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
}

function planJson(operations: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { schemaVersion: 1, id: '2026-11-16_test-plani', title: 'Test planı', guildId: IDS.guild, createdAt: '2026-11-16T12:00:00+03:00', operations, ...extra };
}

interface Ctx {
  api: FakeDiscordApi;
  snap: Snapshot;
  registry: MemoryMessageRegistry;
  paths: AppPaths;
}

async function setup(api: FakeDiscordApi = buildFixtureApi(), paths: AppPaths = tempPaths()): Promise<Ctx> {
  return { api, snap: await captureSnapshot(api), registry: new MemoryMessageRegistry(), paths };
}

async function dryRun(ctx: Ctx, json: unknown): Promise<DryRunResult> {
  const bundle = parsePlan(json, path.join(ctx.paths.plans, 'test.json'), ctx.paths);
  const lookups = await collectLookups(ctx.api, bundle, ctx.snap, ctx.registry);
  return analyzePlan(bundle, ctx.snap, lookups, NOW);
}

function opAt(result: DryRunResult, index = 0): OpAnalysis {
  const found = result.ops[index];
  if (!found) throw new Error(`işlem ${index} yok`);
  return found;
}

function issuesOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (err) {
    if (err instanceof PlanValidationError) return err.issues;
    throw err;
  }
  throw new Error('PlanValidationError bekleniyordu');
}

function stateWith(mutate: (state: FakeState) => void): FakeDiscordApi {
  const state = buildFixtureState();
  mutate(state);
  return new FakeDiscordApi(state);
}

function setRolePermissions(state: FakeState, roleId: string, bits: bigint): void {
  const role = state.roles.find((r) => r.id === roleId);
  if (!role) throw new Error(`rol yok: ${roleId}`);
  role.permissions = bits.toString();
}

const rename = (id: string, name: string): unknown => ({ op: 'channel.update', id, set: { name } });

// ---------------------------------------------------------------- şema

describe('plan şeması ve dosya okuma', () => {
  const paths = tempPaths({ 'var.md': 'Merhaba' });
  const parse = (ops: unknown[]): string[] => issuesOf(() => parsePlan(planJson(ops), 'test.json', paths));

  it('bilinmeyen alanı JSON yoluyla reddeder ve türetilmiş "set boş olamaz" hatasını göstermez', () => {
    const issues = parse([{ op: 'channel.update', id: C.rules, set: { nmae: 'kurallar' } }]);
    expect(issues.some((i) => i.startsWith('operations[0].set: bilinmeyen alan: "nmae"'))).toBe(true);
    expect(issues.join('\n')).not.toContain('set boş olamaz');
  });

  it('geçersiz Discord ID ve bilinmeyen işlem türü Türkçe açıklanır', () => {
    expect(parse([{ op: 'channel.delete', id: '12345' }])).toContain('operations[0].id: Discord ID 17-20 haneli sayı olmalı');
    const unknownOp = parse([{ op: 'channel.rename', id: C.rules }]).join('\n');
    expect(unknownOp).toContain('operations[0].op: bilinmeyen işlem türü "channel.rename"');
    expect(unknownOp).toContain('channel.update');
  });

  it('bilinmeyen yetki adında doğru adı önerir', () => {
    const issues = parse([{ op: 'overwrite.set', channelId: C.chat, target: '@everyone', allow: ['viewchannel'], deny: ['SendMesages'] }]);
    expect(issues.find((i) => i.startsWith('operations[0].allow[0]'))).toContain('bunu mu demek istedin: ViewChannel');
    expect(issues.find((i) => i.startsWith('operations[0].deny[0]'))).toContain('bunu mu demek istedin: SendMessages');
  });

  it('contentFile data/content dışına çıkamaz, eksik içerik dosyası raporlanır', () => {
    const traversal = parse([{ op: 'message.send', key: 'a', channelId: C.chat, contentFile: '../gizli.md' }]);
    expect(traversal.join('\n')).toMatch(/operations\[0\]\.contentFile: .*dışına çıkamaz/);
    const missing = parse([{ op: 'message.send', key: 'a', channelId: C.chat, contentFile: 'yok.md' }]);
    expect(missing).toEqual(['operations[0].contentFile: içerik dosyası bulunamadı: data/content/yok.md']);
  });

  it('JSON sözdizimi hatası satır bilgisiyle döner, eksik dosya da PlanValidationError olur', () => {
    const file = path.join(paths.plans, 'bozuk.json');
    mkdirSync(paths.plans, { recursive: true });
    writeFileSync(file, '{\n  "schemaVersion": 1,\n  "id": "x",,\n}', 'utf8');
    expect(issuesOf(() => loadPlan(file, paths))[0]).toMatch(/JSON sözdizimi hatası: satır 3/);
    expect(() => loadPlan(path.join(paths.plans, 'olmayan.json'), paths)).toThrow(PlanValidationError);
  });

  it('içerik dosyası değişince plan hash değişir, satır sonu farkı değiştirmez', () => {
    const p = tempPaths({ 'm.md': 'Birinci metin\n' });
    const json = planJson([{ op: 'message.send', key: 'm', channelId: C.chat, contentFile: 'm.md' }]);
    const first = parsePlan(json, 'test.json', p);
    expect(first.contents['m.md']).toBe('Birinci metin\n');
    writeContent(p, 'm.md', 'Birinci metin\r\n');
    expect(parsePlan(json, 'test.json', p).hash).toBe(first.hash);
    writeContent(p, 'm.md', 'İkinci metin\n');
    expect(parsePlan(json, 'test.json', p).hash).not.toBe(first.hash);
  });
});

// ---------------------------------------------------------------- ref

describe('ref kontrolleri', () => {
  it('tanımsız ref, tanımdan önce kullanım, yanlış tür ve tekrar eden ad plan sorunudur', async () => {
    const ctx = await setup();
    const undefinedRef = await dryRun(ctx, planJson([{ op: 'channel.create', name: 'a', type: 'text', parentId: '$ref:yok' }]));
    expect(undefinedRef.valid).toBe(false);
    expect(undefinedRef.problems[0]).toContain('"$ref:yok" tanımlı değil');

    const early = await dryRun(
      ctx,
      planJson([
        { op: 'channel.create', name: 'arena', type: 'text', parentId: '$ref:pvp' },
        { op: 'channel.create', ref: 'pvp', name: 'PVP', type: 'category' },
      ]),
    );
    expect(early.problems.join('\n')).toContain('kullanıldığı yerden sonra tanımlanıyor (işlem 2)');

    const wrongKind = await dryRun(
      ctx,
      planJson([
        { op: 'channel.create', ref: 'metin', name: 'metin', type: 'text' },
        { op: 'channel.create', name: 'alt', type: 'text', parentId: '$ref:metin' },
        { op: 'channel.create', ref: 'metin', name: 'tekrar', type: 'text' },
      ]),
    );
    const text = wrongKind.problems.join('\n');
    expect(text).toContain('burada kategori gerekir');
    expect(text).toContain('ref adları tekil olmalı');
  });

  it('önceki işlemde tanımlanan ref sorun üretmez', async () => {
    const ctx = await setup();
    const result = await dryRun(
      ctx,
      planJson([
        { op: 'channel.create', ref: 'pvp', name: 'PVP', type: 'category' },
        { op: 'channel.create', name: 'arena', type: 'text', parentId: '$ref:pvp' },
      ]),
    );
    expect(result.problems).toEqual([]);
    expect(result.valid).toBe(true);
    expect(opAt(result, 1).summary).toContain('PVP kategorisi (yeni) altında');
  });
});

// ---------------------------------------------------------------- zaten uygun

describe('zaten uygun (noop) tespiti', () => {
  it('kanal, izin, oluşturma, rol ve sabitleme işlemlerinde canlı durum hedefle aynıysa atlanır', async () => {
    const ctx = await setup();
    const ownerRules = ctx.api.state.messages[C.rules]?.[0];
    if (!ownerRules) throw new Error('fixture mesajı yok');
    const result = await dryRun(
      ctx,
      planJson([
        rename(C.rules, 'Rules'),
        { op: 'overwrite.set', channelId: C.rules, target: '@everyone', deny: ['SendMessages'] },
        { op: 'overwrite.delete', channelId: C.chat, target: '@everyone' },
        { op: 'channel.create', name: 'chat', type: 'text', parentId: IDS.categories.community },
        { op: 'role.create', name: 'member', permissions: [] },
        { op: 'message.pin', channelId: C.rules, messageId: ownerRules.id },
      ]),
    );
    expect(result.ops.map((o) => o.noop)).toEqual([true, true, true, true, true, true]);
    expect(opAt(result, 0).desired['name']).toBe('rules');
    expect(opAt(result, 3).desired['existingId']).toBe(C.chat);
    expect(opAt(result, 3).warnings.join(' ')).toContain('zaten var');
    expect(opAt(result, 4).desired['existingId']).toBe(R.member);
    expect(result.totals).toMatchObject({ ops: 6, noop: 6, low: 0, medium: 0, high: 0, blocked: 0 });
    expect(result.valid).toBe(true);
    expect(ctx.api.mutationCalls).toHaveLength(0);
  });

  it('zaten var olan nesneyi gösteren ref ile yapılan sonraki işlemler mevcut nesneyle karşılaştırılır', async () => {
    const ctx = await setup();
    const result = await dryRun(
      ctx,
      planJson([
        { op: 'role.create', ref: 'subay', name: 'officer', permissions: [] },
        { op: 'channel.create', ref: 'kurallar', name: 'rules', type: 'text', parentId: IDS.categories.welcome },
        { op: 'overwrite.set', channelId: '$ref:kurallar', target: '@everyone', deny: ['SendMessages'] },
        { op: 'overwrite.set', channelId: C.officerChat, target: '$ref:subay', allow: ['ViewChannel'] },
        { op: 'channel.update', id: '$ref:kurallar', set: { name: 'kurallar' } },
      ]),
    );
    expect(result.ops.map((o) => o.noop)).toEqual([true, true, true, true, false]);
    expect(opAt(result, 0).warnings.join(' ')).toContain('farklı: yetkiler');
    expect(opAt(result, 4).summary).toBe('Kanal yeniden adlandır: #rules -> #kurallar');
    expect(result.problems).toEqual([]);
  });

  it('kayıtlı ve hâlâ var olan mesaj yeniden gönderilmez; içerik farklıysa message.edit önerilir', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    const sent = await api.createMessage(C.rules, { content: 'Eski kurallar' });
    api.lockWrites();
    const ctx = await setup(api);
    ctx.registry.set({
      key: 'kurallar.v1',
      channelId: C.rules,
      messageId: sent.id,
      contentHash: 'eski',
      pinned: false,
      createdAt: '2026-11-16T12:00:00+03:00',
      updatedAt: '2026-11-16T12:00:00+03:00',
      runId: 'r1',
      planId: '2026-11-16_eski',
    });
    const same = await dryRun(ctx, planJson([{ op: 'message.send', key: 'kurallar.v1', channelId: C.rules, content: 'Eski kurallar' }]));
    expect(opAt(same).noop).toBe(true);
    expect(opAt(same).warnings).toEqual([]);
    const changed = await dryRun(ctx, planJson([{ op: 'message.send', key: 'kurallar.v1', channelId: C.rules, content: 'Yeni kurallar' }]));
    expect(opAt(changed).noop).toBe(true);
    expect(opAt(changed).warnings.join(' ')).toContain('message.edit');
  });
});

// ---------------------------------------------------------------- risk

describe('risk sınıflandırması', () => {
  it('ad düşük, yetki genişlemesi yüksek, yalnız kısıtlama orta, silme yüksek ve geri alınamaz', async () => {
    const ctx = await setup();
    const one = async (op: unknown): Promise<OpAnalysis> => opAt(await dryRun(ctx, planJson([op])));

    const renamed = await one(rename(C.rules, 'kurallar'));
    expect(renamed.risk).toBe('low');
    expect(renamed.summary).toBe('Kanal yeniden adlandır: #rules -> #kurallar');
    expect(renamed.warnings.join(' ')).toContain('carl-bot');

    const expansion = await one({ op: 'overwrite.set', channelId: C.chat, target: '@everyone', allow: ['AttachFiles', 'ManageMessages'] });
    expect(expansion.risk).toBe('high');
    expect(expansion.riskReasons[0]).toContain('Yetki genişliyor');

    expect((await one({ op: 'overwrite.set', channelId: C.chat, target: '@everyone', deny: ['SendMessages'] })).risk).toBe('medium');
    expect((await one({ op: 'overwrite.delete', channelId: C.rules, target: '@everyone' })).risk).toBe('high');
    expect((await one({ op: 'overwrite.delete', channelId: C.lfg, target: '@everyone' })).risk).toBe('medium');

    const deleted = await one({ op: 'channel.delete', id: C.media });
    expect(deleted.risk).toBe('high');
    expect(deleted.reversibility).toBe('none');
    expect(deleted.rollbackNote).toContain('ID değişir');

    expect((await one({ op: 'role.create', name: 'Moderatör', permissions: ['ManageMessages'] })).risk).toBe('high');
    expect((await one({ op: 'role.create', name: 'Raid Team', permissions: [] })).risk).toBe('low');
    expect((await one({ op: 'role.update', id: R.pvp, set: { mentionable: true } })).risk).toBe('medium');
    expect((await one({ op: 'message.send', key: 'duyuru', channelId: C.chat, content: 'Raid bu akşam!' })).risk).toBe('low');
    expect((await one({ op: 'message.send', key: 'ping', channelId: C.chat, content: 'Herkes!', allowMentions: { everyone: true } })).risk).toBe('high');
  });
});

// ---------------------------------------------------------------- paketleme

describe('paketleme kuralları', () => {
  it('düşük ve yüksek riskli, silme ve diğer işlemler aynı değişiklik planında olamaz', async () => {
    const ctx = await setup();
    const result = await dryRun(ctx, planJson([rename(C.rules, 'kurallar'), { op: 'channel.delete', id: C.media }]));
    expect(result.valid).toBe(false);
    expect(result.highRisk).toBe(true);
    const text = result.problems.join('\n');
    expect(text).toContain('Yüksek riskli işlemler ayrı bir plana alınmalı');
    expect(text).toContain('Silme işlemleri ayrı onay paketi ister');
  });

  it('üç ve üzeri yetki değişikliği başka işlemlerle karışamaz; geri alma planında karışım serbesttir', async () => {
    const ctx = await setup();
    const ops = [
      { op: 'overwrite.set', channelId: C.chat, target: '@everyone', deny: ['AttachFiles'] },
      { op: 'overwrite.set', channelId: C.media, target: '@everyone', deny: ['AttachFiles'] },
      { op: 'overwrite.set', channelId: C.screenshots, target: '@everyone', deny: ['EmbedLinks'] },
      rename(C.botCommands, 'bot-komutlari'),
    ];
    const mixed = await dryRun(ctx, planJson(ops));
    expect(mixed.problems.join('\n')).toContain('Toplu yetki değişikliği ayrı paket ister');

    const rollback = await dryRun(ctx, planJson([rename(C.rules, 'kurallar'), { op: 'channel.delete', id: C.media }], { kind: 'rollback', rollbackOf: 'r1' }));
    expect(rollback.problems).toEqual([]);
    expect(rollback.highRisk).toBe(true);
    expect(rollback.valid).toBe(true);
  });
});

// ---------------------------------------------------------------- engeller

describe('engeller', () => {
  it('botun üstündeki Officer rolü değiştirilemez', async () => {
    const ctx = await setup();
    const result = await dryRun(ctx, planJson([{ op: 'role.update', id: R.officer, set: { name: 'Subay' } }]));
    expect(result.valid).toBe(false);
    expect(opAt(result).blockers.join(' ')).toContain('Rol hiyerarşisi: @Officer (sıra 2)');
  });

  it('yönetim yetkisi azaltma onay olmadan engellenir, acknowledge ile yüksek risk ve uyarı olur', async () => {
    const api = stateWith((state) => {
      setRolePermissions(state, R.raidLeader, P.ManageEvents | P.MentionEveryone | P.MuteMembers | P.MoveMembers | P.ManageRoles);
      const owner = state.members[IDS.owner];
      if (owner) owner.roles.push(R.member);
    });
    const ctx = await setup(api);
    const reduce = { op: 'role.update', id: R.raidLeader, set: { permissions: ['ManageEvents', 'MuteMembers', 'MoveMembers'] } };

    const blocked = await dryRun(ctx, planJson([reduce]));
    expect(blocked.valid).toBe(false);
    expect(opAt(blocked).blockers.join(' ')).toContain('"acknowledge": ["admin-access-reduction"]');

    const allowed = await dryRun(ctx, planJson([reduce], { acknowledge: ['admin-access-reduction'] }));
    expect(opAt(allowed).blockers).toEqual([]);
    expect(opAt(allowed).risk).toBe('high');
    expect(opAt(allowed).warnings.join(' ')).toContain('admin-access-reduction');
    expect(allowed.valid).toBe(true);

    const ownerRole = await dryRun(ctx, planJson([{ op: 'role.delete', id: R.member }]));
    expect(opAt(ownerRole).blockers.join(' ')).toContain('sunucu sahibinin rolü');
  });

  it('sahibin sabitlenmiş kurallar mesajı düzenlenemez, olmayan mesaj engellenir', async () => {
    const ctx = await setup();
    const ownerRules = ctx.api.state.messages[C.rules]?.[0];
    if (!ownerRules) throw new Error('fixture mesajı yok');
    const edit = await dryRun(ctx, planJson([{ op: 'message.edit', channelId: C.rules, messageId: ownerRules.id, content: 'Yeni kurallar' }]));
    expect(opAt(edit).blockers.join(' ')).toContain('Başka kullanıcının mesajı düzenlenemez');
    expect(opAt(edit).current?.['content']).toBeNull();

    const missing = await dryRun(ctx, planJson([{ op: 'message.unpin', channelId: C.rules, messageId: before(sf(15, 0, 19)) }]));
    expect(opAt(missing).blockers.join(' ')).toContain('Mesaj bulunamadı');
    expect(ctx.api.mutationCalls).toHaveLength(0);
  });

  it('@everyone silinemez, özellik değişikliği onay ister, uzun içerik ve self-role yetkisi engellenir', async () => {
    const ctx = await setup(buildFixtureApi(), tempPaths({ 'uzun.md': 'a'.repeat(2001) }));
    expect(opAt(await dryRun(ctx, planJson([{ op: 'role.delete', id: IDS.guild }]))).blockers).toContain('@everyone rolü silinemez.');
    const features = await dryRun(ctx, planJson([{ op: 'guild.update', set: { features: ['COMMUNITY'] } }]));
    expect(opAt(features).blockers.join(' ')).toContain('community-settings');
    const long = await dryRun(ctx, planJson([{ op: 'message.send', key: 'uzun', channelId: C.chat, contentFile: 'uzun.md' }]));
    expect(opAt(long).blockers.join(' ')).toContain('Mesaj sınırı: mesaj içeriği 2001 karakter');
    const onboarding = await dryRun(
      ctx,
      planJson([{ op: 'onboarding.set', prompts: [{ title: 'Rolün', options: [{ title: 'Raid lideri', roleIds: [R.raidLeader] }] }] }]),
    );
    expect(opAt(onboarding).blockers.join(' ')).toContain('kendi kendine alınan rollerle yetki verilemez');
  });

  it('botun kanalda yetkisi yoksa işlem engellenir', async () => {
    const api = stateWith((state) => setRolePermissions(state, R.manager, P.ManageChannels | P.ViewChannel));
    const ctx = await setup(api);
    const result = await dryRun(ctx, planJson([{ op: 'overwrite.set', channelId: C.chat, target: '@everyone', deny: ['AttachFiles'] }]));
    expect(opAt(result).blockers.join(' ')).toContain('şu yetkisi yok: Rolleri Yönet (ManageRoles)');
  });
});

// ---------------------------------------------------------------- Türkçe adlar

describe('Türkçe kanal adı normalizasyonu', () => {
  it('büyük İ Türkçe kurala göre küçülür, boşluklar tireye döner, büyük I için uyarı verilir', async () => {
    const ctx = await setup();
    const result = await dryRun(
      ctx,
      planJson([
        rename(C.announcements, 'İlanlar'),
        { op: 'channel.create', name: 'Raid Duyuruları', type: 'text', parentId: IDS.categories.game },
        { op: 'channel.create', name: 'PvP Info', type: 'text', parentId: IDS.categories.game },
        { op: 'channel.create', name: 'Raid Ses', type: 'voice', parentId: IDS.categories.voice },
      ]),
    );
    expect(opAt(result, 0).desired['name']).toBe('ilanlar');
    expect(opAt(result, 0).warnings.join(' ')).toContain('büyük İ');
    expect(opAt(result, 1).desired['name']).toBe('raid-duyuruları');
    expect(opAt(result, 1).warnings.join(' ')).toContain('"Raid Duyuruları" -> "raid-duyuruları"');
    expect(opAt(result, 2).warnings.join(' ')).toContain('büyük I');
    expect(opAt(result, 3).desired['name']).toBe('Raid Ses');
    expect(opAt(result, 3).warnings).toEqual([]);
  });

  it('aynı kanalın adı ikiden fazla kez değişirse hız sınırı uyarısı verilir', async () => {
    const ctx = await setup();
    const result = await dryRun(ctx, planJson([rename(C.chat, 'a'), rename(C.chat, 'b'), rename(C.chat, 'c')]));
    expect(opAt(result, 1).warnings.join(' ')).not.toContain('10 dakikada');
    expect(opAt(result, 2).warnings.join(' ')).toContain('10 dakikada yaklaşık 2');
  });
});

// ---------------------------------------------------------------- parmak izi

describe('durum parmak izi', () => {
  it('sunucu değişmezse aynı kalır, planın dokunduğu kanal değişince farklılaşır', async () => {
    const api = buildFixtureApi();
    const paths = tempPaths();
    const json = planJson([rename(C.rules, 'kurallar')]);
    const first = await dryRun(await setup(api, paths), json);
    const second = await dryRun(await setup(api, paths), json);
    expect(second.stateFingerprint).toBe(first.stateFingerprint);
    expect(first.confirmCode).toBe(first.planHash.slice(0, 8));
    expect(first.createdAt.startsWith('2026-11-16')).toBe(true);

    api.unlockWrites('test');
    await api.modifyChannel(C.rules, { topic: 'Yeni konu' }, 'test');
    api.lockWrites();
    const third = await dryRun(await setup(api, paths), json);
    expect(third.stateFingerprint).not.toBe(first.stateFingerprint);
    expect(third.planHash).toBe(first.planHash);
  });
});

// ---------------------------------------------------------------- lookups

describe('mesaj bilgileri (lookups)', () => {
  it('yalnız botun kendi mesajının içeriğini tutar, silinmiş mesajı exists: false yapar', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    const own = await api.createMessage(C.chat, { content: 'Bot mesajı' });
    const gone = await api.createMessage(C.chat, { content: 'Silinecek' });
    await api.deleteMessage(C.chat, gone.id, 'test');
    api.lockWrites();
    const ctx = await setup(api);
    const carl = api.state.messages[C.hello]?.[0];
    if (!carl) throw new Error('fixture mesajı yok');
    ctx.registry.set({
      key: 'eski',
      channelId: C.chat,
      messageId: gone.id,
      contentHash: 'x',
      pinned: false,
      createdAt: '2026-11-16T12:00:00+03:00',
      updatedAt: '2026-11-16T12:00:00+03:00',
      runId: 'r1',
      planId: '2026-11-16_eski',
    });
    const bundle = parsePlan(
      planJson([
        { op: 'message.edit', channelId: C.chat, messageId: own.id, content: 'Yeni bot mesajı' },
        { op: 'message.pin', channelId: C.hello, messageId: carl.id },
        { op: 'message.send', key: 'eski', channelId: C.chat, content: 'Tekrar' },
      ]),
      'test.json',
      ctx.paths,
    );
    const calls = api.calls.length;
    const lookups = await collectLookups(api, bundle, ctx.snap, ctx.registry);
    expect(api.calls.slice(calls).every((c) => c.method === 'getMessage')).toBe(true);
    expect(lookups.messages[`${C.chat}:${own.id}`]).toMatchObject({ exists: true, authorIsSelf: true, content: 'Bot mesajı' });
    expect(lookups.messages[`${C.hello}:${carl.id}`]).toMatchObject({ exists: true, authorIsSelf: false, content: null, contentHash: null });
    expect(lookups.messages[`${C.chat}:${gone.id}`]?.exists).toBe(false);
    expect(lookups.registry['eski']?.messageId).toBe(gone.id);

    const result = analyzePlan(bundle, ctx.snap, lookups, NOW);
    expect(opAt(result, 0).risk).toBe('medium');
    expect(opAt(result, 0).blockers).toEqual([]);
    expect(opAt(result, 2).noop).toBe(false);
    expect(opAt(result, 2).warnings.join(' ')).toContain('yeniden gönderilecek');
  });
});

// ---------------------------------------------------------------- örnekler

/** examples/ altındaki planlarda kullanıcının kendi sunucusundan dolduracağı yer tutucular. */
const PLACEHOLDERS: Record<string, string> = {
  REPLACE_WITH_GUILD_ID: IDS.guild,
  REPLACE_WITH_STAFF_ROLE_ID: R.officer,
};

function fillPlaceholders(value: unknown): unknown {
  if (typeof value === 'string') return PLACEHOLDERS[value] ?? value;
  if (Array.isArray(value)) return value.map(fillPlaceholders);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillPlaceholders(v)]));
  return value;
}

describe('örnek planlar', () => {
  const examplesDir = path.join(PROJECT_ROOT, 'examples');
  const files = readdirSync(examplesDir).filter((f) => f.endsWith('.json'));

  it('en az bir örnek plan var', () => {
    expect(files.length).toBeGreaterThanOrEqual(1);
  });

  it.each(files)('%s yer tutucular doldurulmadan reddedilir', (name) => {
    expect(() => loadPlan(path.join(examplesDir, name), buildPaths(PROJECT_ROOT))).toThrow(/Discord ID 17-20 haneli sayı olmalı/);
  });

  it.each(files)('%s yer tutucular doldurulunca fixture sunucusunda geçerli ve uygulanabilir', async (name) => {
    const paths = buildPaths(PROJECT_ROOT);
    const ctx = await setup(buildFixtureApi(), paths);
    const file = path.join(examplesDir, name);
    const bundle = parsePlan(fillPlaceholders(JSON.parse(readFileSync(file, 'utf8'))), file, paths);
    expect(path.basename(file, '.json')).toBe(bundle.plan.id);
    const result = analyzePlan(bundle, ctx.snap, await collectLookups(ctx.api, bundle, ctx.snap, ctx.registry), NOW);
    expect(result.problems).toEqual([]);
    expect(result.ops.flatMap((o) => o.blockers)).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.highRisk).toBe(false);
    const rel = path.relative(PROJECT_ROOT, file).split(path.sep).join('/');
    expect(renderDryRun(result, rel)).toContain(`npm run apply -- ${rel} --confirm ${result.confirmCode}`);
    expect(ctx.api.mutationCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- çıktı ve dosya

describe('çıktı ve kuru çalıştırma dosyası', () => {
  it('terminal ve Markdown çıktısı Türkçe, etiketli ve tiresiz', async () => {
    const ctx = await setup();
    const low = await dryRun(ctx, planJson([rename(C.rules, 'kurallar'), rename(C.chat, 'chat')]));
    const text = renderDryRun(low, 'data/plans/test.json');
    expect(text).toContain('[DÜŞÜK] Kanal yeniden adlandır: #rules -> #kurallar');
    expect(text).toContain('ad: rules -> kurallar');
    expect(text).toContain('[ZATEN UYGUN]');
    expect(text).toContain(`npm run apply -- data/plans/test.json --confirm ${low.confirmCode}`);
    expect(text).not.toContain('--high-risk');

    const markdown = renderDryRunMarkdown(low, 'data/plans/test.json');
    expect(markdown.startsWith('# Kuru çalıştırma: Test planı')).toBe(true);
    expect(markdown).toContain('Bu plan Example Guild sunucusunda 2 işlem içeriyor');
    expect(markdown).toContain('Geri alma: tam.');

    const high = await dryRun(ctx, planJson([{ op: 'channel.delete', id: C.media }]));
    expect(renderDryRun(high, 'p.json')).toContain(`npm run apply -- p.json --confirm ${high.confirmCode} --high-risk`);
    expect(renderDryRunMarkdown(high, 'p.json')).toContain('1 işlem geri alınamaz');

    const invalid = await dryRun(ctx, planJson([{ op: 'role.update', id: R.officer, set: { name: 'Subay' } }]));
    const invalidText = renderDryRun(invalid, 'p.json');
    expect(invalidText).toContain('Bu plan uygulanamaz: 1 işlemde engel var');
    expect(invalidText).not.toContain('npm run apply');

    const noop = await dryRun(ctx, planJson([rename(C.rules, 'rules')]));
    expect(renderDryRun(noop, 'p.json')).toContain('Uygulanacak değişiklik yok');

    for (const out of [text, markdown, renderDryRun(high, 'p.json'), invalidText]) {
      for (const dash of DASHES) expect(out.includes(dash)).toBe(false);
    }
  });

  it('kuru çalıştırma sonucu yazılır ve geri okunur; bozuk ya da eksik dosya null döner', async () => {
    const ctx = await setup();
    const result = await dryRun(ctx, planJson([rename(C.rules, 'kurallar')]));
    const file = writeDryRun(result, ctx.paths);
    expect(file).toBe(dryRunPath(ctx.paths, result.planId));
    expect(file.endsWith(path.join('plans', '2026-11-16_test-plani.dryrun.json'))).toBe(true);
    expect(readDryRun(ctx.paths, result.planId)).toEqual(JSON.parse(JSON.stringify(result)) as DryRunResult);
    expect(readDryRun(ctx.paths, '2026-11-16_olmayan')).toBeNull();
    writeFileSync(dryRunPath(ctx.paths, '2026-11-16_bozuk'), '{ bozuk', 'utf8');
    expect(readDryRun(ctx.paths, '2026-11-16_bozuk')).toBeNull();
    expect(() => dryRunPath(ctx.paths, '../disari')).toThrow(/Geçersiz plan id/);
  });
});
