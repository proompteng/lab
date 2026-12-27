import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  agentRules: false,
  devIndicators: false,
  output: 'standalone',
  experimental: {
    useTypeScriptCli: true,
    // The read-only inspector cannot attach to the dev server's WebSocket.
    // Keep the React debug stream out of the local design preview's first render.
    ...(process.env.TENGRI_LOCAL_PREVIEW === '1' ? { reactDebugChannel: false } : {}),
    // A resumed guest can have an incomplete on-disk task graph. Keep preview HMR in memory.
    turbopackFileSystemCacheForDev: process.env.TENGRI_LOCAL_PREVIEW !== '1',
  },
  transpilePackages: ['@proompteng/design'],
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
    ]
  },
}

export default nextConfig
