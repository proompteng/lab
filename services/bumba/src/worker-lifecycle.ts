import type { ConsumerState, GithubEventConsumer } from './event-consumer'

type WorkerPhase = 'starting' | 'aligning' | 'starting-consumer' | 'running' | 'draining' | 'stopped'
type Dependencies = {
  worker: { run(): Promise<void>; shutdown(): Promise<void> }
  align(signal: AbortSignal): Promise<unknown>
  consumer: GithubEventConsumer
}

export class WorkerLifecycle {
  #phase: WorkerPhase = 'starting'
  readonly #routing = new AbortController()
  readonly #stop = Promise.withResolvers<void>()

  get phase(): WorkerPhase {
    return this.#phase
  }

  drain = () => {
    if (this.#phase === 'stopped' || this.#phase === 'draining') return
    this.#phase = 'draining'
    this.#stop.resolve()
    this.#routing.abort()
  }

  health(consumer: ConsumerState, heartbeatFresh: boolean, temporalFresh: boolean) {
    const live = heartbeatFresh && this.#phase !== 'draining' && this.#phase !== 'stopped'
    return {
      live,
      ready: live && this.#phase === 'running' && temporalFresh && consumer !== 'stopped',
    }
  }

  async run({ worker, align, consumer }: Dependencies) {
    if (this.#phase !== 'starting') throw new Error('Worker lifecycle already started')
    this.#phase = 'aligning'
    try {
      const finished = worker.run().then(() => {
        if (this.#phase === 'aligning' || this.#phase === 'starting-consumer')
          throw new Error('Temporal worker stopped during startup')
      })
      const stopping = Promise.race([finished, this.#stop.promise]).finally(this.drain)
      const { signal } = this.#routing
      const alignment = align(signal).catch((error: unknown) => {
        if (!signal.aborted || error !== signal.reason) throw error
      })
      try {
        await Promise.race([alignment, stopping])
      } finally {
        await alignment
      }
      if (this.phase !== 'aligning') return await stopping
      this.#phase = 'starting-consumer'
      await consumer.start()
      if (this.#phase !== 'starting-consumer') return await stopping
      if (consumer.state() === 'stopped') throw new Error('GitHub event consumer did not start while it is required')
      this.#phase = 'running'
      await stopping
    } finally {
      this.drain()
      try {
        await consumer.stop()
      } finally {
        await worker.shutdown()
        this.#phase = 'stopped'
      }
    }
  }
}
