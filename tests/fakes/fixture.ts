import { ChannelType } from 'discord.js';
import type { APIApplication, APIGuild, APIGuildIntegration, APIRole, APIUser, APIWebhook } from 'discord.js';
import { P } from '../../src/discord/permissions.ts';
import { FakeDiscordApi, type FakeChannel, type FakeState } from './fakeApi.ts';
import { sf } from './ids.ts';

/**
 * Tipik, biraz dağınık bir oyun topluluğu sunucusu (İngilizce kanal adlı). Testler bunu temel alır.
 * Bilinçli olarak yerleştirilmiş bulgular:
 * - @everyone'da MentionEveryone açık
 * - #lfg-dungeons kanalında @everyone için MentionEveryone allow (tehlikeli overwrite)
 * - OFFICERS kategorisi gizli ama #officer-logs eşitlenmemiş ve herkese açık
 * - Botun rolü (Server Manager) Guild Master, Officer ve carl-bot rollerinin altında
 * - Raid Leader ve PvP rolleri: 0 üye (Raid Leader) / tekrar eden amaçlı roller
 * - Tercih edilen dil en-US, sunucu Topluluk (COMMUNITY) değil
 */

export const IDS = {
  guild: sf(1, 1),
  owner: sf(2, 1),
  bot: sf(3, 1),
  carl: sf(3, 2),
  roles: {
    guildMaster: sf(4, 11),
    officer: sf(4, 10),
    carl: sf(4, 9),
    manager: sf(4, 8),
    raidLeader: sf(4, 7),
    member: sf(4, 6),
    pvp: sf(4, 5),
    pve: sf(4, 4),
    booster: sf(4, 3),
    muted: sf(4, 2),
    recruit: sf(4, 1),
  },
  categories: {
    welcome: sf(5, 1),
    community: sf(5, 2),
    game: sf(5, 3),
    officers: sf(5, 4),
    voice: sf(5, 5),
  },
  channels: {
    hello: sf(6, 1),
    rules: sf(6, 2),
    roles: sf(6, 3),
    announcements: sf(6, 4),
    chat: sf(6, 5),
    screenshots: sf(6, 6),
    media: sf(6, 7),
    botCommands: sf(6, 8),
    gameChat: sf(6, 9),
    guides: sf(6, 10),
    raidSignups: sf(6, 11),
    pvpBg: sf(6, 12),
    lfg: sf(6, 13),
    officerChat: sf(6, 14),
    officerLogs: sf(6, 15),
    generalVoice: sf(6, 16),
    raidVoice: sf(6, 17),
    bgVoice: sf(6, 18),
    afk: sf(6, 19),
  },
  foreignGuild: sf(9, 1),
  foreignChannel: sf(9, 2),
} as const;

const s = (bits: bigint): string => bits.toString();

const EVERYONE_PERMS =
  P.ViewChannel |
  P.SendMessages |
  P.ReadMessageHistory |
  P.AddReactions |
  P.EmbedLinks |
  P.AttachFiles |
  P.UseExternalEmojis |
  P.UseExternalStickers |
  P.CreateInstantInvite |
  P.ChangeNickname |
  P.Connect |
  P.Speak |
  P.UseVAD |
  P.Stream |
  P.UseApplicationCommands |
  P.SendMessagesInThreads |
  P.CreatePublicThreads |
  P.MentionEveryone;

function role(id: string, name: string, position: number, permissions: bigint, extra: Partial<APIRole> = {}): APIRole {
  const color = extra.color ?? 0;
  return {
    id,
    name,
    color,
    colors: { primary_color: color, secondary_color: null, tertiary_color: null },
    hoist: false,
    icon: null,
    unicode_emoji: null,
    position,
    permissions: s(permissions),
    managed: false,
    mentionable: false,
    flags: 0,
    ...extra,
  } as APIRole;
}

function channel(id: string, name: string, type: number, position: number, parentId: string | null, overwrites: FakeChannel['permission_overwrites'] = []): FakeChannel {
  return {
    id,
    guild_id: IDS.guild,
    type,
    name,
    position,
    parent_id: parentId,
    permission_overwrites: overwrites,
    flags: 0,
    last_message_id: null,
    ...(type === ChannelType.GuildVoice ? { bitrate: 64000, user_limit: 0, rtc_region: null } : { topic: null, nsfw: false, rate_limit_per_user: 0 }),
  };
}

const deny = (id: string, bits: bigint, type = 0): FakeChannel['permission_overwrites'][number] => ({ id, type, allow: '0', deny: s(bits) });
const allow = (id: string, bits: bigint, type = 0): FakeChannel['permission_overwrites'][number] => ({ id, type, allow: s(bits), deny: '0' });

export function buildFixtureState(): FakeState {
  const R = IDS.roles;
  const C = IDS.channels;
  const K = IDS.categories;
  const G = IDS.guild;
  const T = ChannelType.GuildText;
  const V = ChannelType.GuildVoice;

  const roles: APIRole[] = [
    role(G, '@everyone', 0, EVERYONE_PERMS),
    role(R.guildMaster, 'Guild Master', 11, P.Administrator, { hoist: true, color: 0xc9a227 }),
    role(
      R.officer,
      'Officer',
      10,
      P.KickMembers | P.BanMembers | P.ManageMessages | P.ManageNicknames | P.ModerateMembers | P.MentionEveryone | P.ViewAuditLog | P.MuteMembers | P.MoveMembers,
      { hoist: true, color: 0x7b2fbe },
    ),
    role(R.carl, 'carl-bot', 9, P.ManageRoles | P.ManageMessages | P.ViewAuditLog | P.ManageChannels | P.KickMembers | P.BanMembers | P.AddReactions, {
      managed: true,
      tags: { bot_id: IDS.carl },
    }),
    role(R.manager, 'Server Manager', 8, P.Administrator, { managed: true, tags: { bot_id: IDS.bot } }),
    role(R.raidLeader, 'Raid Leader', 7, P.ManageEvents | P.MentionEveryone | P.MuteMembers | P.MoveMembers, { color: 0xff7f00 }),
    role(R.member, 'Member', 6, 0n, { color: 0x2ecc71 }),
    role(R.pvp, 'PvP', 5, 0n, { color: 0xc0392b }),
    role(R.pve, 'PvE', 4, 0n, { color: 0x2980b9 }),
    role(R.booster, 'Server Booster', 3, 0n, { managed: true, color: 0xf47fff, tags: { premium_subscriber: null } }),
    role(R.muted, 'Muted', 2, 0n, { color: 0x818386 }),
    role(R.recruit, 'Recruit', 1, 0n),
  ];

  const channels: FakeChannel[] = [
    channel(K.welcome, 'WELCOME', ChannelType.GuildCategory, 0, null),
    channel(C.hello, 'hello', T, 0, K.welcome),
    channel(C.rules, 'rules', T, 1, K.welcome, [deny(G, P.SendMessages)]),
    channel(C.roles, 'roles', T, 2, K.welcome, [deny(G, P.SendMessages)]),
    channel(C.announcements, 'announcements', ChannelType.GuildAnnouncement, 3, K.welcome, [deny(G, P.SendMessages), allow(R.officer, P.SendMessages)]),

    channel(K.community, 'COMMUNITY', ChannelType.GuildCategory, 1, null),
    channel(C.chat, 'chat', T, 0, K.community),
    channel(C.screenshots, 'screenshots', T, 1, K.community),
    channel(C.media, 'media', T, 2, K.community),
    channel(C.botCommands, 'bot-commands', T, 3, K.community),

    channel(K.game, 'GAMING', ChannelType.GuildCategory, 2, null),
    channel(C.gameChat, 'game-chat', T, 0, K.game),
    channel(C.guides, 'guides', T, 1, K.game),
    channel(C.raidSignups, 'raid-signups', T, 2, K.game),
    channel(C.pvpBg, 'pvp-bg', T, 3, K.game),
    channel(C.lfg, 'lfg-dungeons', T, 4, K.game, [allow(G, P.MentionEveryone)]),

    channel(K.officers, 'OFFICERS', ChannelType.GuildCategory, 3, null, [deny(G, P.ViewChannel), allow(R.officer, P.ViewChannel)]),
    channel(C.officerChat, 'officer-chat', T, 0, K.officers, [deny(G, P.ViewChannel), allow(R.officer, P.ViewChannel)]),
    channel(C.officerLogs, 'officer-logs', T, 1, K.officers, [allow(R.officer, P.ViewChannel)]),

    channel(K.voice, 'VOICE', ChannelType.GuildCategory, 4, null),
    channel(C.generalVoice, 'General', V, 0, K.voice),
    channel(C.raidVoice, 'Raid', V, 1, K.voice),
    channel(C.bgVoice, 'BG Premade', V, 2, K.voice),
    channel(C.afk, 'AFK', V, 3, K.voice),
  ];

  const botUser: APIUser = { id: IDS.bot, username: 'Server Manager', discriminator: '0', global_name: null, avatar: null, bot: true };
  const carlUser: APIUser = { id: IDS.carl, username: 'carl-bot', discriminator: '0', global_name: null, avatar: null, bot: true };

  const guild = {
    id: G,
    name: 'Example Guild',
    icon: 'abc',
    splash: null,
    discovery_splash: null,
    owner_id: IDS.owner,
    afk_channel_id: C.afk,
    afk_timeout: 300,
    widget_enabled: false,
    verification_level: 1,
    default_message_notifications: 1,
    explicit_content_filter: 0,
    features: [],
    emojis: [{ id: sf(7, 1), name: 'portal', animated: false, managed: false, available: true, roles: [] }],
    stickers: [],
    mfa_level: 0,
    application_id: null,
    system_channel_id: C.hello,
    system_channel_flags: 0,
    rules_channel_id: null,
    vanity_url_code: null,
    description: null,
    banner: null,
    premium_tier: 0,
    premium_subscription_count: 2,
    preferred_locale: 'en-US',
    public_updates_channel_id: null,
    nsfw_level: 0,
    premium_progress_bar_enabled: false,
    safety_alerts_channel_id: null,
    approximate_member_count: 42,
    approximate_presence_count: 9,
    hub_type: null,
    incidents_data: null,
  } as unknown as Omit<APIGuild, 'roles'>;

  const integrations = [
    {
      id: sf(8, 1),
      name: 'Server Manager',
      type: 'discord',
      enabled: true,
      account: { id: IDS.bot, name: 'Server Manager' },
      application: { id: IDS.bot, name: 'Server Manager', icon: null, description: '', bot: botUser },
      scopes: ['bot', 'applications.commands'],
    },
    {
      id: sf(8, 2),
      name: 'carl-bot',
      type: 'discord',
      enabled: true,
      account: { id: IDS.carl, name: 'carl-bot' },
      application: { id: IDS.carl, name: 'carl-bot', icon: null, description: '', bot: carlUser },
      scopes: ['bot', 'applications.commands'],
    },
  ] as unknown as APIGuildIntegration[];

  const webhooks = [
    {
      id: sf(81, 1),
      type: 1,
      guild_id: G,
      channel_id: C.announcements,
      name: 'Patch Notes',
      avatar: null,
      application_id: null,
      token: 'fixture-webhook-token-AbCdEf0123456789-must-not-leak',
    },
  ] as unknown as (APIWebhook & { token?: string })[];

  const app = {
    id: IDS.bot,
    name: 'Server Manager',
    icon: null,
    description: '',
    bot_public: false,
    bot_require_code_grant: false,
    verify_key: 'x',
    team: null,
    summary: '',
    flags: 0,
  } as unknown as APIApplication;

  return {
    guild,
    roles,
    channels,
    foreignChannels: [{ ...channel(IDS.foreignChannel, 'other-guild-chat', T, 0, null), guild_id: IDS.foreignGuild }],
    members: {
      [IDS.owner]: { roles: [R.guildMaster] },
      [IDS.bot]: { roles: [R.manager] },
    },
    messages: {},
    integrations,
    webhooks,
    onboarding: { guild_id: G, prompts: [], default_channel_ids: [], enabled: false, mode: 0 },
    welcomeScreen: null,
    scheduledEvents: [],
    autoModRules: [],
    roleMemberCounts: {
      [R.guildMaster]: 1,
      [R.officer]: 3,
      [R.carl]: 1,
      [R.manager]: 1,
      [R.raidLeader]: 0,
      [R.member]: 25,
      [R.pvp]: 8,
      [R.pve]: 5,
      [R.booster]: 2,
      [R.muted]: 0,
      [R.recruit]: 4,
    },
    botUser,
    app,
    userGuilds: [
      { id: G, name: 'Example Guild', icon: null, banner: null, owner: false, permissions: '8', features: [] },
    ],
  };
}

/** Fixture'lı sahte API: kurallar kanalında sahibin sabitlenmiş mesajı, merhaba kanalında carl-bot mesajı. */
export function buildFixtureApi(): FakeDiscordApi {
  const api = new FakeDiscordApi(buildFixtureState());
  api.addMessage(IDS.channels.rules, IDS.owner, '1. Be nice. 2. No spam. 3. Have fun.', { pinned: true });
  api.addMessage(IDS.channels.hello, IDS.carl, 'Welcome to the server!', { bot: true });
  api.addMessage(IDS.channels.announcements, IDS.owner, 'Server is open!');
  api.calls.length = 0;
  return api;
}
