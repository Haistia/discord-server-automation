import type { APIMessage } from 'discord.js';
import type { DiscordApi } from '../discord/api.ts';
import { isDiscordError } from '../discord/errors.ts';
import { has, P, parseBits } from '../discord/permissions.ts';
import type { Snapshot } from '../inventory/types.ts';
import type { MessageRegistry } from '../state/messageRegistry.ts';
import { messageContentHash } from './desired.ts';
import { isRef } from './schema.ts';
import type { MessageLookup, PlanBundle, PlanLookups } from './types.ts';

/**
 * Planda adı geçen mesajların canlı durumunu okur (yalnız GET). Analiz saf kalsın diye
 * ağ erişimi burada toplanır; aynı fonksiyon apply anında parmak izi için yeniden çağrılır.
 *
 * - messageId'li işlemler: o mesaj okunur.
 * - key'li işlemler: kayıt defterindeki karşılık lookups.registry'ye kopyalanır ve o mesaj okunur.
 * - Mesaj yoksa (10008) ya da kanalı silinmişse (10003) exists: false. Başka hatalar yukarı fırlatılır.
 * - Snapshot'ta olmayan ya da botun okuyamadığı kanallar hiç sorgulanmaz (analiz bunu engel olarak gösterir).
 * - İçerik, embed ve içerik hash'i yalnız botun kendi mesajında tutulur.
 */

function notFound(channelId: string, messageId: string): MessageLookup {
  return { channelId, messageId, exists: false, authorId: null, authorIsSelf: false, pinned: false, contentHash: null, content: null, embeds: null };
}

function toLookup(msg: APIMessage, channelId: string, botUserId: string): MessageLookup {
  const self = msg.author.id === botUserId;
  return {
    channelId,
    messageId: msg.id,
    exists: true,
    authorId: msg.author.id,
    authorIsSelf: self,
    pinned: msg.pinned,
    contentHash: self ? messageContentHash(msg) : null,
    content: self ? msg.content : null,
    embeds: self ? [...msg.embeds] : null,
  };
}

function botCanRead(snapshot: Snapshot, channelId: string): boolean {
  const ch = snapshot.channels.find((c) => c.id === channelId);
  if (!ch) return false;
  if (snapshot.bot.isAdministrator) return true;
  const bits = parseBits(ch.botPermissions);
  return has(bits, P.ViewChannel) && has(bits, P.ReadMessageHistory);
}

export async function collectLookups(api: DiscordApi, bundle: PlanBundle, snapshot: Snapshot, registry: MessageRegistry): Promise<PlanLookups> {
  const lookups: PlanLookups = { messages: {}, registry: {} };
  const targets = new Map<string, { channelId: string; messageId: string }>();
  const want = (channelId: string, messageId: string): void => {
    targets.set(`${channelId}:${messageId}`, { channelId, messageId });
  };
  const fromKey = (key: string | undefined): void => {
    if (!key) return;
    const entry = registry.get(key);
    if (!entry) return;
    lookups.registry[key] = { ...entry };
    want(entry.channelId, entry.messageId);
  };

  for (const op of bundle.plan.operations) {
    switch (op.op) {
      case 'message.send':
        fromKey(op.key);
        break;
      case 'message.edit':
      case 'message.pin':
      case 'message.delete':
        fromKey(op.key);
        if (op.messageId && !isRef(op.channelId)) want(op.channelId, op.messageId);
        break;
      case 'message.unpin':
        if (!isRef(op.channelId)) want(op.channelId, op.messageId);
        break;
      default:
        break;
    }
  }

  // Sıralı ve tek tek: sonuç deterministik olur, hız sınırına yüklenilmez.
  for (const [key, t] of [...targets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!botCanRead(snapshot, t.channelId)) continue;
    try {
      const msg = await api.getMessage(t.channelId, t.messageId);
      lookups.messages[key] = toLookup(msg, t.channelId, snapshot.bot.userId);
    } catch (err) {
      if (isDiscordError(err, 10008) || isDiscordError(err, 10003)) {
        lookups.messages[key] = notFound(t.channelId, t.messageId);
        continue;
      }
      throw err;
    }
  }
  return lookups;
}
