'use client'

import { useEffect, useRef, useState } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import styles from './markdown.module.css'

export default function Equation({ formula, display }: { formula: string; display: boolean }) {
  const element = useRef<HTMLSpanElement>(null)
  const [failed, mark] = useState(false)
  useEffect(() => {
    if (!element.current) return
    try {
      katex.render(formula, element.current, {
        displayMode: display,
        output: 'htmlAndMathml',
        throwOnError: true,
        trust: false,
        strict: 'error',
        maxSize: 10,
        maxExpand: 300,
      })
    } catch {
      mark(true)
    }
  }, [formula, display])
  return failed ? (
    <code>{formula}</code>
  ) : (
    <span className={display ? styles.display : styles.inline} ref={element} title={formula} />
  )
}
