import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import YAML from 'yaml'

import { validateBaynEgressProxy } from './validate-egress-proxy'

const deployedConfig = readFileSync('argocd/applications/bayn/squid.conf', 'utf8')
const deployedManifests = YAML.parseAllDocuments(
  readFileSync('argocd/applications/bayn/egress-proxy.yaml', 'utf8'),
).map((document) => document.toJSON())
const replaceTradingTypeSafe = (replacement: string): string =>
  deployedConfig.replace(
    'trading_api dstdomain paper-api.alpaca.markets api.alpaca.markets data.alpaca.markets api.typesafe.ai',
    `trading_api dstdomain paper-api.alpaca.markets api.alpaca.markets data.alpaca.markets ${replacement}`,
  )

describe('Bayn egress proxy contract', () => {
  test('allows only exact per-listener hosts over TLS CONNECT including isolated Jev replay on 3131', () => {
    expect(validateBaynEgressProxy(deployedConfig)).toEqual({
      aclName: 'trading_api',
      openCodeAllowedHosts: ['opencode.ai'],
      marketDataAllowedHosts: ['data.alpaca.markets', 'stream.data.alpaca.markets'],
      jevReplayAllowedHosts: ['api.typesafe.ai'],
      allowedHosts: [
        'api.alpaca.markets',
        'api.typesafe.ai',
        'data.alpaca.markets',
        'data.sec.gov',
        'paper-api.alpaca.markets',
        'www.bls.gov',
        'www.federalreserve.gov',
        'www.sec.gov',
      ],
      timeouts: {
        connectTimeout: '4 seconds',
        forwardTimeout: '8 seconds',
        dnsRetransmitInterval: '1 second',
        dnsTimeout: '4 seconds',
      },
    })
  })

  test('silences empty TCP probe disconnects without dropping request access logs', () => {
    expect(deployedConfig).toContain('acl has_request has request')
    expect(deployedConfig).toContain('access_log stdio:/dev/stdout bayn has_request')
    expect(deployedConfig).toContain(
      'logformat bayn %ts.%03tu %6tr %>a %Ss/%03>Hs %<st %rm %ru %[un %Sh/%<a %mt error=%err_code dns_ms=%dt',
    )
  })

  test('configures Squid 6 Happy Eyeballs fallback, FD cap, graceful drain, and QoS budgets', () => {
    expect(deployedConfig).toContain('happy_eyeballs_connect_timeout 25 milliseconds')
    expect(deployedConfig).toContain('max_filedescriptors 16384')
    expect(deployedConfig).toContain('shutdown_lifetime 25 seconds')
    expect(deployedConfig).not.toMatch(/^\s*dns_v4_first\b/m)

    const deployment = deployedManifests.find((manifest) => manifest.kind === 'Deployment')
    const squid = deployment.spec.template.spec.containers.find(
      (container: { name: string }) => container.name === 'squid',
    )
    expect(deployment.spec.template.spec.terminationGracePeriodSeconds).toBe(35)
    expect(squid.resources).toMatchObject({
      requests: { cpu: '250m', memory: '128Mi' },
      limits: { cpu: '1', memory: '512Mi' },
    })
    expect(squid.lifecycle).toEqual({
      preStop: {
        exec: {
          command: ['sh', '-c', 'sleep 5'],
        },
      },
    })
  })

  test.each([
    ['missing connect_timeout', deployedConfig.replace('connect_timeout 4 seconds\n', '')],
    ['relaxed connect_timeout', deployedConfig.replace('connect_timeout 4 seconds', 'connect_timeout 60 seconds')],
    ['missing forward_timeout', deployedConfig.replace('forward_timeout 8 seconds\n', '')],
    ['missing dns_retransmit_interval', deployedConfig.replace('dns_retransmit_interval 1 second\n', '')],
    ['missing dns_timeout', deployedConfig.replace('dns_timeout 4 seconds\n', '')],
    ['wildcard domain', deployedConfig.replace('api.alpaca.markets', '.alpaca.markets')],
    [
      'shared OpenCode bypass',
      deployedConfig.replace('acl trading_api dstdomain ', 'acl trading_api dstdomain opencode.ai '),
    ],
    ['OpenCode listener bypass', deployedConfig.replace('http_access deny opencode_listener !opencode_api\n', '')],
    [
      'Jev replay listener bypass',
      deployedConfig.replace('http_access deny jev_replay_listener !jev_replay_api\n', ''),
    ],
    [
      'Jev replay fallthrough into trading denylist',
      deployedConfig.replace(
        'http_access deny !marketdata_listener !opencode_listener !jev_replay_listener !trading_api',
        'http_access deny !marketdata_listener !opencode_listener !trading_api',
      ),
    ],
    [
      'Jev replay fallthrough into trading allowlist',
      deployedConfig.replace(
        'http_access allow CONNECT !marketdata_listener !opencode_listener !jev_replay_listener trading_api',
        'http_access allow CONNECT !marketdata_listener !opencode_listener trading_api',
      ),
    ],
    [
      'broker access on the Jev replay listener',
      deployedConfig.replace(
        'acl jev_replay_api dstdomain api.typesafe.ai',
        'acl jev_replay_api dstdomain api.typesafe.ai paper-api.alpaca.markets',
      ),
    ],
    [
      'wildcard TypeSafe domain on the Jev replay listener',
      deployedConfig.replace(
        'acl jev_replay_api dstdomain api.typesafe.ai',
        'acl jev_replay_api dstdomain .typesafe.ai',
      ),
    ],
    ['unrelated domain', deployedConfig.replace('api.alpaca.markets', 'example.com')],
    ['wildcard TypeSafe domain', replaceTradingTypeSafe('.typesafe.ai')],
    ['wildcard OpenCode domain', deployedConfig.replace('opencode.ai', '.opencode.ai')],
    ['unlisted OpenCode host', deployedConfig.replace('opencode.ai', 'console.opencode.ai')],
    ['wildcard OpenAI domain', replaceTradingTypeSafe('.openai.com')],
    ['unrelated OpenAI frontend', replaceTradingTypeSafe('api.openai.com')],
    ['duplicate replacing TypeSafe', replaceTradingTypeSafe('api.alpaca.markets')],
    ['wildcard SEC domain', deployedConfig.replace('www.sec.gov', '.sec.gov')],
    ['unrelated research domain', deployedConfig.replace('www.bls.gov', 'example.com')],
    ['weakened private IPv4 ACL', deployedConfig.replace(' 169.254.0.0/16', '')],
    ['weakened private IPv6 ACL', deployedConfig.replace(' fe80::/10', '')],
    [
      'additional allow rule',
      deployedConfig.replace('http_access deny all', 'http_access allow all\nhttp_access deny all'),
    ],
    [
      'broker access on the market data listener',
      deployedConfig.replace('marketdata_api dstdomain ', 'marketdata_api dstdomain paper-api.alpaca.markets '),
    ],
    [
      'allow before deny',
      deployedConfig
        .replace(
          'http_access allow CONNECT !marketdata_listener !opencode_listener !jev_replay_listener trading_api\n',
          '',
        )
        .replace(
          'http_access deny !CONNECT',
          'http_access allow CONNECT !marketdata_listener !opencode_listener !jev_replay_listener trading_api\nhttp_access deny !CONNECT',
        ),
    ],
  ])('rejects %s expansion', (_name, config) => {
    expect(() => validateBaynEgressProxy(config)).toThrow()
  })
})
