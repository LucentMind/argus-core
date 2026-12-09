import { z } from './zodConfig'
import type { FieldAnnotation } from './drivers'

export const RISK_LEVELS = ['low', 'medium', 'high'] as const
export type RiskLevel = (typeof RISK_LEVELS)[number]

/** The in-process native-tools server; a registry entry may never claim it. */
export const RESERVED_INSTANCE_IDS = ['argus'] as const

const discoveredToolSchema = z.looseObject({
  name: z.string(),
  description: z.string().optional(),
  risk: z.enum(RISK_LEVELS),
  /** The server's `annotations.destructiveHint`, kept only when it is literally `true`. A hint
   *  can only RAISE a tool's risk (see `connectorToolRisk`), so absent and `false` mean the same
   *  thing: entries cached before this field existed fall back to the name convention. A boolean,
   *  not `literal(true)`, so a hand-edited `false` cannot fail the whole registry parse. */
  destructiveHint: z.boolean().optional()
})
export type DiscoveredTool = z.infer<typeof discoveredToolSchema>

const connectorInstanceSchema = z.looseObject({
  kind: z.string(), // OPEN slug — unknown kinds round-trip and render "unsupported kind"
  displayName: z.string().optional(),
  preset: z.string().optional(), // e.g. 'rovo' — selects form extras, nothing else
  enabled: z.boolean().default(true),
  config: z.unknown().optional(), // opaque; validated lazily per kind via connectorConfig()
  lastDiscovered: z.looseObject({ at: z.string(), tools: z.array(discoveredToolSchema) }).optional()
})
export type ConnectorInstance = z.infer<typeof connectorInstanceSchema>

/** config/mcp-servers.json — one entry per connector instance, key = instanceId. */
export const connectorsSchema = z.record(z.string(), connectorInstanceSchema)
export type ConnectorMap = z.infer<typeof connectorsSchema>

// --- per-kind config (same shape as `claude mcp` config, spec §2.1) --------

export const stdioConfigSchema = z.looseObject({
  command: z.string().default(''),
  args: z.array(z.string()).default(() => []),
  env: z.record(z.string(), z.unknown()).default(() => ({})) // values may be $secret refs
})
export type StdioConnectorConfig = z.infer<typeof stdioConfigSchema>

export const httpConfigSchema = z.looseObject({
  url: z.string().default(''),
  transport: z.enum(['http', 'sse']).default('http'),
  oauth: z.boolean().default(false),
  headers: z.record(z.string(), z.unknown()).default(() => ({})), // values may be $secret refs
  // --- confidential OAuth client (RFC 6749 §2.3.1). Generic, not Slack-specific: any MCP
  // server that refuses dynamic client registration needs exactly these four. Empty
  // clientId = the public-client + DCR path, which is what Rovo uses. ---
  clientId: z.string().default(''),
  clientSecret: z.unknown().optional(), // a $secret ref
  scopes: z.string().default(''), // space-separated; empty = let the SDK choose
  redirectUrl: z.string().default('') // empty = ephemeral loopback
})
export type HttpConnectorConfig = z.infer<typeof httpConfigSchema>

const KIND_SCHEMAS: Record<string, z.ZodType> = { stdio: stdioConfigSchema, http: httpConfigSchema }

/** Validate an opaque instance config for its kind; {} on unknown kind, defaults on invalid. */
export function connectorConfig<T>(kind: string, raw: unknown): T {
  const s = KIND_SCHEMAS[kind]
  if (!s) return {} as T
  const r = s.safeParse(raw ?? {})
  return (r.success ? r.data : s.parse({})) as T
}

// --- risk conventions (spec §2.5) -------------------------------------------

const HIGH_RE = /delete|transition|merge|remove/i
const LOW_WORDS = new Set(['get', 'list', 'search', 'read', 'view', 'fetch'])
const MEDIUM_WORDS = new Set(['create', 'update', 'add', 'comment', 'edit'])
/**
 * Generic dispatcher tools whose real operation is named in their ARGUMENTS, so the tool name
 * says nothing about how destructive one call is. They are rated as the worst operation they
 * can run. Exact names only: these are specific servers' tools, not a verb convention.
 *
 * Atlassian Rovo v2 (`/v2/mcp`) runs its ~450 deferred operations through three dispatchers,
 * `executeRead` / `executeWrite` / `executeDestructive` `{cloudId, name, inputs}`, and the
 * server refuses (403) an operation sent through the wrong one (checked live 2026-12-09):
 *
 * - `executeDestructive` ("deletes or irreversibly changes data", `destructiveHint: true`) is
 *   the ONLY route for v2's destructive operations (removals, permission revokes, closing a
 *   sprint), so it is HIGH like v1's named destructive tools.
 * - `executeWrite` (creates and edits, `destructiveHint: false`) and `executeRead` are left to
 *   the convention (MEDIUM), like v1's named creates and edits. Known trade-off, chosen by the
 *   owner: a MEDIUM session grant on `executeWrite` covers every deferred write, where a v1
 *   grant covered one operation.
 *
 * HIGH also means no session grant: each call is reviewed on its own card.
 *
 * This is the classifier rather than a default `toolRisk` override on the Rovo preset because
 * every consumer — both permission seams in risk.ts and the discovery list in mcp.ts — falls
 * back to this function, keyed only by tool name; an override would have to be seeded per
 * instance id at each call site, and a user override still wins over this either way.
 */
const HIGH_NAMES = new Set(['executeDestructive'])

/** First word of a camelCase / snake_case / kebab-case tool name, lowercased. */
function firstWord(name: string): string {
  return name.match(/^[a-z]+|^[A-Z][a-z]*/)?.[0]?.toLowerCase() ?? ''
}

/** Name-convention classification. HIGH dispatchers and HIGH verbs win anywhere; LOW/MEDIUM by first word; unmatched → MEDIUM. */
export function classifyToolName(name: string): RiskLevel {
  if (HIGH_NAMES.has(name) || HIGH_RE.test(name)) return 'high'
  const head = firstWord(name)
  if (LOW_WORDS.has(head)) return 'low'
  if (MEDIUM_WORDS.has(head)) return 'medium'
  return 'medium'
}

/**
 * A connector tool's effective risk: the user's `tool-risk.json` override, else HIGH when the
 * server marked the tool `destructiveHint: true`, else the name convention.
 *
 * Annotations come from the MCP server and are untrusted, so they only ever RAISE: a
 * `readOnlyHint` is ignored, and a destructive hint lifts the floor to HIGH but cannot pull a
 * name-convention HIGH down. The user's override still wins either way — it is the one place a
 * person said what this tool is.
 */
export function connectorToolRisk(
  name: string,
  override: RiskLevel | undefined,
  destructiveHint: boolean
): RiskLevel {
  if (override) return override
  return destructiveHint ? 'high' : classifyToolName(name)
}

/**
 * `<instanceId>/<toolName>` for every tool whose last discovery carried `destructiveHint: true`.
 * The permission gate reads this per decision. A connector never probed contributes nothing, so
 * its tools keep the name convention as their floor.
 */
export function destructiveToolKeys(map: ConnectorMap): Set<string> {
  const keys = new Set<string>()
  for (const [id, inst] of Object.entries(map)) {
    for (const t of inst.lastDiscovered?.tools ?? []) {
      if (t.destructiveHint === true) keys.add(`${id}/${t.name}`)
    }
  }
  return keys
}

// --- $secret references ------------------------------------------------------

export interface SecretRef {
  $secret: string
}

export function isSecretRef(v: unknown): v is SecretRef {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    typeof (v as Record<string, unknown>).$secret === 'string'
  )
}

export function collectSecretRefs(v: unknown): string[] {
  if (isSecretRef(v)) return [v.$secret]
  if (Array.isArray(v)) return v.flatMap(collectSecretRefs)
  if (typeof v === 'object' && v !== null) return Object.values(v).flatMap(collectSecretRefs)
  return []
}

/** Deep-copy `v` with every $secret ref replaced by its plaintext; unresolvable refs become '' and are reported. */
export function resolveSecretRefs(
  v: unknown,
  lookup: (name: string) => string | null
): { value: unknown; missing: string[] } {
  const missing: string[] = []
  const walk = (x: unknown): unknown => {
    if (isSecretRef(x)) {
      const s = lookup(x.$secret)
      if (s == null) {
        missing.push(x.$secret)
        return ''
      }
      return s
    }
    if (Array.isArray(x)) return x.map(walk)
    if (typeof x === 'object' && x !== null)
      return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, walk(val)]))
    return x
  }
  return { value: walk(v), missing }
}

// --- forms + preset (rendered by AnnotatedForm, settings-spec mechanism) -----

export const CONNECTOR_FORMS: Record<string, Record<string, FieldAnnotation>> = {
  stdio: {
    command: { control: 'text', label: 'Command', placeholder: 'npx', order: 1 },
    args: {
      control: 'text',
      label: 'Arguments (space-separated)',
      placeholder: '-y my-mcp-server',
      order: 2
    },
    env: {
      control: 'textarea',
      label: 'Environment (JSON object; values may be {"$secret":"name"})',
      placeholder: '{}',
      order: 3
    }
  },
  http: {
    url: { control: 'text', label: 'URL', placeholder: 'https://…', order: 1 },
    transport: {
      control: 'select',
      label: 'Transport',
      options: ['http', 'sse'],
      order: 2,
      defaultValue: 'http'
    },
    headers: {
      control: 'textarea',
      label: 'Headers (JSON object; values may be {"$secret":"name"})',
      placeholder: '{}',
      order: 3
    }
  }
}

/**
 * Extra fields shown only on preset cards. Empty as of Part 3a — Jira/Confluence REST run
 * OAuth-only through the gateway, so the Rovo card is Authorize-only (no token form fields).
 */
export const ROVO_FORM_EXTRAS: Record<string, FieldAnnotation> = {}

/**
 * The read-only evidence set. Deliberately NOT Slack's full `scopes_supported` (28 scopes,
 * including canvases:write and files:write) — the SDK would otherwise request all of them and
 * the user would have to declare every one on their Slack app.
 */
export const SLACK_DEFAULT_SCOPES = [
  'channels:history',
  'channels:read',
  'groups:history',
  'groups:read',
  'im:history',
  'im:read',
  'mpim:history',
  'mpim:read',
  'users:read',
  'search:read.public',
  'search:read.private',
  'files:read'
].join(' ')

/** Extra fields on the Slack preset card. Orders start at 10 so they sort after http's 1-3. */
export const SLACK_FORM_EXTRAS: Record<string, FieldAnnotation> = {
  clientId: {
    control: 'text',
    label: 'Client ID',
    placeholder: '1234567890.1234567890',
    order: 10,
    help: 'From your Slack app at api.slack.com/apps → Basic Information. Slack does not support dynamic client registration, so the app must exist before you authorize.'
  },
  clientSecret: {
    control: 'password',
    label: 'Client secret',
    order: 11,
    sensitive: true,
    help: 'Stored in the OS keychain; the config file keeps only a reference.'
  },
  scopes: {
    control: 'textarea',
    label: 'User scopes (space-separated)',
    placeholder: SLACK_DEFAULT_SCOPES,
    order: 12,
    defaultValue: SLACK_DEFAULT_SCOPES,
    help: 'Each of these must also be declared as a User Token Scope on the Slack app, or authorization is rejected.'
  },
  redirectUrl: {
    control: 'text',
    label: 'Redirect URL',
    placeholder: 'http://localhost:8080/callback',
    order: 13,
    defaultValue: 'http://localhost:8080/callback',
    help: 'Must match a Redirect URL registered on the Slack app. A localhost URL is captured automatically; any other URL means you paste the code back here.'
  }
}

// --- presets (config/connector-presets.json over these built-ins) ------------

export const presetSchema = z.looseObject({
  displayName: z.string(),
  kind: z.string(),
  config: z.unknown().optional(),
  links: z.record(z.string(), z.string()).default(() => ({}))
})
export type ConnectorPreset = z.infer<typeof presetSchema>

export const presetsSchema = z.record(z.string(), presetSchema)
export type ConnectorPresets = z.infer<typeof presetsSchema>

/** Rovo's v2 endpoint. v1 (`/v1/...`) is removed by Atlassian on 2027-03-01. */
export const ROVO_V2_URL = 'https://mcp.atlassian.com/v2/mcp'

/** True for a Rovo URL on the retiring v1 path. Pure: safe for the renderer. */
export function isRetiringRovoUrl(url: unknown): boolean {
  if (typeof url !== 'string' || !url) return false
  try {
    return new URL(url).pathname.startsWith('/v1/')
  } catch {
    return false
  }
}

export const DEFAULT_PRESETS: ConnectorPresets = {
  rovo: {
    displayName: 'Atlassian Rovo',
    kind: 'http',
    config: { url: ROVO_V2_URL, transport: 'http', oauth: true },
    links: {}
  },
  slack: {
    displayName: 'Slack',
    kind: 'http',
    // Slack: "We do not support SSE-based connections or Dynamic Client Registration at this
    // time." clientId/clientSecret are intentionally absent — the user brings their own app.
    config: {
      url: 'https://mcp.slack.com/mcp',
      transport: 'http',
      oauth: true,
      scopes: SLACK_DEFAULT_SCOPES,
      redirectUrl: 'http://localhost:8080/callback'
    },
    links: {}
  }
}

// --- runtime + IPC payload shapes --------------------------------------------

export type ConnectorRuntimeState =
  | { state: 'never-connected' }
  | { state: 'connected'; at: string; toolCount: number }
  | { state: 'needs-auth' }
  | { state: 'error'; reason: string }

export type OAuthStatus = 'authorized' | 'not-authorized' | 'error'

export interface ConnectorsPayload {
  connectors: ConnectorMap
  runtime: Record<string, ConnectorRuntimeState>
  oauth: Record<string, OAuthStatus>
  /** instanceId → last Atlassian REST auth-error message (absent = healthy). Part 3. */
  rest: Record<string, string>
  loadError: string | null
  secretsAvailable: boolean
  secretsLoadError: string | null
  presets: ConnectorPresets
}

/** Result of composing enabled connectors for a new session (Agent SDK mcpServers map + logged skips). */
export interface ComposedMcp {
  servers: Record<string, unknown>
  skipped: Array<{ instanceId: string; reason: string }>
  /** Stable hash of `servers` (main/services/mcp.ts `fingerprintServers`). A change means a
   *  live session's frozen mcpServers map is stale and must be rebuilt. */
  fingerprint: string
}
