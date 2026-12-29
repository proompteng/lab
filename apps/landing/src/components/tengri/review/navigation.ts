'use client'

import { createContext, useCallback, useState } from 'react'
import { reviewKey, type PullRequest, type ReviewJump, type ReviewLink } from '@/lib/tengri/review-target'

export const ReviewLinkContext = createContext<((pr: ReviewLink) => void) | null>(null)
export type ReviewTab = { id: string; pr?: PullRequest; title: string; status?: string; jump?: ReviewJump }

export function useReviewTabs() {
  const [tabs, setTabs] = useState<ReviewTab[]>([])
  const [selected, select] = useState('')
  const open = useCallback((link?: ReviewLink) => {
    const id = link ? reviewKey(link) : 'inbox'
    const jump = link?.jump
    setTabs((current) => {
      if (current.some((t) => t.id === id))
        return jump ? current.map((t) => (t.id === id ? { ...t, jump } : t)) : current
      const pr = link && { owner: link.owner, repo: link.repo, number: link.number }
      return [...current, { id, pr, jump, title: pr ? id : 'Code review' }]
    })
    select(id)
  }, [])
  const describe = useCallback((id: string, title: string, status: string) => {
    setTabs((current) => current.map((t) => (t.id === id ? { ...t, title, status } : t)))
  }, [])
  const close = useCallback((id: string) => setTabs((current) => current.filter((t) => t.id !== id)), [])
  const clear = useCallback(() => {
    setTabs([])
    select('')
  }, [])
  return { tabs, selected, open, close, describe, clear }
}
