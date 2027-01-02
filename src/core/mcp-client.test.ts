// mcp-client.ts unit tests.
//
// The stubbed fetch is both transport spy and response source: each test pins
// what JSON-RPC request we send and how the narrow MCP adapter maps the
// response or failure into UCP errors.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearProxyEnv } from '../test-utils.js'
import { mcpRpc } from './mcp-client.js'
import { installProxyDispatcher, resetProxyStateForTests } from './proxy.js'

const ENDPOINT = 'https://shop.example.invalid/ucp/mcp'

interface CapturedRequest {
  url: string
  init: RequestInit
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  })
}

function recorder(response: Response): { fetch: typeof fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = []
  const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init })
    return response
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

describe('mcpRpc — wire format', () => {
  it('POSTs a JSON-RPC 2.0 envelope and returns the result field', async () => {
    const { fetch, calls } = recorder(
      jsonResponse({ jsonrpc: '2.0', id: 1, result: { tools: [] } }),
    )

    const result = await mcpRpc<{ tools: unknown[] }>({
      endpoint: ENDPOINT,
      method: 'tools/list',
      fetch,
      id: 1,
    })

    expect(result).toEqual({ tools: [] })
    expect(calls).toHaveLength(1)
    const [captured] = calls
    if (captured === undefined) throw new Error('unreachable')
    expect(captured.url).toBe(ENDPOINT)
    expect(captured.init.method).toBe('POST')
    const body = JSON.parse(captured.init.body as string) as Record<string, unknown>
    expect(body).toEqual({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  })

  it('forwards params verbatim and merges caller-supplied headers', async () => {
    const { fetch, calls } = recorder(jsonResponse({ jsonrpc: '2.0', id: 'x', result: 'ok' }))

    await mcpRpc({
      endpoint: ENDPOINT,
      method: 'tools/call',
      params: { name: 'search_catalog', arguments: { query: 'hat' } },
      headers: { 'Trace-Id': 'abc123' },
      fetch,
      id: 'x',
    })

    const [captured] = calls
    if (captured === undefined) throw new Error('unreachable')
    const headers = new Headers(captured.init.headers as Record<string, string>)
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('accept')).toBe('application/json')
    expect(headers.get('trace-id')).toBe('abc123')

    const body = JSON.parse(captured.init.body as string) as { params: unknown }
    expect(body.params).toEqual({ name: 'search_catalog', arguments: { query: 'hat' } })
  })

  it('omits the `params` member when not supplied (JSON-RPC §4.2)', async () => {
    const { fetch, calls } = recorder(jsonResponse({ jsonrpc: '2.0', id: 1, result: null }))
    await mcpRpc({ endpoint: ENDPOINT, method: 'ping', fetch, id: 1 })
    const [captured] = calls
    if (captured === undefined) throw new Error('unreachable')
    const body = JSON.parse(captured.init.body as string) as Record<string, unknown>
    expect('params' in body).toBe(false)
  })
})

describe('mcpRpc — error mapping', () => {
  it('classifies a dropped body after headers as a network error', async () => {
    const response = new Response()
    vi.spyOn(response, 'text').mockRejectedValue(new Error('disconnected'))
    const { fetch } = recorder(response)
    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/call', fetch })).rejects.toMatchObject(
      {
        code: 'TRANSPORT_NETWORK_ERROR',
        context: { method: 'tools/call' },
      },
    )
  })

  it('throws MCP_RPC_ERROR with rpcCode/rpcData when the server returns a JSON-RPC error', async () => {
    const { fetch } = recorder(
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32601, message: 'method not found', data: { method: 'nope' } },
      }),
    )

    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'nope', fetch, id: 1 })).rejects.toThrowError(
      expect.objectContaining({
        code: 'MCP_RPC_ERROR',
        layer: 'transport',
        context: expect.objectContaining({ rpcCode: -32601, rpcData: { method: 'nope' } }),
      }) as unknown as Error,
    )
  })

  // The business fetches OUR hosted profile on every call and refuses when it
  // cannot (verified live: -32001 `UCP discovery failed`,
  // `data.code: 'profile_unreachable'`). That is our document failing, not the
  // merchant's — same condition `fetchAgentProfile` detects locally, reported
  // from the far side. `MCP_RPC_ERROR` would point the agent at the merchant.
  const PROFILE_UNREACHABLE_RESPONSE = {
    jsonrpc: '2.0',
    id: 1,
    error: {
      code: -32001,
      message: 'UCP discovery failed',
      data: { code: 'profile_unreachable' },
    },
  }

  const AGENT_PROFILE_URL = 'https://agent.example.invalid/agent.json'
  const PROFILE_PARAMS = {
    arguments: { meta: { 'ucp-agent': { profile: AGENT_PROFILE_URL } } },
  }

  it('maps -32001 profile_unreachable to AGENT_PROFILE_UNREACHABLE naming our URL', async () => {
    const { fetch } = recorder(jsonResponse(PROFILE_UNREACHABLE_RESPONSE))

    await expect(
      mcpRpc({
        endpoint: ENDPOINT,
        method: 'tools/list',
        params: PROFILE_PARAMS,
        fetch,
        id: 1,
      }),
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'AGENT_PROFILE_UNREACHABLE',
        // `client`, matching the local detection path — keeps code → layer a
        // function (lib/error-layers.test.ts).
        layer: 'client',
        context: expect.objectContaining({
          reason: 'business_reported',
          url: AGENT_PROFILE_URL,
        }) as unknown,
      }) as unknown as Error,
    )
  })

  it('the profile_unreachable envelope names the URL and `ucp doctor` on the wire', async () => {
    const { fetch } = recorder(jsonResponse(PROFILE_UNREACHABLE_RESPONSE))
    let caught: { message: string; cta?: { commands: { command: string }[] } } | undefined
    await mcpRpc({
      endpoint: ENDPOINT,
      method: 'tools/call',
      params: { name: 'search_catalog', ...PROFILE_PARAMS },
      fetch,
      id: 1,
    }).catch((err) => {
      caught = err as typeof caught
    })
    expect(caught?.message).toContain(AGENT_PROFILE_URL)
    expect(caught?.message).toContain('ucp doctor')
    expect(caught?.cta?.commands.map((c) => c.command)).toContain('ucp doctor')
  })

  it('falls back to a generic description when the request carried no profile URL', async () => {
    const { fetch } = recorder(jsonResponse(PROFILE_UNREACHABLE_RESPONSE))
    await expect(
      mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch, id: 1 }),
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'AGENT_PROFILE_UNREACHABLE',
        message: expect.stringContaining(
          'the agent profile URL sent with this request',
        ) as unknown as string,
      }) as unknown as Error,
    )
  })

  it('a different -32001 payload stays MCP_RPC_ERROR', async () => {
    // Only `data.code: 'profile_unreachable'` is the signal; the numeric code
    // sits in JSON-RPC's implementation-defined server-error range.
    const { fetch } = recorder(
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32001, message: 'UCP discovery failed', data: { code: 'other_thing' } },
      }),
    )
    await expect(
      mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', params: PROFILE_PARAMS, fetch, id: 1 }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: 'MCP_RPC_ERROR', layer: 'transport' }) as unknown as Error,
    )
  })

  it('throws SERVICE_UNAVAILABLE on HTTP 503 (spec-aligned, retryable)', async () => {
    const { fetch } = recorder(new Response('boom', { status: 503 }))

    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch })).rejects.toThrowError(
      expect.objectContaining({
        code: 'SERVICE_UNAVAILABLE',
        layer: 'transport',
        http_status: 503,
        retryable: true,
      }) as unknown as Error,
    )
  })

  it('throws AUTH_REQUIRED on HTTP 401 with handoff CTA', async () => {
    const { fetch } = recorder(new Response('unauthorized', { status: 401 }))

    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch })).rejects.toThrowError(
      expect.objectContaining({
        code: 'AUTH_REQUIRED',
        layer: 'transport',
        http_status: 401,
        retryable: false,
        cta: expect.objectContaining({
          description: expect.stringContaining('continue_url'),
        }),
      }) as unknown as Error,
    )
  })

  it('throws INSUFFICIENT_PERMISSIONS on HTTP 403 with handoff CTA', async () => {
    const { fetch } = recorder(new Response('forbidden', { status: 403 }))

    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch })).rejects.toThrowError(
      expect.objectContaining({
        code: 'INSUFFICIENT_PERMISSIONS',
        layer: 'transport',
        http_status: 403,
        retryable: false,
        cta: expect.objectContaining({
          description: expect.stringContaining('continue_url'),
        }),
      }) as unknown as Error,
    )
  })

  it('throws RATE_LIMITED on HTTP 429 (retryable)', async () => {
    const { fetch } = recorder(new Response('slow down', { status: 429 }))

    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch })).rejects.toThrowError(
      expect.objectContaining({
        code: 'RATE_LIMITED',
        layer: 'transport',
        http_status: 429,
        retryable: true,
      }) as unknown as Error,
    )
  })

  it('throws IDEMPOTENCY_CONFLICT on HTTP 409', async () => {
    const { fetch } = recorder(new Response('conflict', { status: 409 }))

    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch })).rejects.toThrowError(
      expect.objectContaining({
        code: 'IDEMPOTENCY_CONFLICT',
        layer: 'transport',
        http_status: 409,
        retryable: false,
      }) as unknown as Error,
    )
  })

  it('throws BUSINESS_SERVER_ERROR on HTTP 500 (retryable)', async () => {
    const { fetch } = recorder(new Response('boom', { status: 500 }))

    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch })).rejects.toThrowError(
      expect.objectContaining({
        code: 'BUSINESS_SERVER_ERROR',
        layer: 'transport',
        http_status: 500,
        retryable: true,
      }) as unknown as Error,
    )
  })

  it('falls back to TRANSPORT_HTTP_ERROR for unmapped 4xx (e.g. 418)', async () => {
    const { fetch } = recorder(new Response('teapot', { status: 418 }))

    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch })).rejects.toThrowError(
      expect.objectContaining({
        code: 'TRANSPORT_HTTP_ERROR',
        layer: 'transport',
        http_status: 418,
        retryable: false,
      }) as unknown as Error,
    )
  })

  it('JSON-RPC error path: HTTP 401 promotes to AUTH_REQUIRED (not MCP_RPC_ERROR)', async () => {
    const { fetch } = recorder(
      jsonResponse(
        {
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32000, message: 'AuthenticationRequired' },
        },
        { status: 401 },
      ),
    )

    await expect(
      mcpRpc({ endpoint: ENDPOINT, method: 'tools/call', fetch, id: 1 }),
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'AUTH_REQUIRED',
        http_status: 401,
        message: expect.stringContaining('AuthenticationRequired'),
      }) as unknown as Error,
    )
  })

  it('JSON-RPC error path: unmapped HTTP status keeps MCP_RPC_ERROR', async () => {
    // 422 is not in the spec's protocol-error table; preserve the more
    // specific MCP_RPC_ERROR rather than fall through to TRANSPORT_HTTP_ERROR.
    const { fetch } = recorder(
      jsonResponse(
        { jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'invalid input' } },
        { status: 422 },
      ),
    )

    await expect(
      mcpRpc({ endpoint: ENDPOINT, method: 'tools/call', fetch, id: 1 }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: 'MCP_RPC_ERROR', http_status: 422 }) as unknown as Error,
    )
  })

  it('surfaces JSON-RPC error details even when HTTP status is non-2xx', async () => {
    const { fetch } = recorder(
      jsonResponse(
        {
          jsonrpc: '2.0',
          id: 1,
          error: {
            code: -32001,
            message: 'UCP discovery failed',
            data: {
              code: 'invalid_profile_url',
              content: 'Unable to fetch agent profile: Missing profile uri',
            },
          },
        },
        { status: 422 },
      ),
    )

    await expect(
      mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch, id: 1 }),
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'MCP_RPC_ERROR',
        layer: 'transport',
        http_status: 422,
        message: expect.stringContaining(
          'invalid_profile_url: Unable to fetch agent profile: Missing profile uri',
        ),
        context: expect.objectContaining({
          http_status: 422,
          rpcCode: -32001,
          rpcData: expect.objectContaining({ code: 'invalid_profile_url' }),
        }),
      }) as unknown as Error,
    )
  })

  it('throws TRANSPORT_INVALID_JSON when the body is not parseable', async () => {
    const { fetch } = recorder(
      new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch })).rejects.toThrowError(
      expect.objectContaining({ code: 'TRANSPORT_INVALID_JSON' }) as unknown as Error,
    )
  })

  it('throws MCP_INVALID_RESPONSE when the envelope is missing both result and error', async () => {
    const { fetch } = recorder(jsonResponse({ jsonrpc: '2.0', id: 1 }))
    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch })).rejects.toThrowError(
      expect.objectContaining({ code: 'MCP_INVALID_RESPONSE' }) as unknown as Error,
    )
  })

  it('throws MCP_INVALID_RESPONSE when response id does not match request id', async () => {
    const { fetch } = recorder(jsonResponse({ jsonrpc: '2.0', id: 999, result: { ok: true } }))
    await expect(
      mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch, id: 1 }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: 'MCP_INVALID_RESPONSE' }) as unknown as Error,
    )
  })

  it('throws TRANSPORT_NETWORK_ERROR when fetch itself rejects', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof globalThis.fetch

    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch })).rejects.toThrowError(
      expect.objectContaining({
        code: 'TRANSPORT_NETWORK_ERROR',
        layer: 'transport',
      }) as unknown as Error,
    )
  })

  // Not UCP's MUST NOT — that covers the documents an exchange dereferences,
  // not this endpoint. This is ucp-cli's own policy: the negotiated profile is
  // where this endpoint comes from, so a 3xx is an out-of-band replacement for
  // a declared value, and a merchant who wants operations elsewhere declares
  // that endpoint instead. The refusal passes through untouched so one code
  // carries one remedy — relabelling it TRANSPORT_NETWORK_ERROR would say the
  // endpoint was unreachable when it answered.
  it('passes a refused redirect through instead of calling it a network error', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(null, {
          status: 307,
          headers: { location: 'https://shop.example.invalid/v2/mcp' },
        }),
    ) as unknown as typeof globalThis.fetch

    await expect(mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch })).rejects.toMatchObject(
      {
        code: 'TRANSPORT_REDIRECT_REFUSED',
        layer: 'transport',
        http_status: 307,
        message: expect.stringContaining('https://shop.example.invalid/v2/mcp'),
      },
    )
  })

  it('throws INVALID_INPUT when endpoint is not https', async () => {
    await expect(
      mcpRpc({ endpoint: 'http://shop.example.invalid/ucp/mcp', method: 'tools/list' }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT', layer: 'client' }) as unknown as Error,
    )
  })
})

// Transport failures must name a configured proxy in the MESSAGE: incur's
// error envelope is {code, message, retryable} and drops `context`, so this is
// the only channel a human or agent actually reads. Without it, "the proxy
// refused us" and "the merchant is down" look identical.
describe('mcpRpc — proxy annotation on transport failures', () => {
  beforeEach(() => {
    clearProxyEnv(vi.stubEnv)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    resetProxyStateForTests()
  })

  const rejectingFetch = () =>
    vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof globalThis.fetch

  it('names the proxy in the message when one is configured', async () => {
    vi.stubEnv('https_proxy', 'http://proxy.example:3128')
    await installProxyDispatcher()
    await expect(
      mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch: rejectingFetch() }),
    ).rejects.toMatchObject({
      code: 'TRANSPORT_NETWORK_ERROR',
      message: expect.stringContaining('proxy: enabled'),
    })
  })

  it('flags a failed proxy install as the reason requests went direct', async () => {
    vi.stubEnv('https_proxy', 'not-a-url')
    await installProxyDispatcher()
    await expect(
      mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch: rejectingFetch() }),
    ).rejects.toMatchObject({
      code: 'TRANSPORT_NETWORK_ERROR',
      message: expect.stringContaining('set but unusable'),
    })
  })

  it('adds nothing to the message when no proxy is configured', async () => {
    await installProxyDispatcher()
    await expect(
      mcpRpc({ endpoint: ENDPOINT, method: 'tools/list', fetch: rejectingFetch() }),
    ).rejects.toMatchObject({
      code: 'TRANSPORT_NETWORK_ERROR',
      message: expect.not.stringContaining('proxy'),
    })
  })
})
