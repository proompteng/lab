import { ConfigProvider, Effect } from 'effect'
import { HttpClient, type HttpClientRequest, HttpClientResponse } from 'effect/http'

export const historyFixtureRequest = {
  schemaVersion: 'bayn.alpaca-backfill.v1',
  startDate: '2023-09-07',
  endDate: '2023-09-08',
  symbols: ['AAPL', 'SPY'],
  executionSessions: ['2023-09-07', '2023-09-08'],
}
export const historyFixtureCredentials = ConfigProvider.fromUnknown({
  BAYN_ALPACA_KEY_ID: 'fixture-key',
  BAYN_ALPACA_SECRET_KEY: 'fixture-secret',
})
const fixtureResponse = (request: HttpClientRequest.HttpClientRequest, url: URL, eventPageSize?: number) => {
  const symbols = (url.searchParams.get('symbols') ?? '').split(',')
  const date = (url.searchParams.get('start') ?? historyFixtureRequest.endDate).slice(0, 10)
  const sessionStart = Date.parse(`${date}T13:30:00Z`)
  const start = Date.parse(url.searchParams.get('start') ?? `${date}T00:00:00Z`)
  const end = Date.parse(url.searchParams.get('end') ?? `${date}T23:59:59.999Z`)
  const times = Array.from({ length: 35 }, (_, index) => ({
    t: new Date(sessionStart + index * 60_000).toISOString(),
    index,
  })).filter(({ t }) => Date.parse(t) >= start && Date.parse(t) <= end)
  const offset = Number(url.searchParams.get('page_token') ?? '0')
  const next = eventPageSize === undefined ? times.length : offset + eventPageSize
  const page = eventPageSize === undefined ? times : times.slice(offset, next)
  const nextPageToken = next < times.length ? String(next) : null
  const response = url.pathname.endsWith('/calendar')
    ? historyFixtureRequest.executionSessions.map((date) => ({
        date,
        open: '09:30',
        close: '10:05',
        session_open: '0400',
        session_close: '2000',
        settlement_date: '2023-09-12',
      }))
    : url.pathname.endsWith('/bars')
      ? {
          bars: Object.fromEntries(
            symbols.map((symbol) => [
              symbol,
              times.map(({ t, index: i }) => ({
                t,
                o: 100 + i / 10,
                h: 101 + i / 10,
                l: 99 + i / 10,
                c: 100.5 + i / 10,
                v: 100,
                n: 10,
                vw: 100 + i / 10,
              })),
            ]),
          ),
          next_page_token: null,
        }
      : url.pathname.endsWith('/quotes')
        ? {
            quotes: Object.fromEntries(
              symbols.map((symbol) => [
                symbol,
                page.map(({ t }) => ({ t, bp: 100, bs: 10, ap: 100.1, as: 20, bx: 'V', ax: 'V', c: ['R'], z: 'C' })),
              ]),
            ),
            next_page_token: nextPageToken,
          }
        : {
            trades: Object.fromEntries(
              symbols.map((symbol) => [
                symbol,
                page.map(({ t, index: i }) => ({ t, p: 100, s: 10, i, x: 'V', c: [' '], z: 'C' })),
              ]),
            ),
            next_page_token: nextPageToken,
          }
  return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(JSON.stringify(response), { status: 200 })))
}

export const historyFixtureHttp = HttpClient.make((request, url) => fixtureResponse(request, url))
export const paginatedHistoryFixtureHttp = HttpClient.make((request, url) => fixtureResponse(request, url, 12))
