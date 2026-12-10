/**
 * Keys of the platform connector (plan muse-connector): one per platform ("muse"), shown once when minted, kept
 * as a SHA-256 only, revocable at once. Two keys of one platform can be valid side by side while one is rotated.
 */
import { createHash, randomBytes } from 'node:crypto'
import { prisma } from '@omniply/shared'

export interface PlatformKey {
  id: string
  /** The platform's short name: the booking source and the prefix of its conversations ("muse"). */
  name: string
}

export const hashPlatformKey = (key: string): string => createHash('sha256').update(key).digest('hex')

const seen = new Map<string, { key: PlatformKey | null; at: number }>()
const SEEN_MS = 60 * 1000

/** The key a bearer value stands for, or null. A revoked key stops working within a minute. */
export async function platformKeyFor(bearer: string): Promise<PlatformKey | null> {
  if (!bearer || bearer.length < 24 || bearer.length > 200) return null
  const keyHash = hashPlatformKey(bearer)
  const hit = seen.get(keyHash)
  if (hit && Date.now() - hit.at < SEEN_MS) return hit.key
  const row = await prisma.agentPlatformKey.findUnique({ where: { keyHash }, select: { id: true, name: true, revokedAt: true } })
  const key = row && !row.revokedAt ? { id: row.id, name: row.name } : null
  seen.set(keyHash, { key, at: Date.now() })
  if (seen.size > 500) seen.delete(seen.keys().next().value as string)
  if (key) void prisma.agentPlatformKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch(() => {})
  return key
}

/** Mint a key for a platform. The key is returned ONCE and is not stored. */
export async function mintPlatformKey(name: string): Promise<{ id: string; key: string }> {
  const clean = name.trim().toLowerCase()
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(clean)) throw new Error('The name is lowercase letters, digits and hyphens, for example "muse".')
  const key = `omk_${clean}_${randomBytes(32).toString('base64url')}`
  const row = await prisma.agentPlatformKey.create({ data: { name: clean, keyHash: hashPlatformKey(key) }, select: { id: true } })
  return { id: row.id, key }
}

export async function revokePlatformKey(id: string): Promise<void> {
  await prisma.agentPlatformKey.update({ where: { id }, data: { revokedAt: new Date() } })
  seen.clear()
}

/** Test hook. */
export function clearPlatformKeyCache(): void {
  seen.clear()
}
