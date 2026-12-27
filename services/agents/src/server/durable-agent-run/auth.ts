import { createPublicKey, type KeyObject } from 'node:crypto'
import { jwtVerify } from 'jose'
import { z } from 'zod'

export const RESTATE_EXECUTION_INVOKE_PATH = '/invoke/AgentRunExecution/run'
export const RESTATE_SIGNATURE_SCHEME_HEADER = 'x-restate-signature-scheme'
export const RESTATE_JWT_V1_HEADER = 'x-restate-jwt-v1'

export type RestateAttemptAuth = {
  scheme: string
  jwt: string
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const PUBLIC_KEY_V1_PREFIX = 'publickeyv1_'
const MAX_JWT_BYTES = 8_192

const identityKeysSchema = z.array(z.string().regex(/^publickeyv1_[1-9A-HJ-NP-Za-km-z]{43,44}$/)).min(1)

export const parseRestateIdentityKeys = (raw: string | undefined): string[] => {
  const keys = raw
    ?.split(',')
    .map((key) => key.trim())
    .filter(Boolean)
  const parsed = identityKeysSchema.parse(keys)
  return [...new Set(parsed)]
}

export const decodeRestatePublicKey = (key: string): KeyObject => {
  if (!key.startsWith(PUBLIC_KEY_V1_PREFIX)) {
    throw new Error('Invalid Restate request identity key prefix')
  }
  const encoded = key.slice(PUBLIC_KEY_V1_PREFIX.length)
  let value = 0n
  for (const ch of encoded) {
    const digit = BASE58_ALPHABET.indexOf(ch)
    if (digit < 0) throw new Error('Invalid base58 character in Restate request identity key')
    value = value * 58n + BigInt(digit)
  }
  const hex = value === 0n ? '' : value.toString(16)
  const decoded = Buffer.from(hex.length % 2 === 1 ? `0${hex}` : hex, 'hex')
  let leadingZeros = 0
  for (const ch of encoded) {
    if (ch === '1') leadingZeros += 1
    else break
  }
  const rawBytes = Buffer.concat([Buffer.alloc(leadingZeros), decoded])
  if (rawBytes.length !== 32) {
    throw new Error(`Invalid Ed25519 public key length: expected 32 bytes, got ${rawBytes.length}`)
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawBytes]),
    format: 'der',
    type: 'spki',
  })
}

export const createRestateJwtVerifier = (identityKeys: readonly string[], audience = RESTATE_EXECUTION_INVOKE_PATH) => {
  if (identityKeys.length === 0) {
    throw new Error('At least one Restate request identity key is required')
  }
  const publicKeys = identityKeys.map(decodeRestatePublicKey)
  return async (headers: Headers): Promise<boolean> => {
    if (headers.get(RESTATE_SIGNATURE_SCHEME_HEADER)?.trim() !== 'v1') return false
    const jwt = headers.get(RESTATE_JWT_V1_HEADER)?.trim()
    if (!jwt || jwt.length > MAX_JWT_BYTES) return false
    for (const key of publicKeys) {
      try {
        await jwtVerify(jwt, key, {
          algorithms: ['EdDSA'],
          audience,
          requiredClaims: ['exp'],
          clockTolerance: 5,
        })
        return true
      } catch {
        // Try remaining configured keys before failing closed.
      }
    }
    return false
  }
}

const readAttemptHeader = (
  headers: ReadonlyMap<string, string | string[] | undefined>,
  target: string,
): string | null => {
  const lowerTarget = target.toLowerCase()
  for (const [key, value] of headers.entries()) {
    if (key.toLowerCase() !== lowerTarget) continue
    const first = Array.isArray(value) ? value[0] : value
    const trimmed = typeof first === 'string' ? first.trim() : ''
    return trimmed || null
  }
  return null
}

export const extractRestateAuthHeaders = (
  attemptHeaders: ReadonlyMap<string, string | string[] | undefined> | undefined,
): RestateAttemptAuth | null => {
  if (!attemptHeaders) return null
  const scheme = readAttemptHeader(attemptHeaders, RESTATE_SIGNATURE_SCHEME_HEADER)
  const jwt = readAttemptHeader(attemptHeaders, RESTATE_JWT_V1_HEADER)
  if (!scheme || !jwt) return null
  return { scheme, jwt }
}
