import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChannelType } from 'discord.js';
import type { APIApplication, APIChannel, APIGuild, APIGuildIntegration, APIRole, APIUser } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { MemoryAuditLogger } from '../src/audit/logger.ts';
import { buildPaths, type AppPaths } from '../src/config/env.ts';
import { P } from '../src/discord/permissions.ts';
import { ApplyRefusedError, executePlan } from '../src/executor/execute.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import type { Snapshot } from '../src/inventory/types.ts';
import { analyzePlan } from '../src/planner/analyze.ts';
import { collectLookups } from '../src/planner/lookups.ts';
import { parsePlan } from '../src/planner/plan.ts';
import { renderDryRun, renderDryRunMarkdown } from '../src/planner/render.ts';
import type { DryRunResult, PlanBundle, RunJournal, ValidationReport } from '../src/planner/types.ts';
import { buildRollbackPlan, type RollbackBuild } from '../src/rollback/rollback.ts';
import { MemoryMessageRegistry } from '../src/state/messageRegistry.ts';
import { validateRun } from '../src/validation/validate.ts';
import { discordError, FakeDiscordApi, type FakeChannel, type FakeState } from './fakes/fakeApi.ts';

/**
 * Uçtan uca sertleştirme testleri. Şablonla kurulmuş bir sunucuyu taklit eden sentetik veri: süslü yazılı
 * kategori ve rol adları, tüm rollerin position değeri 1 (şablonla kurulan sunucularda görülür), bot rolü
 * en yeni rol olduğu için eşitlikte en altta. Her senaryo gerçek modüllerden sırayla geçer:
 * parsePlan -> captureSnapshot -> collectLookups -> analyzePlan -> executePlan -> captureSnapshot -> validateRun
 * -> buildRollbackPlan -> (JSON'dan geçirilip yeniden yüklenen) geri alma planı -> analyzePlan -> executePlan -> validateRun.
 */

// ---------------------------------------------------------------- şablonla kurulmuş sentetik sunucu

/**
 * Sentetik kimlik: 1,5e18 + n. Sahte API'nin ürettiği kimliklerden (1,4e18) büyük, bu dosyada yeni oluşturulan
 * nesnelere verilen kimliklerden (1,59e18) küçük. Küçük n, daha önce oluşturulmuş nesne demektir.
 */
const sid = (n: number): string => (1_500_000_000_000_000_000n + BigInt(n)).toString();

const G = sid(1);
const OWNER = sid(2);
const BOT_USER = sid(3);
const XENON_USER = sid(4);

const ROLE = {
  xenon: sid(10),
  admin: sid(11),
  guildmaster: sid(12),
  officer: sid(13),
  member: sid(14),
  gamer: sid(15),
  pve: sid(16),
  pvp: sid(17),
  bot: sid(30),
} as const;

/** Bottan sonra oluşturulmuş rol: eşit position'da botun altında kalır. */
const NEWER_ROLE = sid(40);

const CAT = {
  welcome: sid(100),
  readme: sid(101),
  community: sid(102),
  officer: sid(103),
  credits: sid(104),
} as const;

const CH = {
  hosgeldiniz: sid(110),
  rules: sid(111),
  roles: sid(112),
  readme: sid(113),
  chat: sid(114),
  memes: sid(115),
  musicBot: sid(116),
  chill: sid(117),
  officerChat: sid(118),
  officerTools: sid(119),
  officerMeeting: sid(120),
  madeBy: sid(121),
  inGame: sid(130),
} as const;

const T = ChannelType.GuildText;
const V = ChannelType.GuildVoice;
const K = ChannelType.GuildCategory;
/** @everyone yetkileri: discord.js'in tanımadığı 47. bit dahil. */
const EVERYONE_PERMS = 2222085186637377n;
const SPACE = String.fromCodePoint(0x3000);
/** Şablonların "emeği geçenler" kategorisine benzeyen, yalnız süs karakterlerinden oluşan ad (ideografik boşluklarla). */
const CREDITS_NAME = `˚${SPACE}${SPACE}₊ ${SPACE}${SPACE} ✦${SPACE}${SPACE}٠${SPACE} .${SPACE}${SPACE}. ${SPACE} ˚${SPACE}₊`;
/** a-z harflerini matematiksel kalın küçük harfle yazar. */
const boldLower = (text: string): string => [...text].map((ch) => String.fromCodePoint(0x1d41a + ch.charCodeAt(0) - 97)).join('');
/** Şablon tanıtım kanalı: küçük büyük harfli "made by" ve süslü yazılı bir ad. */
const MADE_BY_NAME = `ᴍᴀᴅᴇ ʙʏ ${boldLower('someone')} ⏾.⋆˙⋅`;
const README_TOPIC = 'Thank you for checking out this template!\n\n╭┈┈┈ links\n┊ → Free to use for personal or community Discord servers\n╰┈┈┈┈┈┈┈';

function role(id: string, name: string, colorHex: string, permissions = 0n, extra: Partial<APIRole> = {}): APIRole {
  const color = Number.parseInt(colorHex.slice(1), 16);
  return {
    id,
    name,
    color,
    colors: { primary_color: color, secondary_color: null, tertiary_color: null },
    hoist: false,
    icon: null,
    unicode_emoji: null,
    position: 1,
    permissions: permissions.toString(),
    managed: false,
    mentionable: false,
    flags: 0,
    ...extra,
  } as APIRole;
}

function chan(id: string, name: string, type: number, position: number, parentId: string | null, overwrites: FakeChannel['permission_overwrites'] = []): FakeChannel {
  const extra = type === V ? { topic: null, nsfw: false, bitrate: 64000, user_limit: 0, rate_limit_per_user: 0, rtc_region: null } : type === K ? {} : { topic: null, nsfw: false, rate_limit_per_user: 0 };
  return { id, guild_id: G, type, name, position, parent_id: parentId, permission_overwrites: overwrites, flags: 0, last_message_id: null, ...extra };
}

interface TemplateOptions {
  /** Bot rolünün position değeri (varsayılan 1: tüm rollerle eşit ve en yeni olduğu için en altta). */
  botRolePosition?: number;
  /** Ek roller (ör. bottan sonra oluşturulmuş, eşit position'da botun altında kalan rol). */
  extraRoles?: APIRole[];
}

function templateState(o: TemplateOptions = {}): FakeState {
  const connectDeny = { id: G, type: 0, allow: '0', deny: P.Connect.toString() };
  const roles: APIRole[] = [
    role(G, '@everyone', '#000000', EVERYONE_PERMS, { position: 0 }),
    role(ROLE.xenon, 'Xenon', '#000000', P.Administrator, { managed: true, tags: { bot_id: XENON_USER } }),
    role(ROLE.admin, '𝐀𝐃𝐌𝐈𝐍', '#1a1a1a', P.Administrator),
    role(ROLE.guildmaster, '𝐆𝐔𝐈𝐋𝐃𝐌𝐀𝐒𝐓𝐄𝐑', '#8e0000'),
    role(ROLE.officer, '𝐎𝐅𝐅𝐈𝐂𝐄𝐑', '#7a1e1e'),
    role(ROLE.member, '𝐌𝐄𝐌𝐁𝐄𝐑', '#c0392b'),
    role(ROLE.gamer, '🎮﹒Gamer', '#c41e3a'),
    role(ROLE.pve, 'ıll﹒PvE', '#e67e22'),
    role(ROLE.pvp, 'ıll﹒PvP', '#d3711b'),
    role(ROLE.bot, 'Server Manager', '#000000', P.Administrator, { managed: true, tags: { bot_id: BOT_USER }, position: o.botRolePosition ?? 1 }),
    ...(o.extraRoles ?? []),
  ];
  const channels: FakeChannel[] = [
    chan(CAT.welcome, '━━━ 𝐖𝐄𝐋𝐂𝐎𝐌𝐄 ━━━', K, 0, null),
    chan(CH.hosgeldiniz, '🔸・hoşgeldiniz', T, 0, CAT.welcome),
    chan(CH.rules, '🔸・rules', T, 1, CAT.welcome),
    chan(CH.roles, '🔸・roles', T, 2, CAT.welcome),
    chan(CAT.readme, '━━━ 𝐑𝐄𝐀𝐃 𝐌𝐄 ! ━━━', K, 1, null),
    { ...chan(CH.readme, '﹒﹒﹒﹒readme﹒﹒﹒﹒', T, 5, CAT.readme), topic: README_TOPIC },
    chan(CAT.community, '━━━ 𝐂𝐎𝐌𝐌𝐔𝐍𝐈𝐓𝐘 ━━━', K, 2, null),
    chan(CH.chat, '🔹・chat', T, 6, CAT.community),
    chan(CH.inGame, '🔹・in-game-chat', T, 7, CAT.community),
    chan(CH.memes, '🔹・memes', T, 8, CAT.community),
    chan(CH.musicBot, '🔊・music bot', V, 0, CAT.community),
    chan(CH.chill, '🔊・chill', V, 1, CAT.community),
    chan(CAT.officer, '━━━ 𝐎𝐅𝐅𝐈𝐂𝐄𝐑 ━━━', K, 9, null),
    chan(CH.officerChat, '🔸・officer-chat', T, 44, CAT.officer),
    chan(CH.officerTools, '🔸・officer-tools', T, 45, CAT.officer),
    chan(CH.officerMeeting, '🔊・officer meeting', V, 12, CAT.officer),
    chan(CAT.credits, CREDITS_NAME, K, 11, null, [connectDeny]),
    chan(CH.madeBy, MADE_BY_NAME, V, 13, CAT.credits, [{ ...connectDeny }]),
  ];
  const botUser: APIUser = { id: BOT_USER, username: 'Server Manager', discriminator: '0', global_name: null, avatar: null, bot: true };
  const xenonUser: APIUser = { id: XENON_USER, username: 'Xenon', discriminator: '0', global_name: null, avatar: null, bot: true };
  const guild = {
    id: G,
    name: 'Example Guild',
    icon: 'icon',
    splash: null,
    discovery_splash: null,
    owner_id: OWNER,
    afk_channel_id: null,
    afk_timeout: 300,
    widget_enabled: false,
    verification_level: 1,
    default_message_notifications: 1,
    explicit_content_filter: 2,
    features: [],
    emojis: [],
    stickers: [],
    mfa_level: 0,
    application_id: null,
    system_channel_id: null,
    system_channel_flags: 0,
    rules_channel_id: null,
    vanity_url_code: null,
    description: null,
    banner: null,
    premium_tier: 0,
    premium_subscription_count: 0,
    preferred_locale: 'en-US',
    public_updates_channel_id: null,
    nsfw_level: 0,
    premium_progress_bar_enabled: false,
    safety_alerts_channel_id: null,
    approximate_member_count: 8,
    approximate_presence_count: 3,
  } as unknown as Omit<APIGuild, 'roles'>;
  const integrations = [
    {
      id: sid(31),
      name: 'Server Manager',
      type: 'discord',
      enabled: true,
      account: { id: BOT_USER, name: 'Server Manager' },
      application: { id: BOT_USER, name: 'Server Manager', icon: null, description: '', bot: botUser },
      scopes: ['applications.commands', 'bot'],
    },
    {
      id: sid(9),
      name: 'Xenon',
      type: 'discord',
      enabled: true,
      account: { id: XENON_USER, name: 'Xenon' },
      application: { id: XENON_USER, name: 'Xenon', icon: null, description: '', bot: xenonUser },
      scopes: ['applications.commands', 'bot'],
    },
  ] as unknown as APIGuildIntegration[];
  const app = { id: BOT_USER, name: 'Server Manager', icon: null, description: '', bot_public: false, bot_require_code_grant: false, verify_key: 'x', team: null, summary: '', flags: 0 } as unknown as APIApplication;
  return {
    guild,
    roles,
    channels,
    foreignChannels: [],
    members: { [OWNER]: { roles: [ROLE.guildmaster] }, [BOT_USER]: { roles: [ROLE.bot] } },
    messages: {},
    integrations,
    webhooks: [],
    onboarding: { guild_id: G, prompts: [], default_channel_ids: [], enabled: false, mode: 0 },
    welcomeScreen: null,
    scheduledEvents: [],
    autoModRules: [],
    roleMemberCounts: Object.fromEntries(roles.filter((r) => r.id !== G).map((r) => [r.id, 1])),
    botUser,
    app,
    userGuilds: [{ id: G, name: 'Example Guild', icon: null, banner: null, owner: false, permissions: '8', features: [] }],
  };
}

// ---------------------------------------------------------------- akış yardımcıları

/**
 * Bu dosyadaki kimlikler (1,5e18) sahte API'nin ürettiği kimliklerden (1,4e18) büyük. Discord'da yeni nesne her zaman
 * en yeni kimliği alır; eşit position'da yeni rol bu yüzden en altta (botun altında) kalır. Oluşturulan rol ve kanallara
 * gerçekçi, en yeni kimlik verilir; aksi halde yeni rol eşitlikte en üste çıkar ve hiyerarşi testleri gerçeği yansıtmaz.
 */
class TemplateFakeApi extends FakeDiscordApi {
  private seq = 1_590_000_000_000_000_000n;

  private fresh(): string {
    this.seq += 1n;
    return this.seq.toString();
  }

  override async createRole(...args: Parameters<FakeDiscordApi['createRole']>): Promise<APIRole> {
    const created = await super.createRole(...args);
    const id = this.fresh();
    const stored = this.state.roles.find((r) => r.id === created.id);
    if (stored) stored.id = id;
    this.state.roleMemberCounts[id] = this.state.roleMemberCounts[created.id] ?? 0;
    delete this.state.roleMemberCounts[created.id];
    return { ...created, id };
  }

  override async createChannel(...args: Parameters<FakeDiscordApi['createChannel']>): Promise<APIChannel> {
    const created = await super.createChannel(...args);
    const id = this.fresh();
    const stored = this.state.channels.find((c) => c.id === created.id);
    if (stored) stored.id = id;
    return { ...created, id };
  }
}

interface Harness {
  api: FakeDiscordApi;
  registry: MemoryMessageRegistry;
  logger: MemoryAuditLogger;
  paths: AppPaths;
}

function harness(state: FakeState = templateState()): Harness {
  return {
    api: new TemplateFakeApi(state),
    registry: new MemoryMessageRegistry(),
    logger: new MemoryAuditLogger(),
    paths: buildPaths(mkdtempSync(path.join(tmpdir(), 'dm-harden-'))),
  };
}

function writeContent(h: Harness, rel: string, text: string): void {
  const file = path.join(h.paths.content, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
}

function planJson(operations: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { schemaVersion: 1, id: '2026-11-16_sertlestirme', title: 'Sertleştirme planı', guildId: G, createdAt: '2026-11-16T12:00:00+03:00', operations, ...extra };
}

interface Dry {
  bundle: PlanBundle;
  snapshot: Snapshot;
  result: DryRunResult;
}

async function dryRun(h: Harness, json: unknown, file = 'plan.json'): Promise<Dry> {
  const bundle = parsePlan(json, path.join(h.paths.plans, file), h.paths);
  const snapshot = await captureSnapshot(h.api);
  const lookups = await collectLookups(h.api, bundle, snapshot, h.registry);
  return { bundle, snapshot, result: analyzePlan(bundle, snapshot, lookups) };
}

/** CLI apply gibi: taze anlık görüntü ve taze mesaj bilgisi okunur, kuru çalıştırma kaydıyla yürütülür. */
async function apply(h: Harness, dry: Dry, o: { highRisk?: boolean; bundle?: PlanBundle } = {}): Promise<RunJournal> {
  const bundle = o.bundle ?? dry.bundle;
  const snapshot = await captureSnapshot(h.api);
  const lookups = await collectLookups(h.api, bundle, snapshot, h.registry);
  return executePlan({
    api: h.api,
    bundle,
    dryRun: dry.result,
    snapshot,
    lookups,
    registry: h.registry,
    logger: h.logger,
    paths: h.paths,
    preBackupFile: `2026-11-16_120000_${G}.json`,
    confirmCode: dry.result.confirmCode,
    allowHighRisk: o.highRisk ?? false,
  });
}

/** Uygulamadan sonra taze anlık görüntüyle doğrular; doğrulama tek bir yazma bile yapmamalı. */
async function validate(h: Harness, journal: RunJournal, bundle: PlanBundle): Promise<ValidationReport> {
  h.api.lockWrites();
  const snapshot = await captureSnapshot(h.api);
  const writes = h.api.mutationCalls.length;
  const report = await validateRun({ api: h.api, journal, snapshot, registry: h.registry, contents: bundle.contents });
  expect(h.api.mutationCalls.length).toBe(writes);
  return report;
}

/** rollback CLI gibi: geri alma planı diske yazılıp yeniden okunmuş gibi JSON'dan geçirilir ve kuru çalıştırılır. */
async function rollbackDry(h: Harness, journal: RunJournal): Promise<{ build: RollbackBuild; dry: Dry }> {
  const build = buildRollbackPlan(journal, new Date());
  const json: unknown = JSON.parse(JSON.stringify(build.plan));
  return { build, dry: await dryRun(h, json, `${build.plan.id}.json`) };
}

/** Karşılaştırılabilir sunucu yapısı; değişken alanlar (son mesaj, üye sayıları, ham rol position'ı) dışarıda. */
function structure(s: Snapshot): unknown {
  return {
    guild: { ...s.guild, approximateMemberCount: null, approximatePresenceCount: null },
    roles: s.roles.map(({ position: _position, memberCount: _members, ...rest }) => rest),
    channels: s.channels.map(({ lastMessageId: _last, ...rest }) => rest),
    pins: Object.fromEntries(Object.entries(s.pins).map(([id, list]) => [id, list.map((p) => p.messageId)])),
    webhooks: s.webhooks,
    onboarding: s.onboarding,
    welcomeScreen: s.welcomeScreen,
  };
}

async function current(h: Harness): Promise<unknown> {
  return structure(await captureSnapshot(h.api));
}

const failures = (r: ValidationReport): unknown[] => r.checks.filter((c) => !c.ok).map((c) => [c.index + 1, c.note]);

// ---------------------------------------------------------------- senaryolar

describe('uçtan uca: şablon tarzı adlarla Türkçe yeniden adlandırma', () => {
  it('emoji önekli metin, boşluklu ses ve Unicode kalın kategori adları: uygula, doğrula, tekrar (hepsi atlanır), geri al', async () => {
    const h = harness();
    const original = await current(h);
    const plan = planJson([
      { op: 'channel.update', id: CH.rules, set: { name: '🔸・Kurallar' } },
      { op: 'channel.update', id: CH.hosgeldiniz, set: { name: '🔸・hoş geldiniz' } },
      { op: 'channel.update', id: CH.musicBot, set: { name: '🔊・müzik botu' } },
      { op: 'channel.update', id: CAT.community, set: { name: '━━━ 𝐓𝐎𝐏𝐋𝐔𝐋𝐔𝐊 ━━━' } },
      { op: 'channel.update', id: CH.inGame, set: { name: '🔹・Oyun İçi Lonca Sohbeti', topic: 'Oyun içi lonca sohbetinin aynası' } },
    ]);
    const dry = await dryRun(h, plan);
    expect(dry.result.problems).toEqual([]);
    expect(dry.result.valid).toBe(true);
    expect(dry.result.highRisk).toBe(false);
    expect(dry.result.ops.map((o) => o.risk)).toEqual(['low', 'low', 'low', 'low', 'low']);
    expect(dry.result.ops.map((o) => o.desired['name'])).toEqual([
      '🔸・kurallar',
      '🔸・hoş-geldiniz',
      '🔊・müzik botu',
      '━━━ 𝐓𝐎𝐏𝐋𝐔𝐋𝐔𝐊 ━━━',
      '🔹・oyun-içi-lonca-sohbeti',
    ]);
    // Diğer bot (Xenon) adıyla anılır.
    expect(dry.result.ops[0]?.warnings.join(' ')).toContain('Xenon');

    const journal = await apply(h, dry);
    expect(journal.status).toBe('completed');
    expect(h.api.channel(CH.musicBot)?.name).toBe('🔊・müzik botu');
    expect(h.api.channel(CH.inGame)?.name).toBe('🔹・oyun-içi-lonca-sohbeti');
    const report = await validate(h, journal, dry.bundle);
    expect(failures(report)).toEqual([]);
    expect(report.ok).toBe(true);

    const again = await dryRun(h, plan);
    expect(again.result.ops.map((o) => o.noop)).toEqual([true, true, true, true, true]);
    const againRun = await apply(h, again);
    expect(againRun.steps.map((s) => s.status)).toEqual(['skipped-noop', 'skipped-noop', 'skipped-noop', 'skipped-noop', 'skipped-noop']);
    expect((await validate(h, againRun, again.bundle)).ok).toBe(true);

    const { build, dry: back } = await rollbackDry(h, journal);
    expect(JSON.stringify(build.plan)).not.toContain('$ref');
    expect(build.plan.operations.map((o) => (o.op === 'channel.update' ? [o.id, o.set] : o.op))).toEqual([
      [CH.inGame, { name: '🔹・in-game-chat', topic: null }],
      [CAT.community, { name: '━━━ 𝐂𝐎𝐌𝐌𝐔𝐍𝐈𝐓𝐘 ━━━' }],
      [CH.musicBot, { name: '🔊・music bot' }],
      [CH.hosgeldiniz, { name: '🔸・hoşgeldiniz' }],
      [CH.rules, { name: '🔸・rules' }],
    ]);
    expect(back.result.valid).toBe(true);
    const backRun = await apply(h, back, { highRisk: back.result.highRisk });
    expect(backRun.status).toBe('completed');
    const backReport = await validate(h, backRun, back.bundle);
    expect(failures(backReport)).toEqual([]);
    expect(await current(h)).toEqual(original);
  });
});

describe('uçtan uca: yeni gizli kategori, $ref ile kanallar ve contentFile ile sabitli mesaj', () => {
  it('oluştur, doğrula, tekrar çalıştır, mesajı düzenle, iki aşamada geri al; sunucu ilk hâline döner', async () => {
    const h = harness();
    const original = await current(h);
    writeContent(h, 'subay/kurallar.md', 'Subay kanalı kuralları:\n1. Burada konuşulan burada kalır.\n\n');
    const planA = planJson(
      [
        {
          op: 'channel.create',
          ref: 'subay',
          name: '━━━ 𝐒𝐔𝐁𝐀𝐘 ━━━',
          type: 'category',
          permissionOverwrites: [
            { target: '@everyone', deny: ['ViewChannel'] },
            { target: ROLE.officer, allow: ['ViewChannel'] },
          ],
        },
        { op: 'channel.create', ref: 'subay-sohbet', name: '🔸・Subay Sohbeti', type: 'text', parentId: '$ref:subay' },
        { op: 'channel.create', name: '🔊・subay toplantısı', type: 'voice', parentId: '$ref:subay' },
        { op: 'message.send', key: 'subay.kurallar', channelId: '$ref:subay-sohbet', contentFile: 'subay/kurallar.md', pin: true },
      ],
      { id: '2026-11-16_subay-kategorisi' },
    );
    const dryA = await dryRun(h, planA);
    expect(dryA.result.problems).toEqual([]);
    expect(dryA.result.ops.flatMap((o) => o.blockers)).toEqual([]);
    expect(dryA.result.ops.map((o) => o.risk)).toEqual(['low', 'low', 'low', 'low']);
    expect(dryA.result.highRisk).toBe(false);
    const runA = await apply(h, dryA);
    expect(runA.status).toBe('completed');
    const textId = runA.refs['subay-sohbet'] ?? '';
    const categoryId = runA.refs['subay'] ?? '';
    expect(h.api.channel(textId)).toMatchObject({ name: '🔸・subay-sohbeti', parent_id: categoryId });
    // Kanal kategoriden izinleri aldı: @everyone göremez.
    expect(h.api.channel(textId)?.permission_overwrites).toEqual(h.api.channel(categoryId)?.permission_overwrites);
    const reportA = await validate(h, runA, dryA.bundle);
    expect(failures(reportA)).toEqual([]);

    const againA = await dryRun(h, planA);
    expect(againA.result.ops.map((o) => o.noop)).toEqual([true, true, true, true]);

    writeContent(h, 'subay/kurallar-v2.md', 'Subay kanalı kuralları (güncel):\n1. Burada konuşulan burada kalır.\n2. Raid kararları burada alınır.\n');
    const planB = planJson([{ op: 'message.edit', channelId: textId, key: 'subay.kurallar', contentFile: 'subay/kurallar-v2.md' }], { id: '2026-11-16_subay-kurallar-v2' });
    const dryB = await dryRun(h, planB);
    expect(dryB.result.ops[0]?.risk).toBe('medium');
    expect(dryB.result.valid).toBe(true);
    const runB = await apply(h, dryB);
    expect(runB.status).toBe('completed');
    expect(failures(await validate(h, runB, dryB.bundle))).toEqual([]);
    expect((await dryRun(h, planB)).result.ops[0]?.noop).toBe(true);

    const backB = await rollbackDry(h, runB);
    expect(backB.build.plan.operations).toMatchObject([{ op: 'message.edit', channelId: textId, content: 'Subay kanalı kuralları:\n1. Burada konuşulan burada kalır.' }]);
    const runBackB = await apply(h, backB.dry, { highRisk: backB.dry.result.highRisk });
    expect(failures(await validate(h, runBackB, backB.dry.bundle))).toEqual([]);

    const backA = await rollbackDry(h, runA);
    expect(JSON.stringify(backA.build.plan)).not.toContain('$ref');
    expect(backA.dry.result.highRisk).toBe(true);
    expect(backA.dry.result.problems).toEqual([]);
    await expect(apply(h, backA.dry)).rejects.toBeInstanceOf(ApplyRefusedError);
    const runBackA = await apply(h, backA.dry, { highRisk: true });
    expect(runBackA.status).toBe('completed');
    expect(failures(await validate(h, runBackA, backA.dry.bundle))).toEqual([]);
    expect(await current(h)).toEqual(original);
    expect(h.registry.all()).toEqual([]);
  });
});

describe('uçtan uca: izin genişletme ve kısıtlama', () => {
  it('kısıtlama orta risklidir ve bayraksız uygulanır; genişletme yüksek risklidir ve --high-risk ister; ikisi de birebir geri alınır', async () => {
    const h = harness();
    const original = await current(h);
    const restrict = planJson([{ op: 'overwrite.set', channelId: CH.rules, target: '@everyone', deny: ['SendMessages', 'AddReactions'] }], { id: '2026-11-16_kurallar-salt-okunur' });
    const dryR = await dryRun(h, restrict);
    expect(dryR.result.ops[0]?.risk).toBe('medium');
    expect(dryR.result.highRisk).toBe(false);
    const runR = await apply(h, dryR);
    expect(runR.status).toBe('completed');
    expect(failures(await validate(h, runR, dryR.bundle))).toEqual([]);

    const expand = planJson([{ op: 'overwrite.set', channelId: CH.officerChat, target: ROLE.officer, allow: ['ViewChannel', 'SendMessages', 'ManageMessages'] }], { id: '2026-11-16_subay-yetkisi' });
    const dryE = await dryRun(h, expand);
    expect(dryE.result.ops[0]?.risk).toBe('high');
    expect(dryE.result.highRisk).toBe(true);
    const refused = await apply(h, dryE).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApplyRefusedError);
    expect((refused as ApplyRefusedError).reasons.join(' ')).toContain('--high-risk');
    expect(h.api.channel(CH.officerChat)?.permission_overwrites).toEqual([]);
    const runE = await apply(h, dryE, { highRisk: true });
    expect(runE.status).toBe('completed');
    expect(failures(await validate(h, runE, dryE.bundle))).toEqual([]);

    for (const run of [runE, runR]) {
      const back = await rollbackDry(h, run);
      expect(back.dry.result.valid).toBe(true);
      const runBack = await apply(h, back.dry, { highRisk: back.dry.result.highRisk });
      expect(runBack.status).toBe('completed');
      expect(failures(await validate(h, runBack, back.dry.bundle))).toEqual([]);
    }
    expect(await current(h)).toEqual(original);
  });
});

describe('uçtan uca: rol hiyerarşisi (eşit position, rank ile)', () => {
  it('şablonla kurulan sunucuda bot rolü eşit position\'daki eski rollerin altında: role.update engellenir, hiçbir yazma yapılmaz', async () => {
    const h = harness();
    const dry = await dryRun(h, planJson([{ op: 'role.update', id: ROLE.member, set: { color: '#ff0000' } }]));
    expect(dry.result.valid).toBe(false);
    expect(dry.result.ops[0]?.blockers.join(' ')).toMatch(/Rol hiyerarşisi: @𝐌𝐄𝐌𝐁𝐄𝐑 \(sıra \d+\) botun en yüksek rolünün \(@Server Manager, sıra \d+\)/);
    expect(await apply(h, dry).catch((e: unknown) => e)).toBeInstanceOf(ApplyRefusedError);
    expect(h.api.mutationCalls).toHaveLength(0);
  });

  it('eşit position\'da bottan yeni rol botun altındadır: değiştirilebilir, doğrulanır ve geri alınır', async () => {
    const newer = role(NEWER_ROLE, 'ıll﹒Events', '#a335ee');
    const h = harness(templateState({ extraRoles: [newer] }));
    const original = await current(h);
    const plan = planJson([{ op: 'role.update', id: newer.id, set: { name: 'ıll﹒Mythic+', color: '#ff8000', hoist: true } }]);
    const dry = await dryRun(h, plan);
    expect(dry.result.ops[0]?.blockers).toEqual([]);
    expect(dry.result.valid).toBe(true);
    const run = await apply(h, dry);
    expect(run.status).toBe('completed');
    expect(failures(await validate(h, run, dry.bundle))).toEqual([]);
    expect((await dryRun(h, plan)).result.ops[0]?.noop).toBe(true);
    const back = await rollbackDry(h, run);
    const runBack = await apply(h, back.dry, { highRisk: back.dry.result.highRisk });
    expect(failures(await validate(h, runBack, back.dry.bundle))).toEqual([]);
    expect(await current(h)).toEqual(original);
  });

  it('bot rolü yukarı taşınmışsa (position 2) eski roller de değiştirilebilir', async () => {
    const h = harness(templateState({ botRolePosition: 2 }));
    const dry = await dryRun(h, planJson([{ op: 'role.update', id: ROLE.member, set: { color: '#ff0000' } }]));
    expect(dry.result.ops[0]?.blockers).toEqual([]);
    const run = await apply(h, dry);
    expect(run.status).toBe('completed');
    expect(failures(await validate(h, run, dry.bundle))).toEqual([]);
  });
});

describe('uçtan uca: lockPermissions ile kategori değiştirme', () => {
  it('kanal izinleri yeni kategoriyle eşitlenir; geri alma eski kategori, konum ve izinleri birebir geri yazar', async () => {
    const h = harness();
    const original = await current(h);
    const plan = planJson([{ op: 'channel.update', id: CH.memes, set: { parentId: CAT.credits, lockPermissions: true } }]);
    const dry = await dryRun(h, plan);
    expect(dry.result.valid).toBe(true);
    expect(dry.result.ops[0]?.risk).toBe('medium');
    const run = await apply(h, dry);
    expect(run.status).toBe('completed');
    expect(h.api.channel(CH.memes)).toMatchObject({ parent_id: CAT.credits, permission_overwrites: h.api.channel(CAT.credits)?.permission_overwrites });
    expect(failures(await validate(h, run, dry.bundle))).toEqual([]);
    expect((await dryRun(h, plan)).result.ops[0]?.noop).toBe(true);
    const back = await rollbackDry(h, run);
    expect(back.build.plan.operations).toEqual([
      expect.objectContaining({ op: 'channel.update', id: CH.memes, set: { parentId: CAT.community } }),
      expect.objectContaining({ op: 'overwrite.delete', channelId: CH.memes, target: '@everyone' }),
    ]);
    const runBack = await apply(h, back.dry, { highRisk: back.dry.result.highRisk });
    expect(runBack.status).toBe('completed');
    expect(failures(await validate(h, runBack, back.dry.bundle))).toEqual([]);
    expect(await current(h)).toEqual(original);
  });
});

describe('uçtan uca: ortada başarısız olan çalıştırma', () => {
  it('yalnız uygulanan adım geri alınır; başarısız ve çalıştırılmayan adım doğrulamada asla tamam sayılmaz; yeniden plan kalanları uygular', async () => {
    const h = harness();
    const original = await current(h);
    const plan = planJson([
      { op: 'channel.update', id: CH.rules, set: { name: '🔸・kurallar' } },
      { op: 'overwrite.set', channelId: CH.chat, target: ROLE.member, deny: ['AttachFiles'] },
      { op: 'channel.update', id: CH.roles, set: { name: '🔸・roller' } },
    ]);
    const dry = await dryRun(h, plan);
    expect(dry.result.valid).toBe(true);
    h.api.failNext('setChannelOverwrite', discordError(403, 50013, 'Missing Permissions', 'PUT', `/channels/${CH.chat}/permissions/${ROLE.member}`));
    const journal = await apply(h, dry);
    expect(journal.status).toBe('partial');
    expect(journal.steps.map((s) => s.status)).toEqual(['applied', 'failed', 'not-run']);
    const report = await validate(h, journal, dry.bundle);
    expect(report.ok).toBe(false);
    expect(report.checks.map((c) => c.ok)).toEqual([true, false, false]);

    // Eski kuru çalıştırma kısmi çalıştırmadan sonra kullanılamaz (sunucu değişti); önce yeniden plan gerekir.
    const stale = await apply(h, dry).catch((e: unknown) => e);
    expect(stale).toBeInstanceOf(ApplyRefusedError);
    expect((stale as ApplyRefusedError).reasons.join(' ')).toContain('sunucu değişmiş');
    // Yeniden plan: aynı onay kodu, tamamlanan adım "zaten uygun", kalanlar uygulanır.
    const again = await dryRun(h, plan);
    expect(again.result.confirmCode).toBe(dry.result.confirmCode);
    expect(again.result.ops.map((o) => o.noop)).toEqual([true, false, false]);

    const back = await rollbackDry(h, journal);
    expect(back.build.plan.operations).toEqual([expect.objectContaining({ op: 'channel.update', id: CH.rules, set: { name: '🔸・rules' } })]);
    expect(back.build.skipped.map((s) => s.index)).toEqual([2, 1]);
    const runBack = await apply(h, back.dry, { highRisk: back.dry.result.highRisk });
    expect(runBack.status).toBe('completed');
    expect(failures(await validate(h, runBack, back.dry.bundle))).toEqual([]);
    expect(await current(h)).toEqual(original);
  });

  it('mesaj gönderilip sabitlenemezse yeniden plan sabitlemeyi bekleyen iş olarak gösterir ve uygulama sabitler', async () => {
    const h = harness();
    writeContent(h, 'kurallar.md', '1. Saygılı ol.\n2. Spam yok.\n');
    const plan = planJson([{ op: 'message.send', key: 'kurallar.ozet', channelId: CH.rules, contentFile: 'kurallar.md', pin: true }], { id: '2026-11-16_kurallar-mesaji' });
    const dry = await dryRun(h, plan);
    h.api.failNext('pinMessage', discordError(429, 0, 'You are being rate limited.', 'PUT', `/channels/${CH.rules}/pins`));
    const first = await apply(h, dry);
    expect(first.status).toBe('partial');
    expect(first.steps[0]?.status).toBe('failed');
    expect((await validate(h, first, dry.bundle)).ok).toBe(false);

    const again = await dryRun(h, plan);
    const op = again.result.ops[0];
    expect(op?.noop).toBe(false);
    expect(op?.blockers).toEqual([]);
    expect(op?.risk).toBe('low');
    expect(again.result.valid).toBe(true);
    // Onaylayan kişi ikinci bir mesaj değil, yalnız sabitleme görür.
    const text = renderDryRun(again.result, 'data/plans/kurallar.json');
    expect(text).toContain('Mesaj sabitle:');
    expect(text).toContain('sabitli: hayır -> evet');
    expect(text).not.toContain('içerik:');
    const second = await apply(h, again);
    expect(second.status).toBe('completed');
    expect(second.steps[0]?.status).toBe('applied');
    expect(h.api.state.messages[CH.rules]?.filter((m) => m.author.id === BOT_USER).map((m) => m.pinned)).toEqual([true]);
    expect(failures(await validate(h, second, again.bundle))).toEqual([]);
    expect((await dryRun(h, plan)).result.ops[0]?.noop).toBe(true);
  });
});

// ---------------------------------------------------------------- hedefli regresyonlar (bulgu başına bir kanıt)

const DASHES = [0x2013, 0x2014].map((code) => String.fromCodePoint(code));

describe('geri alma: silinecek gizli kanal önce açılmaz', () => {
  it('çalıştırmada oluşturulup gizlenen kanalın gizliliği geri almada kaldırılmaz; kanal silme başarısız olsa da kanal gizli kalır', async () => {
    const h = harness();
    const original = await current(h);
    const plan = planJson(
      [
        { op: 'channel.create', ref: 'gizli', name: '🔹・yönetim-notları', type: 'text', parentId: CAT.community },
        { op: 'overwrite.set', channelId: '$ref:gizli', target: '@everyone', deny: ['ViewChannel'] },
        { op: 'overwrite.set', channelId: '$ref:gizli', target: ROLE.member, deny: ['SendMessages'] },
      ],
      { id: '2026-11-16_yonetim-notlari' },
    );
    const dry = await dryRun(h, plan);
    expect(dry.result.valid).toBe(true);
    expect(dry.result.highRisk).toBe(false);
    const run = await apply(h, dry);
    expect(run.status).toBe('completed');
    const channelId = run.refs['gizli'] ?? '';

    const back = await rollbackDry(h, run);
    // Gizliliği kaldıran ters işlem plana girmez; kanal zaten silinecek.
    expect(back.build.plan.operations.map((o) => o.op)).toEqual(['overwrite.delete', 'channel.delete']);
    expect(back.build.plan.operations[0]).toMatchObject({ channelId, target: ROLE.member });
    expect(back.build.skipped).toEqual([{ index: 1, summary: run.steps[1]?.summary, reason: expect.stringMatching(/siliniyor/) as unknown }]);
    expect(JSON.stringify(back.build.plan)).not.toContain('$ref');

    // Kanal silme yarıda kalsa bile kanal herkese açılmamış olmalı.
    h.api.failNext('deleteChannel', discordError(429, 0, 'You are being rate limited.', 'DELETE', `/channels/${channelId}`));
    const failed = await apply(h, back.dry, { highRisk: back.dry.result.highRisk });
    expect(failed.status).toBe('partial');
    expect((await captureSnapshot(h.api)).channels.find((c) => c.id === channelId)?.everyoneCanView).toBe(false);

    // Yeniden geri alma planı kalan işi bitirir.
    const retry = await dryRun(h, JSON.parse(JSON.stringify(back.build.plan)) as unknown, 'tekrar.json');
    expect(retry.result.ops.map((o) => o.noop)).toEqual([true, false]);
    const done = await apply(h, retry, { highRisk: retry.result.highRisk });
    expect(done.status).toBe('completed');
    expect(failures(await validate(h, done, retry.bundle))).toEqual([]);
    expect(await current(h)).toEqual(original);
  });
});

describe('doğrulama: zaten uygun (noop) oluşturmalar yanlış hata vermez', () => {
  it('role.create büyük/küçük harf ve Türkçe I farkıyla eşleşen mevcut rolü bulur; ad farkı hata sayılmaz', async () => {
    const h = harness();
    // Mevcut roller "ıll﹒PvE" ve "ıll﹒PvP"; plan farklı harflerle yazmış. Planlayıcı bunları aynı rol sayar.
    const plan = planJson([
      { op: 'role.create', name: 'ıll﹒pve', permissions: [] },
      { op: 'role.create', ref: 'pvp', name: 'ILL﹒PVP', permissions: [] },
    ]);
    const dry = await dryRun(h, plan);
    expect(dry.result.ops.map((o) => o.noop)).toEqual([true, true]);
    expect(dry.result.ops.map((o) => o.desired['existingId'])).toEqual([ROLE.pve, ROLE.pvp]);
    const run = await apply(h, dry);
    expect(run.steps.map((s) => s.status)).toEqual(['skipped-noop', 'skipped-noop']);
    const report = await validate(h, run, dry.bundle);
    expect(report.checks.map((c) => [c.ok, c.note])).toEqual([
      [true, null],
      [true, null],
    ]);
    expect(report.ok).toBe(true);
  });

  it('channel.create planda konu yoksa mevcut kanalın konusu yüzünden düşmez', async () => {
    const h = harness();
    const plan = planJson([{ op: 'channel.create', name: '﹒﹒﹒﹒readme﹒﹒﹒﹒', type: 'text', parentId: CAT.readme }]);
    const dry = await dryRun(h, plan);
    expect(dry.result.ops[0]?.noop).toBe(true);
    // Kuru çalıştırma konudan hiç söz etmez: plan konu istemiyor.
    expect(dry.result.ops[0]?.warnings.join(' ')).not.toContain('konu');
    const run = await apply(h, dry);
    const report = await validate(h, run, dry.bundle);
    expect(report.checks[0]?.note ?? '').not.toContain('Konu');
    expect(report.ok).toBe(true);
  });
});

describe('doğrulama: izin eşitleme gerçekten kontrol edilir', () => {
  it('yalnız lockPermissions içeren channel.update sonrası izinler kategoriden ayrışırsa doğrulama düşer', async () => {
    const h = harness();
    h.api.unlockWrites('kurulum');
    await h.api.setChannelOverwrite(CH.memes, ROLE.member, { type: 0, allow: '0', deny: P.AttachFiles.toString() }, 'kurulum');
    h.api.lockWrites();
    const plan = planJson([{ op: 'channel.update', id: CH.memes, set: { lockPermissions: true } }]);
    const dry = await dryRun(h, plan);
    expect(dry.result.ops[0]?.noop).toBe(false);
    const run = await apply(h, dry, { highRisk: dry.result.highRisk });
    expect(run.status).toBe('completed');
    const good = await validate(h, run, dry.bundle);
    expect(good.ok).toBe(true);
    expect(good.checks[0]?.note ?? '').not.toContain('Karşılaştırılacak alan yok');

    // Eşitleme bozuldu (Discord yapmadı ya da biri elle değiştirdi): "tamam" denmemeli.
    h.api.unlockWrites('test');
    await h.api.setChannelOverwrite(CH.memes, G, { type: 0, allow: '0', deny: P.SendMessages.toString() }, 'test');
    const bad = await validate(h, run, dry.bundle);
    expect(bad.ok).toBe(false);
    expect(bad.checks[0]?.note).toContain('kategorisiyle aynı değil');
  });

  it('kategoride izin belirtilmeden oluşturulan kanal kategoriyle eşit değilse doğrulama düşer (gizli kategori, herkese açık kanal)', async () => {
    const h = harness();
    const plan = planJson([
      {
        op: 'channel.create',
        ref: 'gizli',
        name: '━━━ 𝐆𝐈𝐙𝐋𝐈 ━━━',
        type: 'category',
        permissionOverwrites: [
          { target: '@everyone', deny: ['ViewChannel'] },
          { target: ROLE.officer, allow: ['ViewChannel'] },
        ],
      },
      { op: 'channel.create', ref: 'karar', name: '🔸・kararlar', type: 'text', parentId: '$ref:gizli' },
    ]);
    const dry = await dryRun(h, plan);
    expect(dry.result.ops[1]?.verification).toContain('izinler kategoriyle aynı olmalı');
    const run = await apply(h, dry);
    expect((await validate(h, run, dry.bundle)).ok).toBe(true);

    // Kanal kategorinin izinlerini almadı: herkes görebiliyor.
    const created = h.api.channel(run.refs['karar'] ?? '');
    if (!created) throw new Error('kanal oluşmadı');
    created.permission_overwrites = [];
    const bad = await validate(h, run, dry.bundle);
    expect(bad.ok).toBe(false);
    expect(bad.checks[1]?.ok).toBe(false);
    expect(bad.checks[1]?.note).toContain('kategorisiyle aynı değil');
  });
});

describe('planlayıcı: channel.positions içinde parentId olmadan lockPermissions', () => {
  it('Discord yalnız kategori değişirken eşitler; olmayacak izin değişikliği öngörülmez, plan engellenir ve yerinde eşitleme önerilir', async () => {
    const h = harness();
    h.api.unlockWrites('kurulum');
    await h.api.setChannelOverwrite(CH.memes, ROLE.member, { type: 0, allow: '0', deny: P.AttachFiles.toString() }, 'kurulum');
    h.api.lockWrites();
    const plan = planJson([{ op: 'channel.positions', items: [{ id: CH.memes, position: 8, lockPermissions: true }] }]);
    const dry = await dryRun(h, plan);
    const op = dry.result.ops[0];
    expect(op?.blockers.join(' ')).toContain('channel.update');
    expect(op?.blockers.join(' ')).toContain('parentId');
    expect(dry.result.valid).toBe(false);
    expect(await apply(h, dry, { highRisk: true }).catch((e: unknown) => e)).toBeInstanceOf(ApplyRefusedError);
    expect(h.api.mutationCalls.filter((c) => c.method === 'setChannelPositions')).toHaveLength(0);

    // Önerilen yol çalışır: yerinde eşitleme channel.update ile yapılır ve sonra "zaten uygun" olur.
    const fixed = planJson([{ op: 'channel.update', id: CH.memes, set: { lockPermissions: true } }]);
    const fixedDry = await dryRun(h, fixed);
    expect(fixedDry.result.valid).toBe(true);
    await apply(h, fixedDry, { highRisk: fixedDry.result.highRisk });
    expect(h.api.channel(CH.memes)?.permission_overwrites).toEqual(h.api.channel(CAT.community)?.permission_overwrites);
    expect((await dryRun(h, fixed)).result.ops[0]?.noop).toBe(true);
  });
});

describe('planlayıcı: aynı planda silinen alt kanallar', () => {
  it('kategori silinirken alt kanallar da planda siliniyorsa "kategorisiz kalır" uyarısı verilmez; geride kalan kanal uyarıda kalır', async () => {
    const h = harness();
    // Şablon artıklarını silen planın biçimi: önce alt kanal, sonra kategori.
    const all = await dryRun(h, planJson([{ op: 'channel.delete', id: CH.madeBy }, { op: 'channel.delete', id: CAT.credits }]));
    expect(all.result.ops[1]?.warnings.join(' ')).not.toContain('kategorisiz kalır');

    const partial = await dryRun(h, planJson([{ op: 'channel.delete', id: CH.officerChat }, { op: 'channel.delete', id: CAT.officer }]));
    const warning = partial.result.ops[1]?.warnings.find((w) => w.includes('kategorisiz kalır')) ?? '';
    expect(warning).toContain('Kategorideki 2 kanal');
    expect(warning).toContain('#🔸・officer-tools');
    expect(warning).not.toContain('officer-chat');
  });
});

describe('geri alma: çalıştırmanın verdiği yönetim yetkisi geri alınabilir', () => {
  it('rol yetkisine Rolleri Yönet ekleyen ve Yönetici yetkili rol oluşturan çalıştırma geri alınır; onay geri alma planına eklenir', async () => {
    const newer = role(NEWER_ROLE, 'ıll﹒Events', '#a335ee');
    const h = harness(templateState({ extraRoles: [newer] }));
    const original = await current(h);
    const plan = planJson(
      [
        { op: 'role.update', id: newer.id, set: { permissions: ['ManageRoles', 'ManageEvents'] } },
        { op: 'role.create', ref: 'yedek-admin', name: '𝐘𝐄𝐃𝐄𝐊 𝐀𝐃𝐌𝐈𝐍', permissions: ['Administrator'] },
      ],
      { id: '2026-11-16_yetki-ver' },
    );
    const dry = await dryRun(h, plan);
    expect(dry.result.ops.map((o) => o.risk)).toEqual(['high', 'high']);
    expect(dry.result.valid).toBe(true);
    const run = await apply(h, dry, { highRisk: true });
    expect(run.status).toBe('completed');

    const back = await rollbackDry(h, run);
    expect(back.build.plan.acknowledge).toEqual(['admin-access-reduction']);
    // Onay olmadan aynı geri alma planı engellenir: çalıştırma kendi verdiği yetkiyi geri alamazdı.
    const unacked = await dryRun(h, { ...(JSON.parse(JSON.stringify(back.build.plan)) as Record<string, unknown>), acknowledge: [] }, 'onaysiz.json');
    expect(unacked.result.valid).toBe(false);
    expect(unacked.result.ops.flatMap((o) => o.blockers).join(' ')).toContain('"acknowledge": ["admin-access-reduction"]');
    expect(back.dry.result.ops.flatMap((o) => o.blockers)).toEqual([]);
    expect(back.dry.result.valid).toBe(true);
    expect(back.dry.result.highRisk).toBe(true);
    expect(back.dry.result.ops.flatMap((o) => o.warnings).join(' ')).toContain('admin-access-reduction');
    const runBack = await apply(h, back.dry, { highRisk: true });
    expect(runBack.status).toBe('completed');
    expect(failures(await validate(h, runBack, back.dry.bundle))).toEqual([]);
    expect(await current(h)).toEqual(original);
  });

  it('çalıştırma yönetim yetkisi vermediyse geri alma planı onayı kendiliğinden eklemez', async () => {
    const newer = role(NEWER_ROLE, 'ıll﹒Events', '#a335ee', P.ManageRoles | P.ManageEvents);
    const h = harness(templateState({ extraRoles: [newer] }));
    const run = await apply(h, await dryRun(h, planJson([{ op: 'role.update', id: newer.id, set: { name: 'ıll﹒Mythic+' } }])));
    expect(run.status).toBe('completed');
    expect((await rollbackDry(h, run)).build.plan.acknowledge).toEqual([]);
  });
});

describe('planlayıcı: duyuru kanalı Topluluk ister', () => {
  it('NEWS özelliği olmayan sunucuda duyuru kanalı oluşturma engellenir; Topluluk açıksa engel yoktur', async () => {
    const plan = planJson([{ op: 'channel.create', name: '🔸・duyurular', type: 'announcement', parentId: CAT.welcome }]);
    // Sunucu Topluluk değil (features boş): Discord isteği reddeder, kuru çalıştırma bunu baştan söylemeli.
    const plain = await dryRun(harness(), plan);
    expect(plain.result.valid).toBe(false);
    expect(plain.result.ops[0]?.blockers.join(' ')).toContain('Topluluk');

    const state = templateState();
    (state.guild as { features: string[] }).features = ['COMMUNITY', 'NEWS'];
    const community = await dryRun(harness(state), plan);
    expect(community.result.ops[0]?.blockers).toEqual([]);
    expect(community.result.valid).toBe(true);
  });
});

describe('planlayıcı: büyük I uyarısı gerçek sonucu söyler', () => {
  it('uyarı, adın "i" ile küçültüleceğini ve Türkçe "ı" için ne yapılacağını doğru anlatır', async () => {
    const h = harness();
    const dry = await dryRun(h, planJson([{ op: 'channel.update', id: CH.inGame, set: { name: '🔹・IRL Sohbet' } }]));
    const op = dry.result.ops[0];
    expect(op?.desired['name']).toBe('🔹・irl-sohbet');
    const warning = op?.warnings.find((w) => w.includes('büyük I')) ?? '';
    expect(warning).toContain('"i"');
    // Sonuç "i" iken "ı olur" demek yanıltıcı.
    expect(warning).not.toMatch(/"ı" olur/);
    expect(warning).toContain('"ı"');
  });
});

describe('çıktı: çok satırlı ve emoji içeren metinler', () => {
  it('kanal konusu değişikliği terminal ve Markdown çıktısında tek satırda, uzunluğuyla gösterilir', async () => {
    const h = harness();
    const dry = await dryRun(h, planJson([{ op: 'channel.update', id: CH.readme, set: { topic: 'Sunucu rehberi: önce kuralları oku.' } }]));
    const text = renderDryRun(dry.result, 'data/plans/konu.json');
    const markdown = renderDryRunMarkdown(dry.result, 'data/plans/konu.json');
    const changeLine = markdown.split('\n').find((l) => l.includes('Değişiklik:')) ?? '';
    expect(changeLine).toContain('konu:');
    expect(changeLine).toContain(`(${README_TOPIC.length} karakter)`);
    // Konunun sonraki satırları ayrı satır olarak sızmamalı (Markdown liste öğesi ve terminal hizası bozulur).
    expect(markdown).not.toContain('\n╭┈┈┈');
    expect(text).not.toContain('\n╭┈┈┈');
    for (const out of [text, markdown]) for (const dash of DASHES) expect(out.includes(dash)).toBe(false);
  });

  it('kısaltılan mesaj metni emoji ya da Unicode kalın harfin ortasından bölünmez', async () => {
    const h = harness();
    // 67. UTF-16 biriminde bir emoji başlıyor: birim bazlı kesme yarım karakter (bozuk metin) üretir.
    const content = `${'﹒'.repeat(66)}🟫 ${'𝐆𝐔𝐈𝐋𝐃'.repeat(4)}`;
    const dry = await dryRun(h, planJson([{ op: 'message.send', key: 'emoji.uzun', channelId: CH.chat, content }]));
    for (const out of [renderDryRun(dry.result, 'p.json'), renderDryRunMarkdown(dry.result, 'p.json')]) {
      expect(out.isWellFormed()).toBe(true);
      expect(out).toContain('...');
    }
  });
});

describe('onay kodu: plan ya da içerik dosyası değişince değişir', () => {
  it('içerik dosyası değişince onay kodu değişir ve eski kuru çalıştırmayla uygulama reddedilir', async () => {
    const h = harness();
    writeContent(h, 'duyuru.md', 'Raid Çarşamba 21.00\n');
    const json = planJson([{ op: 'message.send', key: 'raid.duyuru', channelId: CH.chat, contentFile: 'duyuru.md' }]);
    const first = await dryRun(h, json);
    expect((await dryRun(h, json)).result.confirmCode).toBe(first.result.confirmCode);

    writeContent(h, 'duyuru.md', 'Raid Perşembe 21.00\n');
    const changed = await dryRun(h, json);
    expect(changed.result.confirmCode).not.toBe(first.result.confirmCode);
    expect((await dryRun(h, { ...json, title: 'Başka başlık' })).result.confirmCode).not.toBe(changed.result.confirmCode);

    // Eski kuru çalıştırma (eski içerik) yeni içerikle uygulanamaz.
    const bundle = parsePlan(json, 'plan.json', h.paths);
    const snapshot = await captureSnapshot(h.api);
    const lookups = await collectLookups(h.api, bundle, snapshot, h.registry);
    const err = await executePlan({
      api: h.api,
      bundle,
      dryRun: first.result,
      snapshot,
      lookups,
      registry: h.registry,
      logger: h.logger,
      paths: h.paths,
      preBackupFile: 'yedek.json',
      confirmCode: first.result.confirmCode,
      allowHighRisk: false,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplyRefusedError);
    expect((err as ApplyRefusedError).reasons.join(' ')).toContain('hash farklı');
    expect(h.api.mutationCalls).toHaveLength(0);
  });
});

describe('paketleme: belgelenen politika', () => {
  it('yüksek risk, silme ve 3+ izin değişikliği ayrı pakettir; zaten uygun işlem sayılmaz; geri alma planı muaf ama yüksek risk bayrağını taşır', async () => {
    const h = harness();
    const highWithLow = await dryRun(
      h,
      planJson([
        { op: 'overwrite.set', channelId: CH.officerChat, target: ROLE.officer, allow: ['ViewChannel'] },
        { op: 'channel.update', id: CH.rules, set: { name: '🔸・kurallar' } },
      ]),
    );
    expect(highWithLow.result.ops.map((o) => o.risk)).toEqual(['high', 'low']);
    expect(highWithLow.result.problems.join(' ')).toContain('Yüksek riskli işlemler ayrı bir plana alınmalı');

    const deleteWithHigh = await dryRun(
      h,
      planJson([
        { op: 'channel.delete', id: CH.memes },
        { op: 'overwrite.set', channelId: CH.officerChat, target: ROLE.officer, allow: ['ViewChannel'] },
      ]),
    );
    expect(deleteWithHigh.result.ops.map((o) => o.risk)).toEqual(['high', 'high']);
    expect(deleteWithHigh.result.problems.join(' ')).toContain('Silme işlemleri ayrı onay paketi ister');

    const perms = [
      { op: 'overwrite.set', channelId: CH.chat, target: '@everyone', deny: ['AttachFiles'] },
      { op: 'overwrite.set', channelId: CH.memes, target: '@everyone', deny: ['AttachFiles'] },
      { op: 'channel.update', id: CH.officerTools, set: { parentId: CAT.credits, lockPermissions: true } },
      { op: 'channel.update', id: CH.roles, set: { topic: 'Rol seçimi' } },
    ];
    const massPerms = await dryRun(h, planJson(perms));
    expect(massPerms.result.problems.join(' ')).toContain('Toplu yetki değişikliği ayrı paket ister: 3 yetki işlemi (1, 2, 3)');
    expect((await dryRun(h, planJson([perms[0], perms[1], perms[3]]))).result.problems).toEqual([]);

    const withNoop = await dryRun(
      h,
      planJson([
        { op: 'overwrite.set', channelId: CH.madeBy, target: '@everyone', deny: ['Connect'] },
        { op: 'channel.update', id: CH.rules, set: { name: '🔸・kurallar' } },
      ]),
    );
    expect(withNoop.result.ops.map((o) => o.noop)).toEqual([true, false]);
    expect(withNoop.result.problems).toEqual([]);

    const rollback = await dryRun(
      h,
      planJson([{ op: 'channel.delete', id: CH.memes }, { op: 'channel.update', id: CH.rules, set: { name: '🔸・kurallar' } }], {
        kind: 'rollback',
        rollbackOf: '2026-11-16_120000_x',
      }),
    );
    expect(rollback.result.problems).toEqual([]);
    expect(rollback.result.highRisk).toBe(true);
    expect(rollback.result.valid).toBe(true);
  });
});
