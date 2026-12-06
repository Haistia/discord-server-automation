import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryAuditLogger } from '../src/audit/logger.ts';
import { buildPaths, type AppPaths } from '../src/config/env.ts';
import { ApplyRefusedError, executePlan, type ExecuteParams } from '../src/executor/execute.ts';
import { listRuns, readRunJournal, runJournalPath } from '../src/executor/runs.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import type { Snapshot } from '../src/inventory/types.ts';
import { computeStateFingerprint } from '../src/planner/fingerprint.ts';
import { PlanSchema, type PlanInput } from '../src/planner/schema.ts';
import type { DryRunResult, OpAnalysis, PlanBundle, PlanLookups } from '../src/planner/types.ts';
import { MemoryMessageRegistry } from '../src/state/messageRegistry.ts';
import { isoLocal, sha256, stableStringify } from '../src/util/fs.ts';
import { discordError, type FakeDiscordApi } from './fakes/fakeApi.ts';
import { buildFixtureApi, IDS } from './fakes/fixture.ts';
import { sf } from './fakes/ids.ts';
import { TOOL_NAME } from '../src/meta.ts';

const C = IDS.channels;
const K = IDS.categories;
const R = IDS.roles;

// ---------------------------------------------------------------- yardımcılar (planlayıcıdan bağımsız)

type PlanSpec = Pick<PlanInput, 'operations'> & Partial<Omit<PlanInput, 'operations'>>;

interface DryRunOptions {
  noop?: number[];
  desired?: Record<number, Record<string, unknown>>;
  highRisk?: boolean;
  createdAt?: string;
}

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
    paths: buildPaths(mkdtempSync(path.join(tmpdir(), 'dm-exec-'))),
  };
}

function makeBundle(spec: PlanSpec, contents: Record<string, string> = {}): PlanBundle {
  const plan = PlanSchema.parse({ schemaVersion: 1, id: '2026-11-16_test-plani', title: 'Test planı', guildId: IDS.guild, createdAt: isoLocal(), ...spec });
  return { plan, file: 'test.json', contents, hash: sha256(stableStringify({ plan, contents })) };
}

function makeDryRun(bundle: PlanBundle, snapshot: Snapshot, lookups: PlanLookups, o: DryRunOptions): DryRunResult {
  const ops: OpAnalysis[] = bundle.plan.operations.map((op, index) => ({
    index,
    op,
    summary: `${op.op} (adım ${index + 1})`,
    target: { type: 'channel', id: null, name: null },
    current: null,
    desired: o.desired?.[index] ?? {},
    noop: o.noop?.includes(index) ?? false,
    risk: o.highRisk ? 'high' : 'low',
    riskReasons: [],
    requiredPermissions: [],
    blockers: [],
    warnings: [],
    reversibility: 'full',
    rollbackNote: '',
    verification: '',
  }));
  const high = o.highRisk ? ops.length : 0;
  return {
    schemaVersion: 1,
    planId: bundle.plan.id,
    planTitle: bundle.plan.title,
    planFile: bundle.file,
    planHash: bundle.hash,
    confirmCode: bundle.hash.slice(0, 8),
    guildId: snapshot.guild.id,
    guildName: snapshot.guild.name,
    createdAt: o.createdAt ?? isoLocal(),
    stateFingerprint: computeStateFingerprint(bundle, snapshot, lookups),
    ops,
    totals: { ops: ops.length, noop: ops.filter((a) => a.noop).length, low: ops.length - high, medium: 0, high, blocked: 0 },
    highRisk: o.highRisk ?? false,
    problems: [],
    valid: true,
  };
}

/** Taze snapshot + kayıt defteri kopyasıyla kuru çalıştırma kurar; dönen parametreler doğrudan uygulanabilir. */
async function prepare(h: Harness, spec: PlanSpec, o: DryRunOptions = {}, contents: Record<string, string> = {}): Promise<ExecuteParams> {
  const bundle = makeBundle(spec, contents);
  const snapshot = await captureSnapshot(h.api);
  const lookups: PlanLookups = { messages: {}, registry: Object.fromEntries(h.registry.all().map((e) => [e.key, e])) };
  const dryRun = makeDryRun(bundle, snapshot, lookups, o);
  return {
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
    allowHighRisk: false,
  };
}

async function refused(p: ExecuteParams): Promise<ApplyRefusedError> {
  const err = await executePlan(p).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApplyRefusedError);
  return err as ApplyRefusedError;
}

const rename = { operations: [{ op: 'channel.update', id: C.rules, set: { name: 'kurallar' } }] } satisfies PlanSpec;

// ---------------------------------------------------------------- ret kontrolleri

describe('executePlan: uygulama öncesi kontroller', () => {
  it('yanlış onay kodunda hiçbir yazma yapmadan reddeder', async () => {
    const h = harness();
    const p = await prepare(h, rename);
    const err = await refused({ ...p, confirmCode: '00000000' });
    expect(err.reasons).toEqual(['Onay kodu kuru çalıştırma raporundaki kodla eşleşmiyor.']);
    expect((await refused({ ...p, confirmCode: '  ' })).reasons.join(' ')).toMatch(/Onay kodu verilmedi/);
    expect(h.api.mutationCalls).toHaveLength(0);
    expect(h.api.writesUnlocked).toBe(false);
    expect(listRuns(h.paths)).toHaveLength(0);
    expect(h.logger.written.at(-1)).toMatchObject({ kind: 'apply', result: 'blocked' });
  });

  it('plan hash kuru çalıştırmadakiyle aynı değilse reddeder', async () => {
    const h = harness();
    const p = await prepare(h, rename);
    const err = await refused({ ...p, dryRun: { ...p.dryRun, planHash: 'f'.repeat(64) } });
    expect(err.reasons.join(' ')).toMatch(/hash farklı/);
    expect(h.api.mutationCalls).toHaveLength(0);
  });

  it('kuru çalıştırmadan sonra sunucu değiştiyse (drift) reddeder', async () => {
    const h = harness();
    const p = await prepare(h, rename);
    const rules = h.api.channel(C.rules);
    if (!rules) throw new Error('fixture: #rules yok');
    rules.topic = 'biri elle değiştirdi';
    const err = await refused({ ...p, snapshot: await captureSnapshot(h.api) });
    expect(err.reasons).toContain('Kuru çalıştırmadan sonra sunucu değişmiş; npm run plan ile yeniden çalıştır.');
    expect(h.api.mutationCalls).toHaveLength(0);
    expect(h.api.writesUnlocked).toBe(false);
  });

  it('yüksek riskli plan --high-risk olmadan reddedilir, bayrakla uygulanır', async () => {
    const h = harness();
    const p = await prepare(h, rename, { highRisk: true });
    const err = await refused(p);
    expect(err.reasons.join(' ')).toMatch(/--high-risk/);
    expect(h.api.mutationCalls).toHaveLength(0);
    const journal = await executePlan({ ...p, allowHighRisk: true, confirmCode: ` ${p.confirmCode.toUpperCase()} ` });
    expect(journal.status).toBe('completed');
    expect(h.api.channel(C.rules)?.name).toBe('kurallar');
  });

  it('24 saatten eski, geçersiz ya da başka sunucuya ait kuru çalıştırmayı reddeder', async () => {
    const h = harness();
    const p = await prepare(h, rename, { createdAt: isoLocal(new Date(Date.now() - 25 * 3_600_000)) });
    const err = await refused({ ...p, dryRun: { ...p.dryRun, valid: false, guildId: IDS.foreignGuild } });
    const text = err.reasons.join(' ');
    expect(text).toMatch(/24 saatten eski/);
    expect(text).toMatch(/geçersiz/);
    expect(text).toMatch(/Sunucu kimliği uyuşmuyor/);
    expect(err.reasons).toHaveLength(3);
    expect(h.api.mutationCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- yürütme

describe('executePlan: yürütme', () => {
  it('yazma kilidi yalnız adımlar sırasında açıktır; kayıt diske yazılır ve listelenir', async () => {
    const h = harness();
    const p = await prepare(h, { operations: [...rename.operations, { op: 'channel.update', id: C.chat, set: { topic: 'Genel sohbet' } }] });
    const unlockedDuringSteps: boolean[] = [];
    const journal = await executePlan({ ...p, onStep: () => unlockedDuringSteps.push(h.api.writesUnlocked) });
    expect(journal.status).toBe('completed');
    expect(journal.kind).toBe('apply');
    expect(journal.finishedAt).not.toBeNull();
    expect(unlockedDuringSteps).toEqual([true, true]);
    expect(h.api.writesUnlocked).toBe(false);
    expect(journal.runId).toMatch(/^\d{4}-\d{2}-\d{2}_\d{6}_test-plani$/);
    expect(readRunJournal(h.paths, journal.runId)).toEqual(journal);
    expect(readRunJournal(h.paths, 'latest').runId).toBe(journal.runId);
    expect(listRuns(h.paths)).toEqual([{ runId: journal.runId, kind: 'apply', status: 'completed', planId: '2026-11-16_test-plani', startedAt: journal.startedAt }]);
    const reason = h.api.mutationCalls[0]?.args[2];
    expect(String(reason).startsWith(`${TOOL_NAME}: 2026-11-16_test-plani #1 channel.update`)).toBe(true);
    expect(h.logger.written.filter((e) => e.kind === 'op').map((e) => e.result)).toEqual(['ok', 'ok']);
  });

  it('ikinci adım başarısız olunca durur: kısmi durum, kalanlar çalıştırılmaz, uygulananın tersi doğru', async () => {
    const h = harness();
    const p = await prepare(h, {
      operations: [
        { op: 'channel.update', id: C.rules, set: { name: 'kurallar', topic: 'Sunucu kuralları' } },
        { op: 'overwrite.set', channelId: C.chat, target: R.muted, deny: ['SendMessages', 'AddReactions'] },
        { op: 'channel.update', id: C.hello, set: { name: 'merhaba' } },
      ],
    });
    h.api.failNext('setChannelOverwrite', discordError(403, 50013, 'Missing Permissions', 'PUT', `/channels/${C.chat}/permissions/${R.muted}`));
    const journal = await executePlan(p);
    expect(journal.status).toBe('partial');
    expect(journal.steps.map((s) => s.status)).toEqual(['applied', 'failed', 'not-run']);
    expect(journal.steps[1]?.error).toMatch(/Yetki eksik/);
    expect(journal.steps[2]?.startedAt).toBeNull();
    expect(journal.steps[0]?.inverse).toEqual([{ op: 'channel.update', id: C.rules, set: { name: 'rules', topic: null } }]);
    expect(journal.steps[0]?.reversibility).toBe('full');
    expect(journal.steps[0]?.before).toMatchObject({ id: C.rules, name: 'rules' });
    expect(journal.steps[0]?.after).toMatchObject({ id: C.rules, name: 'kurallar' });
    expect(h.api.mutationCalls.map((c) => c.method)).toEqual(['modifyChannel', 'setChannelOverwrite']);
    expect(h.api.channel(C.hello)?.name).toBe('hello');
    expect(h.api.writesUnlocked).toBe(false);
    expect(readRunJournal(h.paths, journal.runId).status).toBe('partial');
    expect(h.logger.written.filter((e) => e.kind === 'op').map((e) => e.result)).toEqual(['ok', 'failed']);
  });

  it('ilk adım başarısızsa çalıştırma failed olur ve kilit yine kapanır', async () => {
    const h = harness();
    const p = await prepare(h, { operations: [...rename.operations, { op: 'channel.update', id: C.chat, set: { name: 'sohbet' } }] });
    h.api.failNext('modifyChannel', discordError(404, 10003, 'Unknown Channel', 'PATCH', `/channels/${C.rules}`));
    const journal = await executePlan(p);
    expect(journal.status).toBe('failed');
    expect(journal.steps.map((s) => s.status)).toEqual(['failed', 'not-run']);
    expect(journal.steps[0]?.error).toMatch(/Kanal bulunamadı/);
    expect(h.api.writesUnlocked).toBe(false);
  });

  it('aynı key ile message.send yeniden çalıştırılınca ikinci mesaj gönderilmez', async () => {
    const h = harness();
    const spec = { operations: [{ op: 'message.send', key: 'kurallar.ozet', channelId: C.rules, content: 'Kurallar: saygı, spam yok.', pin: true }] } satisfies PlanSpec;
    const first = await executePlan(await prepare(h, spec));
    expect(first.status).toBe('completed');
    const entry = h.registry.get('kurallar.ozet');
    expect(entry).toMatchObject({ channelId: C.rules, messageId: first.steps[0]?.createdId, pinned: true, runId: first.runId, planId: first.planId });
    expect(h.registry.saves).toBeGreaterThan(0);
    expect(first.steps[0]?.inverse).toEqual([{ op: 'message.delete', channelId: C.rules, messageId: entry?.messageId }]);
    const sent = h.api.mutationCalls.find((c) => c.method === 'createMessage')?.args[1];
    expect(sent).toMatchObject({ content: 'Kurallar: saygı, spam yok.', allowed_mentions: { parse: [] } });

    // Kuru çalıştırma "değişiklik yok" dedi: hiçbir istek gönderilmez.
    const p2 = await prepare(h, spec, { noop: [0] });
    const callsBefore = h.api.calls.length;
    const second = await executePlan(p2);
    expect(second.steps[0]?.status).toBe('skipped-noop');
    expect(h.api.calls.length).toBe(callsBefore);
    expect(second.runId).not.toBe(first.runId);

    // Kuru çalıştırma noop demese bile kayıt defteri ikinci gönderimi engeller.
    const third = await executePlan(await prepare(h, spec));
    expect(third.steps[0]?.status).toBe('skipped-noop');
    expect(h.api.mutationCalls.filter((c) => c.method === 'createMessage')).toHaveLength(1);
    expect(h.api.state.messages[C.rules]?.filter((m) => m.author.id === IDS.bot)).toHaveLength(1);
  });

  it('mesaj gönderilip sabitlenemezse adım başarısız olur ama gönderilen mesaj kayda ve geri almaya girer', async () => {
    const h = harness();
    const p = await prepare(h, { operations: [{ op: 'message.send', key: 'sabit.deneme', channelId: C.chat, content: 'Deneme', pin: true }] });
    h.api.failNext('pinMessage', discordError(400, 30003, 'Maximum number of pins reached', 'PUT', `/channels/${C.chat}/pins`));
    const journal = await executePlan(p);
    const step = journal.steps[0];
    expect(journal.status).toBe('partial');
    expect(step?.status).toBe('failed');
    expect(step?.error).toMatch(/sabitlenemedi.*sabitleme sınırına/);
    expect(step?.inverse).toEqual([{ op: 'message.delete', channelId: C.chat, messageId: step?.createdId }]);
    expect(h.registry.get('sabit.deneme')).toMatchObject({ messageId: step?.createdId, pinned: false });
  });

  it('ref ile önce kategori sonra içine kanal açar; kuru çalıştırmada var olan nesne ref olarak bağlanır', async () => {
    const h = harness();
    const p = await prepare(
      h,
      {
        operations: [
          { op: 'channel.create', ref: 'pvp-kat', name: 'PVP', type: 'category' },
          { op: 'channel.create', ref: 'arena', name: 'Arena Sohbet', type: 'text', parentId: '$ref:pvp-kat', topic: 'Arena takımları' },
          { op: 'channel.create', ref: 'game', name: 'GAMING', type: 'category' },
          { op: 'channel.create', name: 'raid-plans', type: 'text', parentId: '$ref:game' },
        ],
      },
      { noop: [2], desired: { 2: { existingId: K.game } } },
    );
    const journal = await executePlan(p);
    expect(journal.status).toBe('completed');
    expect(journal.steps.map((s) => s.status)).toEqual(['applied', 'applied', 'skipped-noop', 'applied']);
    const categoryId = journal.refs['pvp-kat'];
    expect(categoryId).toBe(journal.steps[0]?.createdId);
    const arena = h.api.channel(journal.refs['arena'] ?? '');
    expect(arena).toMatchObject({ name: 'arena-sohbet', parent_id: categoryId, topic: 'Arena takımları' });
    expect(journal.steps[1]?.inverse).toEqual([{ op: 'channel.delete', id: arena?.id }]);
    expect(journal.refs['game']).toBe(K.game);
    expect(h.api.channel(journal.steps[3]?.createdId ?? '')?.parent_id).toBe(K.game);
    // İzin listesi belirtilmedi: gönderilmez, Discord kanalı kategoriyle eşitler.
    const body = h.api.mutationCalls[1]?.args[0];
    expect(body).toMatchObject({ name: 'arena-sohbet', type: 0, parent_id: categoryId });
    expect(body).not.toHaveProperty('permission_overwrites');
  });

  it('role.create yetki belirtilmezse permissions "0" gönderir (@everyone yetkileri kopyalanmaz)', async () => {
    const h = harness();
    const journal = await executePlan(await prepare(h, { operations: [{ op: 'role.create', ref: 'raidteam', name: 'Raid Team', color: '#a335ee', mentionable: true }] }));
    const body = h.api.mutationCalls.find((c) => c.method === 'createRole')?.args[0];
    expect(body).toMatchObject({ name: 'Raid Team', permissions: '0', colors: { primary_color: 0xa335ee }, mentionable: true });
    expect(body).not.toHaveProperty('color');
    const role = h.api.role(journal.refs['raidteam'] ?? '');
    expect(role?.permissions).toBe('0');
    expect(journal.steps[0]?.inverse).toEqual([{ op: 'role.delete', id: role?.id }]);
  });

  it('role.update ters işlemi önceki ad, renk ve yetkileri plan biçiminde geri yazar', async () => {
    const h = harness();
    const journal = await executePlan(
      await prepare(h, { operations: [{ op: 'role.update', id: R.raidLeader, set: { name: 'Raid Lideri', color: '#ffffff', permissions: ['ManageEvents'] } }] }),
    );
    expect(h.api.role(R.raidLeader)).toMatchObject({ name: 'Raid Lideri', permissions: (1n << 33n).toString() });
    const body = h.api.mutationCalls[0]?.args[1];
    expect(body).toMatchObject({ colors: { primary_color: 0xffffff } });
    expect(body).not.toHaveProperty('color');
    expect(journal.steps[0]?.inverse).toEqual([
      {
        op: 'role.update',
        id: R.raidLeader,
        set: { name: 'Raid Leader', color: '#ff7f00', permissions: ['MentionEveryone', 'MuteMembers', 'MoveMembers', 'ManageEvents'] },
      },
    ]);
  });

  it('webhook tokenı çalıştırma kaydına ve denetim günlüğüne girmez', async () => {
    const h = harness();
    const journal = await executePlan(
      await prepare(h, {
        operations: [
          { op: 'webhook.create', ref: 'raid-hook', channelId: C.raidSignups, name: 'Raid Bildirim' },
          { op: 'webhook.update', id: sf(81, 1), set: { name: 'Yama Notları' } },
        ],
      }),
    );
    expect(journal.status).toBe('completed');
    const text = readFileSync(runJournalPath(h.paths, journal.runId), 'utf8');
    for (const leak of ['fake-webhook-token', 'fixture-webhook-token']) {
      expect(text).not.toContain(leak);
      expect(JSON.stringify(journal)).not.toContain(leak);
      expect(JSON.stringify(h.logger.written)).not.toContain(leak);
    }
    expect(journal.steps[0]?.after).toMatchObject({ id: journal.refs['raid-hook'], name: 'Raid Bildirim', channelId: C.raidSignups });
    expect(journal.steps[0]?.inverse).toEqual([{ op: 'webhook.delete', id: journal.refs['raid-hook'] }]);
    expect(journal.steps[1]?.inverse).toEqual([{ op: 'webhook.update', id: sf(81, 1), set: { name: 'Patch Notes' } }]);
  });

  it('message.edit yalnız botun mesajında çalışır ve önceki içeriğe dönen ters işlem üretir', async () => {
    const h = harness();
    const sent = await executePlan(
      await prepare(h, {
        operations: [{ op: 'message.send', key: 'duyuru.acilis', channelId: C.announcements, content: 'Sunucu açıldı!', embeds: [{ title: 'Hoş geldin', color: '#c9a227' }] }],
      }),
    );
    const messageId = sent.steps[0]?.createdId;
    const hashBefore = h.registry.get('duyuru.acilis')?.contentHash;
    const edited = await executePlan(
      await prepare(h, {
        id: '2026-11-16_duzenleme',
        operations: [{ op: 'message.edit', channelId: C.announcements, key: 'duyuru.acilis', content: 'Sunucu yeniden açıldı!' }],
      }),
    );
    expect(edited.steps[0]?.status).toBe('applied');
    expect(edited.steps[0]?.inverse).toEqual([{ op: 'message.edit', channelId: C.announcements, messageId, content: 'Sunucu açıldı!' }]);
    expect(h.registry.get('duyuru.acilis')?.contentHash).not.toBe(hashBefore);

    const ownerMessage = h.api.state.messages[C.rules]?.[0];
    const foreign = await executePlan(
      await prepare(h, { id: '2026-11-16_yabanci', operations: [{ op: 'message.edit', channelId: C.rules, messageId: ownerMessage?.id, content: 'değişti' }] }),
    );
    expect(foreign.status).toBe('failed');
    expect(foreign.steps[0]?.error).toMatch(/botun değil/);
    expect(h.api.mutationCalls.filter((c) => c.method === 'editMessage')).toHaveLength(1);
    expect(ownerMessage?.content).toBe('1. Be nice. 2. No spam. 3. Have fun.');
  });
});
