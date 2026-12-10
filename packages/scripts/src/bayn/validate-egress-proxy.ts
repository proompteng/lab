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

export interface BaynEgressProxyContract {
  readonly aclName: string
  readonly allowedHosts: readonly string[]
  readonly openCodeAllowedHosts: readonly string[]
  readonly marketDataAllowedHosts: readonly string[]
  readonly jevReplayAllowedHosts: readonly string[]
}

export interface SquidAccessRequest {
  readonly listenerPort: number
  readonly method: string
  readonly host: string
  readonly destPort: number
  readonly resolvedIps?: readonly string[]
}

export interface SquidAccessDecision {
  readonly action: 'allow' | 'deny'
  readonly matchedRule: string
  readonly dnsLookups: number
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

  return {
    aclName,
    allowedHosts: [...allowedHosts].sort(),
    openCodeAllowedHosts: ['opencode.ai'],
    marketDataAllowedHosts: ['data.alpaca.markets', 'stream.data.alpaca.markets'],
    jevReplayAllowedHosts: ['api.typesafe.ai'],
  }
}

const parseIpv4 = (raw: string): bigint | undefined => {
  const parts = raw.split('.')
  if (parts.length !== 4) return undefined
  let value = 0n
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return undefined
    const octet = Number(part)
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined
    value = (value << 8n) | BigInt(octet)
  }
  return value
}

const parseIpv6 = (raw: string): bigint | undefined => {
  const cleaned = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw
  if (!cleaned.includes(':')) return undefined
  const halves = cleaned.split('::')
  if (halves.length > 2) return undefined
  const left = halves[0] === '' ? [] : halves[0]!.split(':')
  const right = halves.length === 2 ? (halves[1] === '' ? [] : halves[1]!.split(':')) : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 && missing !== 0) return undefined
  if (halves.length === 2 && missing < 1) return undefined
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  if (groups.length !== 8) return undefined
  let value = 0n
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return undefined
    value = (value << 16n) | BigInt(Number.parseInt(group, 16))
  }
  return value
}

const matchesCidr = (ip: string, cidr: string): boolean => {
  const [networkRaw, prefixRaw] = cidr.split('/')
  if (networkRaw === undefined) return false
  const ipv4 = parseIpv4(ip)
  const net4 = parseIpv4(networkRaw)
  if (ipv4 !== undefined && net4 !== undefined) {
    const prefix = prefixRaw === undefined ? 32 : Number(prefixRaw)
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) throw new Error(`Invalid IPv4 CIDR: ${cidr}`)
    const shift = BigInt(32 - prefix)
    return prefix === 0 ? true : ipv4 >> shift === net4 >> shift
  }
  const ipv6 = parseIpv6(ip)
  const net6 = parseIpv6(networkRaw)
  if (ipv6 !== undefined && net6 !== undefined) {
    const prefix = prefixRaw === undefined ? 128 : Number(prefixRaw)
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) throw new Error(`Invalid IPv6 CIDR: ${cidr}`)
    const shift = BigInt(128 - prefix)
    return prefix === 0 ? true : ipv6 >> shift === net6 >> shift
  }
  return false
}

const matchesDstDomain = (host: string, pattern: string): boolean => {
  const normalizedHost = host.toLowerCase()
  const normalizedPattern = pattern.toLowerCase()
  if (parseIpv4(normalizedHost) !== undefined || parseIpv6(normalizedHost) !== undefined) return false
  if (normalizedPattern.startsWith('.')) {
    const suffix = normalizedPattern.slice(1)
    return normalizedHost === suffix || normalizedHost.endsWith(normalizedPattern)
  }
  return normalizedHost === normalizedPattern
}

type SquidAcl = { readonly type: string; readonly values: readonly string[] }

export const evaluateBaynSquidAccess = (source: string, request: SquidAccessRequest): SquidAccessDecision => {
  const lines = meaningfulLines(source)
  const listeners = new Map<number, string>()
  const acls = new Map<string, SquidAcl>()
  const rules: { readonly action: 'allow' | 'deny'; readonly terms: readonly string[]; readonly line: string }[] = []

  for (const line of lines) {
    const tokens = line.split(/\s+/)
    const directive = tokens[0]
    if (directive === 'http_port') {
      const port = Number(tokens[1])
      const nameToken = tokens.slice(2).find((token) => token.startsWith('name='))
      if (!Number.isInteger(port) || nameToken === undefined) throw new Error(`Unsupported http_port: ${line}`)
      listeners.set(port, nameToken.slice('name='.length))
    } else if (directive === 'acl') {
      const [, name, type, ...values] = tokens
      if (name === undefined || type === undefined) throw new Error(`Malformed acl: ${line}`)
      const existing = acls.get(name)
      if (existing !== undefined && existing.type !== type) throw new Error(`Conflicting ACL type for ${name}`)
      acls.set(name, { type, values: [...(existing?.values ?? []), ...values] })
    } else if (directive === 'http_access') {
      const [, action, ...terms] = tokens
      if (action !== 'allow' && action !== 'deny') throw new Error(`Unsupported http_access action: ${line}`)
      rules.push({ action, terms, line })
    }
  }

  const listenerName = listeners.get(request.listenerPort)
  if (listenerName === undefined) {
    throw new Error(`Port ${request.listenerPort} is not configured by any http_port directive`)
  }

  let dnsLookups = 0
  const evaluateAcl = (name: string): boolean => {
    if (name === 'all') return true
    const acl = acls.get(name)
    if (acl === undefined) throw new Error(`Unknown ACL referenced in http_access: ${name}`)
    switch (acl.type) {
      case 'port':
        return acl.values.some((value) => Number(value) === request.destPort)
      case 'method':
        return acl.values.some((value) => value === request.method)
      case 'myportname':
        return acl.values.some((value) => value === listenerName)
      case 'dstdomain':
        return acl.values.some((pattern) => matchesDstDomain(request.host, pattern))
      case 'dst': {
        const isLiteralIp = parseIpv4(request.host) !== undefined || parseIpv6(request.host) !== undefined
        const ips = isLiteralIp ? [request.host] : (request.resolvedIps ?? [])
        if (!isLiteralIp) dnsLookups += 1
        return ips.some((ip) => acl.values.some((cidr) => matchesCidr(ip, cidr)))
      }
      default:
        throw new Error(`Unsupported ACL type ${acl.type} for ${name}`)
    }
  }

  for (const rule of rules) {
    let matched = true
    for (const term of rule.terms) {
      const negated = term.startsWith('!')
      const aclName = negated ? term.slice(1) : term
      const value = evaluateAcl(aclName)
      if (negated ? value : !value) {
        matched = false
        break
      }
    }
    if (matched) return { action: rule.action, matchedRule: rule.line, dnsLookups }
  }

  const lastRule = rules[rules.length - 1]
  return {
    action: lastRule?.action === 'deny' ? 'allow' : 'deny',
    matchedRule: 'implicit',
    dnsLookups,
  }
}
