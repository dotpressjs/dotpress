import { vi, type Mock } from 'vitest'

/** A `fetch` mock, recording the calls. */
export type FetchMock = Mock<typeof fetch>

/** A `fetch` that answers with `response(url)`, recording the calls. */
export const mockFetch = (response: (url: string) => Response): FetchMock =>
  vi.fn<typeof fetch>(async (url) => response(String(url)))

/** JSON response. */
export const json = (status: number, body: unknown, statusText = '') =>
  new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'content-type': 'application/json' },
  })

/** Body of the n-th call of a fetch mock, as text. */
export const textOf = (fetchMock: FetchMock, call = 0) =>
  fetchMock.mock.calls[call]?.[1]?.body as string

/** JSON body of the n-th call of a fetch mock. */
export const bodyOf = (fetchMock: FetchMock, call = 0) =>
  JSON.parse(textOf(fetchMock, call)) as Record<string, unknown>

/** Form body of the n-th call of a fetch mock, as an object. */
export const formOf = (fetchMock: FetchMock, call = 0) =>
  Object.fromEntries(new URLSearchParams(textOf(fetchMock, call)))

/** Headers of the n-th call of a fetch mock. */
export const headersOf = (fetchMock: FetchMock, call = 0) =>
  fetchMock.mock.calls[call]?.[1]?.headers as Record<string, string>
