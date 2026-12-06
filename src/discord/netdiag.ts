import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { Resolver } from 'node:dns/promises';
import tls from 'node:tls';
import { errorMessage } from '../util/fs.ts';

/**
 * Ağ teşhisi (salt okuma). Sistem ayarlarına, güvenlik yazılımına ya da DPI aracına dokunmaz;
 * yalnız ölçer ve raporlar.
 */

export interface DnsResult {
  host: string;
  system: string[];
  systemError?: string;
  viaCloudflare: string[];
  viaCloudflareError?: string;
  /** Sistem DNS'i özel/ayrılmış IP döndürdüyse ya da iki çözümleme hiç örtüşmüyorsa. */
  suspicious: boolean;
}

const PRIVATE_V4 = /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

export async function checkDns(host: string): Promise<DnsResult> {
  const result: DnsResult = { host, system: [], viaCloudflare: [], suspicious: false };
  try {
    const addrs = await lookup(host, { all: true });
    result.system = addrs.map((a) => a.address);
  } catch (err) {
    result.systemError = errorMessage(err);
  }
  try {
    const resolver = new Resolver({ timeout: 4000, tries: 1 });
    resolver.setServers(['1.1.1.1']);
    result.viaCloudflare = await resolver.resolve4(host);
  } catch (err) {
    result.viaCloudflareError = errorMessage(err);
  }
  const sysV4 = result.system.filter((a) => a.includes('.'));
  const overlap = sysV4.some((a) => result.viaCloudflare.includes(a));
  result.suspicious =
    sysV4.some((a) => PRIVATE_V4.test(a)) || (sysV4.length > 0 && result.viaCloudflare.length > 0 && !overlap);
  return result;
}

export interface TlsResult {
  host: string;
  ok: boolean;
  ms?: number;
  protocol?: string;
  authorized?: boolean;
  issuer?: string;
  error?: string;
}

export function checkTls(host: string, port = 443, timeoutMs = 8000): Promise<TlsResult> {
  const started = performance.now();
  return new Promise((resolve) => {
    const socket = tls.connect({ host, port, servername: host, timeout: timeoutMs }, () => {
      const cert = socket.getPeerCertificate();
      const issuer = cert && typeof cert === 'object' && cert.issuer ? (cert.issuer.O ?? cert.issuer.CN) : undefined;
      resolve({
        host,
        ok: socket.authorized,
        ms: Math.round(performance.now() - started),
        protocol: socket.getProtocol() ?? 'bilinmiyor',
        authorized: socket.authorized,
        ...(issuer ? { issuer: String(issuer) } : {}),
        ...(socket.authorized ? {} : { error: socket.authorizationError ? String(socket.authorizationError) : 'sertifika doğrulanmadı' }),
      });
      socket.end();
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve({ host, ok: false, error: `${timeoutMs / 1000} sn içinde TLS el sıkışması olmadı` });
    });
    socket.on('error', (err) => resolve({ host, ok: false, error: errorMessage(err) }));
  });
}

export interface HttpResult {
  url: string;
  ok: boolean;
  status?: number;
  ms?: number;
  error?: string;
}

export async function checkHttp(url: string, timeoutMs = 10_000): Promise<HttpResult> {
  const started = performance.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    return { url, ok: res.ok, status: res.status, ms: Math.round(performance.now() - started) };
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause?.code;
    return { url, ok: false, error: cause ? `${cause}: ${errorMessage(err)}` : errorMessage(err) };
  }
}

/** Proxy ortam değişkenlerinin yalnız adı ve host kısmı (kimlik bilgisi içerebilir). */
export function proxyEnv(): string[] {
  const out: string[] = [];
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY']) {
    const value = process.env[name];
    if (!value) continue;
    let shown = '(tanımlı)';
    try {
      shown = new URL(value).host || shown;
    } catch {
      shown = name.startsWith('NO_') || name.startsWith('NODE_') ? value : shown;
    }
    out.push(`${name}=${shown}`);
  }
  return out;
}

const BYPASS_PATTERN = /winws|zapret|goodbyedpi|splitwire|byedpi|spoofdpi|wireproxy|warp-svc|warp|wgcf|wireguard|wiresock|tailscale|proxifier/i;

/** Windows'ta çalışan DPI aşma / tünel araçlarını süreç adından tespit eder (yalnız okuma). */
export function detectBypassTools(): Promise<string[]> {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile('tasklist', ['/fo', 'csv', '/nh'], { windowsHide: true, timeout: 10_000 }, (err, stdout) => {
      if (err) return resolve([]);
      const names = new Set<string>();
      for (const line of stdout.split(/\r?\n/)) {
        const name = line.split('","')[0]?.replace(/^"/, '');
        if (name && BYPASS_PATTERN.test(name)) names.add(name);
      }
      resolve([...names].sort());
    });
  });
}
