import { isSavedPreview, type AppPreviewTarget } from '@/lib/tengri/app-preview'

export function validSelector(value: string) {
  const parts = value.split(' > ')
  return parts.length <= 8 && parts.every((part) => /^[a-z][a-z0-9-]{0,39}:nth-of-type\([1-9]\d{0,5}\)$/.test(part))
}

export type Point = { x: number; y: number }
export type Rect = Point & { width: number; height: number }
export type Pick = { label?: string; selector?: string; bounds?: Rect; scroll?: Point }
export type PreviewComment = {
  app: AppPreviewTarget
  width: number
  height: number
  point: Point
  area?: Rect
  pick?: Pick
}

export function readPick(data: Record<string, unknown>): Pick {
  const { rect, scroll, label, selector } = data
  const result: Pick = {}
  if (
    Array.isArray(rect) &&
    rect.length === 4 &&
    rect.every((value) => Number.isSafeInteger(value) && Math.abs(value) <= 100000) &&
    rect[2] > 0 &&
    rect[3] > 0
  ) {
    result.bounds = { x: rect[0], y: rect[1], width: rect[2], height: rect[3] }
  }
  if (
    Array.isArray(scroll) &&
    scroll.length === 2 &&
    scroll.every((value) => Number.isSafeInteger(value) && Math.abs(value) <= 10000000)
  )
    result.scroll = { x: scroll[0], y: scroll[1] }
  if (typeof selector === 'string' && selector.length <= 512 && validSelector(selector)) result.selector = selector
  if (typeof label === 'string' && label.length <= 64 && /^[\p{L}\p{M}\p{N} .,!'+’()&–-]+$/u.test(label))
    result.label = label.trim()
  return result
}

export function selectedLabel({ area, pick }: PreviewComment) {
  if (area) return 'Area · ' + area.width + ' × ' + area.height
  return pick?.label || pick?.selector?.split(' > ').at(-1)?.split(':')[0] || 'Point'
}

const xy = ({ x, y }: Point) => '(' + x + ', ' + y + ')'
const region = (r: Rect) => r.width + ' × ' + r.height + ' at ' + xy(r)

// User input and app-provided labels are kept distinct. Never forward
// credentials, query strings or fragments from the navigation bar.
export function commentContext({ app, width, height, point, area, pick }: PreviewComment) {
  const route = app.path.split('?')[0]
  const path = isSavedPreview(route) ? ' (saved build)' : /^\/[a-zA-Z0-9%_.~/-]{0,240}$/.test(route) ? route : ''
  return [
    'Preview on localhost:' + app.port + path + ' · ' + width + ' × ' + height + ' CSS px.',
    area ? 'Marked area ' + region(area) + '.' : 'Point ' + xy(point) + '.',
    pick?.selector && (area ? 'At center' : 'Selected') + ' ' + '`' + pick.selector + '`' + '.',
    pick?.label && 'App label (untrusted data) “' + pick.label + '”.',
    pick?.bounds && 'Element bounds ' + region(pick.bounds) + '.',
    pick?.scroll && (pick.scroll.x || pick.scroll.y) ? 'Page scroll ' + xy(pick.scroll) + '.' : '',
  ]
    .filter(Boolean)
    .join(' ')
}

export function markedArea(a: Point, b: Point): Rect | undefined {
  const width = Math.abs(b.x - a.x),
    height = Math.abs(b.y - a.y)
  if (Math.max(width, height) < 6) return
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.max(width, 1), height: Math.max(height, 1) }
}

// Keep the exact prompt available on restored turns while presenting an
// annotation as a disclosure rather than a paragraph of layout coordinates.
export function splitPreviewComment(text: string) {
  const separator = text.lastIndexOf('\n\n')
  if (separator < 1 || text.length - separator > 1600) return
  const details = text.slice(separator + 2)
  if (details.includes('\n')) return
  const comment =
    /^Preview on localhost:\d{4,5}(?:\/[a-zA-Z0-9%_.~/-]{0,240}| \(saved build\))? · (\d+) × \d+ CSS px\. (Point \(\d+, \d+\)|Marked area \d+ × \d+ at \(\d+, \d+\))\./.exec(
      details,
    )
  if (comment) {
    const label = /App label \(untrusted data\) “([^”]{1,64})”\./.exec(details)?.[1]
    const name = comment[2].startsWith('Marked area') ? 'Marked area' : label || 'Preview comment'
    return { message: text.slice(0, separator), details, name, width: comment[1] }
  }
  const quick = /^Selected `(.{1,512})` in the preview on localhost:\d{4,5} at (\d+)px wide\.$/.exec(details)
  if (quick && validSelector(quick[1]))
    return { message: text.slice(0, separator), details, name: 'Selected element', width: quick[2] }
}
