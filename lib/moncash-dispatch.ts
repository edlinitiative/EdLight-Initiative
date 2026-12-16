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

let cachedToken: { token: string; exp: number } | null = null

async function getToken(): Promise<string> {
  if (cachedToken && cachedToken.exp > Date.now()) return cachedToken.token
  const id = (process.env.MONCASH_CLIENT_ID || '').trim()
  const secret = (process.env.MONCASH_SECRET_KEY || '').trim()
  if (!id || !secret) throw new Error('MonCash credentials not configured')
  const creds = Buffer.from(`${id}:${secret}`).toString('base64')
  const r = await fetch(`${host()}/Api/oauth/token`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${creds}`,
    },
    body: new URLSearchParams({ scope: 'read,write', grant_type: 'client_credentials' }).toString(),
  })
  if (!r.ok) throw new Error(`MonCash oauth failed (${r.status})`)
  const j = (await r.json().catch(() => ({}))) as { access_token?: string }
  if (!j?.access_token) throw new Error('MonCash oauth: no access_token')
  // Tokens are short-lived (~59s); cache briefly to avoid re-auth on the two calls per return.
  cachedToken = { token: j.access_token, exp: Date.now() + 45_000 }
  return j.access_token
}

/** Resolve the orderId (reference) for a MonCash gateway transactionId. Returns null on any failure. */
export async function resolveOrderId(transactionId: string): Promise<string | null> {
  try {
    const token = await getToken()
    const r = await fetch(`${host()}/Api/v1/RetrieveTransactionPayment`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ transactionId }),
    })
    if (!r.ok) return null
    const j = (await r.json().catch(() => ({}))) as {
      payment?: { reference?: unknown }
      reference?: unknown
    }
    const ref = j?.payment?.reference ?? j?.reference
    return ref ? String(ref) : null
  } catch {
    return null
  }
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
