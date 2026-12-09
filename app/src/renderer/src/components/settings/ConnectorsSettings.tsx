import { useState } from 'react'
import { Globe, GlobeOff } from 'lucide-react'
import {
  CONNECTOR_FORMS,
  ROVO_FORM_EXTRAS,
  SLACK_FORM_EXTRAS,
  RESERVED_INSTANCE_IDS,
  collectSecretRefs,
  isRetiringRovoUrl,
  type ConnectorInstance,
  type ConnectorRuntimeState,
  type HttpConnectorConfig,
  type OAuthStatus
} from '../../../../shared/connectors'
import { connectorsStore, useConnectorsPayload } from '../../lib/connectorsStore'
import { settingsStore, useSettingsPayload } from '../../lib/settingsStore'
import { formValue, commitField, commitSecret } from '../../lib/connectorForm'
import { confirm } from '../../lib/confirmStore'
import { AnnotatedForm } from './AnnotatedForm'
import {
  SettingsSection,
  SettingRow,
  Switch,
  DraftInput,
  SettingsSkeleton,
  FIELD
} from './settingsLayout'
import { SourceControl } from './SourceControl'
import { JiraSettings } from './JiraSettings'
import { Btn, Card, Chip, MenuButton } from '../ui'
import { DEFAULT_WATERMARK_TEXT } from '../../../../shared/settings'

const WATERMARK_TARGETS = [
  { key: 'jira', label: 'Jira comments', hint: 'The RCA exec summary posted to the linked issue.' },
  { key: 'github', label: 'GitHub PR comments', hint: 'Findings posted to a bound pull request.' }
] as const

function statusChip(
  inst: ConnectorInstance,
  rt: ConnectorRuntimeState | undefined
): React.JSX.Element {
  if (!inst.enabled) return <Chip tone="neutral">disabled</Chip>
  switch (rt?.state) {
    case 'connected':
      return (
        <span title="connected" className="flex shrink-0 items-center">
          <Globe size={15} role="img" aria-label="connected" className="text-signal" />
        </span>
      )
    case 'error':
      return <Chip tone="danger">error</Chip>
    case 'needs-auth':
      return (
        <span title="needs auth" className="flex shrink-0 items-center">
          <GlobeOff size={15} role="img" aria-label="needs auth" className="text-danger" />
        </span>
      )
    default:
      return <Chip tone="neutral">never connected</Chip>
  }
}

function toolSummary(inst: ConnectorInstance): string | null {
  const tools = inst.lastDiscovered?.tools
  if (!tools?.length) return null
  const n = (r: string): number => tools.filter((t) => t.risk === r).length
  return `${tools.length} tools · ${n('low')} low · ${n('medium')} medium · ${n('high')} high`
}

const RISK_TONE = { low: 'review', medium: 'neutral', high: 'danger' } as const

function ConnectorCard({
  id,
  inst,
  rt,
  oauthStatus,
  restError,
  secretsAvailable,
  editing,
  onToggleEdit
}: {
  id: string
  inst: ConnectorInstance
  rt: ConnectorRuntimeState | undefined
  oauthStatus: OAuthStatus | undefined
  restError: string | undefined
  secretsAvailable: boolean
  editing: boolean
  onToggleEdit: () => void
}): React.JSX.Element {
  const [toolsOpen, setToolsOpen] = useState(false)
  const [testing, setTesting] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)
  const [pendingCode, setPendingCode] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const supported = Boolean(CONNECTOR_FORMS[inst.kind])
  const cfg = (inst.config ?? {}) as Record<string, unknown>
  const httpCfg = cfg as Partial<HttpConnectorConfig>
  const isOauth = inst.kind === 'http' && httpCfg.oauth === true
  // A confidential-client server (a configured redirectUrl, e.g. Slack) has no
  // registration_endpoint — clicking Authorize with no Client ID yet entered reaches the
  // SDK's dynamic-client-registration fallback and fails with "Incompatible auth server:
  // does not support dynamic client registration". Disable before the click, not just after
  // (main/oauth.ts's authorize() also guards this server-side). Rovo has no redirectUrl
  // configured, so this never disables its card.
  // .trim() on the test only, mirroring main/oauth.ts's missingClientId(): a space-only Client
  // ID must not read as "configured" here either, or Authorize enables into the same opaque
  // Slack failure this guard exists to avoid. The stored config value is left untrimmed.
  const needsClientId = Boolean(httpCfg.redirectUrl) && !httpCfg.clientId?.trim()
  const summary = toolSummary(inst)
  const secretGap = !secretsAvailable && collectSecretRefs(inst.config).length > 0
  const annotations = {
    ...(CONNECTOR_FORMS[inst.kind] ?? {}),
    ...(inst.preset === 'rovo' ? ROVO_FORM_EXTRAS : {}),
    ...(inst.preset === 'slack' ? SLACK_FORM_EXTRAS : {})
  }

  function test(): void {
    setTesting(true)
    void window.argus.connectors.test(id).finally(() => setTesting(false))
  }

  function remove(): void {
    void confirm({
      title: `Remove connector "${inst.displayName ?? id}"?`,
      confirmLabel: 'Remove',
      danger: true
    }).then((ok) => {
      if (ok) void connectorsStore.patch({ [id]: null })
    })
  }

  function authorize(): void {
    setAuthError(null)
    setPendingCode(null)
    void window.argus.connectors
      .oauth(id)
      .then((r: { ok: boolean; error?: string; needsCode?: boolean }) => {
        // needsCode is not a failure: the consent page is open and the redirect is one
        // Argus cannot listen on, so the code comes back by hand.
        if (r.needsCode) setPendingCode('')
        else if (!r.ok) setAuthError(r.error ?? 'authorization failed')
      })
  }

  function submitCode(): void {
    // An OAuth authorization code is single-use: a second oauthCode() call with the same
    // pasted code (e.g. from two rapid Enter presses while the first exchange is still in
    // flight) would come back as an error, not a harmless repeat. Do not "simplify" this away.
    if (submitting) return
    const code = (pendingCode ?? '').trim()
    if (!code) return
    setSubmitting(true)
    setAuthError(null)
    void window.argus.connectors
      .oauthCode(id, code)
      .then((r: { ok: boolean; error?: string }) => {
        if (r.ok) setPendingCode(null)
        else setAuthError(r.error ?? 'authorization failed')
      })
      .finally(() => setSubmitting(false))
  }

  return (
    <Card className="flex flex-col">
      {/* controls column sits beside BOTH text lines so Edit + toggle center vertically on the card */}
      <div className="flex items-center gap-2 p-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-ink">{inst.displayName ?? id}</span>
            {supported ? (
              <Chip tone="neutral">{inst.kind}</Chip>
            ) : (
              <Chip tone="danger">unsupported kind: {inst.kind}</Chip>
            )}
            {statusChip(inst, rt)}
            {restError && (
              <Chip tone="danger" title={restError}>
                REST auth
              </Chip>
            )}
            {rt?.state === 'error' && <span className="text-xs text-dim">{rt.reason}</span>}
            {isOauth && oauthStatus === 'authorized' && <Chip tone="review">authorized</Chip>}
            {isOauth && oauthStatus !== 'authorized' && (
              <Btn
                variant="primary"
                disabled={!String(httpCfg.url ?? '') || needsClientId}
                aria-label={`authorize · ${id}`}
                onClick={authorize}
              >
                Authorize…
              </Btn>
            )}
            {/* A disabled Authorize with no visible reason is a silent dead end — a `title`
                attribute alone is unreliable across platforms, so say it inline instead.
                Same wording as main/oauth.ts's missingClientId(), and the same "do this next"
                tone (text-dim, not text-danger) the card already uses for secondary text —
                this is guidance, not an error. */}
            {isOauth && needsClientId && (
              <span className="text-xs text-dim" aria-label={`authorize hint · ${id}`}>
                no Client ID configured — add it below before authorizing
              </span>
            )}
            {isOauth && authError && <span className="text-xs text-danger">{authError}</span>}
            {secretGap && <Chip tone="danger">secret store unavailable</Chip>}
          </div>
          {summary && (
            <button
              className="text-left text-xs text-dim"
              onClick={() => setToolsOpen((o) => !o)}
              aria-label={`tools · ${id}`}
            >
              {summary} <span aria-hidden="true">{toolsOpen ? '▾' : '▸'}</span>
            </button>
          )}
          {inst.preset === 'rovo' && isRetiringRovoUrl(httpCfg.url) && (
            <span className="text-xs text-dim" aria-label={`endpoint notice · ${id}`}>
              Atlassian retires this endpoint on 1 March 2027. Change the URL to
              https://mcp.atlassian.com/v2/mcp and authorize again.
            </span>
          )}
          {isOauth && pendingCode !== null && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-dim">
                Approve in the browser, then paste the <code>code</code> value from the redirect
                URL:
              </span>
              <input
                className={`${FIELD} w-56 font-mono`}
                aria-label={`authorization code · ${id}`}
                value={pendingCode}
                disabled={submitting}
                onChange={(e) => setPendingCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') submitCode()
                }}
              />
              <Btn
                variant="primary"
                aria-label={`submit code · ${id}`}
                disabled={submitting || !pendingCode.trim()}
                onClick={submitCode}
              >
                {submitting ? 'Exchanging…' : 'Complete authorization'}
              </Btn>
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <MenuButton
            label="Edit"
            aria-label={`actions · ${id}`}
            items={[
              { label: 'Edit details', onSelect: onToggleEdit },
              {
                label: testing ? 'Testing…' : 'Test connection',
                onSelect: test,
                disabled: testing || !supported
              },
              ...(isOauth && oauthStatus === 'authorized'
                ? [{ label: 'Re-authorize', onSelect: authorize }]
                : []),
              { label: 'Remove', onSelect: remove, tone: 'danger' as const }
            ]}
          />
          <Switch
            // renders off for an unsupported kind even if enabled:true is persisted
            checked={inst.enabled && supported}
            onChange={(v) => {
              // spec §2.6: an unsupported kind can be disabled but never enabled
              if (supported || v === false) void connectorsStore.patch({ [id]: { enabled: v } })
            }}
            aria-label={`enabled · ${id}`}
          />
        </div>
      </div>
      {toolsOpen && inst.lastDiscovered && (
        <ul className="border-t border-hair px-3 py-2">
          {inst.lastDiscovered.tools.map((t) => (
            <li key={t.name} className="flex items-center gap-2 py-0.5">
              <span className="font-mono text-xs">{t.name}</span>
              <Chip tone={RISK_TONE[t.risk]}>{t.risk}</Chip>
            </li>
          ))}
        </ul>
      )}
      {editing && supported && (
        <div className="border-t border-hair p-3">
          <SettingRow label="Display name" isDefault={!inst.displayName}>
            <DraftInput
              value={inst.displayName ?? ''}
              onCommit={(v) => void connectorsStore.patch({ [id]: { displayName: v || null } })}
              aria-label={`display name · ${id}`}
              className={FIELD}
            />
          </SettingRow>
          <AnnotatedForm
            annotations={annotations}
            value={formValue(inst.kind, cfg)}
            onChange={(k, v) => commitField(id, inst.kind, k, v)}
            onSecret={(k, v) => commitSecret(id, k, v)}
          />
        </div>
      )}
    </Card>
  )
}

export function ConnectorsSettings(): React.JSX.Element {
  const payload = useConnectorsPayload()
  const settingsPayload = useSettingsPayload()
  const [editing, setEditing] = useState<string | null>(null)
  if (!payload) return <SettingsSkeleton />
  const watermark = settingsPayload?.settings.watermark
  /** An Atlassian connector exists (the `rovo` preset — same rule main's `rovoInstanceId`
   *  applies, restated here because that helper lives in a main-process module). Existence,
   *  not authorization: a user who has added the connector and not yet authorized it still
   *  needs these settings, and the link-type picker says so itself when it cannot reach Jira. */
  const atlassianConfigured = Object.values(payload.connectors).some((i) => i.preset === 'rovo')

  function addPreset(pid: string): void {
    if (!payload!.connectors[pid]) {
      const p = payload!.presets[pid]
      void connectorsStore.patch({
        [pid]: {
          kind: p.kind,
          displayName: p.displayName,
          preset: pid,
          enabled: true,
          config: p.config
        }
      })
    }
    setEditing(pid)
  }

  function addCustom(kind: 'http' | 'stdio'): void {
    let n = 1
    while (
      payload!.connectors[`${kind}-${n}`] ||
      (RESERVED_INSTANCE_IDS as readonly string[]).includes(`${kind}-${n}`)
    )
      n++
    const id = `${kind}-${n}`
    void connectorsStore.patch({ [id]: { kind, enabled: true, config: {} } })
    setEditing(id)
  }

  return (
    <div className="flex flex-col gap-4">
      {payload.loadError && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-r2 border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger"
        >
          <span className="flex-1">{payload.loadError}</span>
        </div>
      )}
      {payload.secretsLoadError && (
        <div
          role="alert"
          className="rounded-r2 border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger"
        >
          secrets.json could not be parsed — secrets unavailable until re-saved. (
          {payload.secretsLoadError})
        </div>
      )}
      {/* GitHub first (user-directed, 2026-08-08). It is the one connection every case depends on
          — PR lookup, pushes, HiveMind — and it was buried under the MCP list, the Add-connector
          button and the RCA section, three scrolls down. */}
      <SourceControl />
      {/* Titled, unlike most single-section pages: GitHub sits above it in its own card, so
          "the page is the section" no longer holds — and the title is what gives Add connector a
          header line to live on (user-directed, 2026-08-21), instead of a lone button floating
          under the list. */}
      <SettingsSection
        title="MCP connectors"
        subtitle="External systems the analyst can call tools on."
        action={
          <MenuButton
            label="Add connector"
            variant="primary"
            align="right"
            aria-label="add connector"
            items={[
              ...Object.entries(payload.presets)
                .filter(([pid]) => !(RESERVED_INSTANCE_IDS as readonly string[]).includes(pid))
                .map(([pid, p]) => ({
                  label: p.displayName,
                  onSelect: () => addPreset(pid)
                })),
              { label: 'Custom remote (HTTP)', onSelect: () => addCustom('http') },
              { label: 'Custom local (stdio)', onSelect: () => addCustom('stdio') }
            ]}
          />
        }
      >
        {Object.entries(payload.connectors).map(([id, inst]) => (
          <ConnectorCard
            key={id}
            id={id}
            inst={inst}
            rt={payload.runtime[id]}
            oauthStatus={payload.oauth[id]}
            restError={payload.rest[id]}
            secretsAvailable={payload.secretsAvailable}
            editing={editing === id}
            onToggleEdit={() => setEditing((e) => (e === id ? null : id))}
          />
        ))}
        {Object.keys(payload.connectors).length === 0 && (
          <div className="p-3 text-sm text-dim">No connectors yet.</div>
        )}
      </SettingsSection>
      {/* Only with an Atlassian connector configured (user-directed, 2026-08-21). Every row in
          it configures how Argus reads Jira, which an install with no Atlassian connector has no
          question about — it was three rows of dead settings on those installs. */}
      {settingsPayload && atlassianConfigured && <JiraSettings payload={settingsPayload} />}
      {watermark && (
        <SettingsSection title="Comment watermark">
          {WATERMARK_TARGETS.map(({ key, label, hint }) => (
            <div key={key}>
              <SettingRow label={label} description={hint}>
                <Switch
                  checked={watermark[key].enabled}
                  onChange={(v) =>
                    void settingsStore.patch({ watermark: { [key]: { enabled: v } } })
                  }
                  aria-label={`Watermark ${label}`}
                />
              </SettingRow>
              <SettingRow
                label="Footer text"
                description="Markdown, including links like [Argus](https://…). The default assumes a human approves the post — soften it if this workspace posts unattended."
                isDefault={watermark[key].text === DEFAULT_WATERMARK_TEXT}
                onReset={() => void settingsStore.patch({ watermark: { [key]: { text: null } } })}
              >
                <DraftInput
                  value={watermark[key].text}
                  onCommit={(v) =>
                    void settingsStore.patch({ watermark: { [key]: { text: v.trim() } } })
                  }
                  aria-label={`${key === 'jira' ? 'Jira' : 'GitHub'} watermark text`}
                  className={`${FIELD} w-96`}
                  disabled={!watermark[key].enabled}
                  placeholder="No footer"
                />
              </SettingRow>
            </div>
          ))}
        </SettingsSection>
      )}
    </div>
  )
}
