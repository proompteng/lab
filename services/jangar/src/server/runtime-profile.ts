export type JangarRuntimeProfileName = 'http-server' | 'vite-dev-api' | 'test'

export type JangarRuntimeProfile = {
  name: JangarRuntimeProfileName
  serveClient: boolean
}

export const JANGAR_RUNTIME_PROFILES = {
  httpServer: {
    name: 'http-server',
    serveClient: true,
  },
  viteDevApi: {
    name: 'vite-dev-api',
    serveClient: false,
  },
  test: {
    name: 'test',
    serveClient: false,
  },
} as const satisfies Record<string, JangarRuntimeProfile>

const normalizeProfileName = (value: string | undefined | null) => {
  const normalized = value?.trim().toLowerCase().replace(/_/g, '-')
  return normalized && normalized.length > 0 ? normalized : undefined
}

export const resolveJangarRuntimeProfile = (
  env: Record<string, string | undefined> = process.env,
): JangarRuntimeProfile => {
  const requested = normalizeProfileName(env.JANGAR_SERVER_PROFILE)
  return requested === 'vite-dev-api'
    ? JANGAR_RUNTIME_PROFILES.viteDevApi
    : requested === 'test'
      ? JANGAR_RUNTIME_PROFILES.test
      : JANGAR_RUNTIME_PROFILES.httpServer
}
