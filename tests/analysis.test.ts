import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ChannelType, Locale } from 'discord.js';
import type { APIGuildIntegration } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { recognizeBot } from '../src/analysis/bots.ts';
import { analyzeServer, type ServerAnalysis } from '../src/analysis/index.ts';
import { detectNamingStyle, suggestChannelName } from '../src/analysis/naming.ts';
import { roleNameKey } from '../src/analysis/permissionsAudit.ts';
import { P } from '../src/discord/permissions.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import type { ChannelInfo, Snapshot } from '../src/inventory/types.ts';
import { FakeDiscordApi, type FakeState } from './fakes/fakeApi.ts';
import { buildFixtureApi, buildFixtureState, IDS } from './fakes/fixture.ts';
import { sf } from './fakes/ids.ts';

const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`, 'u');

async function analyzeFixture(): Promise<{ snap: Snapshot; analysis: ServerAnalysis }> {
  const snap = await captureSnapshot(buildFixtureApi());
  return { snap, analysis: analyzeServer(snap) };
}

async function analyzeState(mutate: (state: FakeState) => void): Promise<ServerAnalysis> {
  const state = buildFixtureState();
  mutate(state);
  return analyzeServer(await captureSnapshot(new FakeDiscordApi(state)));
}

const findingIds = (a: ServerAnalysis): string[] => a.findings.map((f) => f.id);
const finding = (a: ServerAnalysis, id: string): ServerAnalysis['findings'][number] | undefined => a.findings.find((f) => f.id === id);
const naming = (a: ServerAnalysis, channelId: string): ServerAnalysis['naming'][number] | undefined => a.naming.find((n) => n.channelId === channelId);

function channel(name: string, type: number): Pick<ChannelInfo, 'id' | 'name' | 'type' | 'parentName'> {
  return { id: '1', name, type, parentName: null };
}

describe('analyzeServer: fixture bulguları', () => {
  it('@everyone rolündeki MentionEveryone ve #lfg-dungeons kanal kuralı tehlikeli bulunur', async () => {
    const { analysis } = await analyzeFixture();
    const everyone = finding(analysis, 'security.everyone-dangerous');
    expect(everyone?.severity).toBe('high');
    expect(everyone?.detail).toContain('MentionEveryone');
    expect(everyone?.targets[0]).toMatchObject({ type: 'role', id: IDS.guild, name: '@everyone' });

    const overwrite = finding(analysis, `security.everyone-overwrite:${IDS.channels.lfg}`);
    expect(overwrite?.severity).toBe('high');
    expect(overwrite?.targets.map((t) => t.id)).toContain(IDS.channels.lfg);
  });

  it('gizli OFFICERS kategorisindeki eşitlenmemiş ve herkese açık #officer-logs sızıntı olarak bulunur', async () => {
    const { analysis } = await analyzeFixture();
    const leak = finding(analysis, `security.private-category-leak:${IDS.channels.officerLogs}`);
    expect(leak?.severity).toBe('high');
    expect(leak?.area).toBe('security');
    expect(leak?.targets.map((t) => t.id)).toEqual([IDS.channels.officerLogs, IDS.categories.officers]);
    // eşitli ve gizli kanal sızıntı değildir
    expect(findingIds(analysis)).not.toContain(`security.private-category-leak:${IDS.channels.officerChat}`);
    expect(finding(analysis, `permissions.unsynced:${IDS.channels.officerLogs}`)?.detail).toContain('Kanalı Görüntüle');
  });

  it('botun üstündeki roller (Guild Master, Officer, carl-bot) bulunur; botun kendi rolü listelenmez', async () => {
    const { analysis } = await analyzeFixture();
    const above = finding(analysis, 'hierarchy.roles-above-bot');
    expect(above).toBeDefined();
    expect(above?.needsOwner).toBe(true);
    expect(above?.targets.map((t) => t.id)).toEqual([IDS.roles.guildMaster, IDS.roles.officer, IDS.roles.carl]);
    expect(above?.detail).toContain('sıra 4/12');
    expect(above?.detail).toContain('Yönetici (Administrator) yetkisi rol hiyerarşisini aşmaz');
    expect(above?.recommendation).toContain('Sunucu Ayarları > Roller');
  });

  it('üyesi olmayan Raid Leader ve eski tip Muted rolü bulunur', async () => {
    const { analysis } = await analyzeFixture();
    // Boş roller tek bulguda toplanır (roles.empty); eskiden her rol ayrı bir roles.empty:<id> bulgusuydu.
    const empty = finding(analysis, 'roles.empty');
    expect(empty?.severity).toBe('low');
    expect(empty?.title).toBe('Üyesi olmayan 2 rol');
    expect(empty?.targets.map((t) => t.id)).toEqual([IDS.roles.raidLeader, IDS.roles.muted]);
    expect(findingIds(analysis).filter((id) => id.startsWith('roles.empty'))).toEqual(['roles.empty']);
    expect(finding(analysis, `roles.legacy-muted:${IDS.roles.muted}`)?.severity).toBe('low');
    // üyesi olan ve managed roller (bot ve boost) boş rol sayılmaz
    expect(empty?.targets.map((t) => t.id)).not.toContain(IDS.roles.member);
    expect(empty?.targets.map((t) => t.id)).not.toContain(IDS.roles.booster);
  });

  it('sahibin yönetici rolü düşük, Officer kritik yetkili rol olarak işaretlenir', async () => {
    const { analysis } = await analyzeFixture();
    expect(finding(analysis, `security.admin-role:${IDS.roles.guildMaster}`)?.severity).toBe('low');
    expect(finding(analysis, `security.critical-role:${IDS.roles.officer}`)?.detail).toContain('BanMembers');
  });

  it('carl-bot adından tanınır; uygulama ID entegrasyondan gelir, bu araç isSelf olarak işaretlenir', async () => {
    const { analysis } = await analyzeFixture();
    const carl = analysis.bots.find((b) => b.botUserId === IDS.carl);
    expect(carl?.knownAs).toBe('carl-bot');
    expect(carl?.likelyPurposes).toEqual(expect.arrayContaining(['reaction role', 'moderasyon']));
    expect(carl?.isSelf).toBe(false);
    expect(carl?.applicationId).toBe(IDS.carl);
    expect(carl?.managedRoleIds).toEqual([IDS.roles.carl]);
    expect(carl?.dangerousPermissions).toEqual(expect.arrayContaining(['ManageRoles', 'BanMembers']));
    const self = analysis.bots.find((b) => b.isSelf);
    expect(self?.botUserId).toBe(IDS.bot);
    expect(self?.knownAs).toBeNull();
    expect(analysis.bots).toHaveLength(2);
  });

  it('Topluluk değil ve en-US dili bilgi olarak raporlanır; güvenlik ayarları bulunur', async () => {
    const { analysis } = await analyzeFixture();
    expect(finding(analysis, 'community.not-community')?.severity).toBe('info');
    expect(finding(analysis, 'community.not-community')?.detail).toContain('Onboarding');
    expect(finding(analysis, 'community.locale')?.severity).toBe('info');
    expect(finding(analysis, 'community.onboarding-disabled')).toBeDefined();
    expect(finding(analysis, 'community.no-rules-channel')?.detail).toContain('#rules');
    expect(finding(analysis, 'security.verification-level')?.severity).toBe('low');
    expect(finding(analysis, 'security.explicit-content-filter')).toBeDefined();
    expect(finding(analysis, 'security.mfa-disabled')?.needsOwner).toBe(true);
    expect(finding(analysis, 'security.privileged-intents')?.detail).toContain('Message Content');
    expect(finding(analysis, 'security.webhooks')?.targets).toEqual([{ type: 'webhook', id: sf(81, 1), name: 'Patch Notes' }]);
    expect(finding(analysis, 'permissions.read-only-channels')?.targets.map((t) => t.id)).toEqual([
      IDS.channels.rules,
      IDS.channels.roles,
      IDS.channels.announcements,
    ]);
  });

  it('İngilizce adlar için Türkçe öneri üretir, oyun terimlerini ve yazım stilini korur', async () => {
    const { analysis } = await analyzeFixture();
    expect(naming(analysis, IDS.channels.rules)).toMatchObject({ suggestedName: 'kurallar', changed: true, confidence: 'high' });
    const hello = naming(analysis, IDS.channels.hello);
    expect(hello?.suggestedName).toBe('hoş-geldin');
    expect(hello?.reason).toContain('ASCII: hos-geldin');
    expect(naming(analysis, IDS.channels.screenshots)?.suggestedName).toBe('ekran-görüntüleri');
    expect(naming(analysis, IDS.categories.welcome)?.suggestedName).toBe('HOŞ GELDİN');
    expect(naming(analysis, IDS.channels.generalVoice)?.suggestedName).toBe('Genel');
    expect(naming(analysis, IDS.channels.afk)).toMatchObject({ suggestedName: 'AFK', changed: false, keptTerms: ['AFK'] });
    const bg = naming(analysis, IDS.channels.bgVoice);
    expect(bg?.suggestedName).toContain('BG');
    expect(bg?.suggestedName).toContain('Premade');
    expect(naming(analysis, IDS.channels.raidSignups)?.suggestedName).toMatch(/^raid-/u);
    expect(naming(analysis, IDS.channels.raidSignups)?.keptTerms).toContain('raid');
    expect(naming(analysis, IDS.channels.botCommands)?.suggestedName).toBe('bot-komutları');
    expect(naming(analysis, IDS.channels.pvpBg)?.changed).toBe(false);
    expect(naming(analysis, IDS.categories.game)).toMatchObject({ suggestedName: 'OYUN', changed: true, confidence: 'high' });
    // Officer çevrilmez ("subay" değil)
    expect(naming(analysis, IDS.channels.officerChat)?.suggestedName).toMatch(/^officer-/u);
    expect(analysis.naming).toHaveLength(24);
    for (const n of analysis.naming) {
      expect(n.changed).toBe(n.suggestedName !== null && n.suggestedName !== n.currentName);
    }
    expect(analysis.style).toMatchObject({ emojiPrefixed: 0, total: 24, categoryCase: 'upper', usesTurkishChars: false });
    expect(analysis.style.separators).toEqual(['-', ' ']);
  });

  it('kapsam: raid, PvP ve dungeon alanları kanallarıyla bulunur; loot eksik', async () => {
    const { analysis } = await analyzeFixture();
    const area = (name: string): ServerAnalysis['coverage'][number] | undefined => analysis.coverage.find((c) => c.area === name);
    expect(area('Raid organizasyonu')).toMatchObject({ status: 'covered' });
    expect(area('Raid organizasyonu')?.channelIds).toEqual([IDS.channels.raidSignups, IDS.channels.raidVoice]);
    expect(area('PvP / BG')?.status).toBe('covered');
    expect(area('PvP / BG')?.channelIds).toContain(IDS.channels.pvpBg);
    expect(area('Dungeon grupları')).toMatchObject({ status: 'covered', channelIds: [IDS.channels.lfg] });
    expect(area('Loot')?.status).toBe('missing');
    expect(area('Ses kanalları')?.channelIds).toHaveLength(4);
    // game-chat genel sohbet değil, oyun sohbeti sayılır
    expect(area('Oyun sohbeti')?.channelIds).toEqual([IDS.channels.gameChat]);
    expect(area('Genel sohbet')?.channelIds).not.toContain(IDS.channels.gameChat);
    expect(area('Genel sohbet')?.channelIds).toContain(IDS.channels.chat);
  });

  it('özet sayıları tutarlı, bulgular önem sırasında ve kimlikler tekil', async () => {
    const { analysis } = await analyzeFixture();
    expect(analysis.summary).toMatchObject({ categories: 5, channels: 19, voiceChannels: 4, roles: 11, managedRoles: 3, bots: 2 });
    const total = Object.values(analysis.summary.findingsBySeverity).reduce((a, b) => a + b, 0);
    expect(total).toBe(analysis.findings.length);
    const order = ['critical', 'high', 'medium', 'low', 'info'];
    const ranks = analysis.findings.map((f) => order.indexOf(f.severity));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(new Set(findingIds(analysis)).size).toBe(analysis.findings.length);
  });

  it('metinler Türkçe ve uzun çizgi içermez; snapshot değiştirilmez', async () => {
    const { snap, analysis } = await analyzeFixture();
    const before = structuredClone(snap);
    analyzeServer(snap);
    expect(snap).toEqual(before);
    const texts = [
      ...analysis.findings.flatMap((f) => [f.title, f.detail, f.recommendation]),
      ...analysis.naming.flatMap((n) => [n.reason, n.suggestedName ?? '']),
      ...analysis.coverage.map((c) => c.note),
      ...analysis.bots.flatMap((b) => b.likelyPurposes),
    ];
    for (const t of texts) expect(t).not.toMatch(DASHES);
  });
});

describe('analyzeServer: veriye dayalı (fixture dışı) davranış', () => {
  it('sorunlar giderilince ilgili bulgular kaybolur', async () => {
    const analysis = await analyzeState((s) => {
      const everyone = s.roles.find((r) => r.id === IDS.guild);
      if (everyone) everyone.permissions = (BigInt(everyone.permissions) & ~P.MentionEveryone).toString();
      const botRole = s.roles.find((r) => r.id === IDS.roles.manager);
      if (botRole) botRole.position = 20;
      const logs = s.channels.find((c) => c.id === IDS.channels.officerLogs);
      const officers = s.channels.find((c) => c.id === IDS.categories.officers);
      if (logs && officers) logs.permission_overwrites = structuredClone(officers.permission_overwrites);
      const lfg = s.channels.find((c) => c.id === IDS.channels.lfg);
      if (lfg) lfg.permission_overwrites = [];
      s.guild = { ...s.guild, features: ['COMMUNITY'] as never, preferred_locale: Locale.Turkish, verification_level: 2, explicit_content_filter: 2 };
      s.welcomeScreen = { description: 'Hoş geldin', welcome_channels: [] };
    });
    const ids = findingIds(analysis);
    for (const gone of [
      'security.everyone-dangerous',
      'hierarchy.roles-above-bot',
      `security.private-category-leak:${IDS.channels.officerLogs}`,
      `security.everyone-overwrite:${IDS.channels.lfg}`,
      'community.not-community',
      'community.locale',
      'community.no-welcome-screen',
      'security.verification-level',
      'security.explicit-content-filter',
    ]) {
      expect(ids).not.toContain(gone);
    }
    // Topluluk açık ama kurallar kanalı seçili değilse bu artık düşük önemdedir
    expect(finding(analysis, 'community.no-rules-channel')?.severity).toBe('low');
  });

  it('ikinci moderasyon botu çakışma, eş anlamlı rol adı tekrar olarak bulunur', async () => {
    const dynoId = sf(3, 3);
    const analysis = await analyzeState((s) => {
      const dynoUser = { id: dynoId, username: 'Dyno', discriminator: '0', global_name: null, avatar: null, bot: true };
      s.integrations.push({
        id: sf(8, 3),
        name: 'Dyno',
        type: 'discord',
        enabled: true,
        account: { id: dynoId, name: 'Dyno' },
        application: { id: dynoId, name: 'Dyno', icon: null, description: '', bot: dynoUser },
        scopes: ['bot'],
      } as unknown as APIGuildIntegration);
      // Yeni roller fixture rollerinden kopyalanır (managed bot rolü ve sıradan üye rolü).
      const botTemplate = s.roles.find((r) => r.id === IDS.roles.carl);
      const memberTemplate = s.roles.find((r) => r.id === IDS.roles.member);
      if (!botTemplate || !memberTemplate) throw new Error('fixture rolleri bulunamadı');
      s.roles.push({ ...botTemplate, id: sf(4, 20), name: 'Dyno', position: 1, permissions: P.KickMembers.toString(), tags: { bot_id: dynoId } });
      s.roles.push({ ...memberTemplate, id: sf(4, 21), name: '🛡️ Üye', position: 1 });
      s.roleMemberCounts[sf(4, 21)] = 2;
    });
    const dyno = analysis.bots.find((b) => b.botUserId === dynoId);
    expect(dyno?.knownAs).toBe('Dyno');
    expect(findingIds(analysis)).toEqual(expect.arrayContaining(['bots.overlap:moderation', 'bots.overlap:welcome']));
    const dup = finding(analysis, 'roles.duplicate-names:member');
    expect(dup?.targets.map((t) => t.id)).toEqual(expect.arrayContaining([IDS.roles.member, sf(4, 21)]));
  });

  it('okunamayan bölüm (webhook) bulgu üretmez, analiz çökmez', async () => {
    const api = buildFixtureApi();
    api.failNext('getWebhooks', new Error('erişim yok'));
    const snap = await captureSnapshot(api);
    expect(snap.webhooks).toBeNull();
    const analysis = analyzeServer(snap);
    expect(findingIds(analysis)).not.toContain('security.webhooks');
  });

  it('gizli kategoride eşitlenmemiş ama yine gizli olan kanal sızıntı sayılmaz', async () => {
    const analysis = await analyzeState((s) => {
      const logs = s.channels.find((c) => c.id === IDS.channels.officerLogs);
      if (logs) logs.permission_overwrites = [{ id: IDS.guild, type: 0, allow: '0', deny: P.ViewChannel.toString() }];
    });
    expect(findingIds(analysis)).not.toContain(`security.private-category-leak:${IDS.channels.officerLogs}`);
    expect(findingIds(analysis)).toContain(`permissions.unsynced:${IDS.channels.officerLogs}`);
  });

  it('raid alanı yalnız ses kanalıyla karşılanıyorsa kısmen sayılır', async () => {
    const analysis = await analyzeState((s) => {
      s.channels = s.channels.filter((c) => c.id !== IDS.channels.raidSignups);
    });
    const raid = analysis.coverage.find((c) => c.area === 'Raid organizasyonu');
    expect(raid).toMatchObject({ status: 'partial', channelIds: [IDS.channels.raidVoice] });
    expect(raid?.note).toContain('Yalnız ses kanalı');
    expect(finding(analysis, 'structure.coverage-gaps')?.detail).toContain('Raid organizasyonu');
  });

  it('yönetici olmayan bot gizli kategoriyi göremez ve bu bulgu olarak çıkar', async () => {
    const analysis = await analyzeState((s) => {
      const botRole = s.roles.find((r) => r.id === IDS.roles.manager);
      if (botRole) botRole.permissions = (P.ManageRoles | P.ManageChannels).toString();
    });
    const blind = finding(analysis, 'permissions.bot-cannot-view');
    expect(blind?.severity).toBe('medium');
    expect(blind?.targets.map((t) => t.id)).toEqual(expect.arrayContaining([IDS.categories.officers, IDS.channels.officerChat]));
    expect(findingIds(analysis)).not.toContain('bots.self-administrator');
    expect(findingIds(analysis)).not.toContain('hierarchy.bot-cannot-manage-roles');
  });
});

describe('ad önerileri', () => {
  it('emoji öneki ve ayraç birebir korunur', () => {
    expect(suggestChannelName(channel('📜│rules', ChannelType.GuildText)).suggestedName).toBe('📜│kurallar');
    expect(suggestChannelName(channel('🎮・general-chat', ChannelType.GuildText)).suggestedName).toBe('🎮・genel-sohbet');
    expect(suggestChannelName(channel('ℹ️┃info', ChannelType.GuildText)).suggestedName).toBe('ℹ️┃bilgi');
    expect(suggestChannelName(channel('raid_signups', ChannelType.GuildText)).suggestedName).toBe('raid_kayıtları');
  });

  it('ses ve kategori adları adın yazımını korur', () => {
    expect(suggestChannelName(channel('Off Topic', ChannelType.GuildVoice)).suggestedName).toBe('Konu Dışı');
    expect(suggestChannelName(channel('Voice Channels', ChannelType.GuildCategory)).suggestedName).toBe('Ses Kanalları');
    expect(suggestChannelName(channel('IMPORTANT INFO', ChannelType.GuildCategory)).suggestedName).toBe('ÖNEMLİ BİLGİ');
    expect(suggestChannelName(channel('AFK lounge', ChannelType.GuildVoice))).toMatchObject({ suggestedName: 'AFK lobi', confidence: 'medium' });
  });

  it('Türkçe adlar değişmez, bilinmeyen kelime düşük güvenle kalır, süs adı öneri almaz', () => {
    expect(suggestChannelName(channel('genel-sohbet', ChannelType.GuildText))).toMatchObject({ changed: false, confidence: 'high' });
    expect(suggestChannelName(channel('İLANLAR', ChannelType.GuildCategory))).toMatchObject({ changed: false, suggestedName: 'İLANLAR' });
    // Hiçbir kelimesi tanınmayan ad için öneri yok (null); eskiden ad kendisini "öneri" olarak geri veriyordu.
    expect(suggestChannelName(channel('xyzzy', ChannelType.GuildText))).toMatchObject({ changed: false, suggestedName: null, confidence: 'low', skip: 'unknown-words' });
    expect(suggestChannelName(channel('xyzzy-chat', ChannelType.GuildText))).toMatchObject({ suggestedName: 'xyzzy-sohbet', confidence: 'low' });
    expect(suggestChannelName(channel('━━━━━━', ChannelType.GuildCategory))).toMatchObject({ suggestedName: null, changed: false });
  });

  it('isim tamlaması ve oyun terimleri doğal kalır', () => {
    expect(suggestChannelName(channel('guild-news', ChannelType.GuildText)).suggestedName).toBe('guild-haberleri');
    expect(suggestChannelName(channel('general-rules', ChannelType.GuildText)).suggestedName).toBe('genel-kurallar');
    expect(suggestChannelName(channel('pvp-arena', ChannelType.GuildText)).changed).toBe(false);
    expect(suggestChannelName(channel('world-pvp', ChannelType.GuildText)).changed).toBe(false);
    expect(suggestChannelName(channel('officer-chat', ChannelType.GuildText)).suggestedName).not.toContain('subay');
  });

  it('stil tespiti emoji öneklerini ve ayraçları sayar', () => {
    const base = { parentId: null, parentName: null } as const;
    const style = detectNamingStyle([
      { ...base, id: '1', name: '📜│kurallar', type: ChannelType.GuildText },
      { ...base, id: '2', name: '💬・müzik', type: ChannelType.GuildText },
      { ...base, id: '3', name: 'Genel Ses', type: ChannelType.GuildVoice },
    ] as ChannelInfo[]);
    expect(style.emojiPrefixed).toBe(2);
    expect(style.separators).toEqual(expect.arrayContaining(['│', '・', ' ']));
    expect(style.usesTurkishChars).toBe(true);
  });
});

describe('yardımcılar ve kaynak denetimi', () => {
  it('botlar yalnız adla tanınır', () => {
    expect(recognizeBot('Raid-Helper')?.name).toBe('Raid-Helper');
    expect(recognizeBot('Carl-bot')?.name).toBe('carl-bot');
    expect(recognizeBot(null, 'MEE6')?.name).toBe('MEE6');
    expect(recognizeBot('Bizim Guild Botu')).toBeNull();
  });

  it('rol adı anahtarı yazım farklarını ve eş anlamlıları yok sayar', () => {
    expect(roleNameKey('🛡️ Officer')).toBe(roleNameKey('subay'));
    expect(roleNameKey('Üye')).toBe(roleNameKey('Members'));
    expect(roleNameKey('Raider')).toBe(roleNameKey('RAID'));
    expect(roleNameKey('Raid Leader')).not.toBe(roleNameKey('Raid'));
  });

  it('analiz kaynaklarında sabit Discord ID, fixture adı ya da uzun çizgi yok', () => {
    const dir = path.join(import.meta.dirname, '..', 'src', 'analysis');
    for (const file of ['index.ts', 'naming.ts', 'structure.ts', 'permissionsAudit.ts', 'bots.ts']) {
      const text = readFileSync(path.join(dir, file), 'utf8');
      expect(text, file).not.toMatch(/\d{17,20}/u);
      expect(text, file).not.toMatch(/officer-logs|lfg-dungeons|Example Guild/u);
      expect(text, file).not.toMatch(DASHES);
    }
  });
});
