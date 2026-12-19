import { registerKitCommands } from './commands/kit';
import { registerMemoCommands } from './commands/memo';
import { registerPersonaCommands } from './commands/persona';
import { registerPluginCommands } from './commands/plugin';
import { Command } from 'commander';
import pkg from '../../package.json';
import { formatAgentPreflightDiagnostic, getAgentPreflightDiagnostic } from '../agent/preflight';
import { runMigrate } from './commands/migrate';
import { runKillCli, runPs } from './commands/ps';
import {
  runSecretsGet,
  runSecretsList,
  runSecretsRemove,
  runSecretsSet,
} from './commands/secrets';
import { registerScheduleCommands } from './commands/schedule';
import {
  runProfileCreate,
  runProfileExport,
  runProfileInitWorkspace,
  runProfileList,
  runProfileRemove,
  runProfileUse,
} from './commands/profile';
import {
  runServiceRestart,
  runServiceStart,
  runServiceStatus,
  runServiceStop,
  runServiceUnregister,
} from './commands/service';
import { runStart } from './commands/start';
import { runUi } from './commands/ui';
import { runWeixinLogin, runWeixinSend } from './commands/weixin';
import {
  runKfCallback,
  runKfCheck,
  runKfConfig,
  runKfSend,
  runKfSync,
} from './commands/wecom-kf';

const program = new Command();

program
  .name('lark-channel-bridge')
  .description('Bridge Feishu/Lark messenger with local CLI coding agents')
  .version(pkg.version, '-v, --version');

// === process-level commands (work directly on bridge processes) ===

program
  .command('run')
  .description('Run the bridge in the foreground (was `start` in older versions)')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name to run')
  .option('--web-ui', 'run the machine-wide supervisor + local web console (hosts all profiles); default is a single-profile headless run')
  .option('--agent <kind>', 'agent kind for a new profile (claude, codex, or dsh)')
  .option('--workspace <path>', 'initial working directory for first-run profile bootstrap')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .action(async (opts: {
    config?: string;
    profile?: string;
    webUi?: boolean;
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
    skipCheckLarkCli?: boolean;
  }) => {
    await runStart(opts);
  });

program
  .command('migrate')
  .description('Migrate legacy bridge config/state into the current profile layout')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'target profile name for legacy v1 config migration')
  .option('--agent <kind>', 'agent kind for legacy v1 profile migration (claude, codex, or dsh)')
  .action(async (opts: { config?: string; profile?: string; agent?: string }) => {
    await runMigrate(opts);
  });

const profile = program
  .command('profile')
  .description('Manage local bridge profiles');
registerPluginCommands(program, profile);
registerMemoCommands(profile);
registerPersonaCommands(program, profile);
registerKitCommands(program);
registerScheduleCommands(program);

profile
  .command('list')
  .description('List configured profiles')
  .action(async () => {
    await runProfileList();
  });

profile
  .command('create <name>')
  .description('Create a profile from QR registration or existing app credentials')
  .option('--channel <kind>', 'channel transport: lark (default), weixin, or wecom-kf')
  .option('--plugin <id>', 'create a script profile using an installed plugin')
  .option('--agent <kind>', 'agent kind (claude, codex, or dsh)')
  .option('--workspace <path>', 'initial working directory for this profile')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .action(async (name: string, opts: {
    channel?: string;
    plugin?: string;
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
  }) => {
    await runProfileCreate(name, opts);
  });

profile
  .command('init-workspace <name>')
  .description('Write the starter AGENTS.md into this profile workspace (never overwrites)')
  .action(async (name: string) => {
    await runProfileInitWorkspace(name);
  });

profile
  .command('use <name>')
  .description('Set the active profile')
  .action(async (name: string) => {
    await runProfileUse(name);
  });

profile
  .command('remove <name>')
  .description('Archive a profile and its local state')
  .option('--purge', 'permanently delete profile state instead of archiving')
  .option('--yes', 'confirm destructive profile deletion')
  .action(async (name: string, opts: { purge?: boolean; yes?: boolean }) => {
    await runProfileRemove(name, { purge: opts.purge, yes: opts.yes });
  });

profile
  .command('export <name>')
  .description('Export one profile as JSON')
  .option('--output <path>', 'write export JSON to a file instead of stdout')
  .option('--force', 'overwrite an existing output file')
  .option('--include-secrets', 'include secret provider configuration and app secret values')
  .option('--yes', 'confirm exporting secrets')
  .action(async (name: string, opts: {
    output?: string;
    force?: boolean;
    includeSecrets?: boolean;
    yes?: boolean;
  }) => {
    await runProfileExport(name, {
      output: opts.output,
      force: opts.force,
      includeSecrets: opts.includeSecrets,
      yes: opts.yes,
    });
  });

program
  .command('ui')
  .description('Open the local web console (config, profiles, online bots) in your browser')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--print', 'print the URL instead of opening a browser')
  .action(async (opts: { profile?: string; print?: boolean }) => {
    await runUi(opts);
  });

program
  .command('ps')
  .description('List running bridge processes on this machine')
  .action(() => {
    runPs();
  });

program
  .command('kill <target>')
  .description('Kill a running bridge process by short id or list index (SIGTERM, then SIGKILL after 2s). Was `stop <target>` in older versions.')
  .action(async (target: string) => {
    await runKillCli(target);
  });

// === service-level commands (OS-managed daemon: launchd/systemd/schtasks) ===

program
  .command('start')
  .description('Install (if needed) and start the bridge as an OS-managed daemon')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'run the supervisor + web console as the background service (hosts all profiles) instead of a single profile')
  .option('--agent <kind>', 'agent kind for first-run profile bootstrap (claude, codex, or dsh)')
  .option('--workspace <path>', 'initial working directory for first-run profile bootstrap')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .action(async (opts: {
    profile?: string;
    webUi?: boolean;
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
    skipCheckLarkCli?: boolean;
  }) => {
    await runServiceStart(opts);
  });

program
  .command('stop')
  .description('Stop the OS-managed daemon and disable autostart (service definition stays)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service (auto-detected when no per-profile service exists)')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceStop({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('restart')
  .description('Restart the OS-managed daemon')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceRestart({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('status')
  .description('Show OS service status (pid, last exit, log paths)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceStatus({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('unregister')
  .description('Remove the OS service registration (bootout + delete plist)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceUnregister({ profile: opts.profile, webUi: opts.webUi });
  });

const secrets = program
  .command('secrets')
  .description('Manage the bridge\'s encrypted secret keystore (~/.lark-channel/secrets.enc)');

secrets
  .command('get')
  .description('Exec-provider protocol: read JSON request from stdin, write JSON response to stdout. Used by lark-cli config bind --source lark-channel.')
  .action(async () => {
    await runSecretsGet();
  });

secrets
  .command('set')
  .description('Encrypt and store an App Secret. Prompts for the secret without echoing.')
  .requiredOption('--app-id <id>', 'App ID (e.g. cli_xxxxxxxxxxxx)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { appId: string; profile?: string }) => {
    await runSecretsSet(opts.appId, { profile: opts.profile });
  });

secrets
  .command('list')
  .description('List the IDs of secrets in the encrypted keystore (no secrets shown)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { profile?: string }) => {
    await runSecretsList({ profile: opts.profile });
  });

secrets
  .command('remove')
  .description('Delete an entry from the encrypted keystore')
  .requiredOption('--app-id <id>', 'App ID to remove')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { appId: string; profile?: string }) => {
    await runSecretsRemove(opts.appId, { profile: opts.profile });
  });

const weixin = program
  .command('weixin')
  .description('WeChat (iLink bot) channel commands');

weixin
  .command('login')
  .description('Scan a QR code to connect a WeChat bot account to a weixin profile')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { config?: string; profile?: string }) => {
    await runWeixinLogin({ config: opts.config, profile: opts.profile });
  });

weixin
  .command('send')
  .description('Send one text message through a logged-in WeChat account (debug aid)')
  .requiredOption('--to <userId>', 'recipient ilink_user_id (the WeChat user who messaged the bot)')
  .requiredOption('--text <text>', 'message body')
  .option('--account <id>', 'account id (defaults to the first logged-in account)')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: {
    to: string;
    text: string;
    account?: string;
    config?: string;
    profile?: string;
  }) => {
    await runWeixinSend({
      to: opts.to,
      text: opts.text,
      ...(opts.account ? { account: opts.account } : {}),
      ...(opts.config ? { config: opts.config } : {}),
      ...(opts.profile ? { profile: opts.profile } : {}),
    });
  });

const kf = program
  .command('kf')
  .description('微信客服 (WeCom Kefu) channel commands');

kf
  .command('config')
  .description('Create or patch the hand-editable 微信客服 config (wecom-kf/config.json)')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--corp-id <id>', '企业ID (corpid)')
  .option('--open-kf-id <id>', '客服账号ID (open_kfid, kfc…)')
  .option('--secret <secret>', '微信客服 Secret')
  .option('--base-url <url>', 'API origin override (default https://qyapi.weixin.qq.com)')
  .option('--mode <mode>', 'receive mode: callback (default), poll, or both')
  .option('--callback-host <host>', 'local callback bind host (default 127.0.0.1)')
  .option('--callback-port <port>', 'local callback bind port (default 8787)')
  .option('--callback-path <path>', 'callback URL path (default /wecom-kf/callback)')
  .option('--callback-public-url <url>', 'public callback URL configured in the WeCom console')
  .option('--callback-token <token>', 'callback Token (must match the WeCom console)')
  .option('--encoding-aes-key <key>', 'callback EncodingAESKey (43 chars)')
  .option('--owner-id <external_userid>', 'bind this external_userid as the owner')
  .option('--access-mode <mode>', 'customer access: restricted (default) or public (everyone)')
  .option('--allow-user <external_userid...>', 'allow-list of external_userid values')
  .option(
    '--bind-first-user',
    'opt in: bind the first sender as owner (only for a supervised first run)',
  )
  .option('--welcome-text <text>', '欢迎语 sent on the enter_session event')
  .option('--show-progress', 'send "still running" progress messages (uses the 5-message quota)')
  .option('--reset', 'start over from a blank template')
  .action(async (opts: {
    config?: string;
    profile?: string;
    corpId?: string;
    openKfId?: string;
    secret?: string;
    baseUrl?: string;
    mode?: string;
    callbackHost?: string;
    callbackPort?: string;
    callbackPath?: string;
    callbackPublicUrl?: string;
    callbackToken?: string;
    encodingAesKey?: string;
    ownerId?: string;
    accessMode?: string;
    allowUser?: string[];
    bindFirstUser?: boolean;
    welcomeText?: string;
    showProgress?: boolean;
    reset?: boolean;
  }) => {
    await runKfConfig(opts);
  });

kf
  .command('callback')
  .description('Run only the callback verification server (lets the WeCom console save the URL)')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { config?: string; profile?: string }) => {
    await runKfCallback(opts);
  });

kf
  .command('check')
  .description('Validate the 微信客服 config and fetch an access token')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { config?: string; profile?: string }) => {
    await runKfCheck(opts);
  });

kf
  .command('send')
  .description('Send one text message to a customer (debug aid)')
  .requiredOption('--to <external_userid>', 'recipient external_userid')
  .requiredOption('--text <text>', 'message body')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { to: string; text: string; config?: string; profile?: string }) => {
    await runKfSend(opts);
  });

kf
  .command('sync')
  .description('Pull one batch of messages/events and print them (debug aid)')
  .option('--limit <n>', 'max items (1-1000)')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { limit?: string; config?: string; profile?: string }) => {
    await runKfSync(opts);
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  const diagnostic = getAgentPreflightDiagnostic(err);
  if (diagnostic) {
    console.error(formatAgentPreflightDiagnostic(diagnostic));
    process.exit(1);
  }
  if (err instanceof Error) {
    if (err.name === 'UserCancelledError') {
      console.log(err.message);
      process.exit(0);
    }
    console.error(`Error: ${err.message}`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
