import { Client, Events, GatewayIntentBits } from 'discord.js';
import { errorMessage } from '../util/fs.ts';
import { describeError } from './errors.ts';

/**
 * Gateway testleri. Araç kalıcı bağlantı tutmaz; burada yalnız
 * bağlantının kurulabildiği doğrulanır ve hemen kapatılır.
 */

export interface RawGatewayResult {
  ok: boolean;
  url: string;
  latencyMs?: number;
  heartbeatIntervalMs?: number;
  closeCode?: number;
  error?: string;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Kimlik doğrulamasız ham WebSocket testi: bağlan, HELLO (op 10) bekle, kapat.
 * Token gönderilmez. DPI/Zapret kaynaklı WebSocket engellerini REST'ten ayırt eder.
 */
export function testGatewayRaw(baseUrl: string, timeoutMs = 10_000): Promise<RawGatewayResult> {
  const url = `${baseUrl.replace(/\/+$/, '')}/?v=10&encoding=json`;
  const started = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    let ws: WebSocket | undefined;
    const finish = (result: RawGatewayResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.close(1000);
      } catch {
        // kapanış hatası önemsiz
      }
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, url, error: `${Math.round(timeoutMs / 1000)} sn içinde HELLO alınamadı` }),
      timeoutMs,
    );
    try {
      ws = new WebSocket(url);
    } catch (err) {
      finish({ ok: false, url, error: errorMessage(err) });
      return;
    }
    ws.addEventListener('message', (event: MessageEvent) => {
      try {
        const payload = JSON.parse(String(event.data)) as { op?: number; d?: { heartbeat_interval?: number } };
        if (payload.op === 10) {
          finish({
            ok: true,
            url,
            latencyMs: Math.round(performance.now() - started),
            ...(payload.d?.heartbeat_interval ? { heartbeatIntervalMs: payload.d.heartbeat_interval } : {}),
          });
        }
      } catch {
        // ikili ya da beklenmeyen çerçeve: HELLO beklemeye devam
      }
    });
    ws.addEventListener('error', (event: Event) => {
      const detail = (event as Event & { message?: string; error?: unknown }).message ?? errorMessage((event as { error?: unknown }).error ?? 'bilinmiyor');
      finish({ ok: false, url, error: `WebSocket hatası: ${detail}` });
    });
    ws.addEventListener('close', (event: CloseEvent) => {
      finish({ ok: false, url, closeCode: event.code, error: `Bağlantı HELLO gelmeden kapandı (kod ${event.code})` });
    });
  });
}

export interface IdentifyResult {
  ok: boolean;
  latencyMs?: number;
  botTag?: string;
  guildCount?: number;
  guildVisible?: boolean;
  guildName?: string;
  error?: string;
}

/**
 * discord.js ile tam Gateway oturumu: IDENTIFY (yalnız ayrıcalıksız Guilds intent'i),
 * READY bekle, hedef sunucunun görünürlüğünü kontrol et, kapat.
 * Not: her çağrı günlük oturum başlatma kotasından (genelde 1000) bir hak kullanır.
 */
export async function testGatewayIdentify(token: string, guildId: string | null, timeoutMs = 30_000): Promise<IdentifyResult> {
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const started = performance.now();
  try {
    const ready = new Promise<void>((resolve) => client.once(Events.ClientReady, () => resolve()));
    await withTimeout(client.login(token), timeoutMs, `${Math.round(timeoutMs / 1000)} sn içinde Gateway girişi tamamlanmadı`);
    await withTimeout(ready, timeoutMs, `${Math.round(timeoutMs / 1000)} sn içinde READY alınamadı`);
    const guild = guildId ? client.guilds.cache.get(guildId) : undefined;
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - started),
      ...(client.user ? { botTag: client.user.tag } : {}),
      guildCount: client.guilds.cache.size,
      ...(guildId ? { guildVisible: Boolean(guild) } : {}),
      ...(guild ? { guildName: guild.name } : {}),
    };
  } catch (err) {
    return { ok: false, error: describeError(err) };
  } finally {
    await client.destroy();
  }
}
