import { isCategory } from '../discord/channelTypes.ts';
import { withRoleRanks, type ServerAnalysis } from '../analysis/index.ts';
import type { ChannelInfo, Snapshot } from '../inventory/types.ts';
import { redactDeep } from '../util/redact.ts';

/**
 * SERVER_STRUCTURE.json: insanın ve kod ajanının okuyacağı kısa yapı görünümü.
 * Kategori ağacı, roller, botlar ve yalnız değişmesi önerilen adlar. Planlar ID ile yazıldığı için
 * adlar Discord'daki gibi birebir bırakılır; izin bitleri ve mesajlar burada yoktur (tam veri yedekte).
 */

export interface StructureChannel {
  id: string;
  name: string;
  type: number;
  typeName: string;
  position: number;
  synced: boolean | null;
  private: boolean;
  topic: string | null;
}

export interface StructureView {
  generatedAt: string;
  capturedAt: string;
  guild: {
    id: string;
    name: string;
    isCommunity: boolean;
    preferredLocale: string;
    approximateMemberCount: number | null;
    premiumTier: number;
    verificationLevel: number;
    systemChannelId: string | null;
    rulesChannelId: string | null;
    afkChannelId: string | null;
  };
  categories: { id: string; name: string; position: number; private: boolean; channels: StructureChannel[] }[];
  uncategorized: StructureChannel[];
  /** position: Discord'un ham değeri (eşit olabilir); rank: gerçek hiyerarşi sırası, 1 = en üst. */
  roles: { id: string; name: string; position: number; rank: number; colorHex: string; members: number | null; managed: boolean; dangerous: string[] }[];
  bots: {
    name: string;
    knownAs: string | null;
    likelyPurposes: string[];
    isSelf: boolean;
    applicationId: string | null;
    botUserId: string | null;
    managedRoleIds: string[];
    dangerousPermissions: string[];
  }[];
  namingChanges: {
    channelId: string;
    type: number;
    parentName: string | null;
    currentName: string;
    suggestedName: string | null;
    confidence: 'high' | 'medium' | 'low';
    keptTerms: string[];
    reason: string;
  }[];
}

function channelView(c: ChannelInfo): StructureChannel {
  return {
    id: c.id,
    name: c.name,
    type: c.type,
    typeName: c.typeName,
    position: c.position,
    synced: c.permissionsSynced,
    private: !c.everyoneCanView,
    topic: c.topic,
  };
}

export function buildStructureView(input: Snapshot, analysis: ServerAnalysis): StructureView {
  const snapshot = withRoleRanks(input);
  const g = snapshot.guild;
  const categories = snapshot.channels.filter((c) => isCategory(c.type));
  const catIds = new Set(categories.map((c) => c.id));
  const channels = snapshot.channels.filter((c) => !isCategory(c.type));
  const view: StructureView = {
    generatedAt: analysis.generatedAt,
    capturedAt: snapshot.capturedAt,
    guild: {
      id: g.id,
      name: g.name,
      isCommunity: g.isCommunity,
      preferredLocale: g.preferredLocale,
      approximateMemberCount: g.approximateMemberCount,
      premiumTier: g.premiumTier,
      verificationLevel: g.verificationLevel,
      systemChannelId: g.systemChannelId,
      rulesChannelId: g.rulesChannelId,
      afkChannelId: g.afkChannelId,
    },
    categories: categories.map((cat) => ({
      id: cat.id,
      name: cat.name,
      position: cat.position,
      private: !cat.everyoneCanView,
      channels: channels.filter((c) => c.parentId === cat.id).map(channelView),
    })),
    uncategorized: channels.filter((c) => c.parentId === null || !catIds.has(c.parentId)).map(channelView),
    roles: snapshot.roles.map((r) => ({
      id: r.id,
      name: r.name,
      position: r.position,
      rank: r.rank,
      colorHex: r.colorHex,
      members: r.memberCount,
      managed: r.managed,
      dangerous: r.dangerousPermissions,
    })),
    bots: analysis.bots.map((b) => ({
      name: b.name,
      knownAs: b.knownAs,
      likelyPurposes: b.likelyPurposes,
      isSelf: b.isSelf,
      applicationId: b.applicationId,
      botUserId: b.botUserId,
      managedRoleIds: b.managedRoleIds,
      dangerousPermissions: b.dangerousPermissions,
    })),
    namingChanges: analysis.naming
      .filter((n) => n.changed)
      .map((n) => ({
        channelId: n.channelId,
        type: n.type,
        parentName: n.parentName,
        currentName: n.currentName,
        suggestedName: n.suggestedName,
        confidence: n.confidence,
        keptTerms: n.keptTerms,
        reason: n.reason,
      })),
  };
  // Savunma katmanı: konu metinlerinde token ya da webhook adresi geçse bile maskelenir.
  return redactDeep(view);
}
