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

export {
  DEFAULT_GH_AGENT_ID,
  DEFAULT_GH_EXEC_TIMEOUT_MS,
  loadGhShimConfigFromEnv,
  monotonicIso,
  parseGhCreateArgv,
  sanitizeChildEnv,
  type GhCreateParseResult,
  type GhShimConfig,
  type GhShimConfigResult,
  type ParsedGhCreate,
} from './gh-argv.js';

export {
  runGhShim,
  type CaptureAnchorFn,
  type CaptureAnchorResult,
  type GhExecOptions,
  type GhExecReal,
  type GhExecResult,
  type GhShimIo,
  type RunGhShimDeps,
} from './gh-shim.js';
