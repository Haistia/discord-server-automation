import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ConfigError, loadConfig, loadDotEnv, PROJECT_ROOT } from '../config/env.ts';
import { TOOL_DISPLAY_NAME } from '../meta.ts';
import { containsSecret } from '../util/redact.ts';
import { log } from '../util/log.ts';

/**
 * Güvenli yapılandırma denetimi (ağ kullanmaz):
 * .env git dışında mı, token biçimi doğru mu, repoda ya da data/ altında token sızıntısı var mı.
 */

function git(args: string[]): { ok: boolean; out: string } {
  try {
    return { ok: true, out: execFileSync('git', args, { cwd: PROJECT_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() };
  } catch {
    return { ok: false, out: '' };
  }
}

const MAX_SCAN_BYTES = 5_000_000;

interface WalkResult {
  files: string[];
  tooLarge: string[];
}

/**
 * Proje dosyaları (node_modules ve .git hariç). Bağlantılar (symlink, Windows junction) izlenmez:
 * döngüye girip çökmesin ve proje dışındaki klasörleri bu projenin sızıntısı gibi göstermesin.
 */
function walk(dir: string, out: WalkResult): WalkResult {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const full = path.join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(full, out);
    else if (st.isFile()) (st.size < MAX_SCAN_BYTES ? out.files : out.tooLarge).push(full);
  }
  return out;
}

/**
 * Dosyanın taranacak metin biçimleri. UTF-16 (BOM'lu; Windows PowerShell 5.1'in `>` yönlendirmesi ve
 * Not Defteri "Unicode") çözülür. NUL içeren (ikili ya da BOM'suz UTF-16) dosyada token ASCII olarak da,
 * iki hizada UTF-16 olarak da aranır.
 */
function textViews(buf: Buffer): string[] {
  if (buf[0] === 0xff && buf[1] === 0xfe) return [buf.subarray(2).toString('utf16le')];
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2, buf.length - (buf.length % 2))); // swap16 çift uzunluk ister
    return [body.swap16().toString('utf16le')];
  }
  if (!buf.includes(0)) return [buf.toString('utf8')];
  return [buf.toString('latin1'), buf.toString('utf16le'), buf.subarray(1).toString('utf16le')];
}

export interface SecretScanResult {
  scanned: number;
  /** Gizli bilgiye benzeyen değer içeren dosyalar (mutlak yol). */
  leaks: string[];
  /** Boyutu nedeniyle taranmayan dosyalar (sessizce "temiz" sayılmaz, raporlanır). */
  tooLarge: string[];
}

/**
 * Token sızıntısı taraması: tokenın asıl yeri olan kök .env dışındaki tüm proje dosyaları, uzantısına
 * bakılmadan (.env.local, .env yedekleri, günlükler, HTML raporları da). node_modules ve .git hariç.
 */
export function scanForSecrets(root: string): SecretScanResult {
  // Windows dosya sistemi büyük/küçük harf duyarsız: ".ENV" de aynı dosyadır (loadEnvFile onu açar).
  const norm = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const envFile = norm(path.join(root, '.env'));
  const { files, tooLarge } = walk(root, { files: [], tooLarge: [] });
  const scanned = files.filter((f) => norm(f) !== envFile);
  const leaks = scanned.filter((f) => textViews(readFileSync(f)).some(containsSecret));
  return { scanned: scanned.length, leaks, tooLarge };
}

export function run(_argv: string[]): Promise<number> {
  let failures = 0;
  const fail = (text: string): void => {
    failures++;
    log.fail(text);
  };
  log.title(`${TOOL_DISPLAY_NAME}: güvenli yapılandırma denetimi`);

  const envFile = path.join(PROJECT_ROOT, '.env');
  if (existsSync(envFile)) log.ok('.env dosyası var');
  else log.warn('.env dosyası yok (.env.example kopyalanmalı)');

  const gitignore = existsSync(path.join(PROJECT_ROOT, '.gitignore')) ? readFileSync(path.join(PROJECT_ROOT, '.gitignore'), 'utf8') : '';
  if (/^\.env$/m.test(gitignore)) log.ok('.gitignore .env dosyasını dışlıyor');
  else fail('.gitignore içinde ".env" satırı yok');

  const tracked = git(['ls-files', '--', '.env', '.env.local']);
  if (tracked.ok && tracked.out === '') log.ok('.env git tarafından izlenmiyor');
  else if (tracked.ok) fail(`.env git'e eklenmiş: ${tracked.out} (git rm --cached .env ile çıkar, tokenı sıfırla)`);
  else log.warn('git bulunamadı, izlenme kontrolü atlandı');

  loadDotEnv();
  try {
    const cfg = loadConfig(process.env, { allowMissingGuild: true });
    log.ok('DISCORD_TOKEN tanımlı ve biçimi geçerli (değer gösterilmez)');
    if (cfg.guildId) log.ok(`DISCORD_GUILD_ID geçerli: ${cfg.guildId}`);
    else log.warn('DISCORD_GUILD_ID boş (npm run health tespit edip yazar)');
    if (cfg.expectedGuildName) log.ok(`EXPECTED_GUILD_NAME: ${cfg.expectedGuildName}`);
    else log.warn('EXPECTED_GUILD_NAME boş: ikinci güvenlik kilidi devre dışı');
  } catch (err) {
    if (err instanceof ConfigError) log.warn(`Yapılandırma eksik: ${err.message}`);
    else throw err;
  }

  const { scanned, leaks, tooLarge } = scanForSecrets(PROJECT_ROOT);
  if (leaks.length === 0) log.ok(`${scanned} dosya tarandı, token ya da webhook URL sızıntısı yok`);
  else for (const f of leaks) fail(`Gizli bilgiye benzeyen değer: ${path.relative(PROJECT_ROOT, f)}`);
  for (const f of tooLarge) log.warn(`5 MB'tan büyük olduğu için taranmadı, elle kontrol et: ${path.relative(PROJECT_ROOT, f)}`);

  log.blank();
  log.title(failures ? `Sonuç: ${failures} sorun` : 'Sonuç: güvenli');
  return Promise.resolve(failures ? 1 : 0);
}
