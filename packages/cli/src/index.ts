/**
 * `@safepulse/cli` — the `safepulse` operator CLI.
 *
 * One invocation, one connection, one request, one outcome. The bin
 * (`bin/safepulse.mjs`) wraps `runCli`; tests consume the pure parser and the
 * injectable-io runner. Nothing here reads the environment: the platform is
 * an explicit seam.
 */

export { CLI_REQUEST_ID, runCli, type CliIo, type RunCliOptions } from './cli.js';

export {
  DEFAULT_INSTANCE,
  MAX_RETENTION_BATCH_SIZE,
  parseCliArgv,
  type CliArgvParseResult,
  type CliCommandKind,
  type CliCommandOptions,
  type CliConnectionOptions,
  type CliOptions,
} from './argv.js';
