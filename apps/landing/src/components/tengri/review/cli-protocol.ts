import { reviewResponseLimit } from '@/lib/tengri/review-api'

export type GitHubCall = {
  endpoint: string
  method?: 'POST' | 'DELETE'
  body?: unknown
  revision?: { endpoint: string; sha: string }
}
export type GitHubResult = { data: unknown } | { error: string }

// Run only after the user chooses workspace GitHub. The login shell sees
// this same literal command for every request. No repository, path, review
// text or user ID is interpolated into shell source or saved in history.
// In raw mode the fixed reader takes data over stdin. ASCII RS/US cannot
// appear unescaped in JSON. Never ask gh to export its credentials.
export const githubCommand =
  String.raw`exec timeout 40 sh -c 'stty raw -echo || exit 1;
unset GH_DEBUG GH_FORCE_TTY;
export GH_PROMPT_DISABLED=1 GH_PAGER=cat NO_COLOR=1;
printf "\036ready\037";
IFS= read -r expected || exit 1;
viewer=$(gh api --hostname github.com user --jq .id 2>/dev/null) || { printf "\036login\037"; exit 1; };
[ "$viewer" = "$expected" ] || { printf "\036account\037"; exit 1; };
printf "\036connected\037";
while IFS=" " read -r verb endpoint base sha payload; do
  [ "$verb" = done ] && exit 0;
  if [ "$base" != "-" ]; then
    current=$(gh api --hostname github.com "$base" --jq .head.sha 2>/dev/null) || { printf "\036head\037"; exit 1; };
    [ "$current" = "$sha" ] || { printf "\036stale\037"; exit 1; };
  fi;
  if [ "$endpoint" = user ] && [ "$verb" = GET ]; then
    gh api --hostname github.com user --jq "{id: .id, login: .login}" 2>/dev/null;
  elif [ "$payload" = "-" ]; then
    gh api --hostname github.com --method "$verb" "$endpoint" 2>/dev/null;
  else
    printf "%s" "$payload" | base64 -d | gh api --hostname github.com --method "$verb" "$endpoint" --input - 2>/dev/null;
  fi;
  if [ "$?" = 0 ]; then printf "\036ok\037"; else printf "\036failed\037"; fi;
done'`.replaceAll('\n', ' ') + '\r'

// Validate the entire operation, including the REST method, before any
// terminal is opened. Nothing except these review resources can be sent.
function validCall(call: GitHubCall) {
  const { endpoint, method = 'GET', revision, body } = call
  if (endpoint.length > 2048 || /\s/.test(endpoint)) return false
  if (method === 'GET') {
    if (revision || body !== undefined) return false
    if (endpoint === 'user') return true
    if (
      /^search\/issues\?q=is%3Apr%20is%3Aopen%20(?:user-review-requested|team-review-requested-user|author)%3A[A-Za-z0-9_-]+&sort=updated&per_page=30&page=[1-9]\d?$/.test(
        endpoint,
      )
    )
      return true
  }
  const repo = /^repos\/[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}\/(.+)$/.exec(endpoint)
  if (!repo || endpoint.split('/').some((part) => part === '.' || part === '..')) return false
  const path = repo[1]
  if (method === 'GET') {
    if (/^(?:(?:pulls|issues)\/[1-9]\d*|git\/blobs\/[0-9a-f]{40})$/.test(path)) return true
    const paged = /^([^?]+)\?(state=open&sort=updated&)?per_page=100&page=(?:[1-9]|[12]\d|30)$/.exec(path)
    if (!paged) return false
    const [, collection, filter] = paged
    if (filter) return collection === 'pulls'
    return (
      collection === 'labels' ||
      /^pulls\/[1-9]\d*\/(?:files|comments)$/.test(collection) ||
      /^issues\/[1-9]\d*\/timeline$/.test(collection) ||
      /^commits\/[0-9a-f]{40}\/(?:check-runs|status)$/.test(collection)
    )
  }
  if (method === 'DELETE')
    return !revision && body === undefined && /^issues\/[1-9]\d*\/labels\/(?:[a-zA-Z0-9_.-]|%[\dA-F]{2})+$/.test(path)
  if (method !== 'POST' || !body) return false
  if (/^pulls\/[1-9]\d*\/(?:comments|reviews)$/.test(path))
    return (
      !!revision &&
      revision.endpoint === endpoint.slice(0, endpoint.lastIndexOf('/')) &&
      /^[0-9a-f]{40}$/.test(revision.sha)
    )
  return (
    !revision &&
    /^(?:issues\/[1-9]\d*\/(?:comments|labels|reactions)|(?:issues|pulls)\/comments\/[1-9]\d*\/reactions|pulls\/[1-9]\d*\/comments\/[1-9]\d*\/replies)$/.test(
      path,
    )
  )
}

export function cliInput(calls: GitHubCall[]) {
  if (!calls.length || calls.length > 4 || (calls.length > 1 && calls.some((c) => c.method)))
    throw new Error('Invalid review request.')
  return (
    calls
      .map((c) => {
        if (!validCall(c)) throw new Error('Invalid GitHub resource.')
        let payload = '-'
        if (c.body !== undefined) {
          const bytes = new TextEncoder().encode(JSON.stringify(c.body))
          if (bytes.length > 32_768) throw new Error('Shorten the comment before submitting it.')
          // Preserve UTF-8 without passing the entire comment as function arguments.
          let binary = ''
          for (const byte of bytes) binary += String.fromCharCode(byte)
          payload = btoa(binary)
        }
        return (
          [c.method ?? 'GET', c.endpoint, c.revision?.endpoint ?? '-', c.revision?.sha ?? '-', payload].join(' ') + '\n'
        )
      })
      .join('') + 'done\n'
  )
}

function result(value: string, ok: boolean): GitHubResult {
  const data: unknown = value.trim() ? JSON.parse(value) : null
  if (ok) return { data }
  // Display only the API's public error description. Never show process
  // output, shell startup text, headers, arguments or CLI diagnostics.
  if (data && typeof data === 'object' && 'message' in data && typeof data.message === 'string') {
    return { error: 'GitHub declined the request. ' + data.message.slice(0, 240) }
  }
  return { error: 'GitHub could not complete the request. Check repository access.' }
}

export class ReviewExchange {
  private fragments: string[] = []
  private decoder = new TextDecoder()
  private state: 'starting' | 'identifying' | 'receiving' = 'starting'
  private bytes = 0
  private items: GitHubResult[] = []
  private input: string
  constructor(
    private viewer: string,
    private calls: GitHubCall[],
    private send: (data: string) => void,
  ) {
    this.input = cliInput(calls)
    if (!/^[1-9]\d{0,19}$/.test(viewer)) throw new Error('Sign in to Tengri with GitHub first.')
  }
  receive(chunk: Uint8Array) {
    this.bytes += chunk.length
    if (this.bytes > reviewResponseLimit * this.calls.length + 65_536)
      throw new Error('This response is too large for Tengri. Open it on GitHub.')
    // Scan each byte just once, even for multi-megabyte file responses.
    const part = this.decoder.decode(chunk, { stream: true })
    let offset = 0
    for (;;) {
      const end = part.indexOf('\x1f', offset)
      if (end < 0) {
        if (offset < part.length) this.fragments.push(part.slice(offset))
        return
      }
      this.fragments.push(part.slice(offset, end))
      const frame = this.fragments.join('')
      this.fragments = []
      offset = end + 1
      const start = frame.lastIndexOf('\x1e')
      const token = frame.slice(start + 1)
      const value = frame.slice(0, start)
      if (this.state === 'starting') {
        if (start < 0 || token !== 'ready') continue
        this.state = 'identifying'
        this.send(this.viewer + '\n')
        continue
      }
      if (token === 'login')
        throw new Error('Open Terminal and run gh auth login to sign in to GitHub. Then try again.')
      if (token === 'account')
        throw new Error(
          'Your workspace is signed in to a different GitHub account. Switch to the account you use for Tengri, then try again.',
        )
      if (token === 'stale')
        throw new Error('New commits arrived. Refresh and check your feedback against the new diff before submitting.')
      if (token === 'head') throw new Error('Couldn’t verify the latest commit. Nothing was sent.')
      if (this.state === 'identifying' && token === 'connected') {
        this.state = 'receiving'
        this.send(this.input)
        continue
      }
      if (this.state !== 'receiving' || start < 0 || (token !== 'ok' && token !== 'failed'))
        throw new Error('Unexpected GitHub response.')
      try {
        this.items.push(result(value, token === 'ok'))
      } catch {
        throw new Error('Incomplete GitHub response. Refresh the pull request.')
      }
      if (this.items.length === this.calls.length) return this.items
    }
  }
}
