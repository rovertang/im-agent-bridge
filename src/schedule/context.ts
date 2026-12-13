import { isAbsolute, resolve } from 'node:path';

/**
 * Environment handed to every agent run so tools invoked *inside* a session
 * can address the right profile and conversation without guessing.
 *
 * `LARK_CHANNEL_CLI` points at the bridge CLI entry and `LARK_CHANNEL_NODE` at
 * the interpreter that runs it: the agent calls
 * `"$LARK_CHANNEL_NODE" "$LARK_CHANNEL_CLI" schedule add …`, which works both
 * for a global bin shim and for a repo `dist/cli.js` invocation.
 */
export interface BridgeRunContext {
  profile: string;
  scope: string;
}

export function bridgeCliPath(entry: string | undefined = process.argv[1]): string | undefined {
  if (!entry) return undefined;
  return isAbsolute(entry) ? entry : resolve(entry);
}

export function scheduleRunEnv(
  context: BridgeRunContext,
  options: { cliPath?: string; nodePath?: string } = {},
): NodeJS.ProcessEnv {
  const cliPath = options.cliPath ?? bridgeCliPath();
  return {
    LARK_CHANNEL_PROFILE: context.profile,
    LARK_CHANNEL_SCOPE: context.scope,
    LARK_CHANNEL_NODE: options.nodePath ?? process.execPath,
    ...(cliPath ? { LARK_CHANNEL_CLI: cliPath } : {}),
  };
}
