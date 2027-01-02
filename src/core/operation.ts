// Generic MCP operation dispatcher.
//
// Discovery owns profile negotiation and tools/list hydration. This layer owns
// the last mile: tool lookup, UCP agent metadata composition, schema validation
// against the resolved tool inputSchema, and the `tools/call` envelope.
//
// This module is service-agnostic — it knows nothing about `dev.ucp.shopping`
// or any other UCP service. Domain bindings live in `src/services/*` and
// build typed helpers on top of `serviceOp`.

import { randomUUID } from 'node:crypto'
import type { AnySchema, ErrorObject } from 'ajv'
// `Ajv2020` registers the JSON Schema draft 2020-12 meta-schema, which is
// the dialect MCP servers declare in tool inputSchemas (MCP 2025-11-25 /
// SEP-1613). Plain `Ajv` is draft-07-only and throws on the 2020-12 meta
// URI before even looking at the schema content.
import { Ajv2020 } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'

import { ErrorCodes, UcpError } from '../lib/errors.js'
import { omitUndefined } from '../lib/omit-undefined.js'
import { type DiscoveredBusiness, type DiscoverOptions, discover } from './discover.js'
import { mcpRpc } from './mcp-client.js'
import { RELEASES } from './releases.js'
import { vlog } from './verbose.js'

export type CallOperationCallerOptions = Pick<
  DiscoverOptions,
  'cacheDir' | 'fetch' | 'force' | 'headers' | 'profile' | 'signal'
> & {
  /**
   * `--dry-run`: run the full pre-flight (discover → meta inject → schema
   * validate) and return a {@link DryRunPreview} instead of issuing
   * `tools/call`. The preview shows EXACTLY what would have hit the wire,
   * including the `meta.idempotency-key` UUID and `meta.ucp-agent` envelope.
   * Validation still fires — a payload that would fail SCHEMA_VALIDATION_FAILED
   * with a real call also fails here. That's deliberate: dry-run should match
   * a real call through discovery and validation, stopping only before the
   * operation's `tools/call`. Cold or forced discovery can still use network.
   */
  dryRun?: boolean
  /**
   * Internal-only side-channel: fired once after `discover()` resolves and
   * before `tools/call`. The CLI uses this to surface the trusted negotiated
   * view in CTAs (extension hints) without forcing a redundant discover() at
   * the call site or breaking the public helper signature (`Promise<unknown>`).
   * Not part of the supported library API — name is underscore-prefixed and
   * documented as internal so external callers don't grow a dependency on it.
   */
  _onDiscover?: (discovered: DiscoveredBusiness) => void
}

// Keep the forwarding seam explicit so undefined optional keys are omitted
// (exactOptionalPropertyTypes treats `key: undefined` as distinct from
// absence). Profile selection, including its URL, belongs to discovery.
export function forwardCallOptions(options: CallOperationCallerOptions): CallOperationOptions {
  return omitUndefined({
    cacheDir: options.cacheDir,
    fetch: options.fetch,
    force: options.force,
    headers: options.headers,
    profile: options.profile,
    signal: options.signal,
    dryRun: options.dryRun,
    _onDiscover: options._onDiscover,
  })
}

export interface CallOperationInput {
  capability: string
  toolName: string
  input: Record<string, unknown>
}

// Factory for service-domain helpers. Each `src/services/*` module binds
// this to its UCP capability id (`dev.ucp.shopping`, `dev.ucp.payments`, …)
// once and exposes typed per-tool functions. Keeping the helpers as named
// exports — not a Map — preserves IDE auto-import and tree-shaking.
//
// `opName` aligns with the body sub-domain the helper operates on (e.g.
// 'cart', 'checkout', 'catalog') and is used by CLI view resolution.
//
// The returned function carries `capability`, `toolName`, and `opName` as own
// properties. `--input-schema` reads capability/toolName to look up the
// operation input schema without dispatching `tools/call`; `--view :alias`
// reads opName to resolve bundled capability-scoped views. Avoids parallel
// registries — introspection/projection stay in sync with dispatch helpers.
export interface ServiceOpHelper {
  (
    businessUrl: string,
    input: Record<string, unknown>,
    options?: CallOperationCallerOptions,
  ): Promise<unknown>
  capability: string
  toolName: string
  opName: string
}

export function serviceOp(capability: string, toolName: string, opName: string): ServiceOpHelper {
  const helper: ServiceOpHelper = Object.assign(
    (
      businessUrl: string,
      input: Record<string, unknown>,
      options: CallOperationCallerOptions = {},
    ): Promise<unknown> =>
      callOperation(businessUrl, { capability, toolName, input }, forwardCallOptions(options)),
    { capability, toolName, opName },
  )
  return helper
}

export interface CallOperationOptions
  extends Pick<DiscoverOptions, 'cacheDir' | 'fetch' | 'force' | 'headers' | 'profile' | 'signal'> {
  dryRun?: boolean
  /** See {@link CallOperationCallerOptions._onDiscover}. */
  _onDiscover?: (discovered: DiscoveredBusiness) => void
}

/**
 * What `--dry-run` returns instead of the upstream MCP response. The shape
 * is JSON-serializable and self-documenting so agents (or humans) can paste
 * it into a bug report and reconstruct the request without any CLI replay.
 *
 * `dry_run: true` is the discriminator that callers (cli.ts opRun) check to
 * branch off the normal envelope path. The marker is on the result, not in
 * an out-of-band channel, because callers that wrap helpers (test harnesses,
 * future RPC client) need a structural signal that travels with the value.
 *
 * Dispatch identity (business / endpoint / transport) is NOT stamped here —
 * it lives at envelope root for every UCP op response, dry-run or live, so
 * agents read it from one canonical place. Re-emitting it inside the preview
 * would invite divergence (different values for `business` between root and
 * preview already bit us once).
 */
export interface DryRunPreview {
  dry_run: true
  /**
   * Human/agent-facing explanation. Lives on the value (not in a CTA) because
   * incur strips CTA blocks with empty `commands`, and the only honest "next
   * command" here is the same one minus `--dry-run` — not a new step worth
   * suggesting. The note instead names the surprising bit: that `arguments`
   * is wire-faithful, post meta injection.
   */
  note: string
  capability: string
  tool: { name: string }
  /** Exact `arguments` the dispatcher would send (post meta-injection + validation). */
  arguments: Record<string, unknown>
}

/** Type guard for the {@link DryRunPreview} discriminator. */
export function isDryRunPreview(value: unknown): value is DryRunPreview {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).dry_run === true
  )
}

// The request went out, but no reply says whether the business acted on it.
const OUTCOME_UNKNOWN: ReadonlySet<string> = new Set([
  ErrorCodes.TRANSPORT_NETWORK_ERROR,
  ErrorCodes.BUSINESS_SERVER_ERROR,
  ErrorCodes.SERVICE_UNAVAILABLE,
])

export async function callOperation<T = unknown>(
  businessUrl: string,
  input: CallOperationInput,
  options: CallOperationOptions = {},
): Promise<T> {
  const resolved = await discover(businessUrl, {
    capabilities: [input.capability],
    ...omitUndefined({
      cacheDir: options.cacheDir,
      fetch: options.fetch,
      force: options.force,
      headers: options.headers,
      profile: options.profile,
      signal: options.signal,
    }),
  })
  // Fire the internal side-channel as soon as discover succeeds — before any
  // possible OPERATION_NOT_OFFERED throw — so the CLI has the trusted view
  // even on the error path (CTAs on transport-layer failures can still
  // benefit from advertised-capability context).
  options._onDiscover?.(resolved)

  const negotiated = resolved.negotiated[input.capability]
  const tool = negotiated?.tools[input.toolName]
  if (negotiated === undefined || tool === undefined) {
    throw new UcpError({
      layer: 'transport',
      code: ErrorCodes.OPERATION_NOT_OFFERED,
      message: `business does not expose "${input.toolName}"`,
      context: {
        business: resolved.business,
        capability: input.capability,
        offered: negotiated === undefined ? [] : Object.keys(negotiated.tools).sort(),
      },
    })
  }

  const args = withProfileMetadata(input.input, resolved.protocol.agentProfileUrl)
  validateOperationInput({
    business: resolved.business,
    capability: input.capability,
    toolName: input.toolName,
    schema: tool.inputSchema,
    args,
    // Extension-key grammar is per-release, and the release is whatever Step 1
    // negotiated for THIS call. `protocol.version` is a `Version`, so the
    // registry lookup is total.
    reverseDomainPattern: RELEASES[resolved.protocol.version].reverseDomainPattern,
  })

  if (options.dryRun === true) {
    // Short-circuit AFTER validation/meta injection so the preview matches
    // the bytes a real call would emit. Returning DryRunPreview as T is
    // intentional — every caller already accepts unknown and branches via
    // isDryRunPreview at the cli.ts boundary. Avoids forking the type
    // surface for what is fundamentally a debug detour.
    const preview: DryRunPreview = {
      dry_run: true,
      note: "The operation's tools/call request was not issued. Discovery may still have used network on a cold or forced cache. `arguments` is exactly what the operation would send, including the auto-injected meta.idempotency-key and meta.ucp-agent. Re-run without --dry-run to dispatch. Envelope root carries `business`/`endpoint`/`transport` — the canonical dispatch target.",
      capability: input.capability,
      tool: { name: tool.name },
      arguments: args,
    }
    return preview as T
  }

  const raw = await mcpRpc<unknown>({
    endpoint: negotiated.endpoint,
    method: 'tools/call',
    params: {
      name: tool.name,
      arguments: args,
    },
    ...omitUndefined({
      fetch: options.fetch,
      signal: options.signal,
      headers: options.headers,
    }),
  }).catch((err: unknown) => {
    // The order may exist although its reply was lost. A rerun would generate a
    // new key, so name the one this request carried.
    if (
      input.toolName === 'complete_checkout' &&
      err instanceof UcpError &&
      OUTCOME_UNKNOWN.has(err.code)
    ) {
      const { 'idempotency-key': key } = args.meta as Record<string, unknown>
      err.message += `. The order may have been placed: check with "checkout get" first. If that does not settle it, send the identical request again with idempotency key ${key}`
    }
    throw err
  })
  // MCP tools/call wraps results in { content:[{type:'text',text:'<json>'}], isError? }.
  // Unwrap to the inner UCP envelope so callers never see the transport wrapper.
  // isError:true is not special-cased here — callers (e.g. opRun's isEscalationEnvelope
  // check) inspect the parsed inner value and handle it semantically.
  return unwrapMcpCallResult(raw) as T
}

// Detect and unwrap the MCP tools/call content envelope. Returns the parsed
// inner value when the shape matches; returns the original otherwise so callers
// that receive non-standard responses don't silently lose data.
//
// MCP `tools/call` has two ways to express the result body:
//   - `structuredContent: {...}` — already-parsed JSON (newer; preferred when present)
//   - `content: [{type:'text', text:'<JSON>'}]` — text fallback (legacy / display)
// A server may emit either or both. We prefer `structuredContent` because it's
// cheaper (no re-parse) and lossless (no JSON.stringify round-trip); if it's
// missing we fall back to parsing the text payload. Either path produces the
// same logical UCP envelope `{ucp, ...payload}`.
export function unwrapMcpCallResult(result: unknown): unknown {
  if (typeof result !== 'object' || result === null) return result
  const r = result as Record<string, unknown>

  if (typeof r.structuredContent === 'object' && r.structuredContent !== null) {
    return r.structuredContent
  }

  if (!Array.isArray(r.content) || r.content.length === 0) return result
  const first = r.content[0]
  if (typeof first !== 'object' || first === null) return result
  const text = (first as Record<string, unknown>).text
  if (typeof text !== 'string') return result
  try {
    return JSON.parse(text)
  } catch {
    return result
  }
}

// `meta.ucp-agent` is protocol-owned: it carries the agent's identity envelope
// and is composed by this dispatcher, never by user input. Other `meta.*`
// keys remain a forward-compat namespace the caller may populate.
//
// `meta.idempotency-key`: cancel_cart, complete_checkout, and cancel_checkout
// require it per spec; idempotent ops don't, but accepting one is harmless.
// Rather than introspect the inputSchema for the requirement (brittle under
// allOf + $ref composition), unconditionally inject a UUIDv4 unless the
// caller supplied one. Mirrors HTTP idempotency-key conventions.
function withProfileMetadata(
  input: Record<string, unknown>,
  profileUrl: string,
): Record<string, unknown> {
  const userMeta = input.meta
  if (userMeta !== undefined && !isPlainObject(userMeta)) {
    throw new UcpError({
      layer: 'client',
      code: ErrorCodes.INVALID_INPUT,
      message: 'operation input "meta" must be an object',
      context: { meta: userMeta },
    })
  }
  if (userMeta !== undefined && 'ucp-agent' in userMeta) {
    throw new UcpError({
      layer: 'client',
      code: ErrorCodes.INVALID_INPUT,
      message: 'operation input cannot set meta.ucp-agent (protocol-owned by the dispatcher)',
    })
  }
  const meta: Record<string, unknown> = {
    ...(userMeta ?? {}),
    'ucp-agent': { profile: profileUrl },
  }
  if (!('idempotency-key' in meta)) {
    meta['idempotency-key'] = randomUUID()
  }
  return { ...input, meta }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Pre-flight input validation is best-effort: the server is the authoritative
// validator and will return SCHEMA_VALIDATION_FAILED for genuinely bad
// payloads. The client signals it can give (compile failure, unknown plain
// field) are uncertainty/policy preferences, not contract violations.
//
// Operating modes:
//   default                  silent. Fast path for agents.
//   --verbose / UCP_VERBOSE  emit `vlog()` traces so operators can diagnose.
//   UCP_STRICT_SCHEMA=1      escalate soft signals to hard `UcpError` throws
//                            (the pre-2026-05 behavior). Useful in CI and for
//                            paranoid local development.
//
// Payload validation against a successfully compiled schema is NOT a soft
// signal: it stays a hard throw in every mode — typos benefit from a fast
// local failure rather than a round-trip to the server.
function strictSchemaMode(): boolean {
  const v = process.env.UCP_STRICT_SCHEMA
  return v === '1' || v === 'true'
}

function validateOperationInput(opts: {
  business: string
  capability: string
  toolName: string
  schema: unknown
  args: Record<string, unknown>
  reverseDomainPattern: RegExp
}): void {
  const ajv = new Ajv2020({ allErrors: true, strict: false })
  addFormats(ajv)

  flagUnknownPlainFields({
    business: opts.business,
    capability: opts.capability,
    toolName: opts.toolName,
    schema: opts.schema,
    args: opts.args,
    reverseDomainPattern: opts.reverseDomainPattern,
  })
  let validate: ReturnType<typeof ajv.compile>
  try {
    validate = ajv.compile(opts.schema as AnySchema)
  } catch (err) {
    if (strictSchemaMode()) {
      throw new UcpError({
        layer: 'transport',
        code: ErrorCodes.MCP_INVALID_RESPONSE,
        message: `business returned an invalid input schema for "${opts.toolName}"`,
        cause: err as Error,
        context: {
          business: opts.business,
          capability: opts.capability,
          tool: opts.toolName,
          schema: opts.schema,
        },
      })
    }
    vlog(
      `validate: skipped "${opts.toolName}" — cannot compile published schema (${(err as Error).message}); server will validate`,
    )
    return
  }

  if (validate(opts.args)) return

  const errors = validate.errors ?? []
  throw new UcpError({
    layer: 'client',
    code: ErrorCodes.SCHEMA_VALIDATION_FAILED,
    message: `operation input failed schema validation for "${opts.toolName}": ${formatAjvErrors(errors)}`,
    // `schema` is here so library callers (who get the raw UcpError) can
    // recover without a second `--input-schema` round-trip. The CLI surfaces a
    // recovery cta to agents on the wire envelope; the schema itself only
    // reaches the wire once incur supports passthrough of `error.context`
    // (today's incur strips it from the thrown-error catch path).
    context: {
      kind: 'operation-input',
      business: opts.business,
      capability: opts.capability,
      tool: opts.toolName,
      errors,
      input: opts.args,
      schema: opts.schema,
    },
  })
}

// Plain-field policy is a client opinion, not a contract gate. The server
// owns the actual accept/reject decision — if it accepts a field we flagged,
// the agent gets a successful response and we were wrong to nag. Default
// behavior surfaces the policy via `--verbose` (operators debugging payload
// shape see what got flagged) and lets the request through.
// `UCP_STRICT_SCHEMA=1` restores the throw for CI / paranoid local use.
function flagUnknownPlainFields(opts: {
  business: string
  capability: string
  toolName: string
  schema: unknown
  args: Record<string, unknown>
  reverseDomainPattern: RegExp
}): void {
  const unknown = findUnknownPlainFields(opts.schema, opts.args, '', opts.reverseDomainPattern)
  if (unknown.length === 0) return

  if (strictSchemaMode()) {
    throw new UcpError({
      layer: 'client',
      code: ErrorCodes.SCHEMA_VALIDATION_FAILED,
      message: `operation input contains unknown field${unknown.length === 1 ? '' : 's'} for "${opts.toolName}": ${formatUnknownFields(unknown)}. The business's advertised input schema does not list this field, and per client policy only listed fields plus reverse-DNS extension keys are sent (some canonical UCP fields are still spec-valid but require explicit business support). Run \`<op> --input-schema\` to see what this business actually accepts.`,
      context: {
        kind: 'operation-input',
        business: opts.business,
        capability: opts.capability,
        tool: opts.toolName,
        unknown_fields: unknown,
        input: opts.args,
        schema: opts.schema,
      },
    })
  }
  vlog(
    `validate: "${opts.toolName}" carries field${unknown.length === 1 ? '' : 's'} not listed in published schema: ${formatUnknownFields(unknown)} (server will accept or reject)`,
  )
}

function formatUnknownFields(fields: string[]): string {
  const shown = fields.slice(0, 5).join(', ')
  if (fields.length <= 5) return shown
  return `${shown}, +${fields.length - 5} more`
}

function findUnknownPlainFields(
  schema: unknown,
  value: unknown,
  path: string,
  reverseDomainPattern: RegExp,
): string[] {
  if (typeof schema === 'boolean') return []
  if (!isPlainObject(schema)) return []

  if (Array.isArray(value)) {
    const itemSchema = schema.items
    if (itemSchema === undefined) return []
    return value.flatMap((item, index) =>
      findUnknownPlainFields(itemSchema, item, joinJsonPath(path, index), reverseDomainPattern),
    )
  }

  if (!isPlainObject(value)) return []

  // Intentionally conservative v0 pass: enforce closed plain-key policy on
  // object schemas that expose a direct `properties` map. Composed schemas
  // (`oneOf`/`anyOf`/`allOf`/`$ref`) still fall through to AJV. Extending this
  // walker to resolve composition is future work; do not silently mutate input.
  const properties = isPlainObject(schema.properties) ? schema.properties : undefined
  if (properties === undefined) return []

  const unknown: string[] = []
  for (const [key, child] of Object.entries(value)) {
    const propertySchema = properties[key]
    if (propertySchema === undefined) {
      if (path === '' && key === 'meta') {
        unknown.push(
          ...findUnknownPlainFields(
            protocolMetaExtensionSchema(),
            child,
            '/meta',
            reverseDomainPattern,
          ),
        )
        continue
      }
      if (isAllowedUnknownExtensionKey(path, key, reverseDomainPattern)) continue
      unknown.push(joinJsonPath(path, key))
      continue
    }
    unknown.push(
      ...findUnknownPlainFields(
        propertySchema,
        child,
        joinJsonPath(path, key),
        reverseDomainPattern,
      ),
    )
  }
  return unknown
}

function protocolMetaExtensionSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: true,
    properties: {
      'idempotency-key': { type: 'string' },
      'ucp-agent': { type: 'object' },
    },
  }
}

function isAllowedUnknownExtensionKey(
  path: string,
  key: string,
  reverseDomainPattern: RegExp,
): boolean {
  // `meta.idempotency-key` is protocol-owned and injected by this dispatcher;
  // many business schemas omit it even when the protocol accepts it. All
  // caller-defined extension keys should be reverse-DNS names so typo-like
  // plain English aliases (`address_subdivision`, `zip_code`) fail fast.
  if (path === '/meta' && key === 'idempotency-key') return true
  return isReverseDnsKey(key, reverseDomainPattern)
}

/**
 * Shape check for a caller-supplied extension key against the NEGOTIATED
 * release's `reverse_domain_name` grammar (`release(v).reverseDomainPattern`,
 * codegen'd per release — never hand-copied).
 *
 * The grammar is not stable across releases and 2026-04-08 is strictly
 * narrower than 2026-08-25: 04-08 is `^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_]*)+$`
 * — no hyphens anywhere, no digit-leading segments — while 08-25 allows
 * interior hyphens in the first label (punycode TLDs like `xn--p1ai`) and
 * digit-leading later segments. So `com.example-shop.checkout`,
 * `com.2example.cart`, and `xn--p1ai.example.checkout` are valid at 08-25 and
 * INVALID at 04-08. Using one release's pattern for the other would either
 * reject keys the business accepts or pass keys its `propertyNames` validator
 * rejects at submission time.
 *
 * The patterns are anchored and flagless, so `.test` is stateless and safe to
 * call repeatedly on the shared registry RegExp.
 */
export function isReverseDnsKey(key: string, reverseDomainPattern: RegExp): boolean {
  return reverseDomainPattern.test(key)
}

function joinJsonPath(base: string, segment: string | number): string {
  const escaped = String(segment).replaceAll('~', '~0').replaceAll('/', '~1')
  return `${base}/${escaped}`
}

function formatAjvErrors(errors: ErrorObject[]): string {
  if (errors.length === 0) return 'unknown validation error'
  return errors
    .slice(0, 3)
    .map((error) => `${error.instancePath || '<root>'}: ${error.message ?? error.keyword}`)
    .join('; ')
}
