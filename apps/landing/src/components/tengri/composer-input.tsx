'use client'

import { ArrowUp, Square } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type RefObject,
} from 'react'

// A composer belongs to one chat window. Keep its current text available to
// send, restore and switch threads without rendering the transcript on input.
export function createComposerText() {
  let text = ''
  const listeners = new Set<() => void>()
  return {
    get: () => text,
    hasText: () => Boolean(text.trim()),
    set: (next: string | ((previous: string) => string)) => {
      const value = typeof next === 'function' ? next(text) : next
      if (value === text) return
      text = value
      for (const listener of listeners) listener()
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

type Composer = ReturnType<typeof createComposerText>

export function ComposerInput({
  composer,
  promptRef,
  ...props
}: Omit<ComponentPropsWithoutRef<'textarea'>, 'value' | 'onChange' | 'defaultValue'> & {
  composer: Composer
  promptRef: RefObject<HTMLTextAreaElement | null>
}) {
  const prompt = useSyncExternalStore(composer.subscribe, composer.get, composer.get)
  // Native sizing avoids resetting height and forcing layout of the entire
  // workspace on each key. Older browsers still need the measured fallback.
  const resizePrompt = useCallback(() => {
    if (CSS.supports('field-sizing: content')) return
    const textarea = promptRef.current
    if (!textarea) return
    // Before the sidebar collapses, an empty field can measure the wrapped
    // placeholder at a fraction of its final width. Let rows and min-height
    // size it until there is a draft to measure.
    if (!textarea.value) {
      textarea.style.height = ''
      return
    }
    const scrollTop = textarea.scrollTop
    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`
    // Measuring a capped draft must not reset the reader's position inside it.
    textarea.scrollTop = scrollTop
  }, [promptRef])

  // Commit value and height together so wrapping never paints at the old height.
  useLayoutEffect(() => {
    resizePrompt()
  }, [prompt, resizePrompt])

  useEffect(() => {
    if (CSS.supports('field-sizing: content')) return
    const textarea = promptRef.current
    if (!textarea) return
    let width = textarea.clientWidth
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width === width) return
      width = entry.contentRect.width
      resizePrompt()
    })
    observer.observe(textarea)
    return () => observer.disconnect()
  }, [promptRef, resizePrompt])

  return (
    <textarea {...props} ref={promptRef} value={prompt} onChange={(event) => composer.set(event.currentTarget.value)} />
  )
}

type DraftProps = { composer: Composer; hasImages: boolean }

function useHasDraft({ composer, hasImages }: DraftProps) {
  const hasText = useSyncExternalStore(composer.subscribe, composer.hasText, composer.hasText)
  return hasText || hasImages
}

export function WithDraft({ children, ...draft }: DraftProps & { children: ReactNode }) {
  return useHasDraft(draft) ? children : null
}

export function ComposerSubmit({
  steering,
  canStop,
  interrupting,
  sendBlocked,
  onStop,
  ...draft
}: DraftProps & {
  steering: boolean
  canStop: boolean
  interrupting: boolean
  sendBlocked: boolean
  onStop: () => void
}) {
  const hasDraft = useHasDraft(draft)
  const showStopAction = (steering || canStop) && !hasDraft
  return (
    <button
      type={showStopAction ? 'button' : 'submit'}
      aria-label={showStopAction ? 'Stop response' : steering ? 'Steer turn' : 'Send message'}
      disabled={showStopAction ? !canStop || interrupting : sendBlocked || !hasDraft}
      onClick={showStopAction ? onStop : undefined}
      className="mb-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-zinc-100 text-zinc-900 outline-none transition-[background-color,scale] duration-150 hover:bg-white motion-safe:enabled:active:scale-95 focus-visible:ring-1 focus-visible:ring-blue-400 disabled:bg-zinc-800 disabled:text-zinc-500 motion-reduce:transition-none"
    >
      {showStopAction ? (
        <Square className="h-3 w-3 fill-current" aria-hidden="true" />
      ) : (
        <ArrowUp className="size-4" aria-hidden="true" />
      )}
    </button>
  )
}
