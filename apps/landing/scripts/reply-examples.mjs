// Sample history for the local desktop. The normal app and production image
// don't import this module or return these records.
import { fileSha, fixture, headSha, pr } from '../src/components/tengri/review/sample.fixture.ts'

const block = (value) => ['```tengri', JSON.stringify(value), '```'].join('\n')
const examples = [
  {
    id: 'preview-basics',
    title: 'Preview and publish',
    question: 'What’s the difference between previewing and publishing?',
    parts: [
      '## App previews and deploys\n\nPreview as many projects as you need in one conversation. Give each one a separate port and build folder. Use **Switch app** to choose what you see.',
      {
        type: 'cards',
        title: 'Where an app runs',
        items: [
          {
            title: 'Private preview',
            note: 'Try changes before sharing.',
            facts: [
              { label: 'Access', value: 'Workspace only' },
              { label: 'Source', value: 'Development server' },
              { label: 'Live edits', value: 'Yes', tone: 'positive' },
            ],
          },
          {
            title: 'Published site',
            note: 'The owner shares a compiled version.',
            facts: [
              { label: 'Access', value: 'Anyone with the link' },
              { label: 'Source', value: 'Static build' },
              { label: 'Live edits', value: 'After Update' },
            ],
          },
        ],
      },
      {
        type: 'timeline',
        title: 'From a draft to a live app',
        items: [
          { time: '01', label: 'Start the app', note: 'The agent opens the confirmed port beside your chat.' },
          {
            time: '02',
            label: 'Review the right version',
            note: 'Switch apps, try a phone width, then select an element or mark a region.',
          },
          { time: '03', label: 'Build', note: 'Keep a separate output folder and entry file for each project.' },
          { time: '04', label: 'Publish', note: 'Only the owner can share the prepared build.', tone: 'positive' },
          { time: '05', label: 'Update or unpublish', note: 'An update keeps the same link. Unpublishing revokes it.' },
        ],
      },
      {
        type: 'details',
        title: 'Publishing questions',
        items: [
          {
            label: 'Will a public site sleep?',
            text: 'A published static site stays online when the workspace sleeps.',
          },
          {
            label: 'Can I run a server on it?',
            text: 'A published static build contains files. An API needs its own service.',
          },
        ],
      },
      'A workspace can host **12 public sites** at once. The quota applies to published sites. A private preview takes no public slots.',
      {
        type: 'checklist',
        title: 'Before publishing',
        items: [
          { label: 'Confirm the selected app and path', done: true },
          { label: 'Check phone and desktop layouts' },
          { label: 'Review the compiled files for private content' },
          { label: 'Open the public link outside the workspace' },
        ],
      },
    ],
  },
  {
    id: 'build-review',
    title: 'Build report',
    question: 'How would a build report look in chat?',
    parts: [
      '## Example build report',
      {
        type: 'dashboard',
        title: 'Release overview',
        items: [
          {
            type: 'metrics',
            title: 'Static build',
            items: [
              { label: 'Bundle size', value: '2.4 MiB', note: '20% of the size limit' },
              { label: 'Build time', value: '12.8 s', note: '1.5 s faster', tone: 'positive' },
              { label: 'Smoke tests', value: '24 / 24', tone: 'positive' },
            ],
          },
          {
            type: 'chart',
            kind: 'area',
            title: 'Bundle size by build',
            labels: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'],
            series: [
              { label: 'JavaScript', values: [1.1, 1.5, 1.45, 1.66, 2.76, 2.54, 2.14, 2.26, 1.86, 1.7, 1.5, 1.6] },
              { label: 'Media', values: [0.9, 1.25, 1.1, 0.92, 1.2, 1.32, 0.95, 0.7, 0.75, 0.8, 0.81, 0.8] },
            ],
            unit: ' MiB',
          },
          {
            type: 'progress',
            title: 'Publishing limits',
            items: [
              { label: 'Files', value: 18, max: 128 },
              { label: 'Largest file', value: 1.6, max: 4, unit: ' MiB', note: 'Up to 4 MiB per file' },
              { label: 'Total size', value: 2.4, max: 12, unit: ' MiB', note: 'Up to 12 MiB per build' },
            ],
          },
        ],
        note: 'Local sample data. You can inspect the graph, switch to the table or download a CSV.',
      },
      {
        type: 'calculator',
        title: 'Will the build fit?',
        inputs: [
          { id: 'asset', label: 'Average asset size', value: 320, min: 64, max: 1024, step: 16, unit: ' KiB' },
          { id: 'count', label: 'Number of assets', value: 24, min: 1, max: 127, step: 1 },
        ],
        outputs: [
          { label: 'Total size', formula: 'asset*count/1024+0.25', digits: 2, unit: ' MiB' },
          { label: 'Remaining space', formula: '12-asset*count/1024-0.25', unit: ' MiB', digits: 2 },
        ],
        plot: 'count',
        note: 'Assumes a 256 KiB HTML file. A negative balance exceeds the 12 MiB total.',
      },
    ],
  },
  {
    id: 'response-tools',
    title: 'Interactive replies',
    question: 'Show me examples of interactive replies.',
    parts: [
      '## Local examples\n\nThese controls run in this view. They do not change a workspace or deploy a site.',
      {
        type: 'tabs',
        title: 'Viewport checks',
        items: [
          { type: 'metrics', title: 'Phone', items: [{ label: 'Viewport width', value: '390 px' }] },
          { type: 'metrics', title: 'Laptop', items: [{ label: 'Viewport width', value: '1440 px' }] },
        ],
      },
      {
        type: 'table',
        title: 'Asset sizes',
        columns: ['Name', 'Size (KiB)', 'Status'],
        rows: [
          ['index.html', 256, 'Ready'],
          ['style.css', 130, 'Ready'],
          ['bundle.js', 1680, 'Review'],
        ],
      },
      {
        type: 'form',
        title: 'Example export settings',
        fields: [
          { id: 'quality', kind: 'select', label: 'Quality', options: ['Draft', 'Full'], value: 'Full' },
          { id: 'retina', label: 'High resolution', kind: 'toggle', value: true },
          { id: 'size', kind: 'range', label: 'Width', min: 320, max: 1440, step: 10, value: 640, unit: ' px' },
        ],
      },
      {
        type: 'gantt',
        title: 'Sample roadmap',
        labels: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        items: [
          { label: 'Design', start: 0, end: 1 },
          { label: 'Build', start: 1, end: 3, tone: 'positive' },
          { label: 'Review', start: 3, end: 4 },
          { label: 'Launch', start: 4, end: 4, tone: 'warning' },
        ],
      },
      {
        type: 'map',
        title: 'Sample locations',
        items: [
          { label: 'Reykjavík', lat: 64.14, lon: -21.94 },
          { label: 'Lisbon', lat: 38.72, lon: -9.13 },
          { label: 'Kyoto', lat: 35.01, lon: 135.77 },
          { label: 'Sydney', lat: -33.86, lon: 151.2 },
        ],
      },
      {
        type: 'writing',
        title: 'Release notes',
        text: 'This version adds a compact layout and improves the tablet view.',
      },
      {
        type: 'quiz',
        title: 'Quick check',
        question: 'Which action keeps the current public link?',
        options: ['Publish a different app', 'Update this site', 'Unpublish and publish again'],
        answer: 1,
        explanation: 'Update replaces the build at the existing address.',
      },
    ],
  },
  {
    id: 'review-basics',
    title: 'Review a pull request',
    question: 'How do I review a change from chat?',
    parts: [
      'Open [Keep the horizon level](https://github.com/studio/sunrise/pull/42) to see the discussion and the failing check. In **Diff**, find the thread on line 5 of `src/view.ts` and expand the unchanged lines.',
      'This example runs locally. You can draft feedback and switch views without a GitHub connection. Your comments stay in the preview.',
    ],
  },
]

// Reuse the same read-only data as the browser tests. Never contact a
// repository or start a terminal when exploring a review in the inner desktop.
const review = fixture()
export function sampleReview(reads) {
  if (!Array.isArray(reads) || !reads.length || reads.length > 4) throw new Error('Invalid review request')
  return reads.map(({ pr: key, part, page = 1, sha }) => {
    const expectedSha = part === 'blob' ? fileSha : part === 'checks' || part === 'statuses' ? headSha : undefined
    if (
      key !== `${pr.owner}/${pr.repo}#${pr.number}` ||
      !Object.hasOwn(review, part) ||
      page !== 1 ||
      sha !== expectedSha
    )
      return { error: 'This local example contains only studio/sunrise#42. Use the outer desktop for other reviews.' }
    return { data: review[part] }
  })
}

// A small, read-only file tree to exercise the real reader with no filesystem access.
const project = new Map([
  ['/workspace/beacon-bay', null],
  ['/workspace/beacon-bay/src', null],
  [
    '/workspace/beacon-bay/README.md',
    '# Beacon Bay\n\nA local design example. The [light](/workspace/beacon-bay/src/light.ts) turns once every six seconds.\n\n## Controls\n\n- Drag to orbit the island.\n- Scroll to zoom.\n',
  ],
  [
    '/workspace/beacon-bay/index.html',
    '<!doctype html>\n<html lang="en">\n  <head>\n    <title>Beacon Bay</title>\n  </head>\n  <body>\n    <canvas id="sea"></canvas>\n  </body>\n</html>\n',
  ],
  [
    '/workspace/beacon-bay/src/light.ts',
    [
      '// A full revolution takes six seconds.',
      'export const light = {',
      "  name: 'North point',",
      "  color: '#ffe0a3',",
      '  period: 6000,',
      '} as const',
      '',
      'export function heading(time: number) {',
      '  const phase = (time % light.period) / light.period',
      '  return phase * Math.PI * 2',
      '}',
      '',
      'export function beam(time: number) {',
      '  const angle = heading(time)',
      '  return {',
      '    x: Math.sin(angle),',
      '    z: Math.cos(angle),',
      '  }',
      '}',
    ].join('\n'),
  ],
  ['/workspace/beacon-bay/src/style.css', 'body {\n  margin: 0;\n  background: #68a2ac;\n}'],
  ['/workspace/beacon-bay/package.json', '{\n  "name": "beacon-bay",\n  "private": true\n}\n'],
])
const entries = [...project].map(([path, content]) => ({
  path,
  name: path.split('/').at(-1),
  directory: content === null,
  size: content?.length ?? 0,
  modifiedAt: '2026-12-12T12:00:00Z',
}))
export function sampleFiles({ action, path, query }) {
  if (action === 'list-files')
    return { path, entries: entries.filter((entry) => entry.path.slice(0, entry.path.lastIndexOf('/')) === path) }
  if (action === 'search-files')
    return {
      entries: entries.filter((entry) => entry.name.toLowerCase().includes(String(query).toLowerCase())),
      truncated: false,
    }
  if (action === 'stat-file') return entries.find((entry) => entry.path === path)
  if (action === 'read-file' && project.get(path))
    return { content: project.get(path), path, contentType: 'text/plain' }
}

export const sampleThreads = examples.map(({ id, title }, i) => ({ id, title, updatedAt: Date.now() - i * 60000 }))

export function sampleHistory(threadId) {
  const example = examples.find((e) => e.id === threadId)
  if (!example) return null
  const turnId = 'example-turn'
  const text = example.parts.map((p) => (typeof p === 'string' ? p : block(p))).join('\n\n')
  const items = [
    { id: 'example-question', type: 'userMessage', content: [{ type: 'text', text: example.question }] },
    ...(example.id === 'preview-basics'
      ? [
          {
            id: 'example-change',
            type: 'fileChange',
            changes: [{ path: 'beacon-bay/src/light.ts', diff: '@@ -5 +5 @@\n-  period: 8000,\n+  period: 6000,' }],
          },
        ]
      : []),
    { id: 'example-reply', type: 'agentMessage', text },
  ]
  const record = (part, obj) => JSON.stringify({ type: 'page', part, eventSequence: 0, rawJson: JSON.stringify(obj) })
  return [
    record('thread', { thread: { id: threadId, historyMode: 'paginated', turns: [] } }),
    record('items', { data: items.map((item) => ({ turnId, item })), nextCursor: null }),
    record('turns', {
      data: [{ id: turnId, status: 'completed', items: [], itemsView: 'notLoaded' }],
      nextCursor: null,
    }),
    JSON.stringify({ type: 'complete' }),
    '',
  ].join('\n')
}

// This process has no user or workspace credentials. Restart it to reset the example library.
let builds = ['Beacon Bay', 'June, Bai & Cookie', 'Weather station'].map((name, index) => {
  const port = 5173 + index
  const appKey = String(index + 1).repeat(64)
  const revision = String(index + 4).repeat(64)
  return {
    build: {
      name,
      appKey,
      revision,
      sizeBytes: [783928, 2530957, 19083][index],
      files: ['index.html', 'assets/main.js', 'assets/style.css'],
    },
    registrationId: revision + '-' + port,
    port,
    path: '/',
    snapshot: '',
    modifiedAt: '2026-12-1' + (index + 1) + 'T12:00:00Z',
  }
})
function exampleSite({ build, modifiedAt }) {
  return {
    name: build.name,
    appKey: build.appKey,
    revision: build.revision,
    fileCount: build.files.length,
    sizeBytes: build.sizeBytes,
    url: 'https://' + build.name.toLowerCase().replace(/[^a-z]+/g, '-') + '.example.invalid/',
    version: crypto.randomUUID(),
    publishedAt: modifiedAt,
  }
}
let sites = [exampleSite(builds[0])]
export function sampleApps(data) {
  if (data.action === 'get-app-publications') {
    return {
      published: sites,
      prepared: null,
      saved: data.saved ? { entries: builds, nextCursor: '', unavailableCount: 0 } : undefined,
    }
  }
  if (
    data.action === 'delete-file' &&
    !data.recursive &&
    builds.some((item) => data.path === '/workspace/.tengri-previews/' + item.registrationId + '.json')
  ) {
    builds = builds.filter((item) => data.path !== '/workspace/.tengri-previews/' + item.registrationId + '.json')
    return {}
  }
  if (data.action === 'publish-app') {
    const record = builds.find(
      (item) => item.registrationId === data.registrationId && item.build.revision === data.revision,
    )
    if (!record || (sites.find((item) => item.appKey === record.build.appKey)?.version ?? '') !== data.expectedVersion)
      return
    const site = exampleSite(record)
    sites = [site, ...sites.filter((item) => item.appKey !== site.appKey)]
    return site
  }
  if (
    data.action === 'unpublish-app' &&
    sites.some((site) => site.appKey === data.appKey && site.version === data.expectedVersion)
  ) {
    sites = sites.filter((site) => site.appKey !== data.appKey)
    return {}
  }
}
