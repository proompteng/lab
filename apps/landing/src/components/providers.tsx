'use client'

import { Toaster } from '@proompteng/design/ui'
import { ThemeProvider } from 'next-themes'
import type { ReactNode } from 'react'

export default function Providers({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider attribute="class" forcedTheme="dark" disableTransitionOnChange>
      {children}
      <Toaster richColors closeButton />
    </ThemeProvider>
  )
}
