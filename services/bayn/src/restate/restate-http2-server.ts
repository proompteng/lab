import type { Server as Http1Server } from 'node:http'
import type { Http2Server, ServerHttp2Session } from 'node:http2'
import type { Socket } from 'node:net'

import { Data, Effect, Scope } from 'effect'

export class RestateHttp2ServerError extends Data.TaggedError('RestateHttp2ServerError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export class RestateProbeHttpServerError extends Data.TaggedError('RestateProbeHttpServerError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

interface RestateHttp2ServerResource {
  readonly server: Http2Server
  readonly sessions: Set<ServerHttp2Session>
  readonly onSession: (session: ServerHttp2Session) => void
}

interface StartupReadinessHttpServerResource {
  readonly server: Http1Server
  readonly sockets: Set<Socket>
  readonly onConnection: (socket: Socket) => void
  readonly onShutdown?: () => void
}

const listen = (
  server: Http2Server,
  port: number,
): Effect.Effect<RestateHttp2ServerResource, RestateHttp2ServerError> =>
  Effect.callback((resume) => {
    const sessions = new Set<ServerHttp2Session>()
    const onSession = (session: ServerHttp2Session): void => {
      sessions.add(session)
      session.once('close', () => sessions.delete(session))
    }
    const onError = (cause: Error) => {
      server.off('listening', onListening)
      server.off('session', onSession)
      resume(
        Effect.fail(
          new RestateHttp2ServerError({
            message: 'Restate endpoint failed to listen',
            cause,
          }),
        ),
      )
    }
    const onListening = () => {
      server.off('error', onError)
      resume(Effect.succeed({ server, sessions, onSession }))
    }
    // Node emits listening and asynchronous bind errors after listen returns. Invoke it before installing callbacks so
    // a synchronous argument or state defect cannot strand listeners that Effect never had a chance to finalize.
    server.listen(port)
    server.on('session', onSession)
    server.once('error', onError)
    server.once('listening', onListening)
    return Effect.sync(() => {
      // Keep the one-shot bind-error listener until the pending listen settles. Node can queue an asynchronous bind
      // error before cancellation, and close() does not retract that event; removing this listener here would turn the
      // delayed error into an uncaught process-level event. If close wins without an error, the unreachable server and
      // listener are collected together.
      server.off('listening', onListening)
      server.off('session', onSession)
      for (const session of sessions) session.destroy()
      server.close()
    })
  })

const close = (resource: RestateHttp2ServerResource): Effect.Effect<void> =>
  Effect.callback((resume) => {
    resource.server.off('session', resource.onSession)
    for (const session of resource.sessions) session.destroy()
    if (!resource.server.listening) {
      resume(Effect.void)
      return
    }
    resource.server.close(() => resume(Effect.void))
  })

export const acquireRestateHttp2Server = (
  server: Http2Server,
  port: number,
): Effect.Effect<void, RestateHttp2ServerError, Scope.Scope> =>
  Effect.acquireRelease(listen(server, port), close, { interruptible: true }).pipe(Effect.asVoid)

const listenHttp1 = (
  server: Http1Server,
  port: number,
  options?: {
    readonly host?: string
    readonly onShutdown?: () => void
  },
): Effect.Effect<StartupReadinessHttpServerResource, RestateProbeHttpServerError> =>
  Effect.callback((resume) => {
    const host = options?.host ?? '0.0.0.0'
    const sockets = new Set<Socket>()
    const onConnection = (socket: Socket): void => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    }
    const onError = (cause: Error) => {
      server.off('listening', onListening)
      server.off('connection', onConnection)
      resume(
        Effect.fail(
          new RestateProbeHttpServerError({
            message: 'Restate startup readiness HTTP/1.1 probe endpoint failed to listen',
            cause,
          }),
        ),
      )
    }
    const onListening = () => {
      server.off('error', onError)
      resume(
        Effect.succeed({
          server,
          sockets,
          onConnection,
          ...(options?.onShutdown === undefined ? {} : { onShutdown: options.onShutdown }),
        }),
      )
    }
    server.listen(port, host)
    server.on('connection', onConnection)
    server.once('error', onError)
    server.once('listening', onListening)
    return Effect.sync(() => {
      // Keep the one-shot bind-error listener until the pending listen settles so delayed async bind errors
      // cannot surface as uncaught process-level events.
      options?.onShutdown?.()
      server.off('listening', onListening)
      server.off('connection', onConnection)
      for (const socket of sockets) socket.destroy()
      server.close()
    })
  })

const closeHttp1 = (resource: StartupReadinessHttpServerResource): Effect.Effect<void> =>
  Effect.callback((resume) => {
    resource.onShutdown?.()
    resource.server.off('connection', resource.onConnection)
    if (!resource.server.listening) {
      for (const socket of resource.sockets) socket.destroy()
      resume(Effect.void)
      return
    }
    resource.server.close(() => resume(Effect.void))
    for (const socket of resource.sockets) socket.destroy()
  })

export const acquireStartupReadinessHttpServer = (
  server: Http1Server,
  port: number,
  options?: {
    readonly host?: string
    readonly onShutdown?: () => void
  },
): Effect.Effect<void, RestateProbeHttpServerError, Scope.Scope> =>
  Effect.acquireRelease(listenHttp1(server, port, options), closeHttp1, { interruptible: true }).pipe(Effect.asVoid)
