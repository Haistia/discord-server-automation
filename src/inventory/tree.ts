import { isCategory, isVoiceLike } from '../discord/channelTypes.ts';

interface Sortable {
  id: string;
  type: number;
  position: number;
  parentId: string | null;
}

function byPosition(a: Sortable, b: Sortable): number {
  if (a.position !== b.position) return a.position - b.position;
  const x = BigInt(a.id);
  const y = BigInt(b.id);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Rol hiyerarşisi karşılaştırması (Discord ve discord.js ile aynı kural):
 * yüksek position üstte; position eşitse daha eski (küçük ID) rol üstte.
 * Negatif sonuç: a, b'nin üstünde.
 */
export function compareRoleHierarchy(a: { id: string; position: number }, b: { id: string; position: number }): number {
  if (a.position !== b.position) return b.position - a.position;
  const x = BigInt(a.id);
  const y = BigInt(b.id);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Discord kenar çubuğu sırası: önce kategorisiz kanallar, sonra kategoriler sırayla;
 * kategori içinde metin tabanlılar seslerden önce gelir.
 */
export function sortChannelsForDisplay<T extends Sortable>(channels: readonly T[]): T[] {
  const categories = channels.filter((c) => isCategory(c.type)).sort(byPosition);
  const catIds = new Set(categories.map((c) => c.id));
  const group = (c: T): number => (isVoiceLike(c.type) ? 1 : 0);
  const childrenOf = (parentId: string | null): T[] =>
    channels
      .filter((c) => !isCategory(c.type) && (parentId === null ? c.parentId === null : c.parentId === parentId))
      .sort((a, b) => group(a) - group(b) || byPosition(a, b));
  const orphans = channels.filter((c) => !isCategory(c.type) && c.parentId !== null && !catIds.has(c.parentId));
  return [...childrenOf(null), ...categories.flatMap((cat) => [cat, ...childrenOf(cat.id)]), ...orphans.sort(byPosition)];
}
