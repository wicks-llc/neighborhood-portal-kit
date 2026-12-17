#!/usr/bin/env node
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export function generateSessionSecret() {
  return randomBytes(32).toString('hex');
}

export function generateVapidKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });

  const x = Buffer.from(pubJwk.x, 'base64url');
  const y = Buffer.from(pubJwk.y, 'base64url');
  if (x.length !== 32 || y.length !== 32 || !privJwk.d) {
    throw new Error('Unexpected P-256 JWK coordinate lengths');
  }

  // RFC 8292 uncompressed 65-byte P-256 point: 0x04 || x || y
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
  return {
    publicKey: uncompressed.toString('base64url'),
    privateKey: privJwk.d,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const vapid = generateVapidKeys();
  const sessionSecret = generateSessionSecret();
  console.log(JSON.stringify({ SESSION_SECRET: sessionSecret, VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey }, null, 2));
}
