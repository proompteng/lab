'use client'

import { createContext } from 'react'

// A generated action can prepare a draft. Only the composer can send it.
export const ReplyDraft = createContext<((text: string) => void) | null>(null)
