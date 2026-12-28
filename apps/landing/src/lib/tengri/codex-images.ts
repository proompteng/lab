export const MAX_CODEX_IMAGES = 4
export const MAX_CODEX_IMAGE_BYTES = 4 * 1024 * 1024
export const MAX_CODEX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024
export const CODEX_IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
export type TengriCodexImage = { mediaType: (typeof CODEX_IMAGE_MEDIA_TYPES)[number]; data: string }
export type CodexImageItem = { turnId: string; itemId: string }

export function codexImageItem(turnId: unknown, itemId: unknown): CodexImageItem | undefined {
  const valid = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(id)
  return valid(turnId) && valid(itemId) ? { turnId, itemId } : undefined
}

export type CodexImageGeneration =
  | { status: 'generating' }
  | { status: 'completed'; path: string; imageItem?: CodexImageItem }
  | { status: 'failed'; message: string }
  | { status: 'unavailable' }

export function parseCodexGeneratedImagePath(value: string): { threadId: string; path: string } | null {
  let path: string
  try {
    path = decodeURIComponent(value)
  } catch {
    return null
  }
  const match =
    /^\/home\/nanoagent\/\.codex\/generated_images\/([a-zA-Z0-9_-]{1,160})\/([a-zA-Z0-9_-]{1,160})\.(png|jpe?g|webp)$/.exec(
      path,
    )
  return match ? { threadId: match[1], path } : null
}

export function codexGeneratedImageState(
  item: Record<string, unknown>,
  turnId?: string,
): CodexImageGeneration | undefined {
  if (item.type !== 'imageGeneration') return undefined
  if (item.status === 'failed') {
    const failure = item.failure
    const message =
      failure && typeof failure === 'object' && 'message' in failure && typeof failure.message === 'string'
        ? failure.message.slice(0, 1000)
        : 'Image generation failed.'
    return { status: 'failed', message }
  }
  if (item.status === 'in_progress' || item.status === 'inProgress') return { status: 'generating' }
  if (item.status !== 'completed') return { status: 'unavailable' }
  const path = typeof item.savedPath === 'string' ? item.savedPath : ''
  if (isWorkspaceImagePath(path)) return { status: 'completed', path }
  if (!parseCodexGeneratedImagePath(path)) return { status: 'unavailable' }
  return { status: 'completed', path, imageItem: codexImageItem(turnId, item.id) }
}

export function codexImageMatchesMediaType(mediaType: string, bytes: Uint8Array): boolean {
  if (mediaType === 'image/png') {
    return [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value)
  }
  if (mediaType === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
  if (mediaType === 'image/webp') {
    return (
      [82, 73, 70, 70].every((value, index) => bytes[index] === value) &&
      [87, 69, 66, 80].every((value, index) => bytes[index + 8] === value)
    )
  }
  return false
}

export async function readCodexImage(file: File): Promise<TengriCodexImage> {
  const mediaType = CODEX_IMAGE_MEDIA_TYPES.find((type) => type === file.type)
  if (!mediaType) throw new Error('Paste a PNG, JPEG, or WebP image.')
  if (!file.size || file.size > MAX_CODEX_IMAGE_BYTES) throw new Error('Each image must be at most 4 MiB.')
  if (!codexImageMatchesMediaType(mediaType, new Uint8Array(await file.slice(0, 16).arrayBuffer()))) {
    throw new Error('The pasted image does not match its image format.')
  }
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('The image could not be read. Paste it again.'))
    reader.onload = () =>
      typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('The image could not be read.'))
    reader.readAsDataURL(file)
  })
  return { mediaType, data: url.slice(url.indexOf(',') + 1) }
}

export function codexImageUrl(image: TengriCodexImage): string {
  return `data:${image.mediaType};base64,${image.data}`
}

export function isCodexAttachmentPath(path: string): boolean {
  return /^\/workspace\/\.tengri-attachments\/(?:[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(png|jpe?g|webp)$/.test(
    path,
  )
}

export function codexMessageAttachments(text: string) {
  const paths: string[] = []
  const body = text
    .replace(/\[Local image: ([^\]\n]+)\]/g, (marker, path: string) => {
      if (!isCodexAttachmentPath(path) || paths.length >= MAX_CODEX_IMAGES) return marker
      paths.push(path)
      return ''
    })
    .trim()
  return { text: body, paths }
}

export function isWorkspaceImagePath(path: string): boolean {
  return (
    path.startsWith('/workspace/') &&
    path.length <= 4096 &&
    /\.(png|jpe?g|webp)$/i.test(path) &&
    ![...path].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) &&
    !/[?#\\]/.test(path) &&
    !path.split('/').some((part) => part === '..' || part === '.')
  )
}

export function codexOutputImagePaths(text: string): string[] {
  const candidate = text.trim().replace(/^View image: /, '')
  // Tool output is plain text. Markdown examples in source, logs, or command
  // arguments must not initiate image reads. Actual image outputs use a path;
  // assistant Markdown images are handled by the Markdown renderer instead.
  return isWorkspaceImagePath(candidate) ? [candidate] : []
}
