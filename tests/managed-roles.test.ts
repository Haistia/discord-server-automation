import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPaths } from '../src/config/env.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import { analyzePlan } from '../src/planner/analyze.ts';
import { parsePlan } from '../src/planner/plan.ts';
import { buildFixtureApi, IDS } from './fakes/fixture.ts';

/**
 * 2026-11-16: Carl-bot ve Raid-Helper rolleri sunucuya en alttan girdi. Discord entegrasyon rollerinin sırasını,
 * yetkisini ve rengini değiştirmeye izin verir; silmeye ve ad değiştirmeye izin vermez.
 */
async function blockersFor(operation: Record<string, unknown>): Promise<string> {
  const snapshot = await captureSnapshot(buildFixtureApi());
  const paths = buildPaths(mkdtempSync(path.join(tmpdir(), 'dm-managed-')));
  const bundle = parsePlan(
    {
      schemaVersion: 1,
      id: '2026-11-16_managed-test',
      title: 'Entegrasyon rolü testi',
      guildId: IDS.guild,
      createdAt: '2026-11-16T09:00:00+03:00',
      operations: [operation],
    },
    'test.json',
    paths,
  );
  const result = analyzePlan(bundle, snapshot, { messages: {}, registry: {} });
  return result.ops[0]?.blockers.join(' ') ?? '';
}

const MANAGED = 'entegrasyona bağlı';

describe('entegrasyon (managed) rolleri', () => {
  it('sırası değiştirilebilir', async () => {
    expect(await blockersFor({ op: 'role.positions', items: [{ id: IDS.roles.booster, position: 6 }] })).not.toContain(MANAGED);
  });

  it('yetkisi ve rengi değiştirilebilir', async () => {
    expect(await blockersFor({ op: 'role.update', id: IDS.roles.booster, set: { color: '#112233' } })).not.toContain(MANAGED);
  });

  it('adı değiştirilemez, silinemez', async () => {
    expect(await blockersFor({ op: 'role.update', id: IDS.roles.booster, set: { name: 'Boost' } })).toContain(MANAGED);
    expect(await blockersFor({ op: 'role.delete', id: IDS.roles.booster })).toContain(MANAGED);
  });

  it('botun üstündeki entegrasyon rolü yine hiyerarşi engeline takılır', async () => {
    expect(await blockersFor({ op: 'role.positions', items: [{ id: IDS.roles.carl, position: 2 }] })).toContain('Rol hiyerarşisi');
  });
});
