import { discordNormalizesName, isCategory, isVoiceLike } from '../discord/channelTypes.ts';
import { compareRoleHierarchy } from '../inventory/tree.ts';
import type { Snapshot } from '../inventory/types.ts';
import { isoLocal } from '../util/fs.ts';
import { botFindings, profileBots } from './bots.ts';
import { analyzeNaming, isKnownChannelType, namingFindings } from './naming.ts';
import { permissionFindings } from './permissionsAudit.ts';
import { analyzeCoverage, communityFindings, coverageFindings, structureFindings } from './structure.ts';

/**
 * Salt okunur sunucu analizi: snapshot alır, Discord'a hiç gitmez. Raporlar (SERVER_AUDIT.md,
 * PERMISSIONS_AUDIT.md, SERVER_STRUCTURE.json) bu sonucu kullanır.
 * Bulgular veriye dayanır; sunucuya özel ad ya da ID içermez. Kimlikler kararlıdır
 * ('hierarchy.roles-above-bot', 'security.private-category-leak:<kanalId>' gibi).
 */

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type FindingArea = 'security' | 'permissions' | 'hierarchy' | 'roles' | 'structure' | 'naming' | 'bots' | 'community';

export interface FindingTarget {
  type: 'channel' | 'category' | 'role' | 'guild' | 'webhook' | 'integration' | 'bot';
  id: string | null;
  name: string | null;
}

export interface Finding {
  id: string;
  severity: Severity;
  area: FindingArea;
  title: string;
  detail: string;
  targets: FindingTarget[];
  recommendation: string;
  /** Sunucu sahibinin karar vermesi ya da Discord arayüzünden kendisinin yapması gerekiyor. */
  needsOwner: boolean;
}

/**
 * Ad önerisi yapılmama nedeni: türü tanınmayan kanal, şablon kalıntısı, yalnız süs karakterli ad,
 * hiçbir kelimesi tanınmayan ad. null: öneri yapıldı ya da ad olduğu gibi uygun bulundu.
 */
export type NamingSkip = 'unknown-type' | 'template' | 'decorative' | 'unknown-words';

export interface NamingSuggestion {
  channelId: string;
  type: number;
  currentName: string;
  parentName: string | null;
  suggestedName: string | null;
  changed: boolean;
  reason: string;
  keptTerms: string[];
  confidence: 'high' | 'medium' | 'low';
  skip: NamingSkip | null;
}

export interface NamingStyle {
  emojiPrefixed: number;
  total: number;
  separators: string[];
  usesTurkishChars: boolean;
  categoryCase: 'upper' | 'title' | 'lower' | 'mixed';
  /** Adlarda kullanılan süslü yazı tipleri (matematiksel kalın gibi) ve kaç adda geçtikleri. */
  fonts: { label: string; names: number }[];
  examples: string[];
}

export interface BotProfile {
  name: string;
  applicationId: string | null;
  botUserId: string | null;
  source: 'integration' | 'managed-role';
  knownAs: string | null;
  likelyPurposes: string[];
  managedRoleIds: string[];
  managedRolePermissions: string[];
  dangerousPermissions: string[];
  isSelf: boolean;
}

export interface CoverageItem {
  area: string;
  channelIds: string[];
  status: 'covered' | 'partial' | 'missing';
  note: string;
}

export interface ServerAnalysis {
  generatedAt: string;
  summary: {
    categories: number;
    channels: number;
    textChannels: number;
    voiceChannels: number;
    /** Türü bu aracın tablosunda olmayan kanallar (Discord'un yeni bir türü olabilir). */
    unknownTypeChannels: number;
    roles: number;
    managedRoles: number;
    bots: number;
    findingsBySeverity: Record<Severity, number>;
  };
  findings: Finding[];
  naming: NamingSuggestion[];
  style: NamingStyle;
  bots: BotProfile[];
  coverage: CoverageItem[];
}

export const SEVERITY_ORDER: readonly Severity[] = ['critical', 'high', 'medium', 'low', 'info'];

export const SEVERITY_TR: Record<Severity, string> = {
  critical: 'Kritik',
  high: 'Yüksek',
  medium: 'Orta',
  low: 'Düşük',
  info: 'Bilgi',
};

export const AREA_TR: Record<FindingArea, string> = {
  security: 'Güvenlik',
  permissions: 'İzinler',
  hierarchy: 'Hiyerarşi',
  roles: 'Roller',
  structure: 'Yapı',
  naming: 'Adlandırma',
  bots: 'Botlar',
  community: 'Topluluk',
};

const AREA_ORDER: readonly FindingArea[] = ['security', 'hierarchy', 'permissions', 'roles', 'bots', 'community', 'structure', 'naming'];

/** Önem sırası (kritik önce), sonra alan, sonra kimlik: çıktı her çalıştırmada aynı sırada. */
export function compareFindings(a: Finding, b: Finding): number {
  return (
    SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
    AREA_ORDER.indexOf(a.area) - AREA_ORDER.indexOf(b.area) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export function countBySeverity(findings: readonly Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return counts;
}

/**
 * Eski yedeklerde (rank alanı eklenmeden önce alınanlar) rol sırası eksik olabilir. Analiz o zaman
 * sırayı inspector'ın kuralıyla yeniden hesaplar: position azalan, eşitlikte eski (küçük ID) rol üstte,
 * @everyone en altta. Girdi değiştirilmez; gerekirse kopya döner.
 */
export function withRoleRanks(snapshot: Snapshot): Snapshot {
  const complete = snapshot.roles.every((r) => Number.isInteger(r.rank) && r.rank > 0);
  const botRank = snapshot.bot.highestRole?.rank;
  if (complete && (snapshot.bot.highestRole === null || (Number.isInteger(botRank) && (botRank ?? 0) > 0))) return snapshot;
  const everyoneId = snapshot.guild.id;
  const ordered = [...snapshot.roles].sort((a, b) => (a.id === everyoneId ? 1 : b.id === everyoneId ? -1 : compareRoleHierarchy(a, b)));
  const rankOf = new Map(ordered.map((r, i) => [r.id, i + 1]));
  const top = snapshot.bot.highestRole;
  return {
    ...snapshot,
    roles: ordered.map((r) => ({ ...r, rank: rankOf.get(r.id) ?? ordered.length })),
    bot: { ...snapshot.bot, highestRole: top ? { ...top, rank: rankOf.get(top.id) ?? ordered.length } : null },
  };
}

export function analyzeServer(input: Snapshot): ServerAnalysis {
  const snapshot = withRoleRanks(input);
  const { style, naming } = analyzeNaming(snapshot);
  const bots = profileBots(snapshot);
  const coverage = analyzeCoverage(snapshot);

  const all = [
    ...permissionFindings(snapshot),
    ...structureFindings(snapshot),
    ...communityFindings(snapshot, coverage),
    ...coverageFindings(snapshot, coverage),
    ...botFindings(snapshot, bots),
    ...namingFindings(snapshot, naming),
  ];
  const seen = new Set<string>();
  const findings: Finding[] = [];
  for (const f of all) {
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    findings.push(f);
  }
  findings.sort(compareFindings);

  const channels = snapshot.channels.filter((c) => !isCategory(c.type));
  return {
    generatedAt: isoLocal(),
    summary: {
      categories: snapshot.channels.length - channels.length,
      channels: channels.length,
      textChannels: channels.filter((c) => discordNormalizesName(c.type)).length,
      voiceChannels: channels.filter((c) => isVoiceLike(c.type)).length,
      unknownTypeChannels: channels.filter((c) => !isKnownChannelType(c.type)).length,
      roles: snapshot.roles.filter((r) => !r.isEveryone).length,
      managedRoles: snapshot.roles.filter((r) => r.managed).length,
      bots: bots.length,
      findingsBySeverity: countBySeverity(findings),
    },
    findings,
    naming,
    style,
    bots,
    coverage,
  };
}
