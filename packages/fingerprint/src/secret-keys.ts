/**
 * Secret-name vocabulary shared by payload redaction and CLI normalization.
 *
 * Pure data and pure functions only: no Node, no clock, no randomness, no
 * network. The payload redactor and the CLI surface must agree on what a secret
 * is named, so the lists live here once instead of being copied.
 *
 * Matching is exact after alphanumeric normalization, so near misses such as
 * `tokenCount`, `tokenizer`, and `secretary` are deliberately not redacted.
 * Ambiguous names such as a bare `key`, `auth`, or `description` are absent by
 * design: they are object keys, and redacting them would destroy safe metadata
 * without protecting a secret.
 */

export const REDACTION_CATEGORIES = [
  'authorization-header',
  'proxy-authorization-header',
  'cookie',
  'api-key',
  'access-token',
  'auth-token',
  'security-token',
  'password',
  'secret',
  'client-secret',
  'connection-string',
  'credentials',
  'private-key',
  'bearer-token',
  'url-password',
  'detected-token',
] as const;

export type RedactionCategory = (typeof REDACTION_CATEGORIES)[number];

/**
 * Field names that carry credential, signing, or session material.
 *
 * `secretKeys` is the vocabulary for object keys anywhere in a payload;
 * `secretQueryKeys` is the narrower vocabulary for query-parameter names
 * (a superset that adds `sig`, which is too ambiguous to redact as a generic
 * object key but is common in signed URLs).
 */
const secretKeys: readonly (readonly [RedactionCategory, readonly string[]])[] = [
  ['authorization-header', ['authorization']],
  ['proxy-authorization-header', ['proxyauthorization']],
  ['cookie', ['cookie', 'setcookie']],
  ['api-key', ['apikey', 'xapikey', 'xgoogapikey', 'googleapikey', 'apikeyid']],
  [
    'access-token',
    [
      'accesstoken',
      'githubtoken',
      'gittoken',
      'token',
      'refreshtoken',
      'idtoken',
      'oauth2token',
      'personaltoken',
    ],
  ],
  ['auth-token', ['authtoken']],
  [
    'security-token',
    [
      'securitytoken',
      'sessiontoken',
      'awssecuritytoken',
      'awssessiontoken',
      'xamzsecuritytoken',
      'awssecuritycredentials',
    ],
  ],
  ['password', ['password', 'passwd', 'pwd', 'pgpassword', 'mysqlpwd', 'dbpassword']],
  ['secret', ['secret', 'secretkey', 'secretaccesskey', 'awssecretaccesskey', 'signingsecret']],
  ['client-secret', ['clientsecret']],
  ['connection-string', ['connectionstring', 'connectionstrings']],
  ['credentials', ['credentials', 'credential', 'xamzcredential', 'xgoogcredential']],
  ['private-key', ['privatekey']],
  ['bearer-token', ['bearertoken']],
  [
    'detected-token',
    ['signature', 'signaturekey', 'xamzsignature', 'googsignature', 'xgoogsignature'],
  ],
];

const secretQueryKeys: readonly (readonly [RedactionCategory, readonly string[]])[] = [
  ['api-key', ['apikey', 'xapikey', 'xgoogapikey', 'googleapikey']],
  ['access-token', ['accesstoken', 'token', 'refreshtoken', 'idtoken']],
  ['auth-token', ['authtoken']],
  ['security-token', ['sessiontoken', 'securitytoken', 'awssessiontoken', 'xamzsecuritytoken']],
  ['detected-token', ['signature', 'sig', 'xamzsignature', 'googsignature', 'xgoogsignature']],
  ['password', ['password', 'passwd', 'pwd']],
  ['secret', ['secret', 'secretkey', 'secretaccesskey', 'awssecretaccesskey']],
  ['client-secret', ['clientsecret']],
  ['connection-string', ['connectionstring']],
  ['credentials', ['credentials', 'xamzcredential', 'xgoogcredential']],
  ['private-key', ['privatekey']],
  ['bearer-token', ['bearertoken']],
];

export function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function categoryFor(
  table: readonly (readonly [RedactionCategory, readonly string[]])[],
  key: string,
): RedactionCategory | null {
  const normalized = normalizeKey(key);
  for (const [category, keys] of table) {
    if (keys.some((candidate) => normalized === candidate)) {
      return category;
    }
  }
  return null;
}

/** The redaction category a field name carries, or null when it carries none. */
export function secretKeyCategory(key: string): RedactionCategory | null {
  return categoryFor(secretKeys, key);
}

/** The redaction category a query-parameter name carries, or null when it carries none. */
export function secretQueryKeyCategory(key: string): RedactionCategory | null {
  return categoryFor(secretQueryKeys, key);
}
