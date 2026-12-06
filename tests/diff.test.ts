import { describe, expect, it } from 'vitest';
import { P } from '../src/discord/permissions.ts';
import { diffSnapshots, renderDiff } from '../src/inventory/diff.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import { buildFixtureApi, IDS } from './fakes/fixture.ts';

describe('diffSnapshots', () => {
  it('değişiklik yoksa boş fark döner', async () => {
    const api = buildFixtureApi();
    const a = await captureSnapshot(api);
    const b = await captureSnapshot(api);
    const d = diffSnapshots(a, b);
    expect(d.empty).toBe(true);
    expect(renderDiff(d, 'a', 'b')).toContain('Fark yok');
  });

  it('ad, izin, gizlilik ve rol yetkisi değişikliklerini bulur', async () => {
    const api = buildFixtureApi();
    const before = await captureSnapshot(api);
    api.unlockWrites('test');
    await api.modifyChannel(IDS.channels.rules, { name: 'kurallar' }, 'test');
    // OFFICERS kategorisindeki gizli kanalın @everyone engeli kaldırılıyor: "bozulan izin" senaryosu
    await api.deleteChannelOverwrite(IDS.channels.officerChat, IDS.guild, 'test');
    await api.modifyRole(IDS.roles.member, { permissions: (P.ManageMessages | P.ViewChannel).toString() }, 'test');
    await api.deleteChannel(IDS.channels.media, 'test');
    const after = await captureSnapshot(api);
    const d = diffSnapshots(before, after);
    expect(d.empty).toBe(false);
    const rules = d.channelsChanged.find((c) => c.id === IDS.channels.rules);
    expect(rules?.changes).toContain('ad: "rules" -> "kurallar"');
    const officer = d.channelsChanged.find((c) => c.id === IDS.channels.officerChat);
    expect(officer?.changes.join(' ')).toContain('@everyone artık bu kanalı GÖREBİLİYOR');
    expect(officer?.changes.join(' ')).toContain('izinler artık kategoriyle EŞİT DEĞİL');
    expect(d.permissionChanges).toBeGreaterThanOrEqual(1);
    const member = d.rolesChanged.find((r) => r.id === IDS.roles.member);
    expect(member?.changes.join(' ')).toContain('Mesajları Yönet (ManageMessages)');
    expect(d.channelsRemoved.map((c) => c.id)).toContain(IDS.channels.media);
    const text = renderDiff(d, 'önce', 'sonra');
    expect(text).toContain('## Değişen kanallar');
    const dashes = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
    expect(text).not.toMatch(dashes);
  });
});
