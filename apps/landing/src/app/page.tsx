import { AdminPage } from '@/components/platform/admin-page'
import { landingSurface } from './landing-surface'
import type { Metadata } from 'next'
import DesktopHero from '@/components/desktop-hero'
import DesktopOnboarding from '@/components/tengri/desktop-onboarding'
import { TENGRI_PRODUCT_IDENTITY } from '@/lib/tengri/product-identity'
import { sourceRevision } from '@/lib/tengri/workspace-versions'

export const dynamic = 'force-dynamic'

const publicMetadata: Metadata = {
  title: 'AI Agent Control Plane | Proompteng',
  description:
    'Build and govern AI agent systems with policy checks, run observability, and model routing in one secure control plane.',
  alternates: { canonical: '/' },
  openGraph: {
    title: 'AI Agent Control Plane | Proompteng',
    description: 'Policy-first control plane for teams running AI agents at scale.',
    url: '/',
    images: ['/opengraph-image'],
  },
  twitter: {
    title: 'AI Agent Control Plane | Proompteng',
    description: 'Policy-first control plane for teams running AI agents at scale.',
  },
}

const tengriMetadata: Metadata = {
  title: 'Tengri | Proompteng',
  description: TENGRI_PRODUCT_IDENTITY.description,
  alternates: { canonical: '/' },
  openGraph: {
    title: 'Tengri | Proompteng',
    description: TENGRI_PRODUCT_IDENTITY.description,
    url: '/',
    images: [TENGRI_PRODUCT_IDENTITY.openGraphImage],
  },
  twitter: {
    title: 'Tengri | Proompteng',
    description: TENGRI_PRODUCT_IDENTITY.description,
    images: [TENGRI_PRODUCT_IDENTITY.openGraphImage],
  },
}

export function generateMetadata(): Metadata {
  const surface = landingSurface()
  if (surface === 'admin')
    return { title: 'Workspace administration | Proompteng', robots: { index: false, follow: false } }
  if (surface === 'public') return publicMetadata
  const revision = sourceRevision(process.env.APP_SOURCE_REVISION)
  return revision ? { ...tengriMetadata, other: { 'tengri-desktop-revision': revision } } : tengriMetadata
}

export default function Home() {
  const surface = landingSurface()
  if (surface === 'admin') return <AdminPage />
  if (surface === 'tengri') return <DesktopOnboarding />
  return (
    <>
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
      <link
        rel="stylesheet"
        precedence="marketing"
        href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@100..800&family=Space+Grotesk:wght@400;500;600;700&display=swap"
      />
      <DesktopHero />
    </>
  )
}
