import type { ChannelInfo, GuildInfo, RoleInfo, Snapshot } from '../inventory/types.ts';
import { sha256, stableStringify } from '../util/fs.ts';
import { isRef } from './schema.ts';
import type { PlanBundle, PlanLookups } from './types.ts';

/**
 * Durum parmak izi: planın dokunduğu nesnelerin canlı durumunun hash'i.
 * plan (dry-run) anında hesaplanır, apply anında yeniden hesaplanır; farklıysa
 * sunucu arada değişmiştir ve apply reddedilir (yeniden plan gerekir).
 * Sık değişen alanlar (son mesaj ID'si, üye sayıları) bilerek dışarıda bırakılır.
 */

function stableChannel(c: ChannelInfo): Omit<ChannelInfo, 'lastMessageId'> {
  const { lastMessageId: _ignored, ...rest } = c;
  return rest;
}

function stableRole(r: RoleInfo): Omit<RoleInfo, 'memberCount'> {
  const { memberCount: _ignored, ...rest } = r;
  return rest;
}

function stableGuild(g: GuildInfo): Omit<GuildInfo, 'approximateMemberCount' | 'approximatePresenceCount' | 'premiumSubscriptionCount'> {
  const { approximateMemberCount: _a, approximatePresenceCount: _b, premiumSubscriptionCount: _c, ...rest } = g;
  return rest;
}

export function computeStateFingerprint(bundle: PlanBundle, snapshot: Snapshot, lookups: PlanLookups): string {
  const channelIds = new Set<string>();
  const roleIds = new Set<string>();
  const messageKeys = new Set<string>();
  const pinChannels = new Set<string>();
  let guild = false;
  let onboarding = false;
  let welcome = false;
  let webhooks = false;
  let channelCreates = false;
  let roleCreates = false;

  const ch = (id: string | null | undefined): void => {
    if (id && !isRef(id)) channelIds.add(id);
  };
  const role = (id: string | null | undefined): void => {
    if (id && !isRef(id) && id !== '@everyone') roleIds.add(id);
  };

  for (const op of bundle.plan.operations) {
    switch (op.op) {
      case 'channel.create':
        channelCreates = true;
        ch(op.parentId);
        for (const o of op.permissionOverwrites ?? []) if (o.type === 'role') role(o.target);
        break;
      case 'channel.update':
        ch(op.id);
        ch(op.set.parentId);
        break;
      case 'channel.delete':
        ch(op.id);
        break;
      case 'overwrite.set':
      case 'overwrite.delete':
        ch(op.channelId);
        role(op.target);
        break;
      case 'channel.positions':
        for (const item of op.items) {
          ch(item.id);
          ch(item.parentId);
        }
        break;
      case 'role.create':
        roleCreates = true;
        break;
      case 'role.update':
      case 'role.delete':
        role(op.id);
        break;
      case 'role.positions':
        for (const item of op.items) role(item.id);
        break;
      case 'message.send':
      case 'message.edit':
      case 'message.pin':
      case 'message.unpin':
      case 'message.delete':
        ch(op.channelId);
        if (!isRef(op.channelId)) pinChannels.add(op.channelId);
        if ('messageId' in op && op.messageId && !isRef(op.channelId)) messageKeys.add(`${op.channelId}:${op.messageId}`);
        break;
      case 'webhook.create':
        webhooks = true;
        ch(op.channelId);
        break;
      case 'webhook.update':
        webhooks = true;
        ch(op.set.channelId);
        break;
      case 'webhook.delete':
        webhooks = true;
        break;
      case 'guild.update':
        guild = true;
        ch(op.set.systemChannelId);
        ch(op.set.rulesChannelId);
        ch(op.set.publicUpdatesChannelId);
        ch(op.set.safetyAlertsChannelId);
        ch(op.set.afkChannelId);
        break;
      case 'onboarding.set':
        onboarding = true;
        for (const id of op.defaultChannelIds ?? []) ch(id);
        for (const p of op.prompts ?? []) {
          for (const opt of p.options) {
            opt.roleIds.forEach(role);
            opt.channelIds.forEach(ch);
          }
        }
        break;
      case 'welcome-screen.set':
        welcome = true;
        for (const w of op.welcomeChannels ?? []) ch(w.channelId);
        break;
    }
  }

  // Kayıt defterinden çözülen mesajlar da parmak izine girer.
  for (const entry of Object.values(lookups.registry)) messageKeys.add(`${entry.channelId}:${entry.messageId}`);

  const state = {
    guildId: snapshot.guild.id,
    bot: { highest: snapshot.bot.highestRole?.position ?? null, rank: snapshot.bot.highestRole?.rank ?? null, permissions: snapshot.bot.permissions },
    channels: [...channelIds].sort().map((id) => {
      const c = snapshot.channels.find((x) => x.id === id);
      return c ? stableChannel(c) : { id, missing: true };
    }),
    roles: [...roleIds].sort().map((id) => {
      const r = snapshot.roles.find((x) => x.id === id);
      return r ? stableRole(r) : { id, missing: true };
    }),
    channelNames: channelCreates ? snapshot.channels.map((c) => `${c.parentId ?? '-'}|${c.type}|${c.name}`).sort() : null,
    roleNames: roleCreates ? snapshot.roles.map((r) => r.name).sort() : null,
    rolePositions: roleIds.size > 0 || roleCreates ? snapshot.roles.map((r) => `${r.id}:${r.position}:${r.rank}`).sort() : null,
    guild: guild ? stableGuild(snapshot.guild) : null,
    onboarding: onboarding ? snapshot.onboarding : null,
    welcomeScreen: welcome ? snapshot.welcomeScreen : null,
    webhooks: webhooks ? (snapshot.webhooks ?? []).map((w) => `${w.id}:${w.channelId}:${w.name}`).sort() : null,
    pins: [...pinChannels].sort().map((id) => ({ id, pins: (snapshot.pins[id] ?? []).map((p) => p.messageId).sort() })),
    messages: [...messageKeys].sort().map((k) => lookups.messages[k] ?? { key: k, unknown: true }),
    registry: Object.values(lookups.registry)
      .map((e) => `${e.key}:${e.channelId}:${e.messageId}:${e.contentHash}`)
      .sort(),
  };
  return sha256(stableStringify(state));
}
