'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import { useRef, useState } from 'react'
import { WorkspaceImage } from '../workspace-file-link'
import s from './markdown.module.css'

export function Gallery({ items }: { items: { src: string; alt: string }[] }) {
  const [selected, select] = useState<number | null>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const current = selected === null ? null : items[selected]
  const step = (d: number) => select((i) => ((i ?? 0) + d + items.length) % items.length)
  return (
    <Dialog.Root
      open={!!current}
      onOpenChange={(open) => {
        if (!open) select(null)
      }}
    >
      <div className={s.gallery} data-size={items.length}>
        {items.map(({ src, alt }, i) => (
          <WorkspaceImage
            key={src + i}
            src={src}
            alt={alt}
            onZoom={(el) => {
              trigger.current = el
              select(i)
            }}
          />
        ))}
      </div>
      {current && (
        <Dialog.Portal>
          <Dialog.Overlay className={s.scrim} />
          <Dialog.Content
            className={s.media}
            aria-describedby={undefined}
            onCloseAutoFocus={(e) => {
              if (trigger.current?.isConnected) {
                e.preventDefault()
                trigger.current.focus({ preventScroll: true })
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault()
                e.stopPropagation()
                step(e.key === 'ArrowLeft' ? -1 : 1)
              }
            }}
          >
            <Dialog.Title className={s.caption}>{current.alt || 'Image ' + ((selected ?? 0) + 1)}</Dialog.Title>
            <Dialog.Close type="button" aria-label="Close image">
              <X size={18} />
            </Dialog.Close>
            <div className={s.picture}>
              <WorkspaceImage src={current.src} alt={current.alt} />
            </div>
            {items.length > 1 && (
              <div className={s.controls}>
                <button type="button" aria-label="Previous image" onClick={() => step(-1)}>
                  <ChevronLeft size={18} />
                </button>
                <span role="status">
                  {(selected ?? 0) + 1} / {items.length}
                </span>
                <button type="button" aria-label="Next image" onClick={() => step(1)}>
                  <ChevronRight size={18} />
                </button>
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      )}
    </Dialog.Root>
  )
}
