import { describe, expect, it } from 'vitest'

import { canonicalizeKnowledgeCitations } from './memory-knowledge'

const fact = 'ece5228a-8c87-4c7a-99eb-7a9b787a2e72'
const note = '51a1094d-bedc-4ce2-96a9-279a5d271560'
const unknown = 'f89d6db0-3f93-4034-b5b2-48e6e779132c'
const sources = new Map([[fact, note]])

describe('knowledge citation provenance', () => {
  it('maps verified fact citations case-insensitively and accepts canonical references', () => {
    expect(canonicalizeKnowledgeCitations(`Evidence [${fact.toUpperCase()}, ${note}].`, sources)).toBe(
      `Evidence [${note}, ${note}].`,
    )
  })

  it.each([`Known [${fact}], unsupported [${unknown}].`, `Mixed [${fact}, ${unknown}].`])(
    'rejects unhydrated citations observed in live synthesis: %s',
    (text) => {
      expect(() => canonicalizeKnowledgeCitations(text, sources)).toThrow('citation without verified source provenance')
    },
  )

  it('preserves domain UUIDs outside citation brackets', () => {
    expect(canonicalizeKnowledgeCitations(`Job ${unknown}. Evidence (${fact}).`, sources)).toBe(
      `Job ${unknown}. Evidence (${note}).`,
    )
  })
})
