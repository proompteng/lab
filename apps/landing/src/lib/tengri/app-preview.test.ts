import { describe, expect, test } from 'bun:test'
import { appAddress, parseAppAddress } from './app-preview'

describe('app preview addresses', () => {
  test('round trips local HTTP targets including app routes and fragments', () => {
    for (const [input, expected] of [
      ['5173', 'localhost:5173'],
      ['localhost:65535/', 'localhost:65535'],
      ['  http://127.0.0.1:1024/app?tab=tea#cart ', 'localhost:1024/app?tab=tea#cart'],
      ['LOCALHOST:3000#menu', 'localhost:3000/#menu'],
      ['3000/café au lait', 'localhost:3000/caf%C3%A9%20au%20lait'],
    ] as const) {
      const value = parseAppAddress(input)
      expect(value).not.toBeNull()
      if (value) {
        expect(appAddress(value)).toBe(expected)
        expect(parseAppAddress(expected)).toEqual(value)
      }
    }
  })
  test('rejects remote hosts, credentials, internal listeners, and malformed or oversized routes', () => {
    for (const input of [
      '',
      '0',
      '01024',
      '1000',
      '65536',
      '8080',
      '8443',
      '13337',
      '13338',
      '13339',
      'https://localhost:3000',
      '//localhost:3000',
      'http://user:pass@localhost:3000/',
      '0.0.0.0:5173',
      'localhost.example.test:3000',
      'localhost:3000@elsewhere.test',
      '3000//outside.test',
      '3000/\\outside.test',
      '3000/_tengri/preview/open',
      '3000/app/../_tengri/bridge.js',
      '3000/a\nb',
      '3000/a\u0000b',
      '3000/' + 'é'.repeat(2048),
      '3000/#' + 'b'.repeat(4096),
    ]) {
      expect(parseAppAddress(input)).toBeNull()
    }
  })
})
