// Google access token from a service-account key, with no extra packages (NBA-26).
// The key comes from an environment variable set by a GitHub secret; it is never logged.
import { createSign } from 'node:crypto';

const b64url = value => Buffer.from(value).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

export function signedAssertion(serviceAccount, { scope, nowSeconds = Math.floor(Date.now() / 1000) }) {
  if (!serviceAccount?.client_email || !serviceAccount?.private_key) throw new Error('The service-account key is incomplete.');
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: serviceAccount.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: nowSeconds, exp: nowSeconds + 3600
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${b64url(signer.sign(serviceAccount.private_key))}`;
}

export async function accessToken(serviceAccount, { fetchImpl = fetch, scope = 'https://www.googleapis.com/auth/datastore' } = {}) {
  const response = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signedAssertion(serviceAccount, { scope }) })
  });
  if (!response.ok) throw new Error(`Google sign-in for the service account failed: HTTP ${response.status}.`);
  const { access_token: token } = await response.json();
  if (!token) throw new Error('Google sign-in returned no token.');
  return token;
}
