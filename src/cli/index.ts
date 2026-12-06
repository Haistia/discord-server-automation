import { ConfigError } from '../config/env.ts';
import { describeError } from '../discord/errors.ts';
import { TOOL_DISPLAY_NAME } from '../meta.ts';
import { log } from '../util/log.ts';

/**
 * Komut satırı. Her komut kendi modülünde; yalnız çağrılan yüklenir.
 * Kullanım: npm run <komut> -- [argümanlar]
 */
type Command = () => Promise<{ run: (argv: string[]) => Promise<number> }>;

const COMMANDS: Record<string, { load: Command; help: string }> = {
  health: { load: () => import('./health.ts'), help: 'Ortam, ağ, REST, Gateway, bot ve sunucu erişimini denetler (salt okuma)' },
  'config-check': { load: () => import('./configCheck.ts'), help: 'Güvenli yapılandırma denetimi: .env, .gitignore, sızıntı taraması (ağsız)' },
  audit: { load: () => import('./audit.ts'), help: 'Sunucuyu salt okunur inceler, yedek alır, raporları üretir' },
  backup: { load: () => import('./backup.ts'), help: 'Sunucu yapılandırmasının tarihli JSON yedeğini alır' },
  diff: { load: () => import('./diff.ts'), help: 'İki yedek ya da yedek ile canlı durum arasındaki farkı gösterir (salt okuma)' },
  plan: { load: () => import('./plan.ts'), help: 'Plan dosyasını doğrular ve kuru çalıştırır (dry-run). Discord değişmez' },
  apply: { load: () => import('./apply.ts'), help: 'Onaylı planı uygular: --confirm <kod> (yüksek riskte ayrıca --high-risk)' },
  validate: { load: () => import('./validate.ts'), help: 'Bir çalıştırmanın (runId) ya da planın canlı durumla uyumunu doğrular' },
  rollback: { load: () => import('./rollback.ts'), help: 'Bir çalıştırmanın geri alma planını üretir ve kuru çalıştırır' },
  runs: { load: () => import('./runs.ts'), help: 'Geçmiş çalıştırmaları listeler' },
};

function printHelp(): void {
  log.title(TOOL_DISPLAY_NAME);
  for (const [name, c] of Object.entries(COMMANDS)) log.info(`npm run ${name.padEnd(13)} ${c.help}`);
  log.blank();
  log.info('Ayrıntı: README.md');
}

async function main(): Promise<number> {
  const [name, ...argv] = process.argv.slice(2);
  if (!name || name === 'help' || name === '--help') {
    printHelp();
    return 0;
  }
  const command = COMMANDS[name];
  if (!command) {
    log.fail(`Bilinmeyen komut: ${name}`);
    printHelp();
    return 2;
  }
  const mod = await command.load();
  return mod.run(argv);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof ConfigError) {
      log.fail(err.message);
      process.exitCode = 2;
      return;
    }
    log.fail(describeError(err));
    process.exitCode = 1;
  },
);
