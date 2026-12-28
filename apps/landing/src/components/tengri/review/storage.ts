import { useCallback, useEffect, useState } from 'react'
import { parsePullRequest, reviewKey, type PullRequest } from '@/lib/tengri/review-target'
import type { ReviewAccount } from './workspace-github'

export function storageKey(account: ReviewAccount, name: string) {
  return 'tengri:review:' + JSON.stringify([account.userId, account.agentId, name])
}
function read(key: string) {
  try {
    return localStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}
export function usePreference(key: string) {
  const [saved, setSaved] = useState(() => ({ key, value: read(key) }))
  const [error, setError] = useState(false)
  const value = saved.key === key ? saved.value : read(key)
  useEffect(() => {
    const sync = () => setSaved({ key, value: read(key) })
    sync()
    window.addEventListener('storage', sync)
    window.addEventListener('tengri-review-settings', sync)
    return () => {
      window.removeEventListener('storage', sync)
      window.removeEventListener('tengri-review-settings', sync)
    }
  }, [key])
  const set = useCallback(
    (next: string) => {
      setSaved({ key, value: next })
      try {
        if (next) localStorage.setItem(key, next)
        else localStorage.removeItem(key)
        setError(false)
        window.dispatchEvent(new Event('tengri-review-settings'))
      } catch {
        setError(true)
      }
    },
    [key],
  )
  return [value, set, error] as const
}
export function usePins(account: ReviewAccount) {
  const [value, save, error] = usePreference(storageKey(account, 'pinned'))
  const pins = value
    .split('\n')
    .map(parsePullRequest)
    .filter((pr) => !!pr)
  const pinned = (pr: PullRequest) => pins.some((p) => reviewKey(pr) === reviewKey(p))
  function toggle(pr: PullRequest) {
    const rest = pins.filter((p) => reviewKey(p) !== reviewKey(pr))
    save((pinned(pr) ? rest : [pr, ...rest]).map(reviewKey).join('\n'))
  }
  return { pins, pinned, toggle, error }
}
