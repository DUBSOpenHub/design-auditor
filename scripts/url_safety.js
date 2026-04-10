'use strict';

const dns = require('dns').promises;
const net = require('net');
const http = require('http');
const https = require('https');
const { URL } = require('url');

class UnsafeURLError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsafeURLError';
  }
}

const DISALLOWED_HOSTS = new Set(['localhost', 'localhost.localdomain']);

function isDisallowedIPv4(ip) {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;

  if (a === 0) return true; // "this host" / unspecified
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast + reserved

  return false;
}

function isDisallowedIPv6(ip) {
  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique-local
  if (
    lower.startsWith('fe8') ||
    lower.startsWith('fe9') ||
    lower.startsWith('fea') ||
    lower.startsWith('feb')
  ) {
    return true; // fe80::/10 link-local
  }
  if (lower.startsWith('ff')) return true; // multicast

  // IPv4-mapped IPv6
  if (lower.startsWith('::ffff:')) {
    const v4 = lower.slice('::ffff:'.length);
    if (net.isIP(v4) === 4) return isDisallowedIPv4(v4);
  }

  return false;
}

function isDisallowedIp(address) {
  const ver = net.isIP(address);
  if (ver === 4) return isDisallowedIPv4(address);
  if (ver === 6) return isDisallowedIPv6(address);
  // If we can't parse it, fail closed.
  return true;
}

async function assertSafeUrl(inputUrl) {
  let u;
  try {
    u = new URL(inputUrl);
  } catch {
    throw new UnsafeURLError(`Invalid URL: ${inputUrl}`);
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new UnsafeURLError(`Only http/https URLs are allowed: ${inputUrl}`);
  }

  if (u.username || u.password) {
    throw new UnsafeURLError('Credentials in URL are not allowed');
  }

  const hostname = (u.hostname || '').toLowerCase();
  if (!hostname) throw new UnsafeURLError(`Cannot determine hostname from URL: ${inputUrl}`);

  if (DISALLOWED_HOSTS.has(hostname) || hostname.endsWith('.localhost')) {
    throw new UnsafeURLError(`SSRF protection: hostname is not allowed: ${hostname}`);
  }

  if (net.isIP(hostname)) {
    if (isDisallowedIp(hostname)) {
      throw new UnsafeURLError(`SSRF protection: IP is not allowed: ${hostname}`);
    }
    return u.toString();
  }

  let records;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new UnsafeURLError(`DNS resolution failed for host: ${hostname}`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new UnsafeURLError(`DNS resolution returned no addresses for host: ${hostname}`);
  }

  for (const rec of records) {
    if (isDisallowedIp(rec.address)) {
      throw new UnsafeURLError(`SSRF protection: ${hostname} resolves to disallowed IP ${rec.address}`);
    }
  }

  return u.toString();
}

function requestHeadersOnce(urlStr, method, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;

    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: {
          'User-Agent': 'design-auditor/0.1.0',
          Accept: '*/*',
        },
      },
      (res) => {
        res.resume();
        resolve({ statusCode: res.statusCode || 0, headers: res.headers });
      }
    );

    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Request timeout')));
    req.end();
  });
}

async function resolveAndValidateUrl(inputUrl, { maxRedirects = 5, timeoutMs = 8000 } = {}) {
  let current = await assertSafeUrl(inputUrl);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let result;
    try {
      result = await requestHeadersOnce(current, 'HEAD', timeoutMs);
      if (result.statusCode === 405 || result.statusCode === 501) {
        result = await requestHeadersOnce(current, 'GET', timeoutMs);
      }
    } catch (err) {
      throw new UnsafeURLError(`Failed to preflight URL (hop ${hop}): ${err.message}`);
    }

    const { statusCode, headers } = result;
    const location = headers.location;

    if (statusCode >= 300 && statusCode < 400 && location) {
      const next = new URL(location, current).toString();
      current = await assertSafeUrl(next);
      continue;
    }

    return current;
  }

  throw new UnsafeURLError(`Too many redirects (>${maxRedirects})`);
}

module.exports = {
  UnsafeURLError,
  assertSafeUrl,
  resolveAndValidateUrl,
};
