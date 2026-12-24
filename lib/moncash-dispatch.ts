// MonCash shared Return/Alert URL dispatcher.
//
// Tikèm (tikem.co), code.edlight.org and Caona (caona.online) share ONE MonCash
// merchant account (PANTHEON SERVICES), and Digicel
// only allows a single Return/Alert URL for it (configured on edlight.org).
// This module lets edlight.org route each payment back to the app that created
// it.
//
// The MonCash return `transactionId` is opaque, so we resolve it to our own
// orderId ("reference") via the shared account's RetrieveTransactionPayment
// API, then route by the orderId shape:
//   - Tikèm      → purely-numeric orderIds        (e.g. "412070002671")
//   - Caona      → orderIds prefixed "caona-"     (checked first: they are dashed too)
//   - code       → dashed orderIds                (e.g. "abcd1234-efgh5678-1699999999999", "sub-…", "nat-…")
//
// Requires MONCASH_CLIENT_ID / MONCASH_SECRET_KEY / MONCASH_MODE on this
// project (the SAME working REST credentials Tikèm uses).

const SANDBOX = 'https://sandbox.moncashbutton.digicelgroup.com'
const PROD = 'https://moncashbutton.digicelgroup.com'

function host(): string {
  // Trim before comparing: a trailing space in the env var would otherwise fall
  // through to SANDBOX, which 401s these production credentials, and every
  // return would silently lose its orderId resolution.
  return (process.env.MONCASH_MODE || 'sandbox').trim().toLowerCase() === 'production' ? PROD : SANDBOX
}

// --- Relay (Digicel IP whitelisting) ----------------------------------------
// Digicel only accepts MonCash API calls from whitelisted IPs, and Vercel has no
// fixed outbound IP. When MONCASH_API_BASE_URL (e.g. https://voice.edlight.org/moncash)
// and MONCASH_RELAY_SECRET are both set, server-side MonCash calls go through
// the relay on the Oracle VM instead of straight to Digicel. Unset = direct, as
// before. The customer's payment page is never relayed.
export const RELAY_SECRET_HEADER = 'x-moncash-relay-secret'

export function relayConfig(): { base: string; secret: string } | null {
  const base = (process.env.MONCASH_API_BASE_URL || '').trim().replace(/\/+$/, '')
  const secret = (process.env.MONCASH_RELAY_SECRET || '').trim()
  if (!base || secret.length < 24) return null
  if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(base)) return null
  return { base, secret }
}

/** Rewrite a Digicel MonCash API URL to go through the relay when it is configured. */
export function viaRelay(url: string, init: RequestInit = {}): [string, RequestInit] {
  const relay = relayConfig()
  if (!relay) return [url, init]
  const env = url.startsWith(PROD + '/') ? 'live' : url.startsWith(SANDBOX + '/') ? 'sandbox' : null
  if (!env) return [url, init]
  const path = url.slice((env === 'live' ? PROD : SANDBOX).length)
  const headers = new Headers(init.headers)
  headers.set(RELAY_SECRET_HEADER, relay.secret)
  return [`${relay.base}/${env}${path}`, { ...init, headers, redirect: 'manual' }]
}

/** fetch() for Digicel's MonCash API: relayed when configured, direct otherwise. */
export function moncashFetch(url: string, init: RequestInit = {}, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const [target, finalInit] = viaRelay(url, init)
  return fetchImpl(target, finalInit)
}

let cachedToken: { token: string; exp: number } | null = null

/** The JWT `exp` of a MonCash access token in ms, or null if it is not a readable JWT. */
export function tokenExpiryMs(token: string): number | null {
  try {
    const payload = token.split('.')[1]
    if (!payload) return null
    const json = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
    return typeof json?.exp === 'number' ? json.exp * 1000 : null
  } catch {
    return null
  }
}

// Digicel environments differ on Basic-vs-body credentials and scope
// separators (Tikem tries the same matrix). On Dec 18 2026 the first variant
// returned a token that had expired on Nov 12, so every lookup 401'd and every
// return fell through to Tikem; a token whose exp is already past is skipped.
const TOKEN_VARIANTS: Array<{ auth: 'basic' | 'body'; scope: string }> = [
  { auth: 'basic', scope: 'read,write' },
  { auth: 'basic', scope: 'read write' },
  { auth: 'body', scope: 'read,write' },
  { auth: 'body', scope: 'read write' },
]
let preferredVariant = 0

async function getToken(): Promise<string> {
  if (cachedToken && cachedToken.exp > Date.now()) return cachedToken.token
  const id = (process.env.MONCASH_CLIENT_ID || '').trim()
  const secret = (process.env.MONCASH_SECRET_KEY || '').trim()
  if (!id || !secret) throw new Error('MonCash credentials not configured')
  const creds = Buffer.from(`${id}:${secret}`).toString('base64')
  const order = [preferredVariant, ...TOKEN_VARIANTS.map((_, i) => i).filter((i) => i !== preferredVariant)]
  const outcomes: string[] = []
  for (const i of order) {
    const v = TOKEN_VARIANTS[i]
    const body = new URLSearchParams({ scope: v.scope, grant_type: 'client_credentials' })
    if (v.auth === 'body') {
      body.set('client_id', id)
      body.set('client_secret', secret)
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    }
    if (v.auth === 'basic') headers.Authorization = `Basic ${creds}`
    const r = await moncashFetch(`${host()}/Api/oauth/token`, { method: 'POST', headers, body: body.toString(), cache: 'no-store' })
    if (!r.ok) {
      outcomes.push(`${v.auth}/${v.scope}:${r.status}`)
      continue
    }
    const j = (await r.json().catch(() => ({}))) as { access_token?: string }
    if (!j?.access_token) {
      outcomes.push(`${v.auth}/${v.scope}:no_token`)
      continue
    }
    const exp = tokenExpiryMs(j.access_token)
    if (exp !== null && exp <= Date.now() + 5_000) {
      outcomes.push(`${v.auth}/${v.scope}:expired_token`)
      continue
    }
    preferredVariant = i
    // Tokens are short-lived (~59s); cache briefly, and never past the JWT exp.
    const until = Date.now() + 45_000
    cachedToken = { token: j.access_token, exp: exp !== null ? Math.min(until, exp - 5_000) : until }
    return j.access_token
  }
  throw new Error(`MonCash oauth failed (${outcomes.join(' ')})`)
}

/** Why a lookup failed, for the logs. Never carries credentials or payer data. */
type LookupFailure = { stage: 'oauth' | 'lookup' | 'parse' | 'network'; status?: number; detail?: string }

/**
 * Describe a MonCash reply for the logs using allowlisted fields only. MonCash
 * bodies can carry the payer's phone number, so no raw text is ever logged.
 */
function describeBody(text: string): string {
  let j: unknown
  try {
    j = JSON.parse(text || '{}')
  } catch {
    return `unparseable body (${text.length} chars)`
  }
  if (!j || typeof j !== 'object') return `non-object body (${typeof j})`
  const o = j as Record<string, unknown>
  const short = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\d{6,}/g, '<n>').slice(0, 80) : undefined)
  const parts = [
    `keys=${Object.keys(o).slice(0, 10).join(',')}`,
    short(o.status) !== undefined ? `status=${short(o.status)}` : '',
    short(o.error) !== undefined ? `error=${short(o.error)}` : '',
    short(o.message) !== undefined ? `message=${short(o.message)}` : '',
    `hasPayment=${Boolean(o.payment)}`,
    `hasReference=${Boolean((o.payment as Record<string, unknown> | undefined)?.reference ?? o.reference)}`,
  ]
  return parts.filter(Boolean).join(' ')
}

// Every MonCash call is `cache: 'no-store'`. Next 14 put the POST to
// /Api/oauth/token in Vercel's Data Cache, which survives redeploys: from about
// Nov 12 to Dec 19 2026 every lookup was handed the same cached token (exp
// Nov 12) and 401'd, so every non-Tikem return was misrouted to Tikem.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function lookupOnce(transactionId: string): Promise<{ orderId: string | null; failure?: LookupFailure; retryable: boolean }> {
  let token: string
  try {
    token = await getToken()
  } catch (e) {
    cachedToken = null
    return { orderId: null, failure: { stage: 'oauth', detail: String((e as Error)?.message || e).slice(0, 80) }, retryable: false }
  }
  let r: Response
  try {
    r = await moncashFetch(`${host()}/Api/v1/RetrieveTransactionPayment`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ transactionId }),
    })
  } catch (e) {
    return { orderId: null, failure: { stage: 'network', detail: String((e as Error)?.name || 'Error') }, retryable: true }
  }
  const text = await r.text().catch(() => '')
  if (!r.ok) {
    // A rejected token is dropped so the retry re-authenticates.
    if (r.status === 401) cachedToken = null
    return {
      orderId: null,
      failure: { stage: 'lookup', status: r.status, detail: describeBody(text) },
      // MonCash can briefly 404 a payment it has only just completed.
      retryable: r.status === 401 || r.status === 404 || r.status >= 500,
    }
  }
  let j: { payment?: { reference?: unknown }; reference?: unknown } = {}
  try {
    j = JSON.parse(text || '{}')
  } catch {
    return { orderId: null, failure: { stage: 'parse', status: r.status, detail: `unparseable body (${text.length} chars)` }, retryable: false }
  }
  const ref = j?.payment?.reference ?? j?.reference
  if (ref) return { orderId: String(ref), retryable: false }
  return { orderId: null, failure: { stage: 'parse', status: r.status, detail: `no reference; ${describeBody(text)}` }, retryable: false }
}

/**
 * Resolve the orderId (reference) for a MonCash gateway transactionId. Returns
 * null on any failure, after one retry for transient errors, and logs why, so a
 * misrouted return can be diagnosed from the Vercel logs.
 */
export async function resolveOrderId(transactionId: string): Promise<string | null> {
  const first = await lookupOnce(transactionId)
  if (first.orderId) return first.orderId
  let last = first
  if (first.retryable) {
    await sleep(1500)
    last = await lookupOnce(transactionId)
    if (last.orderId) {
      console.info('[moncash-dispatch] lookup recovered on retry', { firstFailure: first.failure })
      return last.orderId
    }
  }
  console.warn('[moncash-dispatch] lookup failed', {
    mode: (process.env.MONCASH_MODE || 'sandbox').trim().toLowerCase(),
    hasCredentials: Boolean((process.env.MONCASH_CLIENT_ID || '').trim() && (process.env.MONCASH_SECRET_KEY || '').trim()),
    attempts: first.retryable ? 2 : 1,
    failure: last.failure,
    firstFailure: first.retryable ? first.failure : undefined,
  })
  return null
}

export type TargetApp = 'tikem' | 'code' | 'caona'

/**
 * Route by orderId shape. Caona claims its own explicit "caona-" prefix and is
 * matched first, because its ids are dashed too. Other dashed/prefixed orderIds
 * belong to code.edlight.org; everything else (numeric — or unknown) goes to
 * Tikèm, which has the most resilient return handler. Caona only ever receives
 * ids that carry its prefix: nothing unrecognised is sent to a third party.
 */
export function appForOrderId(orderId: string | null): TargetApp {
  if (orderId && /^caona-/i.test(orderId)) return 'caona'
  if (orderId && !/^\d+$/.test(orderId)) return 'code'
  return 'tikem'
}

/**
 * The app a return belongs to. When the orderId could not be resolved (the
 * MonCash lookup failed or timed out), the orderId shape tells us nothing, so a
 * valid code origin cookie decides: this browser last started a payment on
 * code.edlight.org, and Tikèm never sets that cookie. Without the cookie the
 * historical default (Tikèm) is kept. A resolved orderId always wins.
 */
export function targetFor(orderId: string | null, originCookie: string | undefined): TargetApp {
  if (!orderId && codeReturnPath(originCookie)) return 'code'
  return appForOrderId(orderId)
}

/**
 * Tikem sets its `moncash_button_order_id` correlation cookie on `.tikem.co`,
 * so the buyer MUST land back on that domain — a different registrable domain
 * (the retired eventhaiti.vercel.app preview) drops the cookie and kills the
 * return handler's correlation fallback. www avoids the apex 308.
 */
export const RETURN_URLS: Record<TargetApp, string> = {
  tikem:
    process.env.TIKEM_MONCASH_RETURN_URL ||
    'https://www.tikem.co/api/moncash-button/return',
  code:
    process.env.CODE_MONCASH_RETURN_URL ||
    'https://code.edlight.org/api/checkout/moncash/return',
  caona:
    process.env.CAONA_MONCASH_RETURN_URL ||
    'https://www.caona.online/portefeuille?moncash=retour',
}

// Server-to-server alert forwarding. code has no separate MonCash webhook
// (its return handler is authoritative) and Caona has none, so only Tikèm
// receives a forward unless an env var sets one.
export const ALERT_URLS: Record<TargetApp, string> = {
  tikem:
    process.env.TIKEM_MONCASH_ALERT_URL ||
    'https://www.tikem.co/api/moncash-button/alert',
  code: process.env.CODE_MONCASH_ALERT_URL || '',
  caona: process.env.CAONA_MONCASH_ALERT_URL || '',
}

// ---------------------------------------------------------------------------
// Cancel handling
// ---------------------------------------------------------------------------
// When a buyer cancels on the MonCash page the return carries no transactionId,
// so there is nothing to resolve and the orderId shape cannot be inspected.
// code.edlight.org therefore leaves a short-lived cookie on `.edlight.org` when
// it starts a payment (value `code:<return path>`). Tikèm lives on tikem.co and
// never sets it, so the cookie's presence means "this browser last started a
// payment from code". Without it we keep the historical default (Tikèm).

export const ORIGIN_COOKIE = 'edl_moncash_origin'

/** Same-site path only: no scheme, no `//`, no dots/backslashes/query. */
const SAFE_PATH = /^\/[A-Za-z0-9/_-]*$/

/** The validated return path stored in the origin cookie, or null. */
export function codeReturnPath(cookieValue: string | undefined): string | null {
  if (!cookieValue || !cookieValue.startsWith('code:')) return null
  const path = cookieValue.slice('code:'.length)
  return SAFE_PATH.test(path) && !path.startsWith('//') ? path : null
}

/**
 * Where to send a buyer who cancelled a code.edlight.org payment, or null when
 * the cookie is absent/invalid (then the caller falls back to the default).
 */
export function codeCancelUrl(cookieValue: string | undefined): string | null {
  const path = codeReturnPath(cookieValue)
  if (!path) return null
  const origin = new URL(RETURN_URLS.code).origin
  const dest = new URL(path, origin)
  dest.searchParams.set('moncash', 'cancelled')
  return dest.toString()
}

// ---------------------------------------------------------------------------
// Daily MonCash health check (cron: /api/cron/moncash-health).
//
// From about Nov 12 to Dec 18 2026 Digicel answered the standard token request
// (Basic auth, scope "read,write" — what moncash-sdk on code.edlight.org sends)
// with a token that had already expired. Payments and the edlight.org return
// dispatcher failed silently for five weeks; Caona's owner noticed first. This
// check mints a token the way each app does, reads its JWT exp, and proves the
// gateway accepts it, so the next occurrence is caught the same morning.


export interface ScopeCheck {
  scope: string
  oauthStatus: number | null
  tokenExpiresAt: string | null
  tokenExpired: boolean | null
  /** Status of RetrieveOrderPayment for an order that cannot exist: 404 = token accepted, 401 = rejected. */
  gatewayStatus: number | null
  ok: boolean
}

export interface MonCashHealth {
  checkedAt: string
  mode: string
  configured: boolean
  scopes: ScopeCheck[]
  /** Every scope works: nothing to do. */
  healthy: boolean
  /** At least one scope works, so edlight.org still routes, but code's SDK ("read,write") may not. */
  degraded: boolean
  /** The MonCash relay on the Oracle VM, when MONCASH_API_BASE_URL is set. null = calls go direct. */
  relay: RelayCheck | null
}

export interface RelayCheck {
  /** HTTP status of the relay's own /health. */
  status: number | null
  /** What Digicel answered the relay's unauthenticated probe (401 = reachable; 403 or none = IP likely not whitelisted). */
  upstreamStatus: number | null
  ok: boolean
}

async function checkRelay(fetchImpl: typeof fetch, mode: string): Promise<RelayCheck | null> {
  const relay = relayConfig()
  if (!relay) return null
  const check: RelayCheck = { status: null, upstreamStatus: null, ok: false }
  try {
    const env = mode === 'production' ? 'live' : 'sandbox'
    const r = await fetchImpl(`${relay.base}/health?upstream=1&env=${env}`, {
      cache: 'no-store',
      redirect: 'manual',
      headers: { Accept: 'application/json', [RELAY_SECRET_HEADER]: relay.secret },
    })
    check.status = r.status
    const j = (await r.json().catch(() => ({}))) as { upstream?: { status?: number } }
    check.upstreamStatus = typeof j.upstream?.status === 'number' ? j.upstream.status : null
    check.ok = r.ok && check.upstreamStatus !== null && check.upstreamStatus !== 403 && check.upstreamStatus < 500
  } catch {
    // leave ok=false
  }
  return check
}

export async function checkMonCashHealth(fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Promise<MonCashHealth> {
  const mode = (process.env.MONCASH_MODE || 'sandbox').trim().toLowerCase()
  const base = mode === 'production' ? PROD : SANDBOX
  const id = (process.env.MONCASH_CLIENT_ID || '').trim()
  const secret = (process.env.MONCASH_SECRET_KEY || '').trim()
  const result: MonCashHealth = {
    checkedAt: new Date(now()).toISOString(),
    mode,
    configured: Boolean(id && secret),
    scopes: [],
    healthy: false,
    degraded: false,
    relay: null,
  }
  result.relay = await checkRelay(fetchImpl, mode)
  if (!result.configured) return result

  const creds = Buffer.from(`${id}:${secret}`).toString('base64')
  for (const scope of ['read,write', 'read write']) {
    const check: ScopeCheck = { scope, oauthStatus: null, tokenExpiresAt: null, tokenExpired: null, gatewayStatus: null, ok: false }
    try {
      const r = await moncashFetch(`${base}/Api/oauth/token`, {
        method: 'POST',
        cache: 'no-store',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${creds}` },
        body: new URLSearchParams({ scope, grant_type: 'client_credentials' }).toString(),
      }, fetchImpl)
      check.oauthStatus = r.status
      const j = (await r.json().catch(() => ({}))) as { access_token?: string }
      if (r.ok && j.access_token) {
        const exp = tokenExpiryMs(j.access_token)
        check.tokenExpiresAt = exp !== null ? new Date(exp).toISOString() : null
        check.tokenExpired = exp !== null ? exp <= now() : null
        const g = await moncashFetch(`${base}/Api/v1/RetrieveOrderPayment`, {
          method: 'POST',
          cache: 'no-store',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${j.access_token}` },
          body: JSON.stringify({ orderId: `healthcheck-${now()}` }),
        }, fetchImpl)
        check.gatewayStatus = g.status
        await g.text().catch(() => '')
        check.ok = check.tokenExpired !== true && g.status !== 401 && g.status !== 403
      }
    } catch {
      // leave ok=false; statuses show how far it got
    }
    result.scopes.push(check)
  }
  // When the relay is configured every MonCash call depends on it, so a broken relay is unhealthy.
  result.healthy = result.scopes.every((s) => s.ok) && (result.relay === null || result.relay.ok)
  result.degraded = !result.healthy && result.scopes.some((s) => s.ok)
  return result
}
