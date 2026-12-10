import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

import { evaluateBaynSquidAccess, validateBaynEgressProxy } from './validate-egress-proxy'

const deployedConfig = readFileSync('argocd/applications/bayn/squid.conf', 'utf8')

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
    })
  })

  test('silences empty TCP probe disconnects without dropping request access logs', () => {
    expect(deployedConfig).toContain('acl has_request has request')
    expect(deployedConfig).toContain('access_log stdio:/dev/stdout bayn has_request')
    expect(deployedConfig).toContain(
      'logformat bayn %ts.%03tu %6tr %>a %Ss/%03>Hs %<st %rm %ru %[un %Sh/%<a %mt error=%err_code dns_ms=%dt',
    )
  })

  test('routes Jev replay port 3131 exclusively to public CONNECT api.typesafe.ai:443', () => {
    expect(
      evaluateBaynSquidAccess(deployedConfig, {
        listenerPort: 3131,
        method: 'CONNECT',
        host: 'api.typesafe.ai',
        destPort: 443,
        resolvedIps: ['198.51.100.10'],
      }),
    ).toEqual({
      action: 'allow',
      matchedRule: 'http_access allow CONNECT jev_replay_listener jev_replay_api',
      dnsLookups: 2,
    })

    expect(
      evaluateBaynSquidAccess(deployedConfig, {
        listenerPort: 3131,
        method: 'CONNECT',
        host: 'API.TYPESAFE.AI',
        destPort: 443,
        resolvedIps: ['2001:db8::42'],
      }).action,
    ).toBe('allow')

    for (const method of ['GET', 'POST', 'HEAD']) {
      expect(
        evaluateBaynSquidAccess(deployedConfig, {
          listenerPort: 3131,
          method,
          host: 'api.typesafe.ai',
          destPort: 443,
          resolvedIps: ['198.51.100.10'],
        }),
      ).toEqual({
        action: 'deny',
        matchedRule: 'http_access deny !CONNECT',
        dnsLookups: 0,
      })
    }

    for (const destPort of [80, 3128, 3131, 5432, 8080, 8443]) {
      expect(
        evaluateBaynSquidAccess(deployedConfig, {
          listenerPort: 3131,
          method: 'CONNECT',
          host: 'api.typesafe.ai',
          destPort,
          resolvedIps: ['198.51.100.10'],
        }),
      ).toEqual({
        action: 'deny',
        matchedRule: 'http_access deny CONNECT !SSL_ports',
        dnsLookups: 0,
      })
    }

    for (const host of [
      'paper-api.alpaca.markets',
      'api.alpaca.markets',
      'data.alpaca.markets',
      'stream.data.alpaca.markets',
      'www.sec.gov',
      'data.sec.gov',
      'www.bls.gov',
      'www.federalreserve.gov',
      'opencode.ai',
      'api.openai.com',
      'example.com',
      'typesafe.ai',
      'sub.api.typesafe.ai',
      'api.typesafe.ai.evil.example',
      '127.0.0.1',
      '10.96.0.1',
      '169.254.169.254',
      '[::1]',
    ]) {
      expect(
        evaluateBaynSquidAccess(deployedConfig, {
          listenerPort: 3131,
          method: 'CONNECT',
          host,
          destPort: 443,
          resolvedIps: ['198.51.100.10'],
        }),
      ).toEqual({
        action: 'deny',
        matchedRule: 'http_access deny jev_replay_listener !jev_replay_api',
        dnsLookups: 0,
      })
    }

    for (const privateV4 of [
      '0.0.0.1',
      '10.0.0.5',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.1',
      '224.0.0.1',
      '240.0.0.1',
    ]) {
      expect(
        evaluateBaynSquidAccess(deployedConfig, {
          listenerPort: 3131,
          method: 'CONNECT',
          host: 'api.typesafe.ai',
          destPort: 443,
          resolvedIps: ['198.51.100.10', privateV4],
        }),
      ).toEqual({
        action: 'deny',
        matchedRule: 'http_access deny blocked_private_v4',
        dnsLookups: 1,
      })
    }

    for (const privateV6 of ['::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1']) {
      expect(
        evaluateBaynSquidAccess(deployedConfig, {
          listenerPort: 3131,
          method: 'CONNECT',
          host: 'api.typesafe.ai',
          destPort: 443,
          resolvedIps: ['2001:db8::42', privateV6],
        }),
      ).toEqual({
        action: 'deny',
        matchedRule: 'http_access deny blocked_private_v6',
        dnsLookups: 2,
      })
    }
  })

  test('explicitly prevents port 3131 fallthrough into trading_api and preserves existing listeners', () => {
    const withoutPreDnsDeny = deployedConfig.replace('http_access deny jev_replay_listener !jev_replay_api\n', '')
    expect(
      evaluateBaynSquidAccess(withoutPreDnsDeny, {
        listenerPort: 3131,
        method: 'CONNECT',
        host: 'paper-api.alpaca.markets',
        destPort: 443,
        resolvedIps: ['198.51.100.10'],
      }),
    ).toEqual({
      action: 'deny',
      matchedRule: 'http_access deny all',
      dnsLookups: 2,
    })

    // Existing listeners retain exact routing semantics.
    expect(
      evaluateBaynSquidAccess(deployedConfig, {
        listenerPort: 3128,
        method: 'CONNECT',
        host: 'paper-api.alpaca.markets',
        destPort: 443,
        resolvedIps: ['198.51.100.10'],
      }).action,
    ).toBe('allow')
    expect(
      evaluateBaynSquidAccess(deployedConfig, {
        listenerPort: 3128,
        method: 'CONNECT',
        host: 'api.typesafe.ai',
        destPort: 443,
        resolvedIps: ['198.51.100.10'],
      }).action,
    ).toBe('allow')
    expect(
      evaluateBaynSquidAccess(deployedConfig, {
        listenerPort: 3128,
        method: 'CONNECT',
        host: 'opencode.ai',
        destPort: 443,
        resolvedIps: ['198.51.100.10'],
      }).action,
    ).toBe('deny')
    expect(
      evaluateBaynSquidAccess(deployedConfig, {
        listenerPort: 3129,
        method: 'CONNECT',
        host: 'opencode.ai',
        destPort: 443,
        resolvedIps: ['198.51.100.10'],
      }).action,
    ).toBe('allow')
    expect(
      evaluateBaynSquidAccess(deployedConfig, {
        listenerPort: 3129,
        method: 'CONNECT',
        host: 'api.typesafe.ai',
        destPort: 443,
        resolvedIps: ['198.51.100.10'],
      }).action,
    ).toBe('deny')
    expect(
      evaluateBaynSquidAccess(deployedConfig, {
        listenerPort: 3130,
        method: 'CONNECT',
        host: 'stream.data.alpaca.markets',
        destPort: 443,
        resolvedIps: ['198.51.100.10'],
      }).action,
    ).toBe('allow')
    expect(
      evaluateBaynSquidAccess(deployedConfig, {
        listenerPort: 3130,
        method: 'CONNECT',
        host: 'api.typesafe.ai',
        destPort: 443,
        resolvedIps: ['198.51.100.10'],
      }).action,
    ).toBe('deny')
    expect(
      evaluateBaynSquidAccess(deployedConfig, {
        listenerPort: 3130,
        method: 'CONNECT',
        host: 'paper-api.alpaca.markets',
        destPort: 443,
        resolvedIps: ['198.51.100.10'],
      }).action,
    ).toBe('deny')
  })

  test.each([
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
    [
      'unrelated OpenAI host on the Jev replay listener',
      deployedConfig.replace(
        'acl jev_replay_api dstdomain api.typesafe.ai',
        'acl jev_replay_api dstdomain api.openai.com',
      ),
    ],
    ['unrelated domain', deployedConfig.replace('api.alpaca.markets', 'example.com')],
    [
      'wildcard TypeSafe domain',
      deployedConfig.replace(
        'trading_api dstdomain paper-api.alpaca.markets api.alpaca.markets data.alpaca.markets api.typesafe.ai',
        'trading_api dstdomain paper-api.alpaca.markets api.alpaca.markets data.alpaca.markets .typesafe.ai',
      ),
    ],
    ['wildcard OpenCode domain', deployedConfig.replace('opencode.ai', '.opencode.ai')],
    ['unlisted OpenCode host', deployedConfig.replace('opencode.ai', 'console.opencode.ai')],
    [
      'wildcard OpenAI domain',
      deployedConfig.replace(
        'trading_api dstdomain paper-api.alpaca.markets api.alpaca.markets data.alpaca.markets api.typesafe.ai',
        'trading_api dstdomain paper-api.alpaca.markets api.alpaca.markets data.alpaca.markets .openai.com',
      ),
    ],
    [
      'unrelated OpenAI frontend',
      deployedConfig.replace(
        'trading_api dstdomain paper-api.alpaca.markets api.alpaca.markets data.alpaca.markets api.typesafe.ai',
        'trading_api dstdomain paper-api.alpaca.markets api.alpaca.markets data.alpaca.markets api.openai.com',
      ),
    ],
    [
      'duplicate replacing TypeSafe',
      deployedConfig.replace(
        'trading_api dstdomain paper-api.alpaca.markets api.alpaca.markets data.alpaca.markets api.typesafe.ai',
        'trading_api dstdomain paper-api.alpaca.markets api.alpaca.markets data.alpaca.markets api.alpaca.markets',
      ),
    ],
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
