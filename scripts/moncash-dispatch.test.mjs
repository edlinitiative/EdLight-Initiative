// Run with `npm test` (node --test; Node 23+ strips the TypeScript types).
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { appForOrderId, RETURN_URLS, ALERT_URLS, resolveOrderId } from '../lib/moncash-dispatch.ts'

test('numeric and unknown orderIds stay with Tikèm', () => {
  assert.equal(appForOrderId('412070002671'), 'tikem')
  assert.equal(appForOrderId(null), 'tikem')
  assert.equal(appForOrderId(''), 'tikem')
})

test('dashed and prefixed orderIds go to code', () => {
  assert.equal(appForOrderId('abcd1234-efgh5678-1699999999999'), 'code')
  assert.equal(appForOrderId('sub-abc123'), 'code')
  assert.equal(appForOrderId('nat-abc123'), 'code')
})

test('caona- orderIds go to Caona, and only those', () => {
  assert.equal(appForOrderId('caona-8f3a21'), 'caona')
  assert.equal(appForOrderId('CAONA-8f3a21'), 'caona')
  assert.equal(appForOrderId('xcaona-8f3a21'), 'code')
  assert.equal(appForOrderId('caona8f3a21'), 'code')
})

test('Caona returns land on its wallet page and keep the marker param', () => {
  const dest = new URL(RETURN_URLS.caona)
  assert.equal(dest.origin, 'https://www.caona.online')
  assert.equal(dest.pathname, '/portefeuille')
  // The payment-success route copies MonCash params onto the URL with
  // searchParams.set, which must not drop Caona's own marker.
  dest.searchParams.set('transactionId', 't1')
  dest.searchParams.set('orderId', 'caona-1')
  assert.equal(dest.searchParams.get('moncash'), 'retour')
})

test('Caona gets no alert forward by default', () => {
  assert.equal(ALERT_URLS.caona, '')
})

test('an unresolved return with a code origin cookie goes to code', async () => {
  const { targetFor } = await import('../lib/moncash-dispatch.ts')
  assert.equal(targetFor(null, 'code:/submit/sql-intermediate'), 'code')
  assert.equal(targetFor(null, undefined), 'tikem')
  assert.equal(targetFor(null, 'code://evil.example'), 'tikem')
  assert.equal(targetFor('412070002671', 'code:/pathways'), 'tikem')
  assert.equal(targetFor('caona-1', 'code:/pathways'), 'caona')
})

// --- resolveOrderId: retry + failure logging -------------------------------

function withMockedMonCash(handler, fn) {
  return async () => {
    const realFetch = globalThis.fetch
    const realWarn = console.warn
    const realInfo = console.info
    const warnings = []
    process.env.MONCASH_CLIENT_ID = 'id'
    process.env.MONCASH_SECRET_KEY = 'secret'
    process.env.MONCASH_MODE = 'production'
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push(String(url))
      return handler(String(url), init, calls)
    }
    console.warn = (...args) => warnings.push(args)
    console.info = () => {}
    try {
      await fn({ calls, warnings })
    } finally {
      globalThis.fetch = realFetch
      console.warn = realWarn
      console.info = realInfo
    }
  }
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

test(
  'resolveOrderId returns the reference',
  withMockedMonCash(
    (url) => (url.includes('oauth') ? json(200, { access_token: 't1' }) : json(200, { payment: { reference: 'caona-123' } })),
    async ({ warnings }) => {
      assert.equal(await resolveOrderId('3698392307'), 'caona-123')
      assert.equal(warnings.length, 0)
    }
  )
)

test(
  'resolveOrderId retries a 404 once and recovers',
  withMockedMonCash(
    (url, _init, calls) => {
      if (url.includes('oauth')) return json(200, { access_token: 't2' })
      const lookups = calls.filter((c) => c.includes('RetrieveTransactionPayment')).length
      return lookups === 1 ? json(404, { message: 'not found' }) : json(200, { payment: { reference: 'caona-456' } })
    },
    async ({ warnings }) => {
      assert.equal(await resolveOrderId('3698392308'), 'caona-456')
      assert.equal(warnings.length, 0)
    }
  )
)

test(
  'resolveOrderId logs why a lookup failed, without payer data',
  withMockedMonCash(
    (url) =>
      url.includes('oauth')
        ? json(200, { access_token: 't3' })
        : json(400, { message: 'bad transaction', payer: '50912345678' }),
    async ({ warnings }) => {
      assert.equal(await resolveOrderId('3698392309'), null)
      assert.equal(warnings.length, 1)
      const [, info] = warnings[0]
      assert.equal(info.failure.stage, 'lookup')
      assert.equal(info.failure.status, 400)
      assert.ok(!JSON.stringify(info).includes('50912345678'))
      assert.equal(info.hasCredentials, true)
    }
  )
)

const jwt = (expSec) => `h.${Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url')}.s`

test(
  'getToken skips an already-expired token and uses the next variant',
  withMockedMonCash(
    (url, init) => {
      if (url.includes('oauth')) {
        const b = String(init.body)
        // Only the body-credentials variant mints a live token.
        const live = b.includes('client_id=')
        return json(200, { access_token: live ? jwt(Math.floor(Date.now() / 1000) + 60) : jwt(1794443897) })
      }
      const part = String(init.headers.Authorization).split('.')[1]
      const exp = part ? JSON.parse(Buffer.from(part, 'base64url').toString()).exp : 0
      return exp * 1000 > Date.now()
        ? json(200, { payment: { reference: 'caona-789' } })
        : json(401, { error: 'invalid_token', error_description: 'Access token expired' })
    },
    async ({ warnings }) => {
      assert.equal(await resolveOrderId('3698392310'), 'caona-789')
      assert.equal(warnings.length, 0)
    }
  )
)

// --- daily health check -----------------------------------------------------
import { checkMonCashHealth } from '../lib/moncash-dispatch.ts'

test('health check flags an already-expired token', async () => {
  process.env.MONCASH_CLIENT_ID = 'id'
  process.env.MONCASH_SECRET_KEY = 'secret'
  process.env.MONCASH_MODE = 'production'
  const NOW = Date.UTC(2026, 11, 18, 18)
  const f = async (url, init) => {
    if (url.includes('oauth')) {
      const stale = String(init.body).includes('read%2Cwrite')
      return json(200, { access_token: jwt(stale ? 1794443897 : NOW / 1000 + 59) })
    }
    return json(404, { message: 'not found' })
  }
  const h = await checkMonCashHealth(f, () => NOW)
  assert.equal(h.healthy, false)
  assert.equal(h.degraded, true)
  assert.equal(h.scopes[0].tokenExpired, true)
  assert.equal(h.scopes[1].ok, true)
})

test('health check is healthy when the gateway accepts both tokens', async () => {
  const NOW = Date.UTC(2026, 11, 18, 18)
  const f = async (url) => (url.includes('oauth') ? json(200, { access_token: jwt(NOW / 1000 + 59) }) : json(404, {}))
  const h = await checkMonCashHealth(f, () => NOW)
  assert.equal(h.healthy, true)
})

test('every MonCash fetch bypasses the Next.js data cache', async () => {
  const seen = []
  const real = globalThis.fetch
  process.env.MONCASH_CLIENT_ID = 'id'; process.env.MONCASH_SECRET_KEY = 'secret'; process.env.MONCASH_MODE = 'production'
  const NOW = Date.now()
  const f = async (url, init) => { seen.push(init?.cache); return url.includes('oauth') ? json(200, { access_token: jwt(Math.floor(NOW / 1000) + 59) }) : json(404, {}) }
  globalThis.fetch = f
  try {
    await checkMonCashHealth(f)
    await resolveOrderId('nocache-1')
  } finally { globalThis.fetch = real }
  assert.ok(seen.length >= 3)
  assert.ok(seen.every((c) => c === 'no-store'), JSON.stringify(seen))
})

// --- Relay (Digicel IP whitelisting) -----------------------------------------

const RELAY_SECRET = 'relay-secret-0123456789abcdef'

function withRelayEnv(env, fn) {
  return async () => {
    const saved = { base: process.env.MONCASH_API_BASE_URL, secret: process.env.MONCASH_RELAY_SECRET }
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    try {
      await fn()
    } finally {
      if (saved.base === undefined) delete process.env.MONCASH_API_BASE_URL
      else process.env.MONCASH_API_BASE_URL = saved.base
      if (saved.secret === undefined) delete process.env.MONCASH_RELAY_SECRET
      else process.env.MONCASH_RELAY_SECRET = saved.secret
    }
  }
}

test(
  'without relay env, MonCash URLs are untouched',
  withRelayEnv({ MONCASH_API_BASE_URL: undefined, MONCASH_RELAY_SECRET: undefined }, async () => {
    const { viaRelay } = await import('../lib/moncash-dispatch.ts')
    const init = { method: 'POST', headers: { a: '1' } }
    const [url, out] = viaRelay('https://moncashbutton.digicelgroup.com/Api/oauth/token', init)
    assert.equal(url, 'https://moncashbutton.digicelgroup.com/Api/oauth/token')
    assert.equal(out, init)
  })
)

test(
  'relay needs both env vars, a long secret and https',
  async () => {
    const { relayConfig } = await import('../lib/moncash-dispatch.ts')
    await withRelayEnv({ MONCASH_API_BASE_URL: 'https://voice.edlight.org/moncash', MONCASH_RELAY_SECRET: undefined }, () => assert.equal(relayConfig(), null))()
    await withRelayEnv({ MONCASH_API_BASE_URL: 'https://voice.edlight.org/moncash', MONCASH_RELAY_SECRET: 'short' }, () => assert.equal(relayConfig(), null))()
    await withRelayEnv({ MONCASH_API_BASE_URL: 'http://voice.edlight.org/moncash', MONCASH_RELAY_SECRET: RELAY_SECRET }, () => assert.equal(relayConfig(), null))()
    await withRelayEnv({ MONCASH_API_BASE_URL: 'https://voice.edlight.org/moncash/', MONCASH_RELAY_SECRET: RELAY_SECRET }, () =>
      assert.deepEqual(relayConfig(), { base: 'https://voice.edlight.org/moncash', secret: RELAY_SECRET })
    )()
  }
)

test(
  'with relay env, live and sandbox calls go through the relay with the secret header',
  withRelayEnv({ MONCASH_API_BASE_URL: 'https://voice.edlight.org/moncash', MONCASH_RELAY_SECRET: RELAY_SECRET }, async () => {
    const { viaRelay } = await import('../lib/moncash-dispatch.ts')
    const [live, liveInit] = viaRelay('https://moncashbutton.digicelgroup.com/Api/v1/RetrieveTransactionPayment', {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
      cache: 'no-store',
    })
    assert.equal(live, 'https://voice.edlight.org/moncash/live/Api/v1/RetrieveTransactionPayment')
    assert.equal(liveInit.headers.get('x-moncash-relay-secret'), RELAY_SECRET)
    assert.equal(liveInit.headers.get('authorization'), 'Bearer t')
    assert.equal(liveInit.cache, 'no-store')
    const [sb] = viaRelay('https://sandbox.moncashbutton.digicelgroup.com/Api/oauth/token')
    assert.equal(sb, 'https://voice.edlight.org/moncash/sandbox/Api/oauth/token')
    const [other] = viaRelay('https://tikem.co/api/x')
    assert.equal(other, 'https://tikem.co/api/x')
  })
)

test(
  'resolveOrderId goes through the relay when configured',
  withRelayEnv(
    { MONCASH_API_BASE_URL: 'https://voice.edlight.org/moncash', MONCASH_RELAY_SECRET: RELAY_SECRET },
    withMockedMonCash(
      (url) => {
        if (url.endsWith('/Api/oauth/token')) return new Response(JSON.stringify({ access_token: 'aaa.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url') + '.sig' }), { status: 200 })
        return new Response(JSON.stringify({ payment: { reference: 'caona-123' } }), { status: 200 })
      },
      async ({ calls }) => {
        const orderId = await resolveOrderId('relay-tx-1')
        assert.equal(orderId, 'caona-123')
        assert.ok(calls.length >= 1)
        assert.ok(calls.every((u) => u.startsWith('https://voice.edlight.org/moncash/live/Api/')), calls.join(' '))
      }
    )
  )
)

test(
  'health check includes the relay, and a relay that cannot reach Digicel is unhealthy',
  withRelayEnv({ MONCASH_API_BASE_URL: 'https://voice.edlight.org/moncash', MONCASH_RELAY_SECRET: RELAY_SECRET }, async () => {
    const { checkMonCashHealth } = await import('../lib/moncash-dispatch.ts')
    process.env.MONCASH_CLIENT_ID = 'id'
    process.env.MONCASH_SECRET_KEY = 'secret'
    process.env.MONCASH_MODE = 'production'
    const token = 'aaa.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url') + '.sig'
    const make = (relayUpstream) => async (url) => {
      url = String(url)
      if (url.startsWith('https://voice.edlight.org/moncash/health')) {
        assert.ok(url.includes('env=live'))
        return new Response(JSON.stringify({ status: 'ok', upstream: { env: 'live', status: relayUpstream } }), { status: 200 })
      }
      if (url.endsWith('/Api/oauth/token')) return new Response(JSON.stringify({ access_token: token }), { status: 200 })
      return new Response('{}', { status: 404 })
    }
    const good = await checkMonCashHealth(make(401))
    assert.deepEqual(good.relay, { status: 200, upstreamStatus: 401, ok: true })
    assert.equal(good.healthy, true)
    const blocked = await checkMonCashHealth(make(403))
    assert.equal(blocked.relay.ok, false)
    assert.equal(blocked.healthy, false)
  })
)
