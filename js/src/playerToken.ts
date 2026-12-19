import type { PlayerTokenClaims } from './types';

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function decodeBase64UrlToUtf8(segment: string): string | null {
  if (!segment || !BASE64URL_RE.test(segment)) {
    return null;
  }
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (normalized.length % 4)) % 4;
  if (padLength === 3) {
    // Impossible base64 length (4n + 1)
    return null;
  }
  const padded = normalized + '='.repeat(padLength);
  try {
    const binary = globalThis.atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Reads `sub` and `wid` from a JWT payload without verifying the signature.
 * Returns null if the token is malformed or missing non-empty string `sub`/`wid`.
 */
export function readPlayerTokenClaims(token: string): PlayerTokenClaims | null {
  if (typeof token !== 'string' || token.length === 0) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const payloadSegment = parts[1];
  if (!payloadSegment) {
    return null;
  }
  const payloadText = decodeBase64UrlToUtf8(payloadSegment);
  if (payloadText === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const sub = record.sub;
  const wid = record.wid;
  if (typeof sub !== 'string' || sub.length === 0 || typeof wid !== 'string' || wid.length === 0) {
    return null;
  }
  return {
    playerId: sub,
    workspaceId: wid
  };
}
