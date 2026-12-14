const root = '/workspace/Downloads/'

export function isDownloadPath(path: string) {
  return (
    path.startsWith(root) &&
    path.length <= 4096 &&
    new TextEncoder().encode(path).length <= 4096 &&
    !/[\\?#\p{Cc}\p{Cf}]/u.test(path) &&
    path
      .slice(root.length)
      .split('/')
      .every((part) => part.length > 0 && !part.startsWith('.'))
  )
}

export function artifactURL(agentId: string, path: string, inline = false) {
  const query = new URLSearchParams({ agentId, path })
  if (inline) query.set('media', '1')
  return '/api/tengri/artifacts?' + query
}

export function playableType(path: string) {
  switch (path.split('.').at(-1)?.toLowerCase()) {
    case 'mp4':
      return 'video/mp4'
    case 'webm':
      return 'video/webm'
    case 'mp3':
      return 'audio/mpeg'
    case 'm4a':
      return 'audio/mp4'
    case 'wav':
      return 'audio/wav'
    case 'ogg':
      return 'audio/ogg'
    default:
      return ''
  }
}
