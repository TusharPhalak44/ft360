/**
 * Canonical normalized secret-bearing key set matching PostgreSQL's
 * `public.fn_jsonb_has_forbidden_secret_key` (`lower` + strip `[\s_-]+`).
 */
export const FORBIDDEN_NORMALIZED_SECRET_KEYS: ReadonlySet<string> = new Set([
  'password',
  'passwd',
  'pwd',
  'passwordhash',
  'newpassword',
  'oldpassword',
  'currentpassword',
  'accesstoken',
  'refreshtoken',
  'refreshtokenhash',
  'previousrefreshtokenhash',
  'csrfsecret',
  'csrfsecrethash',
  'csrftoken',
  'rawtoken',
  'token',
  'tokenhash',
  'verifytoken',
  'verificationtoken',
  'resettoken',
  'encryptedactiontoken',
  'actionurl',
  'secret',
  'clientsecret',
  'apikey',
  'privatekey',
  'authorization',
  'cookie',
  'setcookie',
]);

export function isForbiddenAuditSecretKey(rawKey: string): boolean {
  const normalized = rawKey.toLowerCase().replace(/[\s_-]+/g, '');
  return FORBIDDEN_NORMALIZED_SECRET_KEYS.has(normalized);
}
