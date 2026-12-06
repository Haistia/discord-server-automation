import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPaths } from '../src/config/env.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import { analyzePlan, ONBOARDING_MULTIPLE_CHOICE_MAX } from '../src/planner/analyze.ts';
import { parsePlan } from '../src/planner/plan.ts';
import { buildFixtureApi, IDS } from './fakes/fixture.ts';

/** Canlı sunucuda 2026-11-16'da Discord'un reddettiği durum: çoktan seçmeli soruda 13 seçenek. */
async function analyzeWith(type: 'multiple-choice' | 'dropdown', count: number) {
  const api = buildFixtureApi();
  (api.state.guild as { features: string[] }).features = ['COMMUNITY'];
  const snapshot = await captureSnapshot(api);
  const paths = buildPaths(mkdtempSync(path.join(tmpdir(), 'dm-ob-')));
  const options = Array.from({ length: count }, (_, i) => ({ title: `Seçenek ${i + 1}`, roleIds: [IDS.roles.pvp], channelIds: [] }));
  const bundle = parsePlan(
    {
      schemaVersion: 1,
      id: '2026-11-16_onboarding-test',
      title: 'Onboarding sınır testi',
      guildId: IDS.guild,
      createdAt: '2026-11-16T09:00:00+03:00',
      operations: [{ op: 'onboarding.set', enabled: false, prompts: [{ title: 'Sınıfın?', type, options }] }],
    },
    'test.json',
    paths,
  );
  return analyzePlan(bundle, snapshot, { messages: {}, registry: {} });
}

describe('onboarding seçenek sınırı', () => {
  it(`çoktan seçmeli soruda ${ONBOARDING_MULTIPLE_CHOICE_MAX + 1} seçenek engellenir`, async () => {
    const result = await analyzeWith('multiple-choice', ONBOARDING_MULTIPLE_CHOICE_MAX + 1);
    expect(result.valid).toBe(false);
    expect(result.ops[0]?.blockers.join(' ')).toContain('en fazla 12 seçenek');
  });

  it('açılır listede aynı sayı kabul edilir, çoktan seçmelide 12 kabul edilir', async () => {
    expect((await analyzeWith('dropdown', 15)).ops[0]?.blockers.some((b) => b.includes('seçenek kabul'))).toBe(false);
    expect((await analyzeWith('multiple-choice', 12)).ops[0]?.blockers.some((b) => b.includes('seçenek kabul'))).toBe(false);
  });
});
