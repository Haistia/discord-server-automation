import { ChannelType } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { recognizeBot } from '../src/analysis/bots.ts';
import { analyzeServer, withRoleRanks, type ServerAnalysis } from '../src/analysis/index.ts';
import { detectNamingStyle, foldKey, isDecorativeName, isTemplateCreditName, suggestChannelName } from '../src/analysis/naming.ts';
import { roleNameKey } from '../src/analysis/permissionsAudit.ts';
import { displayChannel } from '../src/analysis/structure.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import type { ChannelInfo, Snapshot } from '../src/inventory/types.ts';
import { FakeDiscordApi, type FakeState } from './fakes/fakeApi.ts';
import { buildFixtureApi, buildFixtureState, IDS } from './fakes/fixture.ts';
import { sf } from './fakes/ids.ts';

/**
 * Şablonla kurulan sunucularda sık görülen ad biçimleri: süslü yazı tipleri, şablon tanıtım adları,
 * türü tanınmayan kanal, rank alanı olmayan eski yedek, herkese açık yetkili kanalı.
 */

const cp = (...points: number[]): string => String.fromCodePoint(...points);
/** A-Z -> matematiksel kalın büyük, a-z -> matematiksel kalın küçük. */
function bold(text: string): string {
  return [...text]
    .map((ch) => {
      if (/[A-Z]/u.test(ch)) return cp(0x1d400 + ch.charCodeAt(0) - 65);
      if (/[a-z]/u.test(ch)) return cp(0x1d41a + ch.charCodeAt(0) - 97);
      return ch;
    })
    .join('');
}
const COMBINING_DIACRITICS = new RegExp(`[${cp(0x300)}-${cp(0x36f)}]`, 'u');

function channel(name: string, type: number): Pick<ChannelInfo, 'id' | 'name' | 'type' | 'parentName'> {
  return { id: '1', name, type, parentName: null };
}

async function analyzeState(mutate: (state: FakeState) => void): Promise<ServerAnalysis> {
  const state = buildFixtureState();
  mutate(state);
  return analyzeServer(await captureSnapshot(new FakeDiscordApi(state)));
}

describe('süslü yazı tipleri', () => {
  it('küçük büyük harf (small caps) tanınır ve öneri aynı yazıyla yazılır', () => {
    const chat = cp(0x1d04, 0x029c, 0x1d00, 0x1d1b); // ᴄʜᴀᴛ
    const sohbet = cp(0xa731, 0x1d0f, 0x029c, 0x0299, 0x1d07, 0x1d1b); // ꜱᴏʜʙᴇᴛ
    expect(suggestChannelName(channel(chat, ChannelType.GuildVoice))).toMatchObject({ suggestedName: sohbet, changed: true, confidence: 'high' });
  });

  it('metin kanalında kalın küçük harf korunur (Discord bu harfleri küçültmez)', () => {
    const n = suggestChannelName(channel(`┆${bold('general-chat')}`, ChannelType.GuildText));
    expect(n.suggestedName).toBe(`┆${bold('genel-sohbet')}`);
    expect(n.reason).toContain('Süslü yazı tipi korundu (matematiksel kalın)');
  });

  it('Türkçe harfi olan karşılık yazılamıyorsa ad korunur; birleşik işaretle harf uydurulmaz', () => {
    const name = `═══ ${bold('SCREENSHOTS')} ═══`;
    const n = suggestChannelName(channel(name, ChannelType.GuildCategory));
    expect(n).toMatchObject({ suggestedName: name, changed: false, confidence: 'medium', skip: null });
    expect(n.reason).toContain('EKRAN GÖRÜNTÜLERİ');
    expect(n.reason).toContain('Ö, Ü, İ yok');
    // Küçük harfli kalın yazıda noktasız ı da yok: "sınıflar" yazılamaz.
    const lower = suggestChannelName(channel(bold('classes'), ChannelType.GuildText));
    expect(lower.changed).toBe(false);
    for (const s of [n.suggestedName ?? '', lower.suggestedName ?? '', n.reason, lower.reason]) expect(s).not.toMatch(COMBINING_DIACRITICS);
  });

  it('harfleri eksik yazı tipi (el yazısı) yeniden yazılmaz, düz harfe de çevrilmez', () => {
    const script = cp(0x1d4b8, 0x1d4bd, 0x1d4b6, 0x1d4c9); // 𝒸𝒽𝒶𝓉
    const n = suggestChannelName(channel(script, ChannelType.GuildVoice));
    expect(n).toMatchObject({ suggestedName: script, changed: false });
    expect(n.reason).toContain('desteklenmediği');
  });

  it('süslü adlar karşılaştırmada düz okunur: rol eş anlamlıları, bot adı, kategori yazımı', () => {
    expect(foldKey(bold('ADMIN'))).toBe('admin');
    expect(roleNameKey(bold('OFFICER'))).toBe(roleNameKey('Officer'));
    expect(roleNameKey(bold('MEMBER'))).toBe(roleNameKey('Üye'));
    expect(recognizeBot(bold('XENON'))?.name).toBe('Xenon');
    expect(recognizeBot('Xenon')?.purposes).toEqual(['yedekleme / şablon']);
    const base = { parentId: null, parentName: null } as const;
    const style = detectNamingStyle([
      { ...base, id: '1', name: `${'═'.repeat(9)} ${bold('WELCOME')} ${'═'.repeat(9)}`, type: ChannelType.GuildCategory },
      { ...base, id: '2', name: `${'═'.repeat(11)} ${bold('RAID')} ${'═'.repeat(11)}`, type: ChannelType.GuildCategory },
    ] as ChannelInfo[]);
    expect(style.categoryCase).toBe('upper');
    // Farklı uzunluktaki aynı süs dizisi tek ayraç sayılır.
    expect(style.separators).toEqual(['═══']);
    expect(style.fonts).toEqual([{ label: 'matematiksel kalın', names: 2 }]);
  });
});

describe('öneri yapılmayan adlar', () => {
  it('türü tanınmayan kanal öneri almaz ve açıkça gösterilir', () => {
    expect(suggestChannelName(channel('server-hub', 20))).toMatchObject({ suggestedName: null, changed: false, skip: 'unknown-type' });
    expect(displayChannel({ name: 'server-hub', type: 20 })).toBe('server-hub (tanınmayan tür 20)');
  });

  it('yalnız süs, sayı ve işaretten oluşan ad öneri almaz', () => {
    const deco = `${cp(0x2da)}  ${cp(0x208a)} ${cp(0x2726)} ${cp(0x660)} ${cp(0x8ea)}. ${cp(0x2da)}`;
    expect(isDecorativeName(deco)).toBe(true);
    expect(suggestChannelName(channel(deco, ChannelType.GuildCategory))).toMatchObject({ suggestedName: null, skip: 'decorative' });
    expect(isDecorativeName(`• ${cp(0x2500).repeat(6)} •`)).toBe(true);
    expect(isDecorativeName(bold('ADMIN'))).toBe(false);
  });

  it('şablon tanıtım adları tanınır, sıradan adlar karışmaz', () => {
    const smallCapsMadeBy = `${cp(0x1d0d, 0x1d00, 0x1d05, 0x1d07)} ${cp(0x0299, 0x028f)} ${bold('someone')}`;
    for (const name of [smallCapsMadeBy, 'discord.gg/AbC123', 'credits appreciated', 'not required', 'Template by someone']) {
      expect(isTemplateCreditName(name), name).toBe(true);
    }
    for (const name of ['general', 'raid-made-easy', 'credits', 'patch-notes', 'mod-log']) {
      expect(isTemplateCreditName(name), name).toBe(false);
    }
  });
});

describe('veriye dayalı davranış (fixture)', () => {
  it('rank alanı olmayan eski yedek: sıra yeniden hesaplanır, hiyerarşi bulgusu kaybolmaz, girdi değişmez', async () => {
    const snap = await captureSnapshot(buildFixtureApi());
    const fresh = analyzeServer(snap);
    const old: Snapshot = structuredClone(snap);
    for (const r of old.roles) delete (r as { rank?: number }).rank;
    if (old.bot.highestRole) delete (old.bot.highestRole as { rank?: number }).rank;
    const before = structuredClone(old);
    const legacy = analyzeServer(old);
    expect(old).toEqual(before);
    const ids = (a: ServerAnalysis): (string | null)[] | undefined => a.findings.find((f) => f.id === 'hierarchy.roles-above-bot')?.targets.map((t) => t.id);
    expect(ids(legacy)).toEqual(ids(fresh));
    expect(withRoleRanks(old).roles.map((r) => r.rank)).toEqual(snap.roles.map((r) => r.rank));
    expect(withRoleRanks(snap)).toBe(snap);
  });

  it('türü tanınmayan kategorisiz kanal kategorisiz uyarısına girmez, ayrı not alır', async () => {
    const analysis = await analyzeState((s) => {
      s.channels.push({ id: sf(6, 90), guild_id: IDS.guild, type: 20, name: 'server-hub', position: 0, parent_id: null, permission_overwrites: [] });
    });
    expect(analysis.findings.find((f) => f.id === 'structure.uncategorized')).toBeUndefined();
    expect(analysis.findings.find((f) => f.id === 'structure.unknown-channel-type')?.targets.map((t) => t.id)).toEqual([sf(6, 90)]);
    expect(analysis.summary.unknownTypeChannels).toBe(1);
    expect(analysis.coverage.flatMap((c) => c.channelIds)).not.toContain(sf(6, 90));
  });

  it('herkese açık yetkili kanalı bulunur; gizli kategorideki sızıntı ikinci kez sayılmaz', async () => {
    const plain = await analyzeState(() => undefined);
    expect(plain.findings.find((f) => f.id === 'security.staff-channels-public')).toBeUndefined();
    const analysis = await analyzeState((s) => {
      s.channels.push({ id: sf(6, 91), guild_id: IDS.guild, type: ChannelType.GuildText, name: 'mod-log', position: 9, parent_id: IDS.categories.community, permission_overwrites: [] });
    });
    const staff = analysis.findings.find((f) => f.id === 'security.staff-channels-public');
    expect(staff?.targets.map((t) => t.id)).toEqual([sf(6, 91)]);
    expect(staff?.severity).toBe('medium');
    // #officer-logs gizli OFFICERS kategorisinde: o zaten private-category-leak bulgusu.
    expect(staff?.targets.map((t) => t.id)).not.toContain(IDS.channels.officerLogs);
    // Yetkili kanalı genel sohbet sayılmaz.
    expect(analysis.coverage.find((c) => c.area === 'Genel sohbet')?.channelIds).not.toContain(sf(6, 91));
  });

  it('kimsede olmayan Yönetici rolü düşük önemdedir ve metni doğrudur', async () => {
    const analysis = await analyzeState((s) => {
      const raidLeader = s.roles.find((r) => r.id === IDS.roles.raidLeader);
      if (raidLeader) raidLeader.permissions = (1n << 3n).toString();
    });
    const admin = analysis.findings.find((f) => f.id === `security.admin-role:${IDS.roles.raidLeader}`);
    expect(admin).toMatchObject({ severity: 'low', title: 'Kimsede olmayan Yönetici yetkili rol: Raid Leader' });
    expect(admin?.detail).toContain('hiçbir üyede yok');
    expect(admin?.detail).not.toContain('Bu üyelerden birinin');
  });
});
