/**
 * Signed requests from the engine to each copy of this service, as a webhook would be on AWS.
 *
 * Ed25519: the engine signs with its private key (`EXEC_SIGNING_KEY`, only in localLambdas' .env);
 * every copy checks with the public key (`enginePublicKey` in its config, not a secret). A copy
 * can't sign, so one copy's settings, leaked, can't be used to send another copy a trade. The
 * signed text is
 *   `<timestamp ms>\n<METHOD>\n<path with query>\n<hex sha256 of the body>`
 * in the headers `x-exec-timestamp` and `x-exec-signature` (base64). A request more than 30 s from
 * the copy's clock is refused, and a snapshot is taken only when its `seq` is above the last one, so
 * a captured request can't be played again.
 *
 * Keys travel as base64 DER: the private key PKCS#8, the public key SPKI.
 *
 * The same file is copied, not imported, into `localLambdas/exec/auth.ts`.
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign, verify } from 'node:crypto';

export const TIMESTAMP_HEADER = 'x-exec-timestamp';
export const SIGNATURE_HEADER = 'x-exec-signature';
export const WINDOW_MS = 30_000;

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const signed = (method: string, pathWithQuery: string, timestamp: string, body: string) => Buffer.from(`${timestamp}\n${method.toUpperCase()}\n${pathWithQuery}\n${sha256(body)}`, 'utf8');

/** A new key pair, as base64 DER. */
export function newKeyPair(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
}

export function privateKeyFrom(base64: string): KeyObject {
  const key = createPrivateKey({ key: Buffer.from(base64.trim(), 'base64'), format: 'der', type: 'pkcs8' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('the signing key is not an Ed25519 key');
  return key;
}

export function publicKeyFrom(base64: string): KeyObject {
  const key = createPublicKey({ key: Buffer.from(base64.trim(), 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('the engine\'s public key is not an Ed25519 key');
  return key;
}

/** The public key of a private key, as base64 DER: safe to print and to give to every copy. */
export const publicKeyOf = (privateKey: KeyObject): string => createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64');

/** The two headers for a request. */
export function execHeaders(privateKey: KeyObject, method: string, pathWithQuery: string, body: string, now: number = Date.now()): Record<string, string> {
  const timestamp = String(now);
  return { [TIMESTAMP_HEADER]: timestamp, [SIGNATURE_HEADER]: sign(null, signed(method, pathWithQuery, timestamp, body), privateKey).toString('base64') };
}

/** Null when the request is signed by the engine and on time, else why not. */
export function checkExec(publicKey: KeyObject, method: string, pathWithQuery: string, body: string, timestamp: string | undefined, signature: string | undefined, now: number = Date.now()): string | null {
  if (!timestamp || !signature) return 'not signed';
  if (!/^\d{10,16}$/.test(timestamp)) return 'a bad timestamp';
  if (Math.abs(now - Number(timestamp)) > WINDOW_MS) return 'the timestamp is too far from this clock';
  if (!/^[A-Za-z0-9+/]{86}==$/.test(signature)) return 'a bad signature';
  return verify(null, signed(method, pathWithQuery, timestamp, body), publicKey, Buffer.from(signature, 'base64')) ? null : 'a bad signature';
}
