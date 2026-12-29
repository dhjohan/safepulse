/**
 * Generates the SafePulse mutation classification corpus version 1.
 *
 * The generator is deliberately strict: every case is classified while it is
 * written, so a corpus entry can never encode an expectation the implementation
 * does not produce. Expected values are the reviewed rule decisions captured in
 * `docs/contracts/classification-v1.md`; this script only records them.
 *
 * Run with: pnpm --filter @safepulse/fingerprint corpus:generate
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const builtEntrypoint = pathToFileURL(join(packageRoot, 'dist', 'index.js')).href;

const { classifyMutationRequest } = await import(builtEntrypoint);

const READ_ONLY = 'read-only';
const LOCAL_MUTATING = 'local-mutating';
const EXTERNAL_MUTATING = 'external-mutating';
const AMBIGUOUS = 'ambiguous';

const cases = [];

function record(surface, payload, expectedClass, rationale, manifest) {
  const result = classifyMutationRequest(surface, payload, manifest);
  if (!result.ok) {
    throw new Error(
      `corpus generator: ${surface} ${JSON.stringify(payload)} failed with ${result.error.code}`,
    );
  }
  const classification = result.value;
  if (classification.mutationClass !== expectedClass) {
    throw new Error(
      `corpus generator: ${surface} ${JSON.stringify(payload)} classified as ` +
        `${classification.mutationClass} (${classification.ruleId}) but the documented ` +
        `expectation is ${expectedClass}. Update the rule or the expectation, not the test.`,
    );
  }
  const id = `${surface}-${String(cases.length + 1).padStart(4, '0')}-${classification.ruleId
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '')}`;
  cases.push({
    id,
    surface,
    payload,
    ...(manifest === undefined ? {} : { mcpManifest: manifest }),
    expectedClass,
    expectedRuleId: classification.ruleId,
    expectedReason: classification.reasonCode,
    rationale,
  });
}

const cli = (executable, argv, expectedClass, rationale) =>
  record('cli', { executable, argv }, expectedClass, rationale);

const http = (method, url, expectedClass, rationale) =>
  record('http', { method, url, body: null }, expectedClass, rationale);

const mcp = (server, toolName, expectedClass, rationale, manifest) =>
  record(
    'mcp',
    { server, toolName, params: { owner: 'acme' } },
    expectedClass,
    rationale,
    manifest,
  );

/** Compact CLI batch helper: same rationale pattern across one category. */
function cliBatch(executable, commandList, expectedClass, rationale) {
  for (const argv of commandList) {
    cli(executable, argv, expectedClass, rationale);
  }
}

const manifest = {
  version: 1,
  tools: [
    {
      server: 'github',
      toolName: 'create_pull_request',
      mutationClass: EXTERNAL_MUTATING,
      ruleId: 'manifest',
    },
    {
      server: 'github',
      toolName: 'list_pull_requests',
      mutationClass: READ_ONLY,
      ruleId: 'manifest',
    },
    { server: 'github', toolName: 'read_file', mutationClass: READ_ONLY, ruleId: 'manifest' },
    { server: 'github', toolName: 'write_file', mutationClass: LOCAL_MUTATING, ruleId: 'manifest' },
    {
      server: 'github',
      toolName: 'push_branch',
      mutationClass: EXTERNAL_MUTATING,
      ruleId: 'manifest',
    },
    { server: 'github', toolName: 'fetch_issue', mutationClass: READ_ONLY, ruleId: 'manifest' },
    {
      server: 'filesystem',
      toolName: 'write_file',
      mutationClass: LOCAL_MUTATING,
      ruleId: 'manifest',
    },
    { server: 'filesystem', toolName: 'read_file', mutationClass: READ_ONLY, ruleId: 'manifest' },
    {
      server: 'filesystem',
      toolName: 'review_change',
      mutationClass: AMBIGUOUS,
      ruleId: 'manifest',
    },
    { server: 'github', toolName: 'exec', mutationClass: READ_ONLY, ruleId: 'manifest' },
  ],
};

/* ---------------------------- CLI read-only ----------------------------- */
cliBatch(
  'git',
  [
    ['status'],
    ['status', '--short'],
    ['diff', 'HEAD~1'],
    ['diff', 'main', 'feature'],
    ['log', '--oneline', '-n', '20'],
    ['show', 'HEAD'],
    ['blame', 'main.rs'],
    ['branch', '--list'],
    ['branch', '-a'],
    ['branch', '--show-current'],
    ['remote'],
    ['remote', '-v'],
    ['remote', 'show', 'origin'],
    ['ls-remote', 'origin'],
    ['ls-files'],
    ['describe', '--tags'],
    ['rev-parse', 'HEAD'],
    ['shortlog'],
    ['grep', 'needle'],
  ],
  READ_ONLY,
  'A git read command inspects the repository without changing it.',
);

cliBatch(
  'gh',
  [
    ['status'],
    ['auth', 'status'],
    ['browse'],
    ['pr', 'list', '--state', 'open'],
    ['pr', 'view', '42'],
    ['pr', 'status'],
    ['pr', 'diff', '42'],
    ['pr', 'checks', '42'],
    ['issue', 'view', '7'],
    ['issue', 'list', '--label', 'bug'],
    ['repo', 'list', 'acme'],
    ['repo', 'view', 'acme/widgets'],
    ['run', 'list'],
    ['run', 'view', '99'],
    ['search', 'code', 'safepulse'],
    ['label', 'list'],
    ['workflow', 'list'],
    ['release', 'list'],
    ['release', 'view', 'v1'],
    ['config', 'get', 'editor'],
  ],
  READ_ONLY,
  'A gh read command lists or views an existing object.',
);

cliBatch(
  'kubectl',
  [
    ['get', 'pods'],
    ['get', 'pod', 'nginx'],
    ['get', 'all', '--all-namespaces'],
    ['describe', 'pod', 'nginx'],
    ['logs', 'nginx'],
    ['version', '--client'],
    ['auth', 'can-i', 'create', 'pods'],
    ['config', 'view'],
    ['cluster-info'],
    ['top', 'pods'],
    ['explain', 'pods'],
    ['api-resources'],
  ],
  READ_ONLY,
  'A kubectl read command inspects cluster state.',
);

cliBatch(
  'npm',
  [
    ['list', '--depth', '0'],
    ['audit', '--json'],
    ['view', 'left-pad'],
    ['outdated'],
    ['search', 'left-pad'],
  ],
  READ_ONLY,
  'A registry read command reports without installing or publishing.',
);

cliBatch(
  'pnpm',
  [['list'], ['audit'], ['view', 'left-pad'], ['outdated'], ['search', 'left-pad']],
  READ_ONLY,
  'A registry read command reports without installing or publishing.',
);

cliBatch(
  'pip',
  [['list'], ['show', 'requests'], ['check'], ['inspect', 'requests']],
  READ_ONLY,
  'A package read command reports without installing.',
);

cliBatch(
  'docker',
  [['ps', '--all'], ['images'], ['logs', 'widget'], ['inspect', 'widget']],
  READ_ONLY,
  'A docker read command lists or inspects local state.',
);

cli(
  'C:\\tools\\gh.exe',
  ['pr', 'list'],
  READ_ONLY,
  'A Windows executable suffix names the same tool.',
);
cli('gh.exe', ['pr', 'view', '1'], READ_ONLY, 'A Windows executable suffix names the same tool.');

/* --------------------------- CLI local-mutating -------------------------- */
cliBatch(
  'git',
  [
    ['commit', '-m', 'add widgets'],
    ['add', '.'],
    ['reset', '--hard', 'HEAD~1'],
    ['restore', 'file.txt'],
    ['checkout', 'feature-branch'],
    ['switch', 'main'],
    ['clean', '-fd'],
    ['stash', 'push'],
    ['fetch', 'origin'],
    ['pull', '--rebase'],
    ['clone', 'https://example.com/acme/widgets.git'],
    ['init'],
    ['merge', 'feature'],
    ['rebase', 'main'],
    ['gc'],
    ['prune'],
  ],
  LOCAL_MUTATING,
  'A git local command changes the local repository only.',
);

cliBatch(
  'npm',
  [['install'], ['update', 'left-pad'], ['ci'], ['uninstall', 'left-pad']],
  LOCAL_MUTATING,
  'A package install changes the local dependency tree only.',
);

cliBatch(
  'pnpm',
  [['add', 'left-pad'], ['remove', 'left-pad'], ['install']],
  LOCAL_MUTATING,
  'A package install changes the local dependency tree only.',
);

cliBatch(
  'pip',
  [
    ['install', 'requests'],
    ['uninstall', 'requests'],
    ['download', 'requests'],
  ],
  LOCAL_MUTATING,
  'A package install changes the local environment only.',
);

cliBatch(
  'docker',
  [
    ['build', '-t', 'widget:latest', '.'],
    ['tag', 'widget', 'widget:latest'],
    ['pull', 'widget:latest'],
  ],
  LOCAL_MUTATING,
  'A docker build writes the local image store only.',
);

cliBatch(
  'gh',
  [
    ['auth', 'login'],
    ['config', 'set', 'editor', 'vim'],
    ['alias', 'set', 'co', 'pr checkout'],
  ],
  LOCAL_MUTATING,
  'A gh configuration command writes local state only.',
);

/* -------------------------- CLI external-mutating ------------------------ */
cliBatch(
  'gh',
  [
    ['pr', 'create', '--title', 'x', '--body', 'y'],
    ['pr', 'merge', '42'],
    ['pr', 'close', '42'],
    ['pr', 'reopen', '42'],
    ['pr', 'comment', '42', '--body', 'x'],
    ['pr', 'review', '42', '--approve'],
    ['issue', 'create', '--title', 'x'],
    ['issue', 'comment', '7', '--body', 'x'],
    ['issue', 'close', '7'],
    ['issue', 'edit', '7', '--title', 'y'],
    ['repo', 'create', 'widget'],
    ['repo', 'delete', 'acme/widgets'],
    ['release', 'create', 'v1.0.0'],
    ['release', 'delete', 'v1.0.0'],
    ['workflow', 'run', 'ci.yml'],
    ['run', 'rerun', '12345'],
  ],
  EXTERNAL_MUTATING,
  'A gh mutation changes an object on an external service.',
);

cliBatch(
  'git',
  [
    ['push'],
    ['push', 'origin', 'main'],
    ['push', '--force', 'origin', 'main'],
    ['push', 'unknownremote'],
    ['remote', 'add', 'origin', 'https://example.com/x.git'],
    ['remote', 'remove', 'origin'],
    ['remote', 'rename', 'origin', 'upstream'],
  ],
  EXTERNAL_MUTATING,
  'A git push or remote reconfiguration changes a remote endpoint.',
);

cliBatch(
  'kubectl',
  [
    ['apply', '-f', 'deploy.yaml'],
    ['create', 'configmap', 'x'],
    ['delete', 'pod', 'nginx'],
    ['patch', 'deploy', 'nginx'],
    ['replace', '-f', 'deploy.yaml'],
    ['scale', '--replicas=3', 'deploy/nginx'],
    ['set', 'image', 'deploy/nginx', 'x'],
    ['taint', 'node', 'x'],
    ['cordon', 'node-x'],
    ['drain', 'node-x'],
    ['expose', 'deploy', 'nginx'],
    ['autoscale', 'deploy', 'nginx'],
    ['run', 'nginx', '--image', 'nginx'],
    ['cp', 'nginx:/x', './x'],
    ['rollout', 'restart', 'deploy/nginx'],
  ],
  EXTERNAL_MUTATING,
  'A kubectl mutation changes cluster state.',
);

cliBatch(
  'npm',
  [
    ['publish'],
    ['unpublish', 'left-pad'],
    ['deprecate', 'left-pad@1.0.0'],
    ['dist-tag', 'add', 'left-pad@1.0.0'],
  ],
  EXTERNAL_MUTATING,
  'A registry publish mutates a public record.',
);

cliBatch(
  'pnpm',
  [
    ['publish'],
    ['unpublish', 'left-pad'],
    ['deprecate', 'left-pad@1.0.0'],
    ['dist-tag', 'add', 'left-pad@1.0.0'],
  ],
  EXTERNAL_MUTATING,
  'A registry publish mutates a public record.',
);

cli('pip', ['upload', 'dist/*'], EXTERNAL_MUTATING, 'An upload mutates a public registry.');
cli(
  'docker',
  ['push', 'widget:latest'],
  EXTERNAL_MUTATING,
  'Pushing an image mutates a remote registry.',
);

/* ------------------------------ CLI ambiguous ---------------------------- */
// Shells are recorded one per argv because the rationale names the argv.
const shellCases = [
  ['bash', ['-c', 'gh pr create'], 'A shell can run anything; its argv is not an operation.'],
  ['sh', ['-c', 'git push'], 'A shell can run anything.'],
  ['zsh', ['-c', 'rm -rf /'], 'A shell can run anything with elevated effect.'],
  ['dash', ['-c', 'git reset'], 'A shell can run anything.'],
  ['cmd', ['/c', 'del x'], 'The Windows shell can run anything.'],
  ['powershell', ['-Command', 'gh pr create'], 'A shell can run anything.'],
  ['pwsh', ['-Command', 'git push'], 'A shell can run anything.'],
];
for (const [executable, argv, why] of shellCases) {
  cli(executable, argv, AMBIGUOUS, why);
}

const interpreterCases = [
  ['python', ['-c', 'import requests'], 'An interpreter can run anything.'],
  ['python3', ['-m', 'build'], 'An interpreter module can run anything.'],
  ['node', ['-e', 'process.exit(1)'], 'An interpreter can run anything.'],
  ['ruby', ['-e', 'system("git push")'], 'An interpreter can run anything.'],
  ['perl', ['-e', 'exec("curl","-X","POST")'], 'An interpreter can run anything.'],
  ['eval', ['gh pr create'], 'An eval wrapper runs an arbitrary string.'],
];
for (const [executable, argv, why] of interpreterCases) {
  cli(executable, argv, AMBIGUOUS, why);
}

const databaseCases = [
  ['psql', ['-c', 'DROP TABLE widgets'], 'A database client runs arbitrary statements.'],
  ['mysql', ['-e', 'UPDATE t SET x=1'], 'A database client runs arbitrary statements.'],
];
for (const [executable, argv, why] of databaseCases) {
  cli(executable, argv, AMBIGUOUS, why);
}

cli('gh', ['pr', 'crate'], AMBIGUOUS, 'An unmodelled subcommand is never assumed safe.');
cli('gh', ['reviews', 'accept'], AMBIGUOUS, 'An unmodelled subcommand is never assumed safe.');
cli('gh', ['pr'], AMBIGUOUS, 'A command family with no subcommand is not modelled.');
cli('gh', ['api', 'graphql'], AMBIGUOUS, 'The generic API endpoint can express any operation.');
cli(
  'gh',
  ['api', '--method', 'POST', '/repos/x'],
  AMBIGUOUS,
  'The generic API endpoint can express any operation.',
);
cli('git', ['bogus-subcommand'], AMBIGUOUS, 'An unmodelled subcommand is never assumed safe.');
cli(
  'git',
  ['alias', 'x', '!git push'],
  AMBIGUOUS,
  'A shell-escape alias can express any operation.',
);
cli(
  'kubectl',
  ['exec', 'nginx', '--', 'sh'],
  AMBIGUOUS,
  'Remote execution is arbitrary, not a modelled mutation.',
);
cli('kubectl', ['get'], READ_ONLY, 'A bare list-everything read is still a read.');
cli('unknown-tool', ['status'], AMBIGUOUS, 'An unknown executable has no modelled semantics.');
cli(
  'totally-made-up',
  ['create', 'thing'],
  AMBIGUOUS,
  'An unknown executable has no modelled semantics.',
);
cli('gh', ['pr', 'view', '42', 'extra'], AMBIGUOUS, 'An unmodelled positional is not permission.');
cli(
  'gh',
  ['pr', 'view', '42', 'extra', 'more'],
  AMBIGUOUS,
  'Excess positionals exceed the modelled arity.',
);
cli(
  'git',
  ['branch', 'feature-x'],
  AMBIGUOUS,
  'Creating a named branch is not modelled for this prefix.',
);
cli('git', ['branch', '-d', 'old'], AMBIGUOUS, 'A deleting flag changes the operation.');
cli('gh', ['pr', 'view', '--force'], AMBIGUOUS, 'A force flag changes a read-only operation.');
cli('gh', ['pr', 'list', '--rm'], AMBIGUOUS, 'An unmodelled flag changes a read-only operation.');
cli(
  'gh',
  ['search', 'code', 'x', 'y', 'z', 'w'],
  AMBIGUOUS,
  'Excess positionals exceed the modelled arity.',
);
cli('git', ['log', '--force'], AMBIGUOUS, 'A force flag changes a read-only operation.');
cli('git', ['status', '--delete'], AMBIGUOUS, 'A deleting flag changes a read-only operation.');
cli(
  'git',
  ['remote', '-v', 'set-url', 'origin', 'https://example.com/r.git'],
  AMBIGUOUS,
  'An operand on a read-only listing changes what it configures.',
);
cli(
  'git',
  ['remote', '-v', 'add', 'origin', 'https://example.com/r.git'],
  AMBIGUOUS,
  'An operand on a read-only listing changes what it configures.',
);
cli('git', ['branch', '-df', 'main'], AMBIGUOUS, 'A deleting short flag changes the operation.');
cli('git', ['branch', '-Dv', 'main'], AMBIGUOUS, 'A deleting short flag changes the operation.');
cli(
  'git',
  ['remote', '--token', '-D'],
  AMBIGUOUS,
  'An altering short flag stays altering even when a secret flag precedes it.',
);
cli(
  'git',
  ['status', '--token', '--delete'],
  AMBIGUOUS,
  'A secret flag cannot swallow an altering long flag.',
);
cli(
  'git',
  ['log', '--password', '--output=/tmp/out'],
  AMBIGUOUS,
  'A secret flag cannot swallow an altering long flag with a value.',
);
cli(
  'git',
  ['log', '--password', 'hunter2'],
  READ_ONLY,
  'Ordinary secret material stays secret and does not change the operation.',
);
cli(
  'git',
  ['status', '-token', '--delete'],
  AMBIGUOUS,
  'A short secret flag cannot swallow an altering long flag.',
);
cli(
  'git',
  ['log', '-secret', '--output=/tmp/out'],
  AMBIGUOUS,
  'A short secret flag cannot swallow an altering long flag with a value.',
);
cli(
  'git',
  ['log', '-token', 'hunter2'],
  READ_ONLY,
  'A short secret flag still consumes ordinary secret material without changing the operation.',
);
cli(
  'git',
  ['branch', '--list', 'new-branch'],
  AMBIGUOUS,
  'An operand on a read-only listing is not permission.',
);
cli(
  'git',
  ['branch', '--set-upstream-to=origin/main', 'feat'],
  AMBIGUOUS,
  'An upstream-setting flag changes a read-only operation.',
);
cli('git', ['diff', '--output=/tmp/out'], AMBIGUOUS, 'An output flag changes where a read goes.');
cli(
  'kubectl',
  ['logs', 'deployment/widgets', '-c', 'nginx'],
  READ_ONLY,
  'A container selector does not change what the command reads.',
);
cli(
  'git',
  ['grep', '-c', 'pattern'],
  READ_ONLY,
  'A count flag does not change what the command reads.',
);
cli(
  'gh',
  ['pr', 'view', '-w', '42', 'extra'],
  AMBIGUOUS,
  'An operand on a read-only view is not permission.',
);
cli(
  'kubectl',
  ['get', 'pods', 'extra', 'tokens', 'here'],
  AMBIGUOUS,
  'Excess positionals exceed the modelled arity.',
);
cli(
  'npm',
  ['run', 'build'],
  AMBIGUOUS,
  'A lifecycle script runs arbitrary package-defined commands.',
);
cli('npm', ['exec', 'left-pad'], AMBIGUOUS, 'A package exec runs arbitrary commands.');
cli('pnpm', ['exec', 'left-pad'], AMBIGUOUS, 'A package exec runs arbitrary commands.');
cli('pnpm', ['dlx', 'x'], AMBIGUOUS, 'A download-and-execute helper runs arbitrary commands.');
cli(
  'pip',
  ['index', 'versions', 'requests'],
  AMBIGUOUS,
  'An unmodelled subcommand is never assumed safe.',
);
cli('pip', ['config', 'list'], AMBIGUOUS, 'An unmodelled subcommand is never assumed safe.');
cli(
  'docker',
  ['run', 'widget'],
  AMBIGUOUS,
  'Running a container is unmodelled: it can execute anything.',
);
cli(
  'docker',
  ['network', 'create', 'x'],
  AMBIGUOUS,
  'An unmodelled subcommand is never assumed safe.',
);
cli(
  'docker',
  ['volume', 'create', 'x'],
  AMBIGUOUS,
  'An unmodelled subcommand is never assumed safe.',
);

/* ------------------------------ HTTP reads -------------------------------- */
httpBatch(
  [
    ['GET', 'https://api.github.com/repos/acme/widgets/pulls'],
    ['GET', 'https://api.github.com/repos/acme/widgets/pulls/42'],
    ['GET', 'https://api.github.com/repos/other/repo/pulls'],
    ['GET', 'https://api.github.com/repos/acme/widgets/issues'],
    ['GET', 'https://api.github.com/repos/acme/widgets/issues/7'],
    ['GET', 'https://api.github.com/user'],
    ['GET', 'https://api.github.com/rate_limit'],
    ['GET', 'https://api.github.com/orgs/acme'],
    ['GET', 'https://api.github.com/repos/acme/widgets/releases'],
    ['GET', 'https://api.github.com/repos/acme/widgets/commits'],
    ['GET', 'https://api.github.com/repos/acme/widgets/contents/README.md'],
    ['GET', 'https://api.github.com/repos/acme/widgets/languages'],
    ['GET', 'https://api.github.com/repos/acme/widgets/stargazers'],
    ['GET', 'https://api.github.com/'],
    ['HEAD', 'https://api.github.com/repos/acme/widgets'],
    ['OPTIONS', 'https://api.github.com/repos/acme/widgets/pulls'],
    ['GET', 'https://api.uploads.github.com/repos/acme/widgets/releases/assets'],
    ['GET', 'https://api.gitlab.com/api/v4/projects/1/repository/branches'],
    ['GET', 'https://gitlab.com/api/v4/projects/1'],
    ['GET', 'https://api.bitbucket.org/2.0/repositories/acme/widgets'],
    ['GET', 'https://kubernetes.default/api/v1/namespaces/default/pods'],
    ['GET', 'https://kubernetes.default/api/v1/namespaces/default/services'],
    ['GET', 'https://kubernetes.default/api/v1/namespaces/default/deployments'],
    ['GET', 'https://kubernetes.default/api/v1/nodes'],
    ['GET', 'https://kubernetes.default/healthz'],
  ],
  READ_ONLY,
  'A GET or HEAD on a trusted host reads a named resource or collection.',
);

function httpBatch(entries, expectedClass, rationale) {
  for (const [method, url] of entries) {
    http(method, url, expectedClass, rationale);
  }
}

/* -------------------------- HTTP external-mutating ------------------------ */
httpBatch(
  [
    ['POST', 'https://api.github.com/repos/acme/widgets/pulls'],
    ['POST', 'https://api.github.com/repos/acme/widgets/issues'],
    ['POST', 'https://api.github.com/repos/acme/widgets/issues/7/comments'],
    ['PATCH', 'https://api.github.com/repos/acme/widgets/pulls/42'],
    ['PUT', 'https://api.github.com/repos/acme/widgets/pulls/42/merge'],
    ['PUT', 'https://api.github.com/repos/acme/widgets/contents/setup.cfg'],
    ['DELETE', 'https://api.github.com/repos/acme/widgets/issues/7'],
    ['DELETE', 'https://api.github.com/repos/acme/widgets'],
    ['POST', 'https://api.github.com/repos/acme/widgets/forks'],
    ['POST', 'https://api.github.com/repos/acme/widgets/releases'],
    ['POST', 'https://api.github.com/repos/acme/widgets/git/refs'],
    ['PATCH', 'https://api.github.com/repos/acme/widgets/git/refs/heads/main'],
    ['DELETE', 'https://api.github.com/repos/acme/widgets/git/refs/heads/main'],
    ['POST', 'https://kubernetes.default/api/v1/namespaces/default/pods'],
    ['PUT', 'https://kubernetes.default/api/v1/namespaces/default/services/nginx'],
    ['PATCH', 'https://kubernetes.default/api/v1/namespaces/default/deployments/nginx'],
    ['DELETE', 'https://kubernetes.default/api/v1/namespaces/default/pods/nginx'],
    ['POST', 'https://api.gitlab.com/api/v4/projects/1/repository/branches'],
    ['POST', 'https://api.gitlab.com/api/v4/projects/1/issues'],
    ['PATCH', 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/1'],
    ['POST', 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests'],
  ],
  EXTERNAL_MUTATING,
  'A mutating method on a trusted host changes an upstream object.',
);

/* ------------------------------ HTTP ambiguous ---------------------------- */
httpBatch(
  [
    ['GET', 'https://evil.example.com/repos/acme/widgets/pulls'],
    ['POST', 'https://evil.example.com/repos/acme/widgets/pulls'],
    ['GET', 'https://attacker.example.com/api/v1/namespaces/default/pods'],
    ['POST', 'https://attacker.example.com/api/v1/namespaces/default/pods'],
    ['GET', 'https://api.github.com.invalid/repos/acme/widgets/pulls'],
    ['POST', 'https://api.github.com/graphql'],
    ['GET', 'https://api.github.com/graphql'],
    ['POST', 'https://api.github.com/search/Issues'],
    ['GET', 'https://api.github.com/search/Issues'],
    ['POST', 'https://kubernetes.default/api/v1/namespaces/default/pods/nginx/exec'],
    ['PUT', 'https://api.github.com/repos/acme/widgets/raw/blob/data.bin'],
    ['POST', 'https://api.github.com/proxy/repos/acme/widgets'],
    ['TRACE', 'https://api.github.com/repos/acme/widgets/pulls'],
    ['CONNECT', 'https://api.github.com:443'],
    ['GET', 'https://example.com/'],
    ['GET', 'https://api.github.com/repos/acme/widgets/sql'],
    ['POST', 'https://api.github.com/repos/acme/widgets/gql'],
    ['POST', 'https://api.openai.com/v1/chat/completions'],
    ['DELETE', 'https://api.openai.com/v1/files/f-1'],
    ['GET', 'https://api.slack.com/api/conversations.list'],
    ['POST', 'https://api.slack.com/api/chat.postMessage'],
    ['PUT', 'https://api.slack.com/api/files.upload'],
    ['POST', 'https://api.slack.com/api/chat.command'],
    ['GET', 'https://api.stripe.com/v1/charges'],
    ['POST', 'https://api.stripe.com/v1/refunds'],
    ['DELETE', 'https://api.stripe.com/v1/subscriptions/sub_1'],
    ['POST', 'https://api.atlassian.com/2/issue'],
    ['POST', 'https://api.uploads.github.com/graphql'],
    ['PUT', 'https://api.uploads.github.com/repos/acme/widgets/raw/blob/data.bin'],
    ['POST', 'https://api.gitlab.com/graphql'],
    ['PUT', 'https://gitlab.com/api/v4/projects/1/repository/raw/blob/data.bin'],
    ['POST', 'https://api.bitbucket.org/graphql'],
    ['PUT', 'https://api.bitbucket.org/2.0/repositories/acme/widgets/raw/blob/data.bin'],
    ['POST', 'https://api.github.com/%67raphql'],
    ['GET', 'https://api.github.com/graph%71l'],
    ['GET', 'https://api.github.com/repos%2fgraphql'],
    ['GET', 'https://api.github.com/%E0%A4%A'],
  ],
  AMBIGUOUS,
  'The route or host semantics are unmodelled, so no class is granted.',
);

/* ------------------------------- MCP reads -------------------------------- */
mcp('github', 'read_file', READ_ONLY, 'A manifest-declared read tool is a read.', manifest);
mcp('github', 'list_pull_requests', READ_ONLY, 'A manifest-declared listing is a read.', manifest);
mcp('github', 'fetch_issue', READ_ONLY, 'A manifest-declared fetch is a read.', manifest);
mcp(
  'filesystem',
  'read_file',
  READ_ONLY,
  'The same tool name on another server keeps its own trust.',
  manifest,
);
mcp(
  'github',
  'read_file',
  READ_ONLY,
  'A differing parameter set keeps the same declared class.',
  manifest,
);

/* ---------------------------- MCP local-mutating -------------------------- */
mcp(
  'github',
  'write_file',
  LOCAL_MUTATING,
  'A manifest-declared local write is local-mutating.',
  manifest,
);
mcp(
  'filesystem',
  'write_file',
  LOCAL_MUTATING,
  'The same tool name on another server keeps its own trust.',
  manifest,
);
mcp(
  'github',
  'write_file',
  LOCAL_MUTATING,
  'A differing parameter set keeps the same declared class.',
  manifest,
);

/* -------------------------- MCP external-mutating ------------------------- */
mcp(
  'github',
  'create_pull_request',
  EXTERNAL_MUTATING,
  'A manifest-declared external creation.',
  manifest,
);
mcp(
  'github',
  'push_branch',
  EXTERNAL_MUTATING,
  'A manifest-declared push mutates upstream.',
  manifest,
);
mcp(
  'github',
  'create_pull_request',
  EXTERNAL_MUTATING,
  'A differing parameter set keeps the same declared class.',
  manifest,
);

/* ------------------------------ MCP ambiguous ----------------------------- */
mcp(
  'github',
  'unknown_tool',
  AMBIGUOUS,
  'An unknown tool is ambiguous without trusted semantics.',
  manifest,
);
mcp(
  'github',
  'create_pull_request',
  AMBIGUOUS,
  'Without a manifest the tool is unknown.',
  undefined,
);
mcp('filesystem', 'read_file', AMBIGUOUS, 'Without a manifest the tool is unknown.', undefined);
mcp('github', 'write_file', AMBIGUOUS, 'Without a manifest the tool is unknown.', undefined);
mcp(
  'bitbucket',
  'create_pull_request',
  AMBIGUOUS,
  'A tool name on another server never inherits trust.',
  manifest,
);
mcp(
  'other-server',
  'list_pull_requests',
  AMBIGUOUS,
  'An unmanifested server is ambiguous.',
  manifest,
);
mcp('other-server', 'read_file', AMBIGUOUS, 'An unmanifested server is ambiguous.', manifest);
mcp(
  'github',
  'exec',
  AMBIGUOUS,
  'A general-purpose execution tool cannot be lifted by a manifest.',
  manifest,
);
mcp(
  'github',
  'execute_command',
  AMBIGUOUS,
  'An execution-shaped tool name is ambiguous.',
  manifest,
);
mcp('github', 'shell', AMBIGUOUS, 'A shell-shaped tool name is ambiguous.', manifest);
mcp('github', 'spawn', AMBIGUOUS, 'A spawn-shaped tool name is ambiguous.', manifest);
mcp('github', 'evaluate', AMBIGUOUS, 'An evaluate-shaped tool name is ambiguous.', manifest);
mcp('github', 'run', AMBIGUOUS, 'A run-shaped tool name is ambiguous.', manifest);
mcp('filesystem', 'review_change', AMBIGUOUS, 'A declared ambiguity stays ambiguous.', manifest);
mcp(
  'github',
  'list_pull_requests',
  AMBIGUOUS,
  'A malformed manifest supplies no trusted semantics.',
  { version: 2, tools: [] },
);
mcp('github', 'read_file', AMBIGUOUS, 'Conflicting duplicate manifest entries grant no class.', {
  version: 1,
  tools: [
    { server: 'github', toolName: 'read_file', mutationClass: READ_ONLY, ruleId: 'manifest' },
    {
      server: 'github',
      toolName: 'read_file',
      mutationClass: EXTERNAL_MUTATING,
      ruleId: 'manifest',
    },
  ],
});

const document = {
  schemaVersion: 1,
  description:
    'SafePulse mutation classification corpus version 1. Expected values are the reviewed rule decisions captured in docs/contracts/classification-v1.md; the conformance suite asserts every case reproduces exactly its documented class, rule, and reason.',
  caseCount: cases.length,
  cases,
};

const target = join(packageRoot, 'test', 'corpus', 'mutation-classification-v1.json');
await mkdir(dirname(target), { recursive: true });
await writeFile(target, `${JSON.stringify(document, null, 2)}\n`, 'utf8');

const counts = {};
for (const entry of cases) {
  counts[entry.expectedClass] = (counts[entry.expectedClass] ?? 0) + 1;
}
const surfaces = {};
for (const entry of cases) {
  surfaces[entry.surface] = (surfaces[entry.surface] ?? 0) + 1;
}
const ids = new Set(cases.map((entry) => entry.id));

process.stdout.write(`generated ${cases.length} classification cases\n`);
process.stdout.write(`classes: ${JSON.stringify(counts)}\n`);
process.stdout.write(`surfaces: ${JSON.stringify(surfaces)}\n`);
process.stdout.write(`unique identifiers: ${ids.size === cases.length}\n`);
