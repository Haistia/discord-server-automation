import { ChannelType } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { analyzeServer } from '../src/analysis/index.ts';
import { labelOf } from '../src/discord/permissions.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import type { Snapshot } from '../src/inventory/types.ts';
import { renderPermissionsAudit } from '../src/reports/permissionsAudit.ts';
import { esc, renderServerAudit } from '../src/reports/serverAudit.ts';
import { buildStructureView, type StructureView } from '../src/reports/structureView.ts';
import { discordError, FakeDiscordApi, type FakeState } from './fakes/fakeApi.ts';
import { buildFixtureApi, buildFixtureState, IDS } from './fakes/fixture.ts';
import { sf } from './fakes/ids.ts';

const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`, 'u');
const EM_DASH = String.fromCharCode(0x2014);

/** Fixture'daki webhook tokenı: sabit yazmak yerine fixture'dan okunur. */
function fixtureWebhookToken(): string {
  const token = buildFixtureState().webhooks[0]?.token;
  if (!token) throw new Error('fixture webhook tokenı bulunamadı');
  return token;
}

async function render(api: FakeDiscordApi = buildFixtureApi()): Promise<{ snap: Snapshot; server: string; perms: string; view: StructureView }> {
  const snap = await captureSnapshot(api);
  const analysis = analyzeServer(snap);
  return { snap, server: renderServerAudit(snap, analysis), perms: renderPermissionsAudit(snap, analysis), view: buildStructureView(snap, analysis) };
}

function section(md: string, heading: string): string {
  const start = md.indexOf(heading);
  if (start < 0) return '';
  const rest = md.slice(start + heading.length);
  const next = rest.search(/\n## /u);
  return next < 0 ? rest : rest.slice(0, next);
}

describe('SERVER_AUDIT.md', () => {
  it('başlık, özet ve tüm ana bölümler var', async () => {
    const { server } = await render();
    expect(server.startsWith('# Sunucu Denetimi: Example Guild\n')).toBe(true);
    expect(server).toContain(`ID \`${IDS.guild}\``);
    expect(server).toMatch(/- Oluşturulma: \d{4}-\d{2}-\d{2}T/u);
    for (const heading of [
      '## Özet',
      '### En önemli 5 sorun',
      '## Sunucu genel bilgisi',
      '## Kanal ağacı',
      '## Roller',
      '## Botlar',
      '## Topluluk alanları',
      '## Adlandırma',
      '### Mevcut stil',
      '### Ad önerileri (yalnız değişenler)',
      '## Bulgular',
      '## Okunamayanlar ve API sınırları',
      '## Önerilen sonraki adımlar',
    ]) {
      expect(server, heading).toContain(`\n${heading}\n`);
    }
  });

  it('özet en önemli sorunları, bulgular önerileri içerir', async () => {
    const { server } = await render();
    const summary = section(server, '## Özet');
    expect(summary).toContain('5 kategori, 19 kanal');
    expect(summary).toContain('security.private-category-leak');
    expect(summary.match(/^\d\. \*\*/gmu)).toHaveLength(5);
    expect(server).toContain('#officer-logs');
    expect(server).toContain('Sunucu Ayarları > Roller');
    expect(server).toContain('carl-bot');
  });

  it('ad önerileri tablosunda yalnız değişen adlar var', async () => {
    const { server } = await render();
    const names = section(server, '### Ad önerileri (yalnız değişenler)');
    expect(names).toContain('| rules | **kurallar** |');
    expect(names).toContain('| WELCOME | **HOŞ GELDİN** |');
    expect(names).toContain('ASCII: hos-geldin');
    expect(names).not.toContain('| AFK |');
    expect(names).not.toContain('| pvp-bg |');
  });

  it('API sınırları ve okunamayan bölümler açıkça yazılır', async () => {
    const api = buildFixtureApi();
    api.failNext('getWebhooks', discordError(403, 50013, 'Missing Permissions', 'GET', '/guilds/x/webhooks'));
    const { snap, server, perms } = await render(api);
    expect(snap.unavailable.map((u) => u.section)).toContain('webhooklar');
    for (const md of [server, perms]) {
      const limits = section(md, '## Okunamayanlar ve API sınırları');
      expect(limits).toContain('webhooklar');
      expect(limits).toContain('Guild Members');
      expect(limits).toContain('Message Content');
      expect(limits).toContain('Server Guide');
      expect(limits).toContain('Davet bağlantıları');
    }
    expect(perms).toContain('Webhook listesi okunamadı');
  });
});

describe('PERMISSIONS_AUDIT.md', () => {
  it('başlık, özet ve tüm izin bölümleri var', async () => {
    const { perms } = await render();
    expect(perms.startsWith('# İzin Denetimi: Example Guild\n')).toBe(true);
    for (const heading of [
      '## Özet',
      '### En önemli 5 sorun',
      '## Bot yetkisi ve hiyerarşi',
      '### Botun yönetemediği roller',
      '## Tehlikeli yetkili roller',
      '## @everyone temel yetkileri',
      '## Kanal izin kuralları',
      '## Gizli kanallar ve kimler görebilir',
      '## Kategoriyle eşitlenmemiş kanallar',
      "## Webhook'lar",
      '## Riskler ve öneriler',
      '## Okunamayanlar ve API sınırları',
    ]) {
      expect(perms, heading).toContain(`\n${heading}\n`);
    }
  });

  it('yetkiler Türkçe etiketle, gizli kanalları görenler rol bazında listelenir', async () => {
    const { perms } = await render();
    expect(perms).toContain(labelOf('MentionEveryone'));
    expect(section(perms, '## @everyone temel yetkileri')).toContain(`${labelOf('MentionEveryone')} **(tehlikeli)**`);
    const hidden = section(perms, '## Gizli kanallar ve kimler görebilir');
    expect(hidden).toContain('#officer-chat');
    expect(hidden).toContain('Officer');
    expect(hidden).toContain('Guild Master (Yönetici)');
    expect(hidden).not.toContain('#officer-logs');
    const unmanaged = section(perms, '## Bot yetkisi ve hiyerarşi');
    expect(unmanaged).toContain('| 2 | Officer | 3 | hiyerarşide botun üstünde |');
    expect(unmanaged).not.toContain('| 6 | Member |');
    expect(section(perms, '## Kategoriyle eşitlenmemiş kanallar')).toContain('#officer-logs');
  });
});

describe('SERVER_STRUCTURE.json', () => {
  it('kategori ağacı, roller, botlar ve yalnız değişen ad önerileri', async () => {
    const { view } = await render();
    const parsed = JSON.parse(JSON.stringify(view)) as StructureView;
    expect(parsed.guild).toMatchObject({ id: IDS.guild, name: 'Example Guild', isCommunity: false, preferredLocale: 'en-US' });
    expect(parsed.categories.map((c) => c.id)).toEqual(Object.values(IDS.categories));
    const officers = parsed.categories.find((c) => c.id === IDS.categories.officers);
    expect(officers?.private).toBe(true);
    expect(officers?.channels.find((c) => c.id === IDS.channels.officerLogs)).toMatchObject({ private: false, synced: false, typeName: 'metin' });
    expect(parsed.uncategorized).toEqual([]);
    expect(parsed.roles.find((r) => r.id === IDS.roles.officer)).toMatchObject({ colorHex: '#7b2fbe', members: 3, managed: false });
    expect(parsed.bots.find((b) => b.knownAs === 'carl-bot')?.isSelf).toBe(false);
    expect(parsed.namingChanges.find((n) => n.channelId === IDS.channels.rules)).toMatchObject({ currentName: 'rules', suggestedName: 'kurallar' });
    expect(parsed.namingChanges.every((n) => n.suggestedName !== n.currentName)).toBe(true);
    expect(parsed.namingChanges.some((n) => n.channelId === IDS.channels.afk)).toBe(false);
  });
});

describe('sızıntı ve biçim güvenliği', () => {
  it('webhook tokenı hiçbir çıktıda yok; uzun çizgi yok', async () => {
    const token = fixtureWebhookToken();
    const { snap, server, perms, view } = await render();
    for (const text of [server, perms, JSON.stringify(view), JSON.stringify(snap)]) {
      expect(text).not.toContain(token);
    }
    expect(server).not.toMatch(DASHES);
    expect(perms).not.toMatch(DASHES);
  });

  it('kanal verisindeki uzun çizgi, tablo ayracı ve webhook adresi rapora sızmaz', async () => {
    // Kısa tutulur ki konu kırpılmasın: "_" kaçışı maskelemeden önce yapılsaydı adresin kuyruğu sızardı.
    const secret = 'ab_cd-EF_gh';
    const state: FakeState = buildFixtureState();
    const chat = state.channels.find((c) => c.id === IDS.channels.chat);
    if (chat) chat.topic = `${EM_DASH} https://discord.com/api/webhooks/1/${secret}`;
    const raid = state.channels.find((c) => c.id === IDS.channels.raidVoice);
    if (raid) raid.name = 'Raid | Main';
    state.channels.push({
      id: sf(6, 99),
      guild_id: IDS.guild,
      type: ChannelType.GuildText,
      name: 'loose-channel',
      position: 0,
      parent_id: null,
      permission_overwrites: [],
      topic: null,
    });
    const { server, perms, view } = await render(new FakeDiscordApi(state));
    for (const md of [server, perms]) {
      expect(md).not.toMatch(DASHES);
      expect(md).not.toContain('EF_gh');
      expect(md).not.toContain('EF\\_gh');
      expect(md).not.toContain(esc(secret));
    }
    expect(server).toContain('webhooks/\\[GIZLI\\]');
    expect(JSON.stringify(view)).not.toContain(secret);
    expect(server).toContain('🔊 Raid \\| Main');
    expect(server).toContain('structure.uncategorized');
    expect(view.uncategorized.map((c) => c.id)).toEqual([sf(6, 99)]);
  });
});
