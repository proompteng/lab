import { Webhooks } from '@octokit/webhooks'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  approvalObjectKey,
  approvalServiceName,
  approvalSignaturePayload,
  riskSignaturePayload,
  type ApprovalCommand,
  type PullRequestTarget,
} from './contracts'
import { startGithubFixture } from './github.integration.test-support'
import { enqueueApproval, enqueueRiskReview } from './ingress'
import { handleReadinessEvent } from '@/webhooks/github/events/pull-request'

const enabled = process.env.FROUSSARD_RESTATE_INTEGRATION === '1'
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000 }).trim()
const serviceRoot = fileURLToPath(new URL('../..', import.meta.url))
const restateImage =
  'docker.restate.dev/restatedev/restate:1.8.1@sha256:cd5ee1abb1b3f91e813e327a024779280938aaff991ccdc5b241a3a3a4bddce1'
type Worker = { process: ChildProcess; port: number; output: string[] }

describe.skipIf(!enabled)('real Restate approval ownership', () => {
  const container = `froussard-approval-${randomUUID()}`
  const signer = new Webhooks({ secret: 'test-webhook-secret' })
  let directory = ''
  let admin = ''
  let ingress = ''
  let github: Awaited<ReturnType<typeof startGithubFixture>>
  let workers: Worker[] = []
  let proxy: Server
  let proxyPort = 0
  let nextWorker = 0
  let number = 1000
  let containerCreated = false

  const waitForRestate = async () => {
    admin = `http://127.0.0.1:${docker('port', container, '9070/tcp').split(':').at(-1)}`
    ingress = `http://127.0.0.1:${docker('port', container, '8080/tcp').split(':').at(-1)}`
    const deadline = Date.now() + 60_000
    let lastError = ''
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${admin}/services`, { signal: AbortSignal.timeout(1000) })
        if (response.ok) return
        lastError = `HTTP ${response.status}: ${await response.text()}`
      } catch (error) {
        lastError = String(error)
      }
      await pause(100)
    }
    throw new Error(`Restate admin did not start: ${lastError}; ${docker('logs', '--tail', '30', container)}`)
  }
  const startWorkers = async () => {
    for (let i = 0; i < 2; i++) {
      const child = spawn('bun', ['src/approvals/integration-worker.test-support.ts'], {
        cwd: serviceRoot,
        env: { ...process.env, FROUSSARD_TEST_GITHUB_URL: github.origin },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const output: string[] = []
      const port = await new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`SDK worker did not start: ${output.join('\n')}`)), 10_000)
        if (!child.stdout || !child.stderr) return reject(new Error('SDK worker output missing'))
        createInterface({ input: child.stdout }).on('line', (line) => {
          output.push(line)
          try {
            const candidate: unknown = JSON.parse(line)
            if (
              typeof candidate === 'object' &&
              candidate !== null &&
              'port' in candidate &&
              typeof candidate.port === 'number'
            ) {
              clearTimeout(timeout)
              resolve(candidate.port)
            }
          } catch {}
        })
        child.stderr.on('data', (chunk: Buffer) => output.push(chunk.toString()))
        child.once('exit', (code) => {
          clearTimeout(timeout)
          reject(new Error(`SDK worker exited ${code}: ${output.join('\n')}`))
        })
      })
      workers.push({ process: child, port, output })
    }
  }
  const stopWorkers = async () => {
    const previous = workers
    workers = []
    await Promise.all(
      previous.map(
        (worker) =>
          new Promise<void>((resolve) => {
            if (worker.process.exitCode !== null || worker.process.signalCode !== null) return resolve()
            worker.process.once('exit', () => resolve())
            worker.process.kill('SIGKILL')
          }),
      ),
    )
  }
  const command = (deliveryId = randomUUID()): ApprovalCommand => ({
    repositoryFullName: 'proompteng/lab',
    pullNumber: number,
    deliveryId,
  })
  const schedule = async (
    input: ApprovalCommand,
    options: { key?: string; signature?: string; assess?: boolean; method?: 'approve' | 'reconcile' } = {},
  ) => {
    const body = JSON.stringify({
      ...input,
      signature:
        options.signature ??
        (await signer.sign(options.assess ? riskSignaturePayload(input) : approvalSignaturePayload(input))),
    })
    const deadline = Date.now() + 100_000
    let lastError = ''
    while (Date.now() < deadline) {
      try {
        const key = encodeURIComponent(options.key ?? approvalObjectKey(input))
        const method = options.method ?? 'approve'
        const url = options.assess
          ? `${ingress}/FroussardRiskReviews/${key}/assess`
          : `${ingress}/${approvalServiceName}/${key}/${method}`
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': input.deliveryId },
          body,
          signal: AbortSignal.timeout(15_000),
        })
        if (response.status < 500) return { status: response.status, body: await response.json() }
        lastError = `HTTP ${response.status}: ${await response.text()}`
      } catch (error) {
        lastError = String(error)
      }
      await pause(100)
    }
    throw new Error(
      `Approval request did not complete: ${lastError}; fixture errors: ${github.errors.join('; ')}; SDK: ${workers
        .flatMap((w) => w.output)
        .slice(-12)
        .join('\n')}`,
    )
  }
  const attachReconcile = async (objectKey: string, reconcileKey: string) => {
    const deadline = Date.now() + 100_000
    let lastError = ''
    while (Date.now() < deadline) {
      try {
        const url = `${ingress}/restate/invocation/${approvalServiceName}/${encodeURIComponent(objectKey)}/reconcile/${encodeURIComponent(reconcileKey)}/attach`
        const response = await fetch(url, {
          method: 'GET',
          signal: AbortSignal.timeout(15_000),
        })
        if (response.status < 500 && response.status !== 404) {
          return { status: response.status, body: await response.json() }
        }
        lastError = `HTTP ${response.status}: ${await response.text()}`
      } catch (error) {
        lastError = String(error)
      }
      await pause(100)
    }
    throw new Error(
      `Approval reconciliation did not complete: ${lastError}; fixture errors: ${github.errors.join('; ')}; SDK: ${workers
        .flatMap((w) => w.output)
        .slice(-12)
        .join('\n')}`,
    )
  }
  const call = async (input: ApprovalCommand, options: { key?: string; signature?: string; assess?: boolean } = {}) => {
    const response = await schedule(input, options)
    if (options.assess || response.status !== 200) return response
    const reconcileKey = (response.body as { reconcileKey?: string }).reconcileKey
    if (!reconcileKey) return response
    return attachReconcile(options.key ?? approvalObjectKey(input), reconcileKey)
  }

  const review = () => call(command(), { assess: true })

  beforeAll(async () => {
    try {
      docker('image', 'inspect', restateImage)
    } catch {
      execFileSync('docker', ['pull', restateImage], { encoding: 'utf8', timeout: 120_000 })
    }
    directory = await mkdtemp(join(tmpdir(), 'froussard-restate-'))
    const data = join(directory, 'data')
    await mkdir(data, { mode: 0o700 })
    const gateway = process.platform === 'linux' ? ['--add-host', 'host.docker.internal:host-gateway'] : []
    docker(
      'run',
      '--detach',
      '--name',
      container,
      '--label',
      'codex.froussard-approval-test=true',
      '--user',
      `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      '--memory',
      '2g',
      '--cpus',
      '2',
      '--mount',
      `type=bind,source=${data},target=/restate-data`,
      '--tmpfs',
      '/tmp:rw,size=128m,mode=1777',
      '--env',
      'RESTATE_ROCKSDB_TOTAL_MEMORY_SIZE=256 MiB',
      '--env',
      'RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT=0s',
      '-p',
      '127.0.0.1::9070',
      '-p',
      '127.0.0.1::8080',
      ...gateway,
      restateImage,
      '--base-dir',
      '/restate-data',
      '--listen-mode',
      'tcp',
      '--default-num-partitions',
      '1',
      '--log-format',
      'compact',
    )
    containerCreated = true
    await waitForRestate()
  }, 180_000)

  beforeEach(async () => {
    number++
    github = await startGithubFixture()
    await startWorkers()
    proxy = createServer((request, response) => {
      const worker = workers[nextWorker++ % Math.max(1, workers.length)]
      if (!worker) {
        response.writeHead(503).end()
        return
      }
      const upstream = httpRequest(
        {
          hostname: '127.0.0.1',
          port: worker.port,
          path: request.url,
          method: request.method,
          headers: request.headers,
        },
        (result) => {
          response.writeHead(result.statusCode ?? 502, result.headers)
          result.on('error', () => response.destroy())
          result.pipe(response)
        },
      )
      upstream.on('error', () => {
        if (!response.headersSent) response.writeHead(503)
        response.end()
      })
      request.pipe(upstream)
      response.on('close', () => upstream.destroy())
    })
    await new Promise<void>((resolve) => proxy.listen(0, '0.0.0.0', resolve))
    const address = proxy.address()
    if (address === null || typeof address === 'string') throw new Error('Missing SDK proxy port')
    proxyPort = address.port
    const registration = await fetch(`${admin}/deployments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uri: `http://host.docker.internal:${proxyPort}`, use_http_11: true }),
    })
    if (!registration.ok)
      throw new Error(`SDK registration failed: ${registration.status} ${await registration.text()}`)
  }, 30_000)
  afterEach(async () => {
    await stopWorkers()
    if (proxy) {
      proxy.closeAllConnections()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
    if (github) {
      expect(github.errors).toEqual([])
      await github.stop()
    }
  })
  afterAll(async () => {
    try {
      if (containerCreated) {
        try {
          await writeFile(join(tmpdir(), `${container}.log`), docker('logs', container))
        } finally {
          docker('rm', '-f', container)
        }
      }
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true })
    }
  })

  it('approves with the original checks while an independent risk assessment is still running', async () => {
    const arrived = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    github.state.path = 'apps/catalog/src/items.ts'
    github.state.model = async () => {
      arrived.resolve()
      await release.promise
      return { risk: 'medium', findings: [] }
    }
    const pending = call(command(), { assess: true })
    try {
      await Promise.race([
        arrived.promise,
        pause(5000).then(() => {
          throw new Error('Reviewer did not start')
        }),
      ])
      const approved = await Promise.race([
        call(command()),
        pause(3000).then(() => ({ body: { status: 'WAITED_FOR_FLAMINGO' } })),
      ])
      expect(approved.body).toMatchObject({ status: 'APPROVED' })
      expect(github.state.approvalPosts).toBe(1)
      expect(github.state.feedback).toHaveLength(0)
    } finally {
      release.resolve()
      await pending
    }
    expect(github.state.feedback).toHaveLength(1)
    expect(github.state.feedback[0]).toContain('No issues found in 1 file.')
  }, 120_000)

  it('publishes findings once as a single edited PR comment without changing the approval decision', async () => {
    github.state.model = async (role) => ({
      risk: 'medium',
      findings:
        role === 'reliability' ? [{ file: 1, line: 1, kind: 'duplicate-effect', reason: 'Retry sends twice' }] : [],
    })
    const first = await review()
    expect(first.body).toMatchObject({ status: 'reviewed', risk: 'high', findings: 1 })
    const commentId = (first.body as { commentId?: number }).commentId
    expect(commentId).toBeGreaterThan(1000)
    expect((await review()).body).toMatchObject({ status: 'reviewed', risk: 'high', findings: 1, commentId })
    expect(github.state.assessments.sort()).toEqual(['correctness', 'reliability'])
    expect(github.state.draftPosts).toBe(0)
    expect(github.state.approvalPosts).toBe(0)
    expect(github.state.feedback).toHaveLength(1)
    expect(github.state.feedbackPosts).toBe(1)
    expect(github.state.feedbackEdits).toBe(0)
    expect(github.state.feedback[0]).toContain(github.state.head)
    expect(github.state.feedback[0]).toContain('1 issue found in 1 file.')
    expect(github.state.feedback[0]).toContain('coordinator.ts:1')
    expect(github.state.feedback[0]).toContain('twice')
    expect(github.state.feedback[0]).not.toContain('Retry sends twice')
    expect(github.state.feedback[0]).not.toMatch(/High risk|I found/)
    expect(github.state.confirmations).toBe(1)
    expect((await call(command())).body).toMatchObject({ status: 'APPROVED' })
    expect([...github.state.reviews.values()].map((r) => r.state)).toEqual(['APPROVED'])
    expect(github.state.approvalPosts).toBe(1)
    github.state.head = 'b'.repeat(40)
    github.state.model = async () => ({ risk: 'medium', findings: [] })
    expect((await review()).body).toMatchObject({ status: 'reviewed', findings: 0, commentId })
    expect(github.state.assessments).toHaveLength(4)
    expect(github.state.feedback).toHaveLength(1)
    expect(github.state.feedbackPosts).toBe(1)
    expect(github.state.feedbackEdits).toBe(1)
    expect(github.state.feedback[0]).toContain('b'.repeat(40))
    expect(github.state.feedback[0]).not.toContain('a'.repeat(40))
    expect(github.state.feedback[0]).toContain('No issues found in 1 file.')
    expect(github.state.feedback[0]).not.toMatch(/High risk|Medium risk|I found|correctness|reliability/)
    github.state.head = 'e'.repeat(40)
    expect((await review()).body).toMatchObject({ status: 'reviewed', findings: 0, commentId })
    expect(github.state.feedback).toHaveLength(1)
    expect(github.state.feedbackPosts).toBe(1)
    expect(github.state.feedbackEdits).toBe(2)
    expect(github.state.feedback[0]).toContain('e'.repeat(40))
    expect(github.state.approvalPosts).toBe(1)
  }, 120_000)

  it('runs critical specialists together, requires all three and ignores attempted downgrades', async () => {
    github.state.path = 'infra/permissions.yaml'
    const arrived = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    github.state.model = async () => {
      if (github.state.assessments.length === 3) arrived.resolve()
      await release.promise
      return { risk: 'low', findings: [] }
    }
    const pending = review()
    try {
      await Promise.race([
        arrived.promise,
        pause(10_000).then(() => {
          throw new Error('Specialists were not started together')
        }),
      ])
      expect(github.state.assessments.sort()).toEqual(['adversarial', 'correctness', 'reliability'])
      expect(github.state.draftPosts).toBe(0)
    } finally {
      release.resolve()
    }
    expect((await pending).body).toMatchObject({ status: 'reviewed', risk: 'critical' })
    expect(github.state.feedback[0]).toContain('No issues found in 1 file.')
    expect(github.state.feedback[0]).not.toMatch(
      /Critical risk|I found|correctness|reliability|security|infra\/permissions\.yaml/,
    )
    expect(github.state.approvalPosts).toBe(0)
  }, 120_000)

  it('discards a stale finding when the head moves during inference', async () => {
    github.state.path = 'src/worker.ts'
    github.state.model = async () => {
      github.state.head = 'b'.repeat(40)
      return { risk: 'medium', findings: [{ file: 1, line: 1, kind: 'incorrect-result', reason: 'old issue' }] }
    }
    expect((await review()).body).toMatchObject({ status: 'skipped' })
    expect(github.state.feedback).toHaveLength(0)
    expect(github.state.draftPosts).toBe(0)
    github.state.model = async () => ({ risk: 'medium', findings: [] })
    expect((await review()).body).toMatchObject({ status: 'reviewed' })
    expect(github.state.compareCount).toBe(2)
  }, 120_000)

  it('keeps other repositories out of internal inference', async () => {
    const outside = { ...command(), repositoryFullName: 'owner/other' }
    expect((await call(outside, { assess: true })).status).toBe(403)
    expect((await call(outside)).body).toMatchObject({ status: 'APPROVED' })
    expect(github.state.compareCount).toBe(0)
    expect(github.state.assessments).toEqual([])
  }, 120_000)

  it('escalates a medium change and waits for every reviewer while the existing checks are pending', async () => {
    github.state.path = 'apps/sample/src/worker.ts'
    github.state.ci = 'queued'
    github.state.codeReviewReady = false
    github.state.model = async (role) => ({ risk: role === 'correctness' ? 'critical' : 'low', findings: [] })
    expect((await review()).body).toMatchObject({ status: 'reviewed', risk: 'critical' })
    expect(github.state.feedback).toHaveLength(1)
    expect(github.state.feedback[0]).toContain('No issues found in 1 file.')
    expect(github.state.feedback[0]).not.toContain('Critical risk')
    expect((await call(command())).body).toMatchObject({ status: 'NOT_READY' })
    expect(github.state.assessments.sort()).toEqual(['adversarial', 'correctness', 'reliability'])
    github.state.ci = 'success'
    expect((await call(command())).body).toMatchObject({ status: 'NOT_READY' })
    expect(github.state.draftPosts).toBe(0)
    github.state.codeReviewReady = true
    expect((await call(command())).body).toMatchObject({ status: 'APPROVED' })
    expect(github.state.assessments).toHaveLength(3)
    expect(github.state.compareCount).toBe(1)
  }, 120_000)

  it('reviews code next to a screenshot and discloses the missing text diff on the PR', async () => {
    github.state.path = 'apps/catalog/src/items.ts'
    github.state.assets = ['screenshots/items.png']
    github.state.changedFiles = 2
    expect((await review()).body).toMatchObject({ status: 'reviewed', risk: 'medium', filesWithoutText: 1 })
    expect(github.state.assessments).toEqual(['correctness'])
    expect(github.state.feedback[0]).toContain('No issues found in 1 of 2 files.')
    expect(github.state.feedback[0]).toContain('No text diff for `items.png`.')
    expect(github.state.feedback[0]).not.toMatch(/Review incomplete|Medium risk|I found/)
    expect(github.state.approvalPosts).toBe(0)
    expect((await call(command())).body).toMatchObject({ status: 'APPROVED' })
  }, 120_000)

  it('keeps the existing gates for docs and never contacts Flamingo for them', async () => {
    github.state.path = 'docs/project.md'
    github.state.thumbsUp = false
    expect((await review()).body).toMatchObject({ status: 'reviewed', risk: 'low' })
    expect(github.state.feedback[0]).toContain('Checked file paths only (1 file).')
    expect(github.state.feedback[0]).not.toMatch(/Low risk|No issues found|I checked|Flamingo|;/)
    expect((await call(command())).body).toMatchObject({ status: 'NOT_READY' })
    github.state.thumbsUp = true
    expect((await call(command())).body).toMatchObject({ status: 'APPROVED' })
    expect(github.state.assessments).toEqual([])
  }, 120_000)

  it.each(['comparison', 'inference'] as const)(
    'reports unavailable %s, keeps approval independent and repairs the same comment',
    async (reason) => {
      github.state.path = 'src/worker.ts'
      const patch = github.state.patch
      if (reason === 'comparison') github.state.patch = ''
      else github.state.model = async () => null
      const incomplete = await review()
      expect(incomplete.body).toMatchObject({ status: 'unavailable', reason })
      const commentId = (incomplete.body as { commentId?: number }).commentId
      expect(github.state.assessments).toEqual(reason === 'comparison' ? [] : ['correctness', 'correctness'])
      expect(github.state.feedback[0]).toContain(
        reason === 'comparison'
          ? 'Review incomplete. Full diff unavailable.'
          : 'Review incomplete. Automated review unavailable.',
      )
      expect(github.state.feedback[0]).not.toMatch(/No issues found|Flamingo|;/)
      expect((await call(command())).body).toMatchObject({ status: 'APPROVED' })
      github.state.patch = patch
      github.state.model = async () => ({ risk: 'medium', findings: [] })
      expect((await review()).body).toMatchObject({ status: 'reviewed', commentId })
      expect(github.state.feedback).toHaveLength(1)
      expect(github.state.feedbackPosts).toBe(1)
      expect(github.state.feedbackEdits).toBe(1)
      expect(github.state.feedback[0]).toContain('No issues found in 1 file.')
      expect(github.state.approvalPosts).toBe(1)
    },
    120_000,
  )

  it('invalidates the cached receipt across A -> incomplete B -> force-push A so the single comment is repaired', async () => {
    const headA = github.state.head
    const headB = 'b'.repeat(40)
    const patch = github.state.patch

    const first = await review()
    expect(first.body).toMatchObject({ status: 'reviewed', findings: 0 })
    const commentId = (first.body as { commentId?: number }).commentId
    expect((await review()).body).toMatchObject({ status: 'reviewed', findings: 0, commentId })
    expect(github.state.compareCount).toBe(1)
    expect(github.state.feedbackPosts).toBe(1)
    expect(github.state.feedbackEdits).toBe(0)

    github.state.head = headB
    github.state.patch = ''
    expect((await review()).body).toMatchObject({ status: 'unavailable', reason: 'comparison', commentId })
    expect(github.state.feedback).toHaveLength(1)
    expect(github.state.feedbackPosts).toBe(1)
    expect(github.state.feedbackEdits).toBe(1)
    expect(github.state.feedback[0]).toContain(headB)
    expect(github.state.feedback[0]).toContain('Review incomplete. Full diff unavailable.')

    github.state.head = headA
    github.state.patch = patch
    expect((await review()).body).toMatchObject({ status: 'reviewed', findings: 0, commentId })
    expect(github.state.feedback).toHaveLength(1)
    expect(github.state.feedbackPosts).toBe(1)
    expect(github.state.feedbackEdits).toBe(2)
    expect(github.state.feedback[0]).toContain(headA)
    expect(github.state.feedback[0]).toContain('No issues found in 1 file.')
    expect(github.state.compareCount).toBe(3)

    expect((await review()).body).toMatchObject({ status: 'reviewed', findings: 0, commentId })
    expect(github.state.compareCount).toBe(3)
    expect(github.state.feedbackEdits).toBe(2)
  }, 120_000)

  it('reassesses a changed base without invalidating an approval on the same head', async () => {
    const first = await review()
    expect(first.body).toMatchObject({ status: 'reviewed' })
    const commentId = (first.body as { commentId?: number }).commentId
    github.state.afterDraft = async () => {
      github.state.base = 'd'.repeat(40)
    }
    expect((await call(command())).body).toMatchObject({ status: 'APPROVED' })
    expect((await review()).body).toMatchObject({ status: 'reviewed', commentId })
    expect(github.state.assessments).toHaveLength(4)
    expect(github.state.compareCount).toBe(2)
    expect(github.state.feedback).toHaveLength(1)
    expect(github.state.feedbackPosts).toBe(1)
    expect(github.state.feedbackEdits).toBe(1)
    expect(github.state.feedback[0]).toContain('d'.repeat(40))
    expect(github.state.approvalPosts).toBe(1)
  }, 120_000)

  it('retries only the advisory GitHub write on a temporary failure', async () => {
    github.state.advisoryFailures = 1
    const results = await Promise.all([review(), review(), review()])
    expect(results.every((r) => r.status === 200)).toBe(true)
    expect(github.state.feedback).toHaveLength(1)
    expect(github.state.feedbackPosts).toBe(1)
    expect(github.state.feedbackEdits).toBe(0)
    expect(github.state.compareCount).toBe(1)
    expect(github.state.assessments).toHaveLength(2)
    expect(github.state.approvalPosts).toBe(0)
  }, 120_000)

  it('submits one approval for concurrent completion deliveries across two SDK processes and stale review lists', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => call(command())))
    expect(results.every((result) => result.status === 200)).toBe(true)
    expect(github.state.approvalPosts).toBe(1)
    expect(github.state.draftPosts).toBe(1)
    expect(github.state.compareCount).toBe(0)
    expect(github.state.assessments).toHaveLength(0)
    expect([...github.state.reviews.values()].map((review) => review.state)).toEqual(['APPROVED'])
  }, 120_000)

  it('deduplicates each independent signed command on redelivery', async () => {
    const input = command()
    await Promise.all(
      [enqueueApproval, enqueueApproval, enqueueRiskReview, enqueueRiskReview].map((send) =>
        send({ command: input, ingressOrigin: ingress, sign: (text) => signer.sign(text) }),
      ),
    )
    expect((await call(input)).body).toMatchObject({ status: 'APPROVED' })
    expect((await call(input, { assess: true })).body).toMatchObject({ status: 'reviewed' })
    expect(github.state.feedback).toHaveLength(1)
    expect(github.state.draftPosts).toBe(1)
    expect(github.state.approvalPosts).toBe(1)
  }, 120_000)

  it.each(['draft', 'submit', 'feedback'] as const)(
    'recovers after a %s side effect loses its response and both SDK processes restart',
    async (stage) => {
      const reached = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const hook = async () => {
        reached.resolve()
        await release.promise
      }
      if (stage === 'feedback') {
        github.state.path = 'src/worker.ts'
        github.state.afterFeedback = hook
        github.state.model = async () => ({
          risk: 'medium',
          findings: [{ file: 1, line: 1, kind: 'lost-update', reason: 'lost write' }],
        })
      } else if (stage === 'draft') github.state.afterDraft = hook
      else github.state.afterSubmit = hook
      const pending = stage === 'feedback' ? review() : call(command())
      await Promise.race([
        reached.promise,
        pause(15_000).then(() => {
          throw new Error('GitHub side effect was not reached')
        }),
      ])
      await stopWorkers()
      github.state.afterDraft = async () => {}
      github.state.afterSubmit = async () => {}
      github.state.afterFeedback = async () => {}
      release.resolve()
      await startWorkers()
      const result = await pending
      expect(result.status).toBe(200)
      if (stage === 'feedback') {
        expect(result.body).toMatchObject({ status: 'reviewed', findings: 1 })
        expect(github.state.feedback).toHaveLength(1)
        expect(github.state.feedbackPosts).toBe(1)
        expect(github.state.feedbackEdits).toBe(0)
        expect(github.state.draftPosts).toBe(0)
        expect(github.state.approvalPosts).toBe(0)
        return
      }
      expect(github.state.approvalPosts).toBe(1)
      expect(github.state.draftPosts).toBe(1)
      expect((await call(command())).status).toBe(200)
      expect(github.state.approvalPosts).toBe(1)
    },
    120_000,
  )

  it('retains the checkpoint across an abrupt Restate server restart after GitHub accepted approval', async () => {
    const reached = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    github.state.afterSubmit = async () => {
      reached.resolve()
      await release.promise
    }
    const pending = call(command())
    await Promise.race([
      reached.promise,
      pause(15_000).then(() => {
        throw new Error('Approval was not reached')
      }),
    ])
    await stopWorkers()
    docker('kill', '--signal=KILL', container)
    github.state.afterSubmit = async () => {}
    release.resolve()
    docker('start', container)
    await waitForRestate()
    await startWorkers()
    expect((await pending).status).toBe(200)
    expect((await call(command())).status).toBe(200)
    expect(github.state.approvalPosts).toBe(1)
    expect(github.state.draftPosts).toBe(1)
  }, 120_000)

  it('rechecks CI after draft creation and reuses the draft when readiness returns', async () => {
    github.state.afterDraft = async () => {
      github.state.ci = 'failure'
    }
    expect((await call(command())).body).toMatchObject({ status: 'NOT_READY' })
    expect(github.state.approvalPosts).toBe(0)
    github.state.afterDraft = async () => {}
    github.state.ci = 'success'
    expect((await call(command())).body).toMatchObject({ status: 'APPROVED' })
    expect(github.state.draftPosts).toBe(1)
    expect(github.state.approvalPosts).toBe(1)
  }, 120_000)

  it('abandons an obsolete draft when the head changes and approves only the new head', async () => {
    github.state.afterDraft = async () => {
      github.state.head = 'b'.repeat(40)
    }
    expect((await call(command())).body).toMatchObject({ status: 'NOT_READY' })
    expect(github.state.approvalPosts).toBe(0)
    github.state.afterDraft = async () => {}
    expect((await call(command())).body).toMatchObject({ status: 'APPROVED' })
    expect(github.state.approvalPosts).toBe(1)
    expect([...github.state.reviews.values()]).toMatchObject([{ state: 'APPROVED', commit_id: 'b'.repeat(40) }])
  }, 120_000)

  it('replaces a deleted draft after readiness deferred submission', async () => {
    github.state.afterDraft = async () => {
      github.state.ci = 'failure'
    }
    expect((await call(command())).body).toMatchObject({ status: 'NOT_READY' })
    github.state.reviews.clear()
    github.state.afterDraft = async () => {}
    github.state.ci = 'success'
    expect((await call(command())).body).toMatchObject({ status: 'APPROVED' })
    expect(github.state.draftPosts).toBe(2)
    expect(github.state.approvalPosts).toBe(1)
  }, 120_000)

  it('coalesces a concurrent CI burst into one delayed readiness check, counts requests, and approves cleanly on completion', async () => {
    github.state.ci = 'in_progress'
    github.state.checkSuiteId = 10
    const burst = await Promise.all(Array.from({ length: 20 }, () => schedule(command())))
    expect(burst.every((result) => result.status === 200)).toBe(true)
    const keys = new Set(burst.map((result) => (result.body as { reconcileKey?: string }).reconcileKey))
    expect(keys.size).toBe(1)
    const [reconcileKey] = [...keys]
    if (!reconcileKey) throw new Error('Missing reconcileKey')
    expect(burst.filter((result) => (result.body as { status?: string }).status === 'SCHEDULED')).toHaveLength(1)
    expect(burst.filter((result) => (result.body as { status?: string }).status === 'COALESCED')).toHaveLength(19)

    const blocked = await attachReconcile(approvalObjectKey(command()), reconcileKey)
    expect(blocked.status).toBe(200)
    expect(blocked.body).toEqual({ status: 'NOT_READY' })
    expect(github.state.pullReads).toBe(1)
    expect(github.state.checkRunReads).toBe(1)
    expect(github.state.workflowRunReads).toBe(0)
    expect(github.state.statusReads).toBe(0)
    expect(github.state.reactionReads).toBe(0)
    expect(github.state.assessments).toEqual([])
    expect(github.state.approvalPosts).toBe(0)

    github.state.ci = 'success'
    const completionBurst = await Promise.all(Array.from({ length: 12 }, () => schedule(command())))
    const completionKeys = new Set(
      completionBurst.map((result) => (result.body as { reconcileKey?: string }).reconcileKey),
    )
    expect(completionKeys.size).toBe(1)
    const [completionKey] = [...completionKeys]
    if (!completionKey) throw new Error('Missing completion reconcileKey')
    const approved = await attachReconcile(approvalObjectKey(command()), completionKey)
    expect(approved.status).toBe(200)
    expect(approved.body).toMatchObject({ status: 'APPROVED' })
    expect(github.state.draftPosts).toBe(1)
    expect(github.state.approvalPosts).toBe(1)
    expect(github.state.workflowRunReads).toBe(0)
    expect(github.state.assessments).toEqual([])

    const beforePostApproval = github.state.requestCount
    const beforePostApprovalRest = github.state.restRequestCount
    const postBurst = await Promise.all(Array.from({ length: 8 }, () => schedule(command())))
    const postKeys = new Set(postBurst.map((result) => (result.body as { reconcileKey?: string }).reconcileKey))
    expect(postKeys.size).toBe(1)
    const [postKey] = [...postKeys]
    if (!postKey) throw new Error('Missing post-approval reconcileKey')
    const confirmed = await attachReconcile(approvalObjectKey(command()), postKey)
    expect(confirmed.status).toBe(200)
    expect(confirmed.body).toMatchObject({ status: 'APPROVED' })
    expect(github.state.draftPosts).toBe(1)
    expect(github.state.approvalPosts).toBe(1)
    expect(github.state.requestCount - beforePostApproval).toBe(2)
    expect(github.state.restRequestCount - beforePostApprovalRest).toBe(2)
  }, 120_000)

  it('matches the 32-failure + new-head-approval + 12-post-approval burst benchmark and reapproves after dismissal', async () => {
    github.state.ci = 'failure'
    const failBurst = await Promise.all(Array.from({ length: 32 }, () => schedule(command())))
    expect(failBurst.every((result) => result.status === 200)).toBe(true)
    const failKeys = new Set(failBurst.map((result) => (result.body as { reconcileKey?: string }).reconcileKey))
    expect(failKeys.size).toBe(1)
    const [failKey] = [...failKeys]
    if (!failKey) throw new Error('Missing fail reconcileKey')
    expect((await attachReconcile(approvalObjectKey(command()), failKey)).body).toEqual({ status: 'NOT_READY' })
    expect(github.state.requestCount).toBe(3)
    expect(github.state.restRequestCount).toBe(2)

    github.state.head = 'b'.repeat(40)
    github.state.ci = 'success'
    expect((await call(command())).body).toMatchObject({ status: 'APPROVED', reviewId: 1 })
    expect(github.state.approvalPosts).toBe(1)

    const beforePost = github.state.requestCount
    const beforePostRest = github.state.restRequestCount
    const postBurst = await Promise.all(Array.from({ length: 12 }, () => schedule(command())))
    const postKeys = new Set(postBurst.map((result) => (result.body as { reconcileKey?: string }).reconcileKey))
    expect(postKeys.size).toBe(1)
    const [postKey] = [...postKeys]
    if (!postKey) throw new Error('Missing post reconcileKey')
    expect((await attachReconcile(approvalObjectKey(command()), postKey)).body).toMatchObject({
      status: 'APPROVED',
      reviewId: 1,
    })
    expect(github.state.requestCount - beforePost).toBe(2)
    expect(github.state.restRequestCount - beforePostRest).toBe(2)
    expect(github.state.requestCount).toBe(27)
    expect(github.state.restRequestCount).toBe(24)

    // Three separate same-head confirmations (non-overlapping windows) reuse the live-validated checkpoint (2 REST each).
    const beforeSpaced = github.state.requestCount
    const beforeSpacedGql = github.state.graphqlReads
    for (let i = 0; i < 3; i++) {
      expect((await call(command())).body).toMatchObject({ status: 'APPROVED', reviewId: 1 })
    }
    expect(github.state.requestCount - beforeSpaced).toBe(6)
    expect(github.state.graphqlReads - beforeSpacedGql).toBe(0)

    // Dismissing the approval on the same head forces full readiness and submits a replacement approval.
    const existing = github.state.reviews.get(1)
    if (!existing) throw new Error('Missing approved review')
    existing.state = 'DISMISSED'
    expect((await call(command())).body).toMatchObject({ status: 'APPROVED', reviewId: 2 })
    expect(github.state.approvalPosts).toBe(2)
    expect(github.state.reviews.get(2)).toMatchObject({ state: 'APPROVED', commit_id: 'b'.repeat(40) })

    // Pushing a new head after approval forces full readiness and approves the new head.
    github.state.head = 'd'.repeat(40)
    expect((await call(command())).body).toMatchObject({ status: 'APPROVED', reviewId: 3 })
    expect(github.state.approvalPosts).toBe(3)
    expect(github.state.reviews.get(3)).toMatchObject({ state: 'APPROVED', commit_id: 'd'.repeat(40) })
  }, 120_000)

  it('reconciles a new push or last event that races an in-flight GitHub read', async () => {
    const inCheckRead = Promise.withResolvers<void>()
    const releaseCheckRead = Promise.withResolvers<void>()
    github.state.head = 'a'.repeat(40)
    github.state.ci = 'in_progress'
    github.state.beforeCheckRunsRead = async () => {
      github.state.beforeCheckRunsRead = async () => {}
      inCheckRead.resolve()
      await releaseCheckRead.promise
    }

    const first = call(command())
    await Promise.race([
      inCheckRead.promise,
      pause(15_000).then(() => {
        throw new Error('First check read was not reached')
      }),
    ])

    // While reconcile #1 is blocked mid-read on stale head 'a' + in_progress CI, push head 'b' with green CI.
    github.state.head = 'b'.repeat(40)
    github.state.ci = 'success'
    const racing = schedule(command())
    await pause(100)
    releaseCheckRead.resolve()

    expect((await first).body).toEqual({ status: 'NOT_READY' })
    const scheduled = await racing
    expect(scheduled.status).toBe(200)
    expect(scheduled.body).toMatchObject({ status: 'SCHEDULED' })
    const secondKey = (scheduled.body as { reconcileKey?: string }).reconcileKey
    if (!secondKey) throw new Error('Missing second reconcileKey')
    const approved = await attachReconcile(approvalObjectKey(command()), secondKey)
    expect(approved.status).toBe(200)
    expect(approved.body).toMatchObject({ status: 'APPROVED' })
    expect(github.state.approvalPosts).toBe(1)
    expect([...github.state.reviews.values()]).toMatchObject([{ state: 'APPROVED', commit_id: 'b'.repeat(40) }])
  }, 120_000)

  it('preserves a scheduled coalesced reconciliation across abrupt SDK and Restate restarts before the delay expires', async () => {
    const burst = await Promise.all(Array.from({ length: 6 }, () => schedule(command())))
    expect(burst.every((result) => result.status === 200)).toBe(true)
    const reconcileKey = (burst[0]?.body as { reconcileKey?: string } | undefined)?.reconcileKey
    if (!reconcileKey) throw new Error('Missing reconcileKey')

    await stopWorkers()
    docker('kill', '--signal=KILL', container)
    docker('start', container)
    await waitForRestate()
    await startWorkers()

    const approved = await attachReconcile(approvalObjectKey(command()), reconcileKey)
    expect(approved.status).toBe(200)
    expect(approved.body).toMatchObject({ status: 'APPROVED' })
    expect(github.state.draftPosts).toBe(1)
    expect(github.state.approvalPosts).toBe(1)
  }, 120_000)

  it('approves on a trailing cancelled check_suite webhook after an earlier stale readiness read blocked', async () => {
    const deliverCheckWebhook = (eventName: 'check_run' | 'check_suite', parsedPayload: unknown, deliveryId: string) =>
      handleReadinessEvent({
        eventName,
        actionValue: 'completed',
        parsedPayload,
        headers: {},
        deliveryId,
        config: { github: { token: 'test-token', apiBaseUrl: github.origin, userAgent: 'froussard-test' } } as never,
        executionContext: {
          enqueueApproval: (target: PullRequestTarget) =>
            enqueueApproval({
              command: { ...target, deliveryId },
              ingressOrigin: ingress,
              sign: (text) => signer.sign(text),
            }),
          enqueueRiskReview: async () => {
            throw new Error('Check webhook must not trigger risk review')
          },
        } as never,
      })

    // First delivery (check_run success) arrives before GitHub check-runs reflects the passing retry.
    github.state.checkRuns = [
      { name: 'CI', status: 'completed', conclusion: 'cancelled', check_suite: { id: 41 } },
      { name: 'CI', status: 'in_progress', conclusion: null, check_suite: { id: 42 } },
    ]
    github.state.workflowRuns = [
      { check_suite_id: 41, workflow_id: 10, run_number: 41, event: 'pull_request', head_branch: 'feature' },
      { check_suite_id: 42, workflow_id: 10, run_number: 42, event: 'pull_request', head_branch: 'feature' },
    ]
    const firstId = randomUUID()
    await deliverCheckWebhook(
      'check_run',
      {
        repository: { full_name: 'proompteng/lab' },
        check_run: { head_sha: github.state.head, conclusion: 'success', pull_requests: [{ number }] },
      },
      firstId,
    )
    expect((await call(command(firstId))).body).toEqual({ status: 'NOT_READY' })
    expect(github.state.approvalPosts).toBe(0)

    // Current GitHub state now shows suite 42 passed while the only later delivery is check_suite cancelled for suite 41.
    github.state.checkRuns = [
      { name: 'CI', status: 'completed', conclusion: 'cancelled', check_suite: { id: 41 } },
      { name: 'CI', status: 'completed', conclusion: 'success', check_suite: { id: 42 } },
    ]
    const secondId = randomUUID()
    await deliverCheckWebhook(
      'check_suite',
      {
        repository: { full_name: 'proompteng/lab' },
        check_suite: { head_sha: github.state.head, conclusion: 'cancelled', pull_requests: [{ number }] },
      },
      secondId,
    )
    expect((await call(command(secondId))).body).toMatchObject({ status: 'APPROVED' })
    expect(github.state.workflowRunReads).toBe(3)
    expect(github.state.draftPosts).toBe(1)
    expect(github.state.approvalPosts).toBe(1)
  }, 120_000)

  it('rejects forged commands and commands sent to a different PR key', async () => {
    expect((await call(command(), { signature: 'sha256=' + '0'.repeat(64) })).status).toBe(403)
    expect((await call(command(), { key: 'owner/repo#999' })).status).toBe(403)
    expect((await schedule(command(), { method: 'reconcile', signature: 'sha256=' + '0'.repeat(64) })).status).toBe(403)
    expect((await schedule(command(), { method: 'reconcile', key: 'owner/repo#999' })).status).toBe(403)
    expect((await call(command(), { assess: true, signature: 'sha256=' + '0'.repeat(64) })).status).toBe(403)
    const input = command()
    expect((await call(input, { signature: await signer.sign(riskSignaturePayload(input)) })).status).toBe(403)
    expect(
      (await call(input, { assess: true, signature: await signer.sign(approvalSignaturePayload(input)) })).status,
    ).toBe(403)
    expect(github.state.requestCount).toBe(0)
  }, 120_000)
})
