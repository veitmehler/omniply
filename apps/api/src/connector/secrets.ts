/**
 * Secrets of the client AI connector. Everything a chat tool or a browser holds (keys, codes, session cookies) is a
 * long random string that is stored here as a SHA-256 only: a copy of the database opens nothing.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

/** A random secret with a prefix that says what it is (helps a person who finds one in a log or a config). */
export function newSecret(prefix: 'oma' | 'omr' | 'omc' | 'oms' | 'omp' | 'req' | 'cc'): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`
}

/** The six digits sent to a seat's email. Drawn without bias; leading zeros are kept. */
export function newEmailCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

/** Constant-time comparison of two short strings (hashes, codes). */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** PKCE, S256 only: the verifier a chat tool sends when trading its code must hash to the challenge it sent first. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false
  return sameSecret(createHash('sha256').update(verifier).digest('base64url'), challenge)
}
