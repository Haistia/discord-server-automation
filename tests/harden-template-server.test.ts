import { ChannelType } from 'discord.js';
import type { APIGuildIntegration, APIRole, APIUser } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { analyzeServer, type ServerAnalysis } from '../src/analysis/index.ts';
import { plainText } from '../src/analysis/naming.ts';
import { TIE_RULE_TR } from '../src/analysis/permissionsAudit.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import type { Snapshot } from '../src/inventory/types.ts';
import { renderPermissionsAudit } from '../src/reports/permissionsAudit.ts';
import { renderServerAudit } from '../src/reports/serverAudit.ts';
import { buildStructureView } from '../src/reports/structureView.ts';
import { FakeDiscordApi, type FakeChannel, type FakeState } from './fakes/fakeApi.ts';
import { buildFixtureState, IDS } from './fakes/fixture.ts';
import { sf } from './fakes/ids.ts';

/**
 * Hazır bir şablonla kurulmuş, büyük bir topluluk sunucusunda salt okunur denetimin kalitesi (sunucu sahibinin
 * gözüyle). Veri tamamen sentetiktir; şablonla kurulan sunucularda sık görülen durumları bir arada içerir:
 * süslü yazılı kategori ve rol adları, tüm rollerin aynı konum değerinde (1) olması, bot rolünün en yeni rol olması,
 * onlarca üyesiz rol, ayraç rolleri, şablonun tanıtım (credit) rolleri ve kanalları, türü tanınmayan bir kanal.
 */

type RoleRow = [name: string, members: number, permissions: string, managed: 0 | 1, hoist: 0 | 1, color: number];
type ChannelRow = [type: number, name: string, parent: number, position: number, everyoneDeny: string | null, topic: string | null];

/** A-Z harflerini matematiksel kalın büyük harfle yazar (kategori ve yetkili rol adlarının yazı tipi). */
function bold(text: string): string {
  return [...text].map((ch) => (/[A-Z]/u.test(ch) ? String.fromCodePoint(0x1d400 + ch.charCodeAt(0) - 65) : ch)).join('');
}

/** a-z harflerini matematiksel kalın küçük harfle yazar. */
function boldLower(text: string): string {
  return [...text].map((ch) => (/[a-z]/u.test(ch) ? String.fromCodePoint(0x1d41a + ch.charCodeAt(0) - 97) : ch)).join('');
}

const SEP = '• ────────────── •';
/** Harfsiz süs adı: şablonun tanıtım kategorisi ve aynı adlı rol. */
const CREDIT_DECOR = '⋆｡°✩ ⋆｡°✩ ⋆｡°✩';
const MADE_BY = `ᴍᴀᴅᴇ ʙʏ ${boldLower('someone')} ⏾`;
const INVITE = 'discord.gg/example-template';
const CREDITS = 'ᴄʀᴇᴅɪᴛꜱ ᴀᴘᴘʀᴇᴄɪᴀᴛᴇᴅ ♡';
const CONNECT_DENY = (1n << 20n).toString();
const CATEGORY = (word: string): string => `━━━ ${bold(word)} ━━━`;
const README_TOPIC =
  `${'⋅•⋅'.repeat(12)}\nThank you for checking out this template!\n\n╭┈┈┈ links\n┊ → More templates\n┊ → https://${INVITE}\n╰┈┈┈┈┈┈┈\n` +
  '╭┈┈┈ guidelines\n┊ → Credit appreciated (not required for personal use)\n┊ → Editing and customizing allowed\n╰┈┈┈┈┈┈┈';

interface TemplateData {
  everyonePermissions: string;
  ownerRole: number;
  selfRole: number;
  xenonRole: number;
  roles: RoleRow[];
  channels: ChannelRow[];
}

/** Roller hiyerarşi sırasıyla (en eski ve en üstteki önce); hepsi aynı konum değerinde. */
const DATA: TemplateData = {
  everyonePermissions: '2222085186637377',
  ownerRole: 7,
  selfRole: 47,
  xenonRole: 0,
  roles: [
    ['Xenon', 1, '8', 1, 0, 0],
    [CREDIT_DECOR, 0, '0', 0, 0, 197379],
    [MADE_BY, 0, '0', 0, 0, 131586],
    [INVITE, 0, '0', 0, 0, 131586],
    [CREDITS, 0, '0', 0, 0, 131586],
    [SEP, 0, '0', 0, 0, 2434341],
    [bold('ADMIN'), 0, '8', 0, 1, 1710618],
    [bold('OWNER'), 1, '0', 0, 1, 9306112],
    [bold('MODERATOR'), 0, '0', 0, 1, 12000284],
    [bold('OFFICER'), 0, '0', 0, 1, 8003102],
    [bold('VETERAN'), 0, '0', 0, 1, 10506797],
    [bold('MEMBER'), 4, '0', 0, 1, 12597547],
    [bold('TRIAL'), 0, '0', 0, 1, 7162945],
    [bold('GUEST'), 0, '0', 0, 1, 6111287],
    [SEP, 0, '0', 0, 0, 2434341],
    ['✅', 0, '0', 0, 0, 0],
    ['❌', 0, '0', 0, 0, 11342935],
    [SEP, 0, '0', 0, 0, 2434341],
    [bold('BOTS'), 0, '0', 0, 1, 5592405],
    ['🤐﹒Silenced', 0, '0', 0, 0, 5592405],
    [SEP, 0, '0', 0, 0, 2434341],
    ['🖥️﹒PC', 0, '0', 0, 0, 3447003],
    ['🎮﹒PlayStation', 0, '0', 0, 0, 1752220],
    ['🎮﹒Xbox', 0, '0', 0, 0, 3066993],
    ['🕹️﹒Switch', 0, '0', 0, 0, 15158332],
    ['📱﹒Mobile', 0, '0', 0, 0, 10181046],
    [SEP, 0, '0', 0, 0, 2434341],
    ['🌍﹒EU', 0, '0', 0, 0, 2600544],
    ['🌎﹒NA', 0, '0', 0, 0, 12597547],
    ['🌏﹒Asia', 0, '0', 0, 0, 15105570],
    ['🌐﹒Other', 0, '0', 0, 0, 9807270],
    [SEP, 0, '0', 0, 0, 2434341],
    ['🔔﹒Events', 0, '0', 0, 0, 15844367],
    ['🎁﹒Giveaways', 0, '0', 0, 0, 15277667],
    ['📰﹒Patch Notes', 0, '0', 0, 0, 3426654],
    ['🎥﹒Streams', 0, '0', 0, 0, 10038562],
    [SEP, 0, '0', 0, 0, 2434341],
    ['ıll﹒Casual', 0, '0', 0, 0, 12411153],
    ['ıll﹒PvE', 0, '0', 0, 0, 15105570],
    ['ıll﹒PvP', 0, '0', 0, 0, 13857051],
    ['ıll﹒Competitive', 0, '0', 0, 0, 10506251],
    [SEP, 0, '0', 0, 0, 2434341],
    ['⭐﹒Bronze', 0, '0', 0, 0, 11027200],
    ['⭐﹒Silver', 0, '0', 0, 0, 12370112],
    ['⭐﹒Gold', 0, '0', 0, 0, 15844367],
    ['⭐﹒Platinum', 0, '0', 0, 0, 5025616],
    ['⭐﹒Diamond', 0, '0', 0, 0, 3447003],
    ['Server Manager', 1, '8', 1, 0, 0],
  ],
  channels: [
    [20, 'server-hub', -1, 0, null, null],
    [4, CATEGORY('WELCOME'), -1, 0, null, null],
    [0, '🔸・hello', 1, 0, null, null],
    [0, '🔸・rules', 1, 1, null, null],
    [0, '🔸・roles', 1, 2, null, null],
    [0, '🔸・bot-commands', 1, 3, null, null],
    [4, CATEGORY('READ ME !'), -1, 1, null, null],
    [0, '﹒﹒﹒﹒readme﹒﹒﹒﹒', 6, 4, null, README_TOPIC],
    [4, CATEGORY('COMMUNITY'), -1, 2, null, null],
    [0, '🔹・chat', 8, 5, null, null],
    [0, '🔹・in-game-chat', 8, 6, null, null],
    [0, '🔹・memes', 8, 7, null, null],
    [0, '🔹・introductions', 8, 8, null, null],
    [0, '🔹・pets', 8, 9, null, null],
    [0, '🔹・irl', 8, 10, null, null],
    [2, '🔊・music bot', 8, 0, null, null],
    [2, '🔊・chill', 8, 1, null, null],
    [2, '🔊・yapping', 8, 2, null, null],
    [4, CATEGORY('EVENTS'), -1, 3, null, null],
    [0, '🔸・giveaways', 18, 11, null, null],
    [0, '🔸・patch-notes', 18, 12, null, null],
    [0, '🔸・clips', 18, 13, null, null],
    [4, CATEGORY('GUIDES'), -1, 4, null, null],
    [15, '🔸・dungeon-guides', 22, 14, null, null],
    [15, '🔸・raid-guides', 22, 15, null, null],
    [4, CATEGORY('DUNGEONS'), -1, 5, null, null],
    [0, '🔸・lfg', 25, 16, null, null],
    [2, '🔊・dungeon group 1', 25, 3, null, null],
    [2, '🔊・dungeon group 2', 25, 4, null, null],
    [4, CATEGORY('PVP'), -1, 6, null, null],
    [0, '🔸・battlegrounds', 29, 17, null, null],
    [0, '🔸・world-pvp', 29, 18, null, null],
    [2, '🔊・pvp group 1', 29, 5, null, null],
    [2, '🔊・pvp group 2', 29, 6, null, null],
    [4, CATEGORY('RAID'), -1, 7, null, null],
    [0, '🔸・raid-chat', 34, 19, null, null],
    [0, '🔸・pug-info', 34, 20, null, null],
    [0, '🔸・gearcheck', 34, 21, null, null],
    [0, '🔸・loot-council', 34, 22, null, null],
    [2, '🔊・raid group 1', 34, 7, null, null],
    [2, '🔊・raid group 2', 34, 8, null, null],
    [4, CATEGORY('SUPPORT'), -1, 8, null, null],
    [0, '🔸・help', 41, 23, null, null],
    [0, '🔸・suggestions', 41, 24, null, null],
    [4, CATEGORY('OFFICER'), -1, 9, null, null],
    [0, '🔸・officer-chat', 44, 25, null, null],
    [0, '🔸・officer-tools', 44, 26, null, null],
    [2, '🔊・officer meeting', 44, 9, null, null],
    [4, CATEGORY('ADMIN'), -1, 10, null, null],
    [0, '🔸・admin-chat', 48, 27, null, null],
    [0, '🔸・server-log', 48, 28, null, null],
    [0, '🔸・mod-log', 48, 29, null, null],
    [4, CREDIT_DECOR, -1, 11, CONNECT_DENY, null],
    [2, MADE_BY, 52, 10, CONNECT_DENY, null],
    [2, INVITE, 52, 11, CONNECT_DENY, null],
    [2, CREDITS, 52, 12, CONNECT_DENY, null],
  ],
};

const XENON = sf(3, 9);
const roleId = (i: number): string => (1_500_000_000_000_000_000n + BigInt(i)).toString();
const channelId = (i: number): string => (1_600_000_000_000_000_000n + BigInt(i)).toString();

function apiRole(id: string, name: string, position: number, permissions: string, extra: Partial<APIRole> = {}): APIRole {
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
    permissions,
    managed: false,
    mentionable: false,
    flags: 0,
    ...extra,
  } as APIRole;
}

/** Sahte API durumu: tüm roller aynı konum değerinde (1), bot rolü en yeni rol. */
function templateState(): FakeState {
  const base = buildFixtureState();
  const G = IDS.guild;
  const roles: APIRole[] = [
    apiRole(G, '@everyone', 0, DATA.everyonePermissions),
    ...DATA.roles.map(([name, , permissions, managed, hoist, color], i) =>
      apiRole(roleId(i), name, 1, permissions, {
        color,
        hoist: hoist === 1,
        managed: managed === 1,
        ...(i === DATA.xenonRole ? { tags: { bot_id: XENON } } : i === DATA.selfRole ? { tags: { bot_id: IDS.bot } } : {}),
      }),
    ),
  ];
  const channels: FakeChannel[] = DATA.channels.map(([type, name, parent, position, deny, topic], i) => ({
    id: channelId(i),
    guild_id: G,
    type,
    name,
    position,
    parent_id: parent >= 0 ? channelId(parent) : null,
    permission_overwrites: deny ? [{ id: G, type: 0, allow: '0', deny }] : [],
    flags: 0,
    last_message_id: null,
    ...(type === ChannelType.GuildVoice ? { bitrate: 64000, user_limit: 0, rtc_region: null } : { topic, nsfw: false, rate_limit_per_user: 0 }),
  }));
  const xenonUser: APIUser = { id: XENON, username: 'Xenon', discriminator: '0', global_name: null, avatar: null, bot: true };
  const self = base.integrations[0];
  if (!self) throw new Error('fixture entegrasyonu bulunamadı');
  const xenon = {
    id: sf(8, 9),
    name: 'Xenon',
    type: 'discord',
    enabled: true,
    account: { id: XENON, name: 'Xenon' },
    application: { id: XENON, name: 'Xenon', icon: null, description: '', bot: xenonUser },
    scopes: ['applications.commands', 'bot'],
  } as unknown as APIGuildIntegration;
  return {
    ...base,
    guild: {
      ...base.guild,
      verification_level: 1,
      explicit_content_filter: 2,
      default_message_notifications: 1,
      mfa_level: 0,
      features: [],
      preferred_locale: 'en-US',
      system_channel_id: null,
      rules_channel_id: null,
      afk_channel_id: null,
      approximate_member_count: 8,
      approximate_presence_count: 3,
      premium_subscription_count: 0,
      emojis: [],
    } as unknown as FakeState['guild'],
    roles,
    channels,
    members: { [IDS.owner]: { roles: [roleId(DATA.ownerRole)] }, [IDS.bot]: { roles: [roleId(DATA.selfRole)] } },
    messages: {},
    integrations: [self, xenon],
    webhooks: [],
    roleMemberCounts: Object.fromEntries(DATA.roles.map(([, members], i) => [roleId(i), members])),
  };
}

interface Rendered {
  snap: Snapshot;
  analysis: ServerAnalysis;
  server: string;
  perms: string;
  view: ReturnType<typeof buildStructureView>;
}

let cached: Promise<Rendered> | null = null;
function rendered(): Promise<Rendered> {
  cached ??= (async () => {
    const snap = await captureSnapshot(new FakeDiscordApi(templateState()));
    const analysis = analyzeServer(snap);
    return { snap, analysis, server: renderServerAudit(snap, analysis), perms: renderPermissionsAudit(snap, analysis), view: buildStructureView(snap, analysis) };
  })();
  return cached;
}

const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`, 'u');
/** Birleşik aksan işaretleri (U+0300 - U+036F): öneride harf uydurmak için kullanılmamalı. */
const COMBINING_DIACRITICS = new RegExp(`[${String.fromCodePoint(0x300)}-${String.fromCodePoint(0x36f)}]`, 'u');

function section(md: string, heading: string): string {
  const start = md.indexOf(heading);
  if (start < 0) return '';
  const rest = md.slice(start + heading.length);
  const next = rest.search(/\n## /u);
  return next < 0 ? rest : rest.slice(0, next);
}

const finding = (a: ServerAnalysis, id: string): ServerAnalysis['findings'][number] | undefined => a.findings.find((f) => f.id === id);
const naming = (a: ServerAnalysis, current: string): ServerAnalysis['naming'][number] | undefined => a.naming.find((n) => n.currentName === current);
const channelName = (pred: (name: string) => boolean): string => {
  const row = DATA.channels.find(([, name]) => pred(name));
  if (!row) throw new Error('kanal bulunamadı');
  return row[1];
};
/** Kategori adı, düz okunuşundaki kelimeyle bulunur ("WELCOME"). */
const categoryOf = (word: string): string => channelName((n) => plainText(n).includes(` ${word} `));
const endsWith = (suffix: string): string => channelName((n) => n.endsWith(suffix));
const TEMPLATE_ROLES = [CREDIT_DECOR, MADE_BY, INVITE, CREDITS];
const LEFTOVER_CHANNELS = [52, 53, 54, 55];

describe('şablon sunucusu: boş roller ve tekrar eden bulgular', () => {
  it('üyesi olmayan roller tek bulguda toplanır, rapor kısa kalır', async () => {
    const { analysis, server, perms } = await rendered();
    const empties = analysis.findings.filter((f) => f.id.startsWith('roles.empty'));
    expect(empties.map((f) => f.id)).toEqual(['roles.empty']);
    const empty = empties[0];
    expect(empty?.title).toBe('Üyesi olmayan 40 rol');
    expect(empty?.targets).toHaveLength(40);
    expect(empty?.detail).toContain('ve 15 rol daha');
    expect(empty?.detail).toContain('(8 tane)');
    // Hedef listesi anlamlı rollerle başlar; ayraç rolü ilk sırada değil.
    expect(empty?.targets[0]?.name).toBe(bold('ADMIN'));
    // Şablon kalıntısı roller boş rol sayılmaz.
    for (const name of TEMPLATE_ROLES) expect(empty?.targets.map((t) => t.name)).not.toContain(name);

    expect(analysis.findings.length).toBeLessThan(30);
    expect(server.split('\n').length).toBeLessThan(600);
    expect(perms.split('\n').length).toBeLessThan(250);
    expect(section(server, '### En önemli 5 sorun')).not.toContain('roles.empty');
  });

  it('hiçbir satır onlarca rol adı sıralamaz (tablolar hariç)', async () => {
    const { server, perms } = await rendered();
    const names = DATA.roles.map(([name]) => name).filter((n) => !/^[\s\p{P}\p{S}]+$/u.test(n));
    for (const md of [server, perms]) {
      for (const line of md.split('\n')) {
        if (line.startsWith('|')) continue;
        const hits = names.filter((n) => line.includes(n)).length;
        expect(hits, line.slice(0, 120)).toBeLessThanOrEqual(20);
      }
    }
  });
});

describe('şablon sunucusu: süslü (matematiksel kalın) kategori adları', () => {
  it('kelimeler NFKC ile tanınır, öneri aynı yazı tipiyle ve süslemeyle yazılır', async () => {
    const { analysis } = await rendered();
    const expectRename = (word: string, tr: string, confidence: 'high' | 'medium'): void => {
      const current = categoryOf(word);
      expect(naming(analysis, current), word).toMatchObject({
        suggestedName: current.replace(bold(word), bold(tr)),
        changed: true,
        confidence,
        skip: null,
      });
    };
    expectRename('WELCOME', 'MERHABA', 'medium');
    expectRename('COMMUNITY', 'TOPLULUK', 'high');
    expectRename('GUIDES', 'REHBERLER', 'high');
    expectRename('SUPPORT', 'DESTEK', 'high');
    const readMe = categoryOf('READ');
    expect(naming(analysis, readMe)?.suggestedName).toBe(readMe.replace(bold('READ ME'), bold('BURAYI OKU')));
    // Ş ve İ bu yazı tipinde yok: neden açıklanır.
    expect(naming(analysis, categoryOf('WELCOME'))?.reason).toContain('HOŞ GELDİN bu yazı tipiyle yazılamıyor (Ş, İ yok)');
  });

  it('A-Z ile yazılabilen karşılığı olmayan kelime olduğu gibi kalır ve nedeni yazılır', async () => {
    const { analysis } = await rendered();
    const events = naming(analysis, categoryOf('EVENTS'));
    expect(events).toMatchObject({ changed: false, confidence: 'medium', skip: null });
    expect(events?.reason).toContain('ETKİNLİKLER');
    expect(events?.reason).toContain('İ yok');
  });

  it('oyun terimleri (DUNGEONS, PVP, RAID, OFFICER, ADMIN) korunur ve nedeni yazılır', async () => {
    const { analysis } = await rendered();
    for (const word of ['DUNGEONS', 'PVP', 'RAID', 'OFFICER', 'ADMIN']) {
      const n = naming(analysis, categoryOf(word));
      expect(n, word).toMatchObject({ changed: false, confidence: 'high', keptTerms: [word] });
      expect(n?.reason).toContain(`Oyun ve Discord terimi olduğu gibi kalır: ${word}`);
    }
    expect(analysis.style.categoryCase).toBe('upper');
    expect(analysis.style.fonts).toEqual([{ label: 'matematiksel kalın', names: 11 }]);
  });

  it('önerilerde birleşik aksan işareti, uzun çizgi ya da düz Türkçe harf karışmış süslü ad yok', async () => {
    const { analysis } = await rendered();
    for (const n of analysis.naming) {
      if (n.suggestedName === null) continue;
      expect(n.suggestedName, n.currentName).not.toMatch(COMBINING_DIACRITICS);
      expect(n.suggestedName).not.toMatch(DASHES);
      expect(n.reason).not.toMatch(COMBINING_DIACRITICS);
    }
  });
});

describe('şablon sunucusu: türü tanınmayan kanal (tür 20)', () => {
  it('ad önerilmez, kategorisiz kanal sayılmaz, açık bir not yazılır', async () => {
    const { analysis, server } = await rendered();
    expect(naming(analysis, 'server-hub')).toMatchObject({ suggestedName: null, changed: false, skip: 'unknown-type' });
    expect(naming(analysis, 'server-hub')?.reason).toContain('tanınmıyor');
    expect(finding(analysis, 'structure.uncategorized')).toBeUndefined();
    expect(finding(analysis, 'structure.unknown-channel-type')?.targets.map((t) => t.name)).toEqual(['server-hub']);
    expect(server).toContain('tür 20 (tanınmıyor, dokunma)');
    expect(server).toContain('Türü tanınmayan kanal, öneri yok: server-hub (tür 20)');
    expect(server).not.toContain('#server-hub');
    expect(analysis.summary.unknownTypeChannels).toBe(1);
  });
});

describe('şablon sunucusu: kanal adı önerileri doğal Türkçe', () => {
  it('kelime grupları ve argo doğru çevrilir', async () => {
    const { analysis } = await rendered();
    const expectName = (suffix: string, tr: string): void => {
      const current = endsWith(suffix);
      expect(naming(analysis, current)?.suggestedName, suffix).toBe(current.slice(0, -suffix.length) + tr);
    };
    expectName('in-game-chat', 'oyun-içi-sohbet');
    expectName('pets', 'patiler');
    expectName('yapping', 'geyik');
    expectName('introductions', 'tanışma');
    expectName('patch-notes', 'yama-notları');
    expectName('giveaways', 'çekilişler');
    expectName('readme﹒﹒﹒﹒', 'burayı-oku﹒﹒﹒﹒');
    expectName('music bot', 'müzik botu');
    expectName('officer-tools', 'officer-araçları');
    expectName('officer meeting', 'officer toplantısı');
    expect(naming(analysis, endsWith('pets'))?.reason).toContain('Alternatif: evcil-hayvanlar');
  });

  it('yerleşik oyun ve Discord terimleri olduğu gibi kalır (yüksek güven)', async () => {
    const { analysis } = await rendered();
    for (const suffix of ['irl', 'gearcheck', 'battlegrounds', 'world-pvp', 'loot-council', 'lfg']) {
      expect(naming(analysis, endsWith(suffix)), suffix).toMatchObject({ changed: false, confidence: 'high', skip: null });
    }
    expect(naming(analysis, endsWith('pug-info'))?.suggestedName).toBe(endsWith('pug-info').replace('pug-info', 'pug-bilgisi'));
  });
});

describe('şablon sunucusu: şablon kalıntıları', () => {
  it('tanıtım rolleri, kanalları ve kategorisi tek bulguda toplanır', async () => {
    const { analysis } = await rendered();
    const t = finding(analysis, 'structure.template-leftovers');
    expect(t).toMatchObject({ severity: 'low', area: 'structure', needsOwner: true });
    const names = t?.targets.map((x) => x.name) ?? [];
    for (const name of TEMPLATE_ROLES) expect(names).toContain(name);
    expect(names).toEqual(expect.arrayContaining(LEFTOVER_CHANNELS.map((i) => DATA.channels[i]?.[1])));
    // Şablon README'si konu metni olarak duran kanal da işaretlenir ama silinmesi önerilmez.
    expect(names).toContain(endsWith('readme﹒﹒﹒﹒'));
    expect(t?.recommendation).toContain('ayrı bir silme planı');
    expect(t?.detail).toContain('yalnız konusu değişebilir');
  });

  it('kalıntılar ad önerisi, uzun ad, kapsam ve stil sonuçlarına karışmaz', async () => {
    const { analysis } = await rendered();
    const leftovers = LEFTOVER_CHANNELS.map((i) => DATA.channels[i]?.[1] ?? '');
    for (const name of leftovers) expect(naming(analysis, name), name).toMatchObject({ suggestedName: null, skip: 'template' });
    expect(finding(analysis, 'structure.long-names')?.targets.map((x) => x.name) ?? []).not.toContain(MADE_BY);
    const voice = analysis.coverage.find((c) => c.area === 'Ses kanalları');
    for (const i of LEFTOVER_CHANNELS) expect(voice?.channelIds).not.toContain(channelId(i));
    // 10 ses kanalının hepsi sayılmaz: kapsam notu kısa kalır.
    expect(voice?.channelIds).toHaveLength(10);
    expect(voice?.note).toContain('ve 4 kanal daha');
    expect(analysis.style.separators).not.toContain('♡');
    expect(analysis.style.separators.length).toBeLessThanOrEqual(8);
  });
});

describe('şablon sunucusu: rol hiyerarşisi (48 rol aynı konum değerinde)', () => {
  it('sıra (rank) kullanılır; eşitlik bir kez, kısaca anlatılır', async () => {
    const { analysis, server, perms } = await rendered();
    const h = finding(analysis, 'hierarchy.roles-above-bot');
    expect(h?.title).toBe('Rol hiyerarşisinde botun üstünde 47 rol var');
    expect(h?.detail).toContain('sıra 48/49');
    expect(h?.detail.split('konum değeri botun rolüyle aynı (1)')).toHaveLength(2);
    expect(h?.detail).toContain('(14 ayraç ya da şablon kalıntısı rol dahil)');
    for (const name of TEMPLATE_ROLES) {
      expect(h?.detail).not.toContain(name);
      expect(h?.recommendation).not.toContain(name);
    }
    expect(h?.targets[0]?.name).toBe('Xenon');
    // Uzun eşitlik açıklaması her raporda tam bir kez geçer (bulguda); tablolarda kısa not var.
    for (const md of [server, perms]) expect(md.split(TIE_RULE_TR)).toHaveLength(2);
    expect(section(server, '## Roller')).toContain('48 rolün Discord konum değeri aynı (1)');
  });

  it('botun yönetemediği roller tablosu kısa ve önemli rollerle başlar', async () => {
    const { perms } = await rendered();
    const bot = section(perms, '### Botun yönetemediği roller');
    const rows = bot.split('\n').filter((l) => /^\| \d+ \|/u.test(l));
    expect(rows).toHaveLength(15);
    expect(bot).toContain(`| 8 | ${bold('OWNER')} | 1 |`);
    expect(bot).toContain(`| 12 | ${bold('MEMBER')} | 4 |`);
    expect(bot).toContain('| 48 | Server Manager | 1 | botun kendi rolü');
    expect(bot).not.toContain('discord.gg');
    expect(bot).toContain('kalan 33 rol de yönetilemiyor');
    expect(bot.match(/konum değeri eşit\)/gu)?.length ?? 0).toBeLessThanOrEqual(16);
  });

  it('rank alanı olmayan eski yedek aynı sırayla analiz edilir ve raporlar kısa kalır', async () => {
    const { snap } = await rendered();
    const old: Snapshot = structuredClone(snap);
    for (const r of old.roles) delete (r as { rank?: number }).rank;
    if (old.bot.highestRole) delete (old.bot.highestRole as { rank?: number }).rank;
    const before = structuredClone(old);
    const analysis = analyzeServer(old);
    expect(old).toEqual(before);
    expect(finding(analysis, 'hierarchy.roles-above-bot')?.detail).toContain('sıra 48/49');
    expect(analysis.findings.filter((f) => f.id.startsWith('roles.empty')).map((f) => f.id)).toEqual(['roles.empty']);
    const server = renderServerAudit(old, analysis);
    const perms = renderPermissionsAudit(old, analysis);
    expect(server.split('\n').length).toBeLessThan(600);
    expect(perms.split('\n').length).toBeLessThan(250);
    expect(section(server, '## Roller')).toContain('| 48 | Server Manager |');
    expect(server).not.toContain('undefined');
    expect(buildStructureView(old, analysis).roles.every((r) => Number.isInteger(r.rank))).toBe(true);
  });
});

describe('şablon sunucusu: diğer kalite sorunları', () => {
  it('Xenon adından tanınır (yedekleme / şablon); tanınmayan bot bulgusu çıkmaz', async () => {
    const { analysis } = await rendered();
    const xenon = analysis.bots.find((b) => b.name === 'Xenon');
    expect(xenon).toMatchObject({ knownAs: 'Xenon', likelyPurposes: ['yedekleme / şablon'] });
    expect(finding(analysis, 'bots.unrecognized')).toBeUndefined();
    expect(finding(analysis, `bots.administrator:${XENON}`)?.detail).toContain('yedekleme ve şablon botu');
  });

  it('officer ve admin kanalları genel sohbet sayılmaz; oyun içi sohbet oyun sohbeti alanındadır', async () => {
    const { analysis } = await rendered();
    const area = (name: string): ServerAnalysis['coverage'][number] | undefined => analysis.coverage.find((c) => c.area === name);
    const chat = DATA.channels.findIndex(([, n]) => n.endsWith('・chat'));
    expect(area('Genel sohbet')?.channelIds).toEqual([channelId(chat)]);
    const inGame = DATA.channels.findIndex(([, n]) => n.endsWith('in-game-chat'));
    expect(area('Oyun sohbeti')).toMatchObject({ status: 'covered', channelIds: [channelId(inGame)] });
  });

  it('herkese açık yetkili kanalları bulunur; kimsede olmayan Yönetici rolü yüksek önemde gösterilmez', async () => {
    const { analysis } = await rendered();
    const staff = finding(analysis, 'security.staff-channels-public');
    expect(staff?.severity).toBe('medium');
    expect(staff?.targets.map((t) => t.name)).toEqual(
      expect.arrayContaining([categoryOf('OFFICER'), categoryOf('ADMIN'), endsWith('admin-chat'), endsWith('mod-log'), endsWith('officer-chat')]),
    );
    const admin = analysis.findings.find((f) => f.id.startsWith('security.admin-role:'));
    expect(admin?.severity).toBe('low');
    expect(admin?.title).toBe(`Kimsede olmayan Yönetici yetkili rol: ${bold('ADMIN')}`);
    expect(admin?.detail).not.toContain('Bu üyelerden birinin');
  });

  it('raporlar Türkçe, uzun çizgisiz; konu önizlemesi süs yerine metni gösterir', async () => {
    const { server, perms, view } = await rendered();
    for (const md of [server, perms]) {
      expect(md).not.toMatch(DASHES);
      expect(md).not.toContain('undefined');
      expect(md).not.toContain('NaN');
    }
    expect(server).toContain('...Thank you for checking out');
    expect(view.roles.find((r) => r.name === 'Server Manager')).toMatchObject({ position: 1, rank: 48 });
  });
});
