const requiredHosts = new Set([
  'paper-api.alpaca.markets',
  'api.alpaca.markets',
  'data.alpaca.markets',
  'api.typesafe.ai',
  'www.sec.gov',
  'data.sec.gov',
  'www.bls.gov',
  'www.federalreserve.gov',
])

const expectedPrivateV4 =
  'acl blocked_private_v4 dst 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 240.0.0.0/4'
const expectedPrivateV6 = 'acl blocked_private_v6 dst ::1/128 fc00::/7 fe80::/10 ff00::/8'
const expectedTimeouts = [
  ['connect_timeout 4 seconds', 'upstream connect timeout'],
  ['forward_timeout 8 seconds', 'upstream forward timeout'],
  ['dns_retransmit_interval 1 second', 'DNS retransmit interval'],
  ['dns_timeout 4 seconds', 'DNS timeout'],
] as const

export interface BaynEgressProxyContract {
  readonly aclName: string
  readonly allowedHosts: readonly string[]
  readonly openCodeAllowedHosts: readonly string[]
  readonly marketDataAllowedHosts: readonly string[]
  readonly jevReplayAllowedHosts: readonly string[]
  readonly timeouts: {
    readonly connectTimeout: string
    readonly forwardTimeout: string
    readonly dnsRetransmitInterval: string
    readonly dnsTimeout: string
  }
}

const meaningfulLines = (source: string): readonly string[] =>
  source
    .split('\n')
    .map((line) => line.replace(/#.*/, '').trim())
    .filter((line) => line.length > 0)

const exactlyOne = (lines: readonly string[], predicate: (line: string) => boolean, name: string): string => {
  const matches = lines.filter(predicate)
  if (matches.length !== 1) throw new Error(`expected exactly one ${name}, found ${matches.length}`)
  const match = matches[0]
  if (match === undefined) throw new Error(`missing ${name}`)
  return match
}

export const validateBaynEgressProxy = (source: string): BaynEgressProxyContract => {
  const lines = meaningfulLines(source)
  exactlyOne(lines, (line) => line === 'acl SSL_ports port 443', 'TLS port ACL')
  exactlyOne(lines, (line) => line === 'acl CONNECT method CONNECT', 'CONNECT method ACL')

  exactlyOne(lines, (line) => line === 'http_port 3128 name=trading', 'trading listener')
  exactlyOne(lines, (line) => line === 'http_port 3129 name=opencode', 'OpenCode listener')
  exactlyOne(lines, (line) => line === 'http_port 3130 name=marketdata', 'market data listener')
  exactlyOne(lines, (line) => line === 'http_port 3131 name=jev-replay', 'Jev replay listener')
  if (lines.filter((line) => line.startsWith('http_port ')).length !== 4) throw new Error('Unexpected proxy listener')

  exactlyOne(lines, (line) => line === 'acl marketdata_listener myportname marketdata', 'market data listener ACL')
  exactlyOne(
    lines,
    (line) => line === 'acl marketdata_api dstdomain data.alpaca.markets stream.data.alpaca.markets',
    'market data destination ACL',
  )
  exactlyOne(lines, (line) => line === 'acl opencode_listener myportname opencode', 'OpenCode listener ACL')
  exactlyOne(lines, (line) => line === 'acl opencode_api dstdomain opencode.ai', 'OpenCode destination ACL')
  exactlyOne(lines, (line) => line === 'acl jev_replay_listener myportname jev-replay', 'Jev replay listener ACL')
  exactlyOne(lines, (line) => line === 'acl jev_replay_api dstdomain api.typesafe.ai', 'Jev replay destination ACL')
  if (lines.filter((line) => /^acl\s+\S+\s+myportname\s+/.test(line)).length !== 3)
    throw new Error('Unexpected listener ACL')
  if (lines.filter((line) => /^acl\s+\S+\s+dstdomain\s+/.test(line)).length !== 4)
    throw new Error('Unexpected destination ACL')

  const domainLine = exactlyOne(
    lines,
    (line) => line.startsWith('acl trading_api dstdomain '),
    'trading destination ACL',
  )
  const [, aclName, directive, ...allowedHosts] = domainLine.split(/\s+/)
  if (aclName === undefined || directive !== 'dstdomain' || allowedHosts.length === 0) {
    throw new Error('destination-domain ACL is incomplete')
  }
  if (
    allowedHosts.length !== requiredHosts.size ||
    new Set(allowedHosts).size !== requiredHosts.size ||
    allowedHosts.some((host) => !requiredHosts.has(host))
  ) {
    throw new Error(
      'destination-domain ACL must contain exactly the Alpaca, TypeSafe, SEC, BLS and Federal Reserve hosts',
    )
  }

  exactlyOne(lines, (line) => line === expectedPrivateV4, 'private IPv4 destination ACL')
  exactlyOne(lines, (line) => line === expectedPrivateV6, 'private IPv6 destination ACL')

  const rules = [
    'http_access deny !CONNECT',
    'http_access deny CONNECT !SSL_ports',
    'http_access deny opencode_listener !opencode_api',
    'http_access deny marketdata_listener !marketdata_api',
    'http_access deny jev_replay_listener !jev_replay_api',
    `http_access deny !marketdata_listener !opencode_listener !jev_replay_listener !${aclName}`,
    'http_access deny blocked_private_v4',
    'http_access deny blocked_private_v6',
    'http_access allow CONNECT opencode_listener opencode_api',
    'http_access allow CONNECT marketdata_listener marketdata_api',
    'http_access allow CONNECT jev_replay_listener jev_replay_api',
    `http_access allow CONNECT !marketdata_listener !opencode_listener !jev_replay_listener ${aclName}`,
    'http_access deny all',
  ]
  const actualRules = lines.filter((line) => line.startsWith('http_access '))
  if (JSON.stringify(actualRules) !== JSON.stringify(rules))
    throw new Error('Proxy listeners must retain their separate exact hosts and fail-closed rule order')

  for (const [expected, label] of expectedTimeouts) {
    exactlyOne(lines, (line) => line === expected, label)
  }

  return {
    aclName,
    allowedHosts: [...allowedHosts].sort(),
    openCodeAllowedHosts: ['opencode.ai'],
    marketDataAllowedHosts: ['data.alpaca.markets', 'stream.data.alpaca.markets'],
    jevReplayAllowedHosts: ['api.typesafe.ai'],
    timeouts: {
      connectTimeout: '4 seconds',
      forwardTimeout: '8 seconds',
      dnsRetransmitInterval: '1 second',
      dnsTimeout: '4 seconds',
    },
  }
}
