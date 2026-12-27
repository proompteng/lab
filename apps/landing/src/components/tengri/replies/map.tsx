'use client'

import { ExternalLink, Minus, Plus } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Widget } from './schema'
import styles from './reply.module.css'

export function Locations({ data }: { data: Widget<'map'> }) {
  const [selected, choose] = useState(0)
  const [scale, zoom] = useState(1)
  const [hover, preview] = useState<number | null>(null)
  const host = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const current = data.items[selected]
  useEffect(() => {
    const el = host.current
    if (!el) return
    el.scrollLeft = (0.5 + current.lon / 360) * el.scrollWidth - el.clientWidth / 2
    el.scrollTop = (0.5 - current.lat / 180) * el.scrollHeight - el.clientHeight / 2
  }, [current, scale])
  const active = data.items[hover ?? selected]
  return (
    <>
      <div className={styles.mapFrame}>
        <div
          className={styles.view}
          ref={host}
          role="region"
          aria-label={data.title + ' map'}
          tabIndex={0}
          onPointerDown={(e) => {
            if (e.pointerType !== 'mouse' || e.button !== 0 || (e.target as Element).closest('button')) return
            const el = e.currentTarget
            el.setPointerCapture(e.pointerId)
            drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop }
          }}
          onPointerMove={(e) => {
            if (!drag.current) return
            e.currentTarget.scrollLeft = drag.current.left + drag.current.x - e.clientX
            e.currentTarget.scrollTop = drag.current.top + drag.current.y - e.clientY
          }}
          onLostPointerCapture={() => {
            drag.current = null
          }}
        >
          <div className={styles.map} style={{ width: scale * 100 + '%' }}>
            {data.items.map(({ lon, lat, label }, i) => (
              <button
                key={i}
                type="button"
                aria-pressed={i === selected}
                aria-label={label}
                onClick={() => choose(i)}
                onPointerEnter={() => preview(i)}
                onPointerLeave={() => preview(null)}
                title={label}
                style={{
                  left: 'clamp(12px, ' + (50 + lon / 3.6) + '%, 100% - 12px)',
                  top: 'clamp(12px, ' + (50 - lat / 1.8) + '%, 100% - 12px)',
                }}
              >
                {i + 1}
              </button>
            ))}
          </div>
        </div>
        <div className={styles.zoom}>
          <button type="button" disabled={scale >= 8} onClick={() => zoom(scale * 2)} aria-label="Zoom in">
            <Plus size={15} />
          </button>
          <button type="button" disabled={scale <= 1} onClick={() => zoom(scale / 2)} aria-label="Zoom out">
            <Minus size={15} />
          </button>
        </div>
      </div>
      <div className={styles.coords}>
        <select aria-label="Select location" value={selected} onChange={(e) => choose(Number(e.target.value))}>
          {data.items.map((v, i) => (
            <option value={i} key={i}>
              {i + 1}. {v.label}
            </option>
          ))}
        </select>
        <a
          href={'https://www.openstreetmap.org/?mlat=' + current.lat + '&mlon=' + current.lon}
          rel="noopener noreferrer"
          target="_blank"
        >
          OpenStreetMap <ExternalLink size={13} />
        </a>
      </div>
      <p className={styles.note}>
        {active.label} · {active.lat.toFixed(3)}°, {active.lon.toFixed(3)}°{active.note ? ' · ' + active.note : ''}
      </p>
    </>
  )
}
