export type AppPreviewTarget = { port: number; path: string; fragment: string; registration?: string; navigate?: true }

const reservedPorts = new Set([8080, 8443, 13337, 13338, 13339])

export function appPreviewPort(port: number) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535 && !reservedPorts.has(port)
}

function hasControlCharacters(value: string) {
  return Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
}

export function appPreviewPath(value: string) {
  if (!value.startsWith('/') || value.includes('\\') || value.includes('#') || hasControlCharacters(value)) return false
  const { pathname } = new URL('http://localhost' + value)
  return !pathname.startsWith('//') && !pathname.startsWith('/_tengri/')
}

// This is a guest address, never an iframe source. The browser only navigates
// to the origin returned by the authenticated preview gateway.
export function parseAppAddress(input: string): AppPreviewTarget | null {
  const match = /^(?:(?:http:\/\/)?(?:localhost|127\.0\.0\.1):)?([1-9]\d{3,4})([/?#].*)?$/i.exec(input.trim())
  if (!match || !appPreviewPort(Number(match[1]))) return null
  const suffix = match[2] ?? '/'
  if (suffix.includes('\\') || hasControlCharacters(suffix)) return null
  const url = new URL('http://localhost' + suffix)
  const path = url.pathname + url.search
  if (path.length > 4096 || url.hash.length > 4096 || !appPreviewPath(path)) return null
  return { port: Number(match[1]), path, fragment: url.hash }
}

export function isSavedPreview(path: string) {
  return /^\/\.tengri-previews\/[a-f0-9]{64}\.html$/.test(path)
}

export function appAddress({ port, path, fragment }: AppPreviewTarget) {
  if (isSavedPreview(path)) return `localhost:${port}`
  return `localhost:${port}${path === '/' && !fragment ? '' : path}${fragment}`
}

// Never interpret prose, tool logs, model arguments or failed calls as URLs.
export function appPreviewResult(item: Record<string, unknown>): AppPreviewTarget | null {
  if (
    item.type !== 'mcpToolCall' ||
    item.server !== 'tengri_preview' ||
    (item.tool !== 'show_app' && item.tool !== 'navigate_app') ||
    item.status !== 'completed' ||
    item.error
  )
    return null
  const result = item.result
  if (
    !result ||
    typeof result !== 'object' ||
    !('structuredContent' in result) ||
    ('isError' in result && result.isError)
  )
    return null
  const data = result.structuredContent
  if (
    !data ||
    typeof data !== 'object' ||
    !('port' in data) ||
    typeof data.port !== 'number' ||
    !('path' in data) ||
    typeof data.path !== 'string' ||
    !data.path.startsWith('/') ||
    /[?#]/.test(data.path)
  )
    return null
  const target = parseAppAddress(`${data.port}${data.path}`)
  if (!target || target.path.startsWith('/.tengri-previews/')) return null
  if (item.tool === 'navigate_app') target.navigate = true
  if (
    'registration' in data &&
    typeof data.registration === 'string' &&
    /^[a-f0-9]{64}-[1-9]\d{3,4}$/.test(data.registration) &&
    data.registration.endsWith('-' + target.port)
  )
    target.registration = data.registration
  return target
}
