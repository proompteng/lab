'use client'

import { Plus, X } from 'lucide-react'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import styles from './workspace-tools.module.css'

export type PanelTab = {
  id: string
  label: string
  title?: string
  icon: ReactNode
  active: boolean
  select: () => void
  close?: () => void
}

export function WorkspaceTabStrip({
  tabs,
  visible,
  onNew,
}: {
  tabs: PanelTab[]
  visible: boolean
  onNew?: () => void
}) {
  const current = useRef<HTMLButtonElement>(null)
  const id = tabs.find((tab) => tab.active)?.id
  useLayoutEffect(() => {
    const tab = current.current?.parentElement
    if (!visible || !tab?.parentElement) return
    // Keep the entire active item in view including its trailing close control.
    const reveal = () => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    reveal()
    const resize = new ResizeObserver(reveal)
    resize.observe(tab.parentElement)
    resize.observe(tab)
    return () => resize.disconnect()
  }, [visible, id, tabs.length])
  function focusCurrent() {
    requestAnimationFrame(() => current.current?.focus({ preventScroll: true }))
  }
  return (
    <>
      <div className={styles.tabs} role="group" aria-label="Open tools">
        {tabs.map(({ id, label, title, icon, active, select, close }, i) => (
          <div
            key={id}
            className={styles.tab}
            data-active={active || undefined}
            onKeyDown={(event) => {
              if (event.key === 'Delete' && close) {
                event.preventDefault()
                close()
                focusCurrent()
                return
              }
              if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              const index =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? tabs.length - 1
                    : (i + (event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1) + tabs.length) %
                      tabs.length
              tabs[index].select()
              focusCurrent()
            }}
          >
            <button
              type="button"
              ref={active ? current : null}
              aria-pressed={active}
              title={title ?? label}
              aria-label={label}
              onClick={select}
              className={styles.tabName}
            >
              {icon}
              <span>{label}</span>
            </button>
            {close && (
              <button
                className={styles.tabClose}
                type="button"
                aria-label={id === 'start' ? 'Close new tab' : 'Close ' + label + ' tab'}
                title={'Close ' + (title ?? label)}
                onMouseDown={(event) => {
                  if (!active) event.preventDefault()
                }}
                onClick={(event) => {
                  close()
                  if (active || event.detail === 0) focusCurrent()
                }}
              >
                <X aria-hidden />
              </button>
            )}
          </div>
        ))}
      </div>
      {onNew && (
        <button type="button" className={styles.icon} title="New tab" aria-label="New tab" onClick={onNew}>
          <Plus aria-hidden />
        </button>
      )}
    </>
  )
}
