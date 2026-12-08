import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The three connect routes, over the REAL stores and adapters on an in-memory
 * database. Only the signed-in caller and Meta's Graph calls are faked.
 */

const h = vi.hoisted(() => ({
  caller: null as { userId: string; accountId: string; role: string } | null,
  db: null as unknown,
  /** When set, what the second account read (requireRole) resolves to. */
  roleCheckAccount: null as string | null,
  adminClients: 0,
}))

vi.mock('@/lib/auth/account', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/auth/account')>()
  const { hasMinRole } = await import('@/lib/auth/roles')
  const current = async () => {
    if (!h.caller) throw new real.UnauthorizedError()
    return { ...h.caller }
  }
  return {
    ...real,
    getCurrentAccount: current,
    requireRole: async (min: 'admin') => {
      const ctx = await current()
      if (!hasMinRole(ctx.role as 'admin', min)) throw new real.ForbiddenError()
      return h.roleCheckAccount ? { ...ctx, accountId: h.roleCheckAccount } : ctx
    },
  }
})

vi.mock('@/lib/whatsapp/embedded-signup/admin-client', () => ({
  esAdminClient: () => {
    h.adminClients++
    return h.db
  },
}))

vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/meta-api')>()),
  exchangeCodeForToken: vi.fn(),
  debugToken: vi.fn(),
  getWabaPhoneNumberDetails: vi.fn(),
  getPhoneConnectionKind: vi.fn(),
  subscribeWabaToApp: vi.fn(),
  registerPhoneNumber: vi.fn(),
}))

import { setCredentialsDbForTests } from '@/lib/credentials/server'
import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'
import {
  MetaApiError,
  debugToken,
  exchangeCodeForToken,
  getPhoneConnectionKind,
  getWabaPhoneNumberDetails,
  registerPhoneNumber,
  subscribeWabaToApp,
} from '@/lib/whatsapp/meta-api'

import { POST as finish } from './finish/route'
import { POST as resume } from './resume/route'
import { POST as start } from './start/route'

const meta = {
  exchange: vi.mocked(exchangeCodeForToken),
  debug: vi.mocked(debugToken),
  numbers: vi.mocked(getWabaPhoneNumberDetails),
  kind: vi.mocked(getPhoneConnectionKind),
  subscribe: vi.mocked(subscribeWabaToApp),
  register: vi.mocked(registerPhoneNumber),
}

const APP_ID = '972901605572832'
const CONFIG_ID = '445566778899'
const ES_SECRET = 'es-app-secret-SECRET'
const TOKEN = 'EAAB-business-token-SECRET'
const CODE = 'single-use-code-SECRET'
const WABA = '111000111'
const PHONE = '919876501234'

const LIVE = { isOnBizApp: false, platformType: 'CLOUD_API', accountMode: 'LIVE' }
const SANDBOX = { isOnBizApp: false, platformType: 'CLOUD_API', accountMode: 'SANDBOX' }
const BIZ_APP = { isOnBizApp: true, platformType: null, accountMode: 'LIVE' }

const ADMIN_A = { userId: 'user-a', accountId: 'acct-A', role: 'admin' }
const ADMIN_B = { userId: 'user-b', accountId: 'acct-B', role: 'owner' }
const ADMIN_C = { userId: 'user-c', accountId: 'acct-C', role: 'owner' }

// ── in-memory supabase ───────────────────────────────────────────────────

type Row = Record<string, unknown>

function memoryDb() {
  const tables: Record<string, Row[]> = {
    whatsapp_config: [],
    whatsapp_signup_sessions: [],
    account_memberships: [ADMIN_A, ADMIN_B, ADMIN_C].map((c) => ({
      account_id: c.accountId, user_id: c.userId, role: c.role, status: 'active',
    })),
  }
  let writes = 0
  let ids = 0

  function from(name: string) {
    const rows = tables[name]
    const filters: ((r: Row) => boolean)[] = []
    let op: 'select' | 'insert' | 'update' = 'select'
    let values: Row = {}

    const run = (): { data: Row[]; error: { code: string } | null } => {
      if (op === 'insert') {
        const clash = ['account_id', 'phone_number_id'].some(
          (k) => name === 'whatsapp_config' && rows.some((r) => r[k] === values[k]),
        )
        if (clash) return { data: [], error: { code: '23505' } }
        const now = new Date().toISOString()
        const row: Row = {
          id: `row-${++ids}`,
          created_at: now,
          updated_at: now,
          ...(name === 'whatsapp_config' && {
            coexistence: false, connection_status: null, two_step_pin: null,
            last_registration_error: null, connected_by: null,
          }),
          ...values,
        }
        rows.push(row)
        writes++
        return { data: [{ ...row }], error: null }
      }
      const matched = rows.filter((r) => filters.every((f) => f(r)))
      if (op === 'update') {
        for (const r of matched) {
          Object.assign(r, values, { updated_at: new Date().toISOString() })
          writes++
        }
      }
      return { data: matched.map((r) => ({ ...r })), error: null }
    }
    const one = async () => {
      const { data, error } = run()
      return { data: data[0] ?? null, error }
    }
    const chain = {
      select: () => chain,
      insert: (v: Row) => ((op = 'insert'), (values = v), chain),
      update: (v: Row) => ((op = 'update'), (values = v), chain),
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), chain),
      neq: (c: string, v: unknown) => (filters.push((r) => r[c] !== v), chain),
      is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), chain),
      gt: (c: string, v: string) => (filters.push((r) => String(r[c]) > v), chain),
      lt: (c: string, v: string) => (filters.push((r) => String(r[c]) < v), chain),
      maybeSingle: one,
      single: one,
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(run()).then(resolve),
    }
    return chain
  }

  return {
    client: { from },
    tables,
    get writes() {
      return writes
    },
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

let db: ReturnType<typeof memoryDb>
let output: string[] = []

const config = (account = 'acct-A') =>
  db.tables.whatsapp_config.find((r) => r.account_id === account)

type Handler = (request: Request) => Promise<Response>

async function post(handler: Handler, body?: unknown) {
  const res = await handler(
    new Request('http://localhost/api/whatsapp/connect', {
      method: 'POST',
      ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }),
  )
  const text = await res.text()
  // `state` is returned by start on purpose; everything else is scanned for secrets.
  if (handler !== start) output.push(text)
  return { status: res.status, text, body: text ? JSON.parse(text) : null, headers: res.headers }
}

async function startState() {
  const res = await post(start)
  expect(res.status).toBe(200)
  return res.body.state as string
}

const finishBody = (state: string) => ({
  state, code: CODE, waba_id: WABA, phone_number_id: PHONE,
})

async function connect() {
  return post(finish, finishBody(await startState()))
}

beforeEach(() => {
  vi.resetAllMocks()
  __resetRateLimitForTests()
  vi.stubEnv('ES_CONNECT_ENABLED', '1')
  vi.stubEnv('ES_CONNECT_ACCOUNT_ALLOWLIST', 'acct-A, acct-B')
  vi.stubEnv('ES_COEXISTENCE_ENABLED', '')
  vi.stubEnv('META_APP_ID', APP_ID)
  vi.stubEnv('META_ES_APP_SECRET', ES_SECRET)
  vi.stubEnv('META_ES_CONFIG_ID', CONFIG_ID)
  vi.stubGlobal('fetch', () => {
    throw new Error('no network in tests')
  })

  db = memoryDb()
  h.db = db.client
  h.caller = ADMIN_A
  h.adminClients = 0
  h.roleCheckAccount = null
  setCredentialsDbForTests(db.client)

  output = []
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      output.push(JSON.stringify(args))
    })
  }

  meta.exchange.mockResolvedValue({ accessToken: TOKEN, tokenType: 'bearer', expiresInSeconds: null })
  meta.debug.mockResolvedValue({
    appId: APP_ID, isValid: true, type: 'USER', scopes: [], expiresAt: 0,
    granularScopes: [{ scope: 'whatsapp_business_management', targetIds: [WABA] }],
  })
  meta.numbers.mockResolvedValue([{ id: PHONE, platformType: null }] as never)
  meta.kind.mockResolvedValue(LIVE)
  meta.subscribe.mockResolvedValue(undefined)
  meta.register.mockResolvedValue({ success: true, alreadyRegistered: false })
})

afterEach(() => {
  // No secret and no phone number may reach a response or the console.
  const all = output.join('\n')
  const pins = meta.register.mock.calls.map(([args]) => args.pin)
  for (const secret of [TOKEN, CODE, ES_SECRET, PHONE, ...pins]) {
    expect(all).not.toContain(secret)
  }
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  setCredentialsDbForTests(null)
})

const ROUTES = [
  ['start', start],
  ['finish', finish],
  ['resume', resume],
] as const

function expectUntouched() {
  expect(db.writes).toBe(0)
  expect(meta.exchange).not.toHaveBeenCalled()
  expect(meta.subscribe).not.toHaveBeenCalled()
  expect(meta.register).not.toHaveBeenCalled()
}

// ── gating ───────────────────────────────────────────────────────────────

describe.each(ROUTES)('gating: %s', (_name, handler) => {
  const body = () => (handler === finish ? finishBody('a'.repeat(43)) : undefined)

  it.each(['', '0', 'true'])('flag %j: bare 404 for anyone, nothing read or written', async (flag) => {
    vi.stubEnv('ES_CONNECT_ENABLED', flag)
    for (const caller of [null, ADMIN_A]) {
      h.caller = caller
      const res = await post(handler, body())
      expect([res.status, res.text]).toEqual([404, ''])
    }
    expect(h.adminClients).toBe(0)
    expectUntouched()
  })

  it('account not allowlisted: the same 404, whatever the role', async () => {
    for (const role of ['owner', 'admin', 'viewer']) {
      h.caller = { ...ADMIN_C, role }
      const res = await post(handler, body())
      expect([res.status, res.text]).toEqual([404, ''])
    }
    vi.stubEnv('ES_CONNECT_ACCOUNT_ALLOWLIST', '')
    h.caller = ADMIN_A
    expect((await post(handler, body())).status).toBe(404)
    expect(h.adminClients).toBe(0)
    expectUntouched()
  })

  it('the active account changing mid-request cannot slip past the allow-list', async () => {
    h.roleCheckAccount = 'acct-C'
    const res = await post(handler, body())
    expect([res.status, res.text]).toEqual([404, ''])
    expect(h.adminClients).toBe(0)
    expectUntouched()
  })

  it('signed out: 401; below admin: 403', async () => {
    h.caller = null
    expect((await post(handler, body())).status).toBe(401)
    for (const role of ['viewer', 'agent']) {
      h.caller = { ...ADMIN_A, role }
      expect((await post(handler, body())).status).toBe(403)
    }
    expect(h.adminClients).toBe(0)
    expectUntouched()
  })

  it.each(['META_APP_ID', 'META_ES_APP_SECRET', 'META_ES_CONFIG_ID'])(
    'without %s: 503, names logged, nothing runs',
    async (name) => {
      vi.stubEnv(name, '')
      const res = await post(handler, body())
      expect(res.status).toBe(503)
      expect(res.body).toEqual({ status: 'failed', reason: 'not_configured' })
      expect(output.join()).toContain(name)
      expect(h.adminClients).toBe(0)
      expectUntouched()
    },
  )

  it.each([
    ['an account id', { account_id: 'acct-B' }],
    ['an unknown field', { extra: 1 }],
    ['an array', '[]'],
    ['malformed JSON', '{"state":'],
    ['an oversized body', JSON.stringify({ state: 'x'.repeat(10_000) })],
  ])('refuses %s with 400 and writes nothing', async (_label, bad) => {
    const res = await post(handler, bad)
    expect(res.status).toBe(400)
    expect(res.body.reason).toBe('invalid_request')
    expectUntouched()
  })

  it('is rate limited per user', async () => {
    let last = 0
    for (let i = 0; i < 31; i++) last = (await post(handler, { nope: 1 })).status
    expect(last).toBe(429)
  })
})

// ── start ────────────────────────────────────────────────────────────────

describe('start', () => {
  it('opens a new-number session bound to the caller and returns the public ids', async () => {
    const res = await post(start, {})
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      state: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      appId: APP_ID,
      configId: CONFIG_ID,
      mode: 'new_number',
    })
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.text).not.toContain(ES_SECRET)
    const [session] = db.tables.whatsapp_signup_sessions
    expect(session).toMatchObject({ account_id: 'acct-A', user_id: 'user-a', status: 'pending' })
    expect(JSON.stringify(session)).not.toContain(res.body.state)
  })

  it('a database failure is a plain 500 or 503 without detail', async () => {
    h.db = {
      from: () => {
        throw new Error(`boom ${TOKEN}`)
      },
    }
    const res = await post(start)
    expect(res.status).toBe(500)
    expect(res.body).toEqual({ status: 'failed', reason: 'internal' })
  })
})

// ── finish ───────────────────────────────────────────────────────────────

describe('finish', () => {
  it.each([
    ['no state', { code: CODE }],
    ['a short state', { state: 'abc', code: CODE }],
    ['no code', { state: 'a'.repeat(43) }],
    ['a code with spaces', { state: 'a'.repeat(43), code: 'a b' }],
    ['a non-numeric waba id', { state: 'a'.repeat(43), code: CODE, waba_id: '1/2' }],
    ['a numeric-type phone id', { state: 'a'.repeat(43), code: CODE, phone_number_id: 5 }],
  ])('refuses %s', async (_label, body) => {
    expect((await post(finish, body)).status).toBe(400)
    expectUntouched()
  })

  it('connects a live new number, storing token and PIN encrypted', async () => {
    const res = await connect()
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      status: 'connected',
      steps: ['exchange_code', 'debug_token', 'verify_number', 'persist_token', 'subscribe_waba', 'register', 'persist'],
    })
    expect(meta.register).toHaveBeenCalledTimes(1)
    const row = config()!
    expect(row).toMatchObject({
      status: 'connected', connection_status: 'connected', connection_method: 'embedded_signup',
      coexistence: false, connected_by: 'user-a', waba_id: WABA,
    })
    expect(row).not.toHaveProperty('token_kind')
    expect(row.access_token).not.toContain(TOKEN)
    expect(decrypt(row.access_token as string)).toBe(TOKEN)
    expect(decrypt(row.two_step_pin as string)).toBe(meta.register.mock.calls[0][0].pin)
  })

  it('a test number ends needs_attention, unregistered and without a PIN', async () => {
    meta.kind.mockResolvedValue(SANDBOX)
    const res = await connect()
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ status: 'needs_attention', reason: 'test_number', resumable: true })
    expect(meta.register).not.toHaveBeenCalled()
    expect(config()).toMatchObject({
      status: 'disconnected', connection_status: 'needs_attention', two_step_pin: null,
      last_registration_error: 'embedded_signup:test_number',
    })
  })

  it('with coexistence off, a Business-app number ends needs_attention and never connects', async () => {
    meta.kind.mockResolvedValue(BIZ_APP)
    const res = await connect()
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      status: 'needs_attention', reason: 'coexistence_disabled', resumable: true,
    })
    const again = await post(resume)
    expect(again.body).toMatchObject({ status: 'needs_attention', reason: 'coexistence_disabled' })
    expect(meta.subscribe).not.toHaveBeenCalled()
    expect(meta.register).not.toHaveBeenCalled()
    expect(config()).toMatchObject({
      status: 'disconnected', connection_status: 'needs_attention', coexistence: true,
      two_step_pin: null, last_registration_error: 'embedded_signup:coexistence_disabled',
    })
  })

  it('with coexistence off, Meta refusing /register for a Business-app number does not connect it', async () => {
    meta.register.mockRejectedValue(new Error('Register is not available for SMB businesses'))
    const res = await connect()
    expect(res.body).toMatchObject({ status: 'needs_attention', reason: 'coexistence_disabled' })
    expect(meta.register).toHaveBeenCalledTimes(1)
    expect(config()).toMatchObject({
      status: 'disconnected', connection_status: 'needs_attention', coexistence: true, two_step_pin: null,
    })
    await post(resume)
    expect(meta.register).toHaveBeenCalledTimes(1)
    expect(config()!.status).toBe('disconnected')
  })

  it('a Business-app number connects as coexistence: never registered, no PIN', async () => {
    vi.stubEnv('ES_COEXISTENCE_ENABLED', '1')
    meta.kind.mockResolvedValue(BIZ_APP)
    expect((await connect()).body.status).toBe('connected')
    expect(meta.register).not.toHaveBeenCalled()
    expect(config()).toMatchObject({
      coexistence: true, connection_method: 'coexistence', two_step_pin: null, registered_at: null,
    })
  })

  it.each([
    ['the number-type lookup', () => meta.kind.mockReturnValue(new Promise(() => {})), 'number_type_unconfirmed', 0],
    ['subscribe', () => meta.subscribe.mockReturnValue(new Promise(() => {})), 'meta_error', 0],
    ['register', () => meta.register.mockReturnValue(new Promise(() => {})), 'meta_error', 1],
  ])('a timeout in %s ends needs_attention', async (_label, hang, reason, registers) => {
    const state = await startState()
    hang()
    vi.useFakeTimers()
    const pending = post(finish, finishBody(state))
    await vi.advanceTimersByTimeAsync(30_000)
    const res = await pending
    expect(res.body).toMatchObject({ status: 'needs_attention', reason })
    expect(meta.register).toHaveBeenCalledTimes(registers)
    expect(config()).toMatchObject({ status: 'disconnected', connection_status: 'needs_attention' })
  })

  it.each([
    ['the code exchange', () => meta.exchange.mockReturnValue(new Promise(() => {})), 'exchange_code'],
    ['the token check', () => meta.debug.mockReturnValue(new Promise(() => {})), 'debug_token'],
    ['the number list', () => meta.numbers.mockReturnValue(new Promise(() => {})), 'verify_number'],
  ])('a timeout in %s fails the signup and stores nothing', async (_label, hang, step) => {
    const state = await startState()
    hang()
    vi.useFakeTimers()
    const pending = post(finish, finishBody(state))
    await vi.advanceTimersByTimeAsync(15_000)
    const res = await pending
    expect(res.status).toBe(502)
    expect(res.body).toMatchObject({ status: 'failed', reason: 'meta_error', step, resumable: false })
    expect(config()).toBeUndefined()
    expect(meta.subscribe).not.toHaveBeenCalled()
    expect(meta.register).not.toHaveBeenCalled()
    expect(db.tables.whatsapp_signup_sessions[0].status).toBe('failed')
  })

  it('a failed code exchange is 502 with Meta ids only, and stores nothing', async () => {
    meta.exchange.mockRejectedValue(
      new MetaApiError(`bad code ${CODE}`, { code: 100, subcode: 7, fbtraceId: 'tr1', httpStatus: 400 }),
    )
    const res = await connect()
    expect(res.status).toBe(502)
    expect(res.body).toEqual({
      status: 'failed', reason: 'meta_error', step: 'exchange_code', resumable: false, steps: [],
      meta: { code: 100, subcode: 7, fbtraceId: 'tr1', httpStatus: 400 },
    })
    expect(config()).toBeUndefined()
  })

  it('a number linked to another account is 409 and stores nothing', async () => {
    db.tables.whatsapp_config.push({ account_id: 'acct-B', phone_number_id: PHONE })
    const res = await connect()
    expect(res.status).toBe(409)
    expect(res.body.reason).toBe('number_claimed_elsewhere')
    expect(config()).toBeUndefined()
    expect(meta.register).not.toHaveBeenCalled()
  })

  it('another workspace cannot finish the session, and does not use it up', async () => {
    const state = await startState()
    const unknown = await post(finish, finishBody('z'.repeat(43)))
    // another tenant's admin, and the same user while working in another account
    for (const caller of [ADMIN_B, { ...ADMIN_A, accountId: 'acct-B' }]) {
      h.caller = caller
      const res = await post(finish, finishBody(state))
      expect([res.status, res.text]).toEqual([unknown.status, unknown.text])
      expect(res.body.reason).toBe('invalid_state')
    }
    expect(meta.exchange).not.toHaveBeenCalled()
    expect(db.tables.whatsapp_config).toEqual([])

    h.caller = ADMIN_A
    expect((await post(finish, finishBody(state))).body.status).toBe('connected')
  })

  it('role removed between start and finish: 403, session unused', async () => {
    const state = await startState()
    db.tables.account_memberships[0].role = 'agent'
    const res = await post(finish, finishBody(state))
    expect(res.status).toBe(403)
    expect(res.body.reason).toBe('role_revoked')
    expect(db.tables.whatsapp_signup_sessions[0].status).toBe('pending')
  })

  it('a repeated finish is 409 and registers once, also when sent concurrently', async () => {
    const state = await startState()
    const [one, two] = await Promise.all([
      post(finish, finishBody(state)),
      post(finish, finishBody(state)),
    ])
    expect([one.status, two.status].sort()).toEqual([200, 409])
    expect((await post(finish, finishBody(state))).body.reason).toBe('replayed')
    expect(meta.exchange).toHaveBeenCalledTimes(1)
    expect(meta.register).toHaveBeenCalledTimes(1)
    expect(config()!.status).toBe('connected')
  })

  it('two different first-time signups at once register only once', async () => {
    const first = await startState()
    const second = await startState()
    const results = await Promise.all([
      post(finish, finishBody(first)),
      post(finish, finishBody(second)),
    ])
    expect(results.map((r) => r.body.status).sort()).toEqual(['connected', 'failed'])
    expect(meta.register).toHaveBeenCalledTimes(1)
    expect(config()).toMatchObject({ status: 'connected', connection_status: 'connected' })
    expect(db.tables.whatsapp_config).toHaveLength(1)
  })

  it('a new signup recovers a row a failed manual save left disconnected', async () => {
    await connect()
    Object.assign(config()!, { status: 'disconnected', last_registration_error: 'Meta said no' })
    expect((await connect()).body.status).toBe('connected')
    expect(config()).toMatchObject({ status: 'connected', last_registration_error: null })
    const [first, second] = meta.register.mock.calls.map(([args]) => args.pin)
    expect(second).toBe(first)
  })

  it('a second signup for a connected number changes nothing', async () => {
    await connect()
    const before = { ...config() }
    expect((await connect()).body.status).toBe('connected')
    expect(config()).toEqual(before)
    expect(meta.register).toHaveBeenCalledTimes(1)
  })

  it('a second signup is refused while another run holds the connection', async () => {
    meta.subscribe.mockRejectedValueOnce(new Error('down'))
    await connect()
    config()!.connection_status = 'pending_setup'
    const res = await connect()
    expect(res.status).toBe(409)
    expect(res.body.reason).toBe('setup_in_progress')
    expect(meta.register).not.toHaveBeenCalled()
    expect(config()!.connection_status).toBe('pending_setup')
  })
})

// ── resume ───────────────────────────────────────────────────────────────

describe('resume', () => {
  async function partial(failing: 'subscribe' | 'register' = 'subscribe') {
    meta[failing].mockRejectedValueOnce(new Error(`down ${TOKEN}`))
    const res = await connect()
    expect(res.body).toMatchObject({ status: 'needs_attention', resumable: true })
    meta.exchange.mockClear()
  }

  it('finishes a partial setup from the stored token, without a new code', async () => {
    await partial('subscribe')
    const res = await post(resume)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ status: 'connected', steps: ['persist_token', 'subscribe_waba', 'register', 'persist'] })
    expect(meta.exchange).not.toHaveBeenCalled()
    expect(meta.register).toHaveBeenCalledTimes(1)
    expect(meta.register.mock.calls[0][0].accessToken).toBe(TOKEN)
    expect(config()).toMatchObject({ status: 'connected', connection_status: 'connected', last_registration_error: null })
  })

  it('sends the PIN of the failed attempt again', async () => {
    await partial('register')
    await post(resume)
    const [first, second] = meta.register.mock.calls.map(([args]) => args.pin)
    expect(second).toBe(first)
    expect(config()!.status).toBe('connected')
  })

  it('does not replace a stored PIN it cannot read, and does not register', async () => {
    await partial('register')
    config()!.two_step_pin = 'not-a-ciphertext'
    const res = await post(resume)
    expect(res.body).toMatchObject({ status: 'needs_attention', reason: 'store_error' })
    expect(meta.register).toHaveBeenCalledTimes(1)
    expect(config()!.two_step_pin).toBe('not-a-ciphertext')
  })

  it('once connected it is a no-op: no Meta call, no write', async () => {
    await partial()
    await post(resume)
    vi.clearAllMocks()
    const writes = db.writes
    expect((await post(resume)).body).toEqual({ status: 'connected', steps: [] })
    expect(db.writes).toBe(writes)
    for (const call of Object.values(meta)) expect(call).not.toHaveBeenCalled()
  })

  it('only one of two concurrent resumes runs', async () => {
    await partial()
    const [one, two] = await Promise.all([post(resume), post(resume)])
    expect([one.status, two.status].sort()).toEqual([200, 409])
    expect([one.body.reason, two.body.reason]).toContain('setup_in_progress')
    expect(meta.register).toHaveBeenCalledTimes(1)
  })

  it('leaves a fresh pending_setup row alone, and takes over an abandoned one', async () => {
    await partial()
    config()!.connection_status = 'pending_setup'
    expect((await post(resume)).body.reason).toBe('setup_in_progress')
    expect(meta.register).not.toHaveBeenCalled()

    config()!.updated_at = new Date(Date.now() - 4 * 60 * 1000).toISOString()
    expect((await post(resume)).body.status).toBe('connected')
  })

  it('a test number stays needs_attention and unregistered', async () => {
    meta.kind.mockResolvedValue(SANDBOX)
    await connect()
    const res = await post(resume)
    expect(res.body).toMatchObject({ status: 'needs_attention', reason: 'test_number' })
    expect(meta.register).not.toHaveBeenCalled()
  })

  it('registers once Meta can identify a number it could not before', async () => {
    meta.kind.mockRejectedValueOnce(new Error('lookup down'))
    expect((await connect()).body.reason).toBe('number_type_unconfirmed')
    expect((await post(resume)).body.status).toBe('connected')
    expect(meta.register).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['subscribe', 'succeeds'],
    ['subscribe', 'fails'],
    ['register', 'succeeds'],
    ['register', 'fails'],
  ] as const)('is safe after a timed-out %s that later %s', async (call, later) => {
    const state = await startState()
    let settle!: () => void
    const late = new Promise((resolve, reject) => {
      settle = () =>
        later === 'succeeds'
          ? resolve({ success: true, alreadyRegistered: false })
          : reject(new Error('late failure'))
    })
    meta[call].mockReturnValueOnce(late as never)

    vi.useFakeTimers()
    const pending = post(finish, finishBody(state))
    await vi.advanceTimersByTimeAsync(15_000)
    expect((await pending).body).toMatchObject({ status: 'needs_attention', resumable: true })
    vi.useRealTimers()

    expect((await post(resume)).body.status).toBe('connected')
    const connected = { ...config() }
    const writes = db.writes

    // The abandoned call comes back after all: it must change nothing.
    settle()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(db.writes).toBe(writes)
    expect(config()).toEqual(connected)

    const pins = meta.register.mock.calls.map(([args]) => args.pin)
    expect(pins).toHaveLength(call === 'register' ? 2 : 1)
    expect(new Set(pins).size).toBe(1)
  })

  it('never registers a row already known as coexistence', async () => {
    vi.stubEnv('ES_COEXISTENCE_ENABLED', '1')
    meta.kind.mockResolvedValue(BIZ_APP)
    meta.subscribe.mockRejectedValueOnce(new Error('down'))
    await connect()
    meta.kind.mockResolvedValue(LIVE)
    expect((await post(resume)).body.status).toBe('connected')
    expect(meta.register).not.toHaveBeenCalled()
    expect(config()).toMatchObject({ coexistence: true, two_step_pin: null })
  })

  it.each([
    ['there is no connection', null],
    ['the row is a manual connection', { status: 'connected', connection_status: null }],
    ['a failed manual save', { status: 'disconnected', connection_status: null }],
    ['a manual save after a failed signup', { status: 'connected', connection_status: 'needs_attention' }],
    ['a manual error replaced ours', { status: 'disconnected', connection_status: 'needs_attention', last_registration_error: 'Meta said no' }],
    ['it was disconnected', { status: 'disconnected', connection_status: 'disconnected' }],
  ])('refuses when %s', async (_label, row) => {
    if (row) {
      db.tables.whatsapp_config.push({
        account_id: 'acct-A', phone_number_id: PHONE, waba_id: WABA,
        access_token: encrypt(TOKEN), last_registration_error: null, coexistence: false, ...row,
      })
    }
    const res = await post(resume)
    expect(res.status).toBe(409)
    expect(res.body.reason).toBe('nothing_to_resume')
    expectUntouched()
  })

  it('only ever acts on the caller’s own account', async () => {
    await partial()
    const before = { ...config() }
    h.caller = ADMIN_B
    expect((await post(resume)).body.reason).toBe('nothing_to_resume')
    expect(config()).toEqual(before)
    expect(meta.register).not.toHaveBeenCalled()
  })

  it('a suspended membership is refused', async () => {
    await partial()
    db.tables.account_memberships[0].status = 'suspended'
    const res = await post(resume)
    expect(res.status).toBe(403)
    expect(meta.register).not.toHaveBeenCalled()
  })
})
