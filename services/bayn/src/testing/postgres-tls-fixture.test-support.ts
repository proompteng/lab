import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { TLSSocket } from 'node:tls'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const standbyDnsServerName = 'bayn-db-ro.bayn.svc.cluster.local'

export interface PostgresTlsCertificates {
  readonly trustedCaPath: string
  readonly untrustedCaPath: string
  readonly standbyKeyPath: string
  readonly standbyCertPath: string
  readonly standbyKey: string
  readonly standbyCert: string
  readonly localhostKey: string
  readonly localhostCert: string
}

const createCa = async (dir: string, prefix: string) => {
  const run = (args: string[]) => execFileAsync('openssl', args, { cwd: dir })
  await run([
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    `${prefix}.key`,
    '-out',
    `${prefix}.crt`,
    '-sha256',
    '-days',
    '2',
    '-subj',
    `/CN=${prefix}`,
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  ])
}

const createLeaf = async (dir: string, prefix: string, caPrefix: string, cn: string, san: string) => {
  const run = (args: string[]) => execFileAsync('openssl', args, { cwd: dir })
  await writeFile(
    join(dir, `${prefix}.ext`),
    `basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=${san}\n`,
  )
  await run([
    'req',
    '-new',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    `${prefix}.key`,
    '-out',
    `${prefix}.csr`,
    '-subj',
    `/CN=${cn}`,
  ])
  await run([
    'x509',
    '-req',
    '-in',
    `${prefix}.csr`,
    '-CA',
    `${caPrefix}.crt`,
    '-CAkey',
    `${caPrefix}.key`,
    '-CAcreateserial',
    '-out',
    `${prefix}.crt`,
    '-days',
    '2',
    '-sha256',
    '-extfile',
    `${prefix}.ext`,
  ])
}

export const createPostgresTlsCertificates = async (dir: string): Promise<PostgresTlsCertificates> => {
  await createCa(dir, 'trusted-ca')
  await createCa(dir, 'untrusted-ca')
  await createLeaf(dir, 'standby', 'trusted-ca', standbyDnsServerName, `DNS:${standbyDnsServerName}`)
  await createLeaf(dir, 'localhost', 'trusted-ca', 'localhost', 'DNS:localhost')

  const standbyKeyPath = join(dir, 'standby.key')
  const standbyCertPath = join(dir, 'standby.crt')
  const [standbyKey, standbyCert, localhostKey, localhostCert] = await Promise.all([
    readFile(standbyKeyPath, 'utf8'),
    readFile(standbyCertPath, 'utf8'),
    readFile(join(dir, 'localhost.key'), 'utf8'),
    readFile(join(dir, 'localhost.crt'), 'utf8'),
  ])
  return {
    trustedCaPath: join(dir, 'trusted-ca.crt'),
    untrustedCaPath: join(dir, 'untrusted-ca.crt'),
    standbyKeyPath,
    standbyCertPath,
    standbyKey,
    standbyCert,
    localhostKey,
    localhostCert,
  }
}

const pgMessage = (tag: string, payload: Buffer): Buffer => {
  const frame = Buffer.alloc(1 + 4 + payload.length)
  frame.write(tag, 0, 1, 'ascii')
  frame.writeInt32BE(4 + payload.length, 1)
  payload.copy(frame, 5)
  return frame
}

const pgAuthOk = pgMessage('R', Buffer.from([0x00, 0x00, 0x00, 0x00]))
const pgReadyForQuery = pgMessage('Z', Buffer.from('I', 'ascii'))
const pgParseComplete = pgMessage('1', Buffer.alloc(0))
const pgBindComplete = pgMessage('2', Buffer.alloc(0))
const pgParamDescription = pgMessage('t', Buffer.from([0x00, 0x00]))
const pgRowDescription = (() => {
  const name = Buffer.from('ok\0', 'utf8')
  const body = Buffer.alloc(2 + name.length + 18)
  body.writeInt16BE(1, 0)
  name.copy(body, 2)
  const offset = 2 + name.length
  body.writeInt32BE(0, offset) // table oid
  body.writeInt16BE(0, offset + 4) // column attr
  body.writeInt32BE(23, offset + 6) // int4 oid
  body.writeInt16BE(4, offset + 10) // type size
  body.writeInt32BE(-1, offset + 12) // type mod
  body.writeInt16BE(1, offset + 16) // binary format
  return pgMessage('T', body)
})()
const pgDataRow = (() => {
  const value = Buffer.alloc(4)
  value.writeInt32BE(1, 0)
  const body = Buffer.alloc(2 + 4 + value.length)
  body.writeInt16BE(1, 0)
  body.writeInt32BE(value.length, 2)
  value.copy(body, 6)
  return pgMessage('D', body)
})()
const pgCommandComplete = pgMessage('C', Buffer.from('SELECT 1\0', 'utf8'))

const attachMinimalPostgresSession = (tlsSocket: TLSSocket) => {
  let started = false
  let buffer = Buffer.alloc(0)
  tlsSocket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length > 0) {
      if (!started) {
        if (buffer.length < 4) return
        const length = buffer.readInt32BE(0)
        if (buffer.length < length) return
        buffer = buffer.subarray(length)
        started = true
        tlsSocket.write(Buffer.concat([pgAuthOk, pgReadyForQuery]))
        continue
      }
      if (buffer.length < 5) return
      const tag = String.fromCharCode(buffer[0] ?? 0)
      const length = buffer.readInt32BE(1)
      if (buffer.length < 1 + length) return
      const body = buffer.subarray(5, 1 + length)
      buffer = buffer.subarray(1 + length)
      switch (tag) {
        case 'P':
          tlsSocket.write(pgParseComplete)
          break
        case 'B':
          tlsSocket.write(pgBindComplete)
          break
        case 'D':
          tlsSocket.write(body[0] === 0x53 ? Buffer.concat([pgParamDescription, pgRowDescription]) : pgRowDescription)
          break
        case 'E':
          tlsSocket.write(Buffer.concat([pgDataRow, pgCommandComplete]))
          break
        case 'S':
          tlsSocket.write(pgReadyForQuery)
          break
        case 'Q':
          tlsSocket.write(Buffer.concat([pgRowDescription, pgDataRow, pgCommandComplete, pgReadyForQuery]))
          break
        case 'X':
          tlsSocket.end()
          return
      }
    }
  })
}

export const startPostgresTlsListener = async (options: {
  readonly key: string
  readonly cert: string
  readonly upstream?: { readonly host: string; readonly port: number }
}) => {
  const seenServernames: string[] = []
  let secureHandshakes = 0
  const sockets = new Set<Socket | TLSSocket>()
  const server = createServer((raw) => {
    sockets.add(raw)
    raw.once('close', () => sockets.delete(raw))
    raw.on('error', () => raw.destroy())
    raw.once('data', (chunk: Buffer) => {
      // PostgreSQL SSLRequest: 8 bytes (len=8, code=80877103).
      if (chunk.length !== 8 || chunk.readInt32BE(0) !== 8 || chunk.readInt32BE(4) !== 80877103) {
        raw.destroy()
        return
      }
      raw.write('S')
      const tlsSocket = new TLSSocket(raw, {
        isServer: true,
        key: options.key,
        cert: options.cert,
        SNICallback: (servername, callback) => {
          seenServernames.push(servername)
          callback(null)
        },
      })
      sockets.add(tlsSocket)
      tlsSocket.once('close', () => sockets.delete(tlsSocket))
      tlsSocket.on('error', () => tlsSocket.destroy())
      tlsSocket.once('secure', () => {
        secureHandshakes += 1
        if (options.upstream === undefined) {
          attachMinimalPostgresSession(tlsSocket)
          return
        }
        const upstream = createConnection(options.upstream)
        sockets.add(upstream)
        upstream.once('close', () => {
          sockets.delete(upstream)
          tlsSocket.destroy()
        })
        upstream.on('error', () => {
          upstream.destroy()
          tlsSocket.destroy()
        })
        tlsSocket.once('close', () => upstream.destroy())
        tlsSocket.pipe(upstream)
        upstream.pipe(tlsSocket)
      })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Expected TCP loopback address')
  return {
    port: address.port,
    seenServernames,
    handshakes: () => secureHandshakes,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
