import { importJWK, jwtVerify } from 'jose';

const MAX_TOKEN = 16384;
const MAX_JWKS = 65536;
const decoder = new TextDecoder('utf-8', { fatal: true });

function objectJson(text) {
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object');
  // JSON.parse accepts duplicate members; reject them, including escaped names.
  const stack = [];
  const tokens = /"(?:[^"\\]|\\.)*"|[{}\[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (token[0] === '"') {
      if (/^\s*:/.test(text.slice(match.index + token.length))) {
        const name = JSON.parse(token);
        const members = stack.at(-1);
        if (members.has(name)) throw new Error('Duplicate member');
        members.add(name);
      }
    } else if (!Number.isFinite(Number(token))) throw new Error('Nonfinite number');
  }
  return value;
}

function decode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+(?![\s\S])/.test(value)) throw new Error('Invalid encoding');
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

function validClaims(claims, issuer, audience, now) {
  const audiences = typeof claims.aud === 'string' ? [claims.aud] : claims.aud;
  return claims.iss === issuer && Array.isArray(audiences) && audiences.length > 0
    && audiences.every(aud => typeof aud === 'string') && audiences.includes(audience)
    && Number.isFinite(claims.exp) && Number.isFinite(claims.nbf)
    && Number.isFinite(now) && claims.nbf <= now / 1000 && now / 1000 < claims.exp;
}

export function createAccessVerifier({ issuer, audience, fetcher = fetch, clock = () => Date.now() }) {
  if (typeof issuer !== 'string' || !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com(?![\s\S])/.test(issuer)) {
    throw new Error('Access issuer must be an exact HTTPS Cloudflare team domain');
  }
  if (typeof audience !== 'string' || !/^[\x21-\x7e]{1,256}(?![\s\S])/.test(audience)) {
    throw new Error('Access audience must be a nonempty application AUD tag');
  }
  const url = `${issuer}/cdn-cgi/access/certs`;
  let keys = new Map();
  let expires = -Infinity;
  let retryAt = -Infinity;
  let pending;

  async function fetchKeys() {
    const controller = new AbortController();
    let reader;
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        if (reader) void reader.cancel().catch(() => {});
        reject(new Error('Key fetch deadline'));
      }, 5000);
    });
    try {
      return await Promise.race([deadline, (async () => {
        const response = await fetcher(url, {
          method: 'GET', redirect: 'error', credentials: 'omit', signal: controller.signal,
          headers: { Accept: 'application/json', 'Accept-Encoding': 'identity' },
        });
        if (response.status !== 200 || response.redirected
            || !['identity', null].includes(response.headers.get('content-encoding'))) throw new Error('Invalid key response');
        const length = response.headers.get('content-length');
        if (length !== null && (!/^\d+(?![\s\S])/.test(length) || Number(length) > MAX_JWKS)) throw new Error('Oversized key response');
        if (!response.body) throw new Error('Missing key body');
        reader = response.body.getReader();
        const body = new Uint8Array(MAX_JWKS);
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (controller.signal.aborted) throw new Error('Key fetch deadline');
          if (done) break;
          if (size + value.byteLength > MAX_JWKS) throw new Error('Oversized key response');
          body.set(value, size);
          size += value.byteLength;
        }
        const document = objectJson(decoder.decode(body.subarray(0, size)));
        if (!Array.isArray(document.keys) || document.keys.length < 1 || document.keys.length > 8) throw new Error('Invalid key set');
        const next = new Map();
        for (const entry of document.keys) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)
              || typeof entry.kid !== 'string' || entry.kid.length < 1 || entry.kid.length > 256
              || next.has(entry.kid) || entry.kty !== 'RSA' || entry.alg !== 'RS256' || entry.use !== 'sig'
              || ('key_ops' in entry && (!Array.isArray(entry.key_ops) || entry.key_ops.length !== 1 || entry.key_ops[0] !== 'verify'))
              || ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth'].some(field => field in entry)) throw new Error('Invalid signing key');
          const modulus = decode(entry.n);
          let start = 0;
          while (start < modulus.length && modulus[start] === 0) start++;
          const bits = start === modulus.length ? 0 : (modulus.length - start - 1) * 8 + 32 - Math.clz32(modulus[start]);
          const exponentBytes = decode(entry.e);
          let exponent = 0;
          for (const byte of exponentBytes) {
            exponent = exponent * 256 + byte;
            if (exponent > 0xffffffff) throw new Error('Invalid RSA exponent');
          }
          if (bits < 2048 || bits > 4096 || exponent < 3 || exponent % 2 === 0) throw new Error('Invalid RSA key');
          next.set(entry.kid, await importJWK(entry, 'RS256'));
        }
        return next;
      })()]);
    } finally {
      clearTimeout(timer);
      controller.abort();
      if (reader) void reader.cancel().catch(() => {});
    }
  }

  async function keyFor(kid) {
    const now = clock();
    if (!Number.isFinite(now)) return undefined;
    if (now < expires && keys.has(kid)) return keys.get(kid);
    if (pending) await pending;
    else if (now >= retryAt) {
      retryAt = now + 30000;
      pending = (async () => {
        const next = await fetchKeys();
        keys = next;
        expires = clock() + 300000;
      })();
      try { await pending; } finally { pending = undefined; }
    }
    return clock() < expires ? keys.get(kid) : undefined;
  }

  return async function validate(token) {
    try {
      if (typeof token !== 'string' || token.length < 1 || token.length > MAX_TOKEN) return false;
      const parts = token.split('.');
      if (parts.length !== 3) return false;
      const header = objectJson(decoder.decode(decode(parts[0])));
      const claims = objectJson(decoder.decode(decode(parts[1])));
      decode(parts[2]);
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length < 1 || header.kid.length > 256
          || 'crit' in header || 'b64' in header || ('typ' in header && header.typ !== 'JWT')
          || !validClaims(claims, issuer, audience, clock())) return false;
      const key = await keyFor(header.kid);
      if (!key) return false;
      await jwtVerify(token, key, {
        algorithms: ['RS256'], issuer, audience, requiredClaims: ['exp', 'nbf'],
        clockTolerance: 0, currentDate: new Date(clock()),
      });
      return validClaims(claims, issuer, audience, clock());
    } catch {
      return false;
    }
  };
}
