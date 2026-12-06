import { ChannelType, GuildFeature, GuildOnboardingMode, GuildOnboardingPromptType, Locale } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { P } from '../src/discord/permissions.ts';
import { captureSnapshot } from '../src/inventory/inspector.ts';
import { messageContentHash } from '../src/planner/desired.ts';
import { OperationSchema, PlanSchema, type Operation } from '../src/planner/schema.ts';
import type { PlanBundle, RunJournal, RunStep, ValidationReport } from '../src/planner/types.ts';
import { MemoryMessageRegistry, type RegistryEntry } from '../src/state/messageRegistry.ts';
import { isoLocal } from '../src/util/fs.ts';
import { validateRun, validateStateAgainstPlan } from '../src/validation/validate.ts';
import { discordError, nextId, type FakeDiscordApi } from './fakes/fakeApi.ts';
import { buildFixtureApi, IDS } from './fakes/fixture.ts';
import { sf } from './fakes/ids.ts';

const C = IDS.channels;
const R = IDS.roles;
const RUN_ID = '2026-11-16_120000_dogrulama';
const PLAN_ID = '2026-11-16_dogrulama';

/** Plan şemasından geçirilmiş işlem (varsayılan alanlar dolu). */
const op = (input: unknown): Operation => OperationSchema.parse(input);

type StepInput = Partial<RunStep> & { op: Operation };

function journalOf(steps: StepInput[], refs: Record<string, string> = {}): RunJournal {
  return {
    schemaVersion: 1,
    runId: RUN_ID,
    kind: 'apply',
    planId: PLAN_ID,
    planTitle: 'Doğrulama testi',
    planHash: 'test',
    planFile: 'data/plans/2026-11-16_dogrulama.json',
    rollbackOf: null,
    guildId: IDS.guild,
    startedAt: isoLocal(),
    finishedAt: isoLocal(),
    preBackupFile: 'data/backups/test.json',
    status: 'completed',
    steps: steps.map((s, index) => ({
      index,
      summary: `adım ${index + 1}`,
      status: 'applied',
      startedAt: null,
      finishedAt: null,
      before: null,
      after: null,
      createdId: null,
      inverse: null,
      reversibility: 'full',
      error: null,
      ...s,
    })),
    refs,
    validation: null,
  };
}

function registryEntry(key: string, channelId: string, messageId: string, content: string, pinned: boolean): RegistryEntry {
  return { key, channelId, messageId, contentHash: messageContentHash({ content }), pinned, createdAt: isoLocal(), updatedAt: isoLocal(), runId: RUN_ID, planId: PLAN_ID };
}

/** Taze snapshot alır ve doğrular. Yazma kilitlidir: doğrulama tek bir yazma denemesi bile yapmamalı. */
async function validate(
  api: FakeDiscordApi,
  journal: RunJournal,
  registry = new MemoryMessageRegistry(),
  contents?: Record<string, string>,
): Promise<ValidationReport> {
  api.lockWrites();
  const snapshot = await captureSnapshot(api);
  const writesBefore = api.mutationCalls.length;
  const report = await validateRun({ api, journal, snapshot, registry, contents });
  expect(api.mutationCalls.length).toBe(writesBefore);
  return report;
}

describe('validateRun', () => {
  it('uygulanan değişiklikleri canlı durumdan kanıtlar; bozulan alanlar Türkçe notla düşer', async () => {
    const api = buildFixtureApi();
    const registry = new MemoryMessageRegistry();
    api.unlockWrites('test');
    await api.modifyChannel(C.rules, { name: 'Kurallar' }, 'test');
    await api.setChannelOverwrite(C.chat, R.member, { type: 0, allow: (P.ViewChannel | P.SendMessages).toString(), deny: P.AttachFiles.toString() }, 'test');
    const role = await api.createRole(
      { name: 'Raid Ekibi', colors: { primary_color: 0xff8800, secondary_color: null, tertiary_color: null }, hoist: true, permissions: (P.Connect | P.Speak).toString() },
      'test',
    );
    const text = 'Kurallar: saygılı ol, spam yapma.';
    const msg = await api.createMessage(C.rules, { content: text });
    await api.pinMessage(C.rules, msg.id, 'test');
    registry.set(registryEntry('kurallar.ana', C.rules, msg.id, text, true));

    const journal = journalOf(
      [
        { op: op({ op: 'channel.update', id: C.rules, set: { name: 'Kurallar' } }) },
        { op: op({ op: 'overwrite.set', channelId: C.chat, target: R.member, allow: ['ViewChannel', 'SendMessages'], deny: ['AttachFiles'] }) },
        { op: op({ op: 'role.create', ref: 'raid-ekibi', name: 'Raid Ekibi', color: '#FF8800', hoist: true, permissions: ['Connect', 'Speak'] }), createdId: role.id },
        { op: op({ op: 'message.send', key: 'kurallar.ana', channelId: C.rules, content: `${text}\n`, pin: true }), createdId: msg.id },
      ],
      { 'raid-ekibi': role.id },
    );

    const good = await validate(api, journal, registry);
    expect(good.ok).toBe(true);
    expect(good.checks).toHaveLength(4);
    expect(good.checks.map((c) => c.ok)).toEqual([true, true, true, true]);
    expect(good.checks[0]?.expected).toEqual({ name: 'kurallar' });
    expect(good.checks[3]?.actual).toMatchObject({ authorIsSelf: true, pinned: true, registry: { messageId: msg.id } });
    expect(good.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);

    // Discord tarafında biri elle geri aldı: ad eski hâline döndü, izin daraltıldı, sabit kaldırıldı.
    api.unlockWrites('test');
    await api.modifyChannel(C.rules, { name: 'rules' }, 'test');
    await api.setChannelOverwrite(C.chat, R.member, { type: 0, allow: P.ViewChannel.toString(), deny: '0' }, 'test');
    await api.unpinMessage(C.rules, msg.id, 'test');

    const bad = await validate(api, journal, registry);
    expect(bad.ok).toBe(false);
    const [rename, overwrite, roleCheck, message] = bad.checks;
    expect(rename?.ok).toBe(false);
    expect(rename?.note).toBe('Kanal adı farklı: beklenen "kurallar", Discord\'daki ad "rules"');
    expect(overwrite?.ok).toBe(false);
    expect(overwrite?.note).toContain('@Member izni beklenen gibi değil');
    expect(overwrite?.note).toContain('Mesaj Gönder (SendMessages)');
    expect(overwrite?.note).toContain('Dosya Ekle (AttachFiles)');
    expect(roleCheck?.ok).toBe(true);
    expect(message?.ok).toBe(false);
    expect(message?.note).toBe('Mesaj sabitlenmemiş');
  });

  it('"Hoş Geldin" metin kanalında "hoş-geldin" olarak doğrulanır; Discord farklı dönüştürürse gerçek ad notta görünür', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    await api.modifyChannel(C.hello, { name: 'Hoş Geldin' }, 'test');
    const journal = journalOf([{ op: op({ op: 'channel.update', id: C.hello, set: { name: 'Hoş Geldin' } }) }]);

    const report = await validate(api, journal);
    expect(report.ok).toBe(true);
    expect(report.checks[0]?.expected).toEqual({ name: 'hoş-geldin' });
    expect(report.checks[0]?.actual).toEqual({ name: 'hoş-geldin' });

    const hello = api.channel(C.hello);
    if (!hello) throw new Error('fixture kanalı yok');
    hello.name = 'hos-geldin';
    const transformed = await validate(api, journal);
    expect(transformed.ok).toBe(false);
    expect(transformed.checks[0]?.note).toContain('Discord\'daki ad "hos-geldin"');
  });

  it('konum işlemlerinde mutlak değerleri değil göreli sırayı karşılaştırır', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    // Plan 0, 1, 2 istedi; Discord 5, 6, 7 olarak numaralandırdı ama sıra aynı.
    await api.setChannelPositions(
      [
        { id: C.guides, position: 5 },
        { id: C.gameChat, position: 6 },
        { id: C.raidSignups, position: 7 },
      ],
      'test',
    );
    // Plan PvE 5 / PvP 4 istedi; Discord 3 / 2 verdi: PvE yine PvP'nin üstünde.
    await api.setRolePositions(
      [
        { id: R.pve, position: 3 },
        { id: R.pvp, position: 2 },
      ],
      'test',
    );
    const journal = journalOf([
      {
        op: op({
          op: 'channel.positions',
          items: [
            { id: C.guides, position: 0 },
            { id: C.gameChat, position: 1 },
            { id: C.raidSignups, position: 2 },
          ],
        }),
      },
      {
        op: op({
          op: 'role.positions',
          items: [
            { id: R.pve, position: 5 },
            { id: R.pvp, position: 4 },
          ],
        }),
      },
    ]);

    const report = await validate(api, journal);
    expect(report.ok).toBe(true);
    expect(report.checks[0]?.note).toContain('göreli sırası karşılaştırıldı');
    expect(report.checks[1]?.ok).toBe(true);

    api.unlockWrites('test');
    await api.setChannelPositions([{ id: C.gameChat, position: 0 }], 'test');
    const broken = await validate(api, journal);
    expect(broken.ok).toBe(false);
    expect(broken.checks[0]?.ok).toBe(false);
    expect(broken.checks[0]?.note).toContain('Kanal sırası beklenen gibi değil: beklenen sıra');
    expect(broken.checks[1]?.ok).toBe(true);
  });

  it('message.delete: mesaj 10008 ile bulunamıyorsa doğrulanır, hâlâ duruyorsa düşer', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    const gone = await api.createMessage(C.chat, { content: 'eski duyuru' });
    const kept = await api.createMessage(C.chat, { content: 'silinmesi gereken duyuru' });
    await api.deleteMessage(C.chat, gone.id, 'test');
    const journal = journalOf([
      { op: op({ op: 'message.delete', channelId: C.chat, messageId: gone.id }) },
      { op: op({ op: 'message.delete', channelId: C.chat, messageId: kept.id }) },
    ]);

    const report = await validate(api, journal);
    expect(report.ok).toBe(false);
    expect(report.checks[0]?.ok).toBe(true);
    expect(report.checks[0]?.actual).toEqual({ exists: false });
    expect(report.checks[1]?.ok).toBe(false);
    expect(report.checks[1]?.note).toContain('Mesaj hâlâ duruyor');
    // Başkasının (botun kendisi değilse) mesaj içeriği rapora yazılmaz.
    expect(JSON.stringify(report)).not.toContain('silinmesi gereken duyuru');
  });

  it('başarısız ya da çalıştırılmamış adım varsa rapor asla tamam sayılmaz', async () => {
    const api = buildFixtureApi();
    const journal = journalOf([
      { op: op({ op: 'channel.update', id: C.chat, set: { topic: null } }), status: 'skipped-noop' },
      { op: op({ op: 'channel.update', id: C.media, set: { name: 'medya' } }), status: 'failed', error: 'HTTP 403 / kod 50013: Yetki eksik' },
      { op: op({ op: 'channel.delete', id: C.screenshots }), status: 'not-run' },
    ]);

    const report = await validate(api, journal);
    expect(report.ok).toBe(false);
    expect(report.checks.map((c) => c.ok)).toEqual([true, false, false]);
    expect(report.checks[1]?.note).toBe('Adım başarısız oldu, bu değişiklik uygulanmadı: HTTP 403 / kod 50013: Yetki eksik');
    expect(report.checks[2]?.note).toBe('Adım çalıştırılmadı, bu değişiklik uygulanmadı');
    expect(report.checks[2]?.actual).toEqual({ status: 'not-run', error: null });
  });

  it('bir kontroldeki API hatası yalnız o kontrolü düşürür, istisna fırlatmaz', async () => {
    const api = buildFixtureApi();
    const pinned = api.state.messages[C.rules]?.[0];
    if (!pinned) throw new Error('fixture sabiti yok');
    const journal = journalOf([
      { op: op({ op: 'message.pin', channelId: C.rules, messageId: pinned.id }) },
      { op: op({ op: 'channel.update', id: C.chat, set: { nsfw: false } }) },
      { op: op({ op: 'channel.update', id: '$ref:olmayan', set: { name: 'x' } }) },
    ]);
    api.failNext('getMessage', discordError(403, 50001, 'Missing Access', 'GET', `/channels/${C.rules}/messages/${pinned.id}`));

    const report = await validate(api, journal);
    expect(report.ok).toBe(false);
    expect(report.checks[0]?.ok).toBe(false);
    expect(report.checks[0]?.note).toContain('Erişim yok (Missing Access)');
    expect(report.checks[1]?.ok).toBe(true);
    expect(report.checks[2]?.ok).toBe(false);
    expect(report.checks[2]?.note).toContain('Referans çözülemedi: $ref:olmayan');

    // Hata geçince aynı sabitleme doğrulanır (sahibin mesajı: içerik rapora girmez).
    const retry = await validate(api, journal);
    expect(retry.checks[0]?.ok).toBe(true);
    expect(JSON.stringify(retry)).not.toContain('Be nice');
  });

  it('aynı çalıştırmada sonradan değiştirilen ya da silinen alan önceki adımda karşılaştırılmaz', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    const created = await api.createChannel({ name: 'Duyuru Arşivi', type: ChannelType.GuildText, parent_id: IDS.categories.community }, 'test');
    await api.setChannelOverwrite(created.id, IDS.guild, { type: 0, allow: '0', deny: P.SendMessages.toString() }, 'test');
    await api.modifyChannel(C.media, { name: 'medya' }, 'test');
    await api.deleteChannel(C.media, 'test');
    const journal = journalOf(
      [
        { op: op({ op: 'channel.create', ref: 'arsiv', name: 'Duyuru Arşivi', type: 'text', parentId: IDS.categories.community, syncWithCategory: true }), createdId: created.id },
        { op: op({ op: 'overwrite.set', channelId: '$ref:arsiv', target: '@everyone', deny: ['SendMessages'] }) },
        { op: op({ op: 'channel.update', id: C.media, set: { name: 'medya' } }) },
        { op: op({ op: 'channel.delete', id: C.media }) },
      ],
      { arsiv: created.id },
    );

    const report = await validate(api, journal);
    expect(report.ok).toBe(true);
    expect(report.checks[0]?.expected).toMatchObject({ name: 'duyuru-arşivi', type: ChannelType.GuildText, parentId: IDS.categories.community });
    expect(report.checks[0]?.note).toContain('İzinler: 2. adım bunu sonradan değiştirdi');
    expect(report.checks[2]?.note).toContain('4. adım');
    expect(report.checks[3]?.ok).toBe(true);
  });

  it('noop mesaj gönderimi kayıt defterinden bulunur; içerik dosyası yüklenmediyse içerik kanıtlanmış sayılmaz', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    const text = 'Raid günleri: Çarşamba ve Pazar, 21.00';
    const msg = await api.createMessage(C.raidSignups, { content: text });
    const registry = new MemoryMessageRegistry();
    registry.set(registryEntry('raid.takvim', C.raidSignups, msg.id, text, false));
    const journal = journalOf([{ op: op({ op: 'message.send', key: 'raid.takvim', channelId: C.raidSignups, contentFile: 'raid/takvim.md' }), status: 'skipped-noop' }]);

    const ok = await validate(api, journal, registry, { 'raid/takvim.md': `${text}\n\n` });
    expect(ok.ok).toBe(true);

    const noFile = await validate(api, journal, registry, {});
    expect(noFile.ok).toBe(false);
    expect(noFile.checks[0]?.note).toContain('İçerik dosyası yüklenmediği için içerik karşılaştırılamadı: raid/takvim.md');

    const edited = await validate(api, journal, registry, { 'raid/takvim.md': 'Raid günleri: Cuma' });
    expect(edited.ok).toBe(false);
    expect(edited.checks[0]?.note).toContain('Mesaj içeriği farklı');
  });

  it('sunucu ayarlarını, webhooku, onboardingi ve karşılama ekranını doğrular', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    await api.modifyGuild({ preferred_locale: Locale.Turkish, features: [GuildFeature.Community], rules_channel_id: C.rules }, 'test');
    // Topluluk açılınca Discord değiştirilemeyen kendi özelliklerini de ekler.
    api.state.guild.features = [GuildFeature.Community, GuildFeature.News, GuildFeature.WelcomeScreenEnabled];
    const hook = await api.createWebhook(C.announcements, { name: 'Yama Notları' }, 'test');
    await api.modifyOnboarding(
      {
        enabled: true,
        mode: GuildOnboardingMode.OnboardingDefault,
        default_channel_ids: [C.rules, C.chat],
        prompts: [
          {
            id: nextId(),
            title: 'Ne oynuyorsun?',
            type: GuildOnboardingPromptType.MultipleChoice,
            single_select: false,
            required: false,
            in_onboarding: true,
            options: [
              { title: 'PvP', role_ids: [R.pvp], channel_ids: [C.pvpBg] },
              { title: 'PvE', role_ids: [R.pve], channel_ids: [] },
            ],
          },
        ],
      },
      'test',
    );
    await api.modifyWelcomeScreen(
      { enabled: true, description: "Example Guild'e hoş geldin!", welcome_channels: [{ channel_id: C.rules, description: 'Önce kuralları oku', emoji_id: null, emoji_name: null }] },
      'test',
    );
    const journal = journalOf(
      [
        { op: op({ op: 'guild.update', set: { preferredLocale: 'tr', features: ['COMMUNITY'], rulesChannelId: C.rules } }) },
        { op: op({ op: 'webhook.create', ref: 'yama', channelId: C.announcements, name: 'Yama Notları' }), createdId: hook.id },
        {
          op: op({
            op: 'onboarding.set',
            enabled: true,
            mode: 0,
            defaultChannelIds: [C.chat, C.rules],
            prompts: [{ title: 'Ne oynuyorsun?', options: [{ title: 'PvP', roleIds: [R.pvp], channelIds: [C.pvpBg] }, { title: 'PvE', roleIds: [R.pve] }] }],
          }),
        },
        { op: op({ op: 'welcome-screen.set', enabled: true, description: "Example Guild'e hoş geldin!", welcomeChannels: [{ channelId: C.rules, description: 'Önce kuralları oku' }] }) },
      ],
      { yama: hook.id },
    );

    const good = await validate(api, journal);
    expect(good.checks.map((c) => c.ok)).toEqual([true, true, true, true]);
    expect(good.ok).toBe(true);
    expect(good.checks[0]?.note).toContain('NEWS');
    expect(JSON.stringify(good)).not.toContain('fake-webhook-token');

    // Webhook başka kanala taşındı, davetler duraklatıldı, karşılama ekranı kapandı.
    api.unlockWrites('test');
    await api.modifyWebhook(hook.id, { channel_id: C.chat }, 'test');
    api.state.guild.features = [GuildFeature.Community, GuildFeature.InvitesDisabled];
    const bad = await validate(api, journal);
    expect(bad.checks.map((c) => c.ok)).toEqual([false, false, true, false]);
    expect(bad.checks[0]?.note).toContain('planda olmayan değiştirilebilir özellik hâlâ açık: INVITES_DISABLED');
    expect(bad.checks[1]?.note).toContain('Webhook kanalı farklı');
    expect(bad.checks[3]?.note).toContain('Karşılama ekranı farklı: beklenen açık, Discord\'da kapalı');
  });

  it('düzenlemede yalnız gönderilen alanlar karşılaştırılır; rol, webhook silme ve kategoriyle eşitleyerek taşıma doğrulanır', async () => {
    const api = buildFixtureApi();
    api.unlockWrites('test');
    const msg = await api.createMessage(C.guides, { content: 'Rehberler aşağıda.' });
    await api.editMessage(C.guides, msg.id, { embeds: [{ title: 'Raid rehberi', color: 0xc9a227, fields: [{ name: 'Sezon', value: '2' }] }] });
    await api.pinMessage(C.guides, msg.id, 'test');
    await api.unpinMessage(C.guides, msg.id, 'test');
    await api.modifyRole(R.recruit, { name: 'Aday', mentionable: true }, 'test');
    await api.deleteRole(R.muted, 'test');
    await api.deleteWebhook(sf(81, 1), 'test');
    // Discord'da lock_permissions yalnız kanal sıralama uç noktasında var.
    await api.setChannelPositions([{ id: C.officerLogs, parent_id: IDS.categories.officers, lock_permissions: true }], 'test');
    const registry = new MemoryMessageRegistry();
    registry.set(registryEntry('rehber.ana', C.guides, msg.id, 'Rehberler aşağıda.', false));
    const journal = journalOf([
      { op: op({ op: 'message.edit', channelId: C.guides, key: 'rehber.ana', embeds: [{ title: 'Raid rehberi', color: '#C9A227', fields: [{ name: 'Sezon', value: '2' }] }] }) },
      { op: op({ op: 'message.unpin', channelId: C.guides, messageId: msg.id }) },
      { op: op({ op: 'role.update', id: R.recruit, set: { name: 'Aday', mentionable: true } }) },
      { op: op({ op: 'role.delete', id: R.muted }) },
      { op: op({ op: 'webhook.delete', id: sf(81, 1) }) },
      { op: op({ op: 'channel.update', id: C.officerLogs, set: { parentId: IDS.categories.officers, lockPermissions: true } }) },
    ]);

    const good = await validate(api, journal, registry);
    expect(good.checks.map((c) => c.ok)).toEqual([true, true, true, true, true, true]);
    // İçerik düzenlenmediği için karşılaştırılmaz; yalnız embed ve yazar.
    expect(Object.keys(good.checks[0]?.expected as object)).toEqual(['authorIsSelf', 'embeds']);

    // Rol adı elle geri alındı, kanal izni kategoriden ayrıştı.
    api.unlockWrites('test');
    await api.modifyRole(R.recruit, { name: 'Recruit' }, 'test');
    await api.setChannelOverwrite(C.officerLogs, IDS.guild, { type: 0, allow: P.ViewChannel.toString(), deny: '0' }, 'test');
    const bad = await validate(api, journal, registry);
    expect(bad.checks.map((c) => c.ok)).toEqual([true, true, false, true, true, false]);
    expect(bad.checks[2]?.note).toBe('Rol adı farklı: beklenen "Aday", Discord\'da "Recruit"');
    expect(bad.checks[5]?.note).toContain('İzinler OFFICERS kategorisiyle aynı değil: @everyone:');
    expect(bad.checks[5]?.note).toContain('Kanalı Görüntüle (ViewChannel)');
  });

  it('başka sunucunun anlık görüntüsüyle doğrulama yapmaz', async () => {
    const api = buildFixtureApi();
    const journal = { ...journalOf([{ op: op({ op: 'channel.delete', id: C.media }) }]), guildId: IDS.foreignGuild };
    const report = await validate(api, journal);
    expect(report.ok).toBe(false);
    expect(report.checks).toHaveLength(1);
    expect(report.checks[0]?.note).toContain('başka bir sunucuya ait');
  });
});

describe('validateStateAgainstPlan', () => {
  function bundleOf(operations: unknown[]): PlanBundle {
    const plan = PlanSchema.parse({ schemaVersion: 1, id: PLAN_ID, title: 'Doğrulama testi', guildId: IDS.guild, createdAt: '2026-11-16', operations });
    return { plan, file: `data/plans/${PLAN_ID}.json`, contents: {}, hash: 'test' };
  }

  it('canlı durum planla aynıysa tamam der, farklıysa hangi alanın farklı olduğunu söyler', async () => {
    const api = buildFixtureApi();
    const snapshot = await captureSnapshot(api);

    const matching = bundleOf([
      { op: 'channel.create', ref: 'sohbet', name: 'chat', type: 'text', parentId: IDS.categories.community },
      { op: 'channel.update', id: '$ref:sohbet', set: { topic: null, nsfw: false } },
      { op: 'overwrite.set', channelId: C.lfg, target: '@everyone', allow: ['MentionEveryone'] },
      { op: 'role.update', id: R.member, set: { color: '#2ECC71', hoist: false } },
      { op: 'guild.update', set: { preferredLocale: 'en-US', afkChannelId: C.afk } },
    ]);
    const ok = validateStateAgainstPlan(matching, snapshot, {});
    expect(ok.checks.map((c) => c.ok)).toEqual([true, true, true, true, true]);
    expect(ok.ok).toBe(true);
    expect(ok.checks[0]?.summary).toBe('Kanal oluştur: chat');

    const mismatch = bundleOf([
      { op: 'channel.update', id: C.hello, set: { name: 'Merhaba' } },
      { op: 'guild.update', set: { preferredLocale: 'tr' } },
      { op: 'message.send', key: 'kurallar', channelId: C.rules, content: 'Kurallar' },
      { op: 'role.create', name: 'Yok Böyle Rol' },
      { op: 'overwrite.delete', channelId: C.lfg, target: '@everyone' },
    ]);
    const bad = validateStateAgainstPlan(mismatch, snapshot, {});
    expect(bad.ok).toBe(false);
    expect(bad.checks.map((c) => c.ok)).toEqual([false, false, false, false, false]);
    expect(bad.checks[0]?.note).toContain('beklenen "merhaba", Discord\'daki ad "hello"');
    expect(bad.checks[1]?.note).toBe('Tercih edilen dil farklı: beklenen "tr", Discord\'da "en-US"');
    expect(bad.checks[2]?.note).toContain('plan modunda kontrol edilmez');
    expect(bad.checks[3]?.note).toContain('Rol sunucuda bulunamadı');
    expect(bad.checks[4]?.note).toContain('@everyone için izin kaydı hâlâ duruyor');
    expect(api.mutationCalls).toHaveLength(0);
  });
});
