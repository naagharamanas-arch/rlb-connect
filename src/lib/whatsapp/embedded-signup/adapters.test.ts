import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createIsStillAdmin } from './admin-check'
import { claimSession, createSession, hashState, SESSION_TTL_MS } from './session'
import { createSignupSessionStore } from './session-store'

type Row = Record<string, unknown>
type Filter = [op: 'eq' | 'gt', column: string, value: unknown]
interface Call {
  table: string
  action: 'select' | 'insert' | 'update'
  columns?: string
  values?: Row
  filters: Filter[]
}

/**
 * Minimal PostgREST-like fake. Filters and the write are applied in one
 * synchronous step when the query is awaited, like a single SQL statement.
 */
function fakeDb(tables: Record<string, Row[]> = {}) {
  const calls: Call[] = []
  const failure: { error?: unknown; thrown?: unknown } = {}
  let n = 0

  const from = (table: string) => {
    const rows = (tables[table] ??= [])
    const call: Call = { table, action: 'select', filters: [] }
    const execute = (one: boolean) => {
      calls.push(call)
      if (failure.thrown) throw failure.thrown
      if (failure.error) return { data: null, error: failure.error }
      let hit: Row[]
      if (call.action === 'insert') {
        hit = [{ id: `row${++n}`, created_at: new Date().toISOString(), ...call.values }]
        rows.push(hit[0])
      } else {
        hit = rows.filter((r) =>
          call.filters.every(([op, c, v]) =>
            op === 'eq' ? r[c] === v : Date.parse(r[c] as string) > Date.parse(v as string),
          ),
        )
        if (call.action === 'update') hit.forEach((r) => Object.assign(r, call.values))
      }
      const copies = hit.map((r) => ({ ...r }))
      return { data: one ? (copies[0] ?? null) : copies, error: null }
    }
    const builder = {
      insert(values: Row) {
        call.action = 'insert'
        call.values = values
        return builder
      },
      update(values: Row) {
        call.action = 'update'
        call.values = values
        return builder
      },
      select(columns: string) {
        call.columns = columns
        return builder
      },
      eq(column: string, value: unknown) {
        call.filters.push(['eq', column, value])
        return builder
      },
      gt(column: string, value: unknown) {
        call.filters.push(['gt', column, value])
        return builder
      },
      single: async () => execute(true),
      maybeSingle: async () => execute(true),
      then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
        return new Promise((done) => done(execute(false))).then(resolve, reject)
      },
    }
    return builder
  }

  return { admin: { from } as never, tables, calls, failure }
}

const NOW = new Date('2026-12-08T10:00:00.000Z')
const SECRETS = ['SECRET-TOKEN-abc', 'SECRET-CODE-xyz', 'SECRET-STATE-HASH-123']
const leakyError = () => ({
  message: `duplicate key ${SECRETS.join(' ')}`,
  details: SECRETS.join(' '),
})

let logs: Array<ReturnType<typeof vi.spyOn>>
beforeEach(() => {
  logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined),
  )
})
afterEach(() => vi.restoreAllMocks())

async function expectCleanFailure(promise: Promise<unknown>, message: string) {
  const err = await promise.then(
    () => null,
    (e: Error) => e,
  )
  expect(err?.message).toBe(message)
  const seen = `${err?.stack} ${JSON.stringify(err)} ${String(err?.cause)}`
  for (const secret of SECRETS) expect(seen).not.toContain(secret)
  for (const log of logs) expect(log).not.toHaveBeenCalled()
}

async function seeded() {
  const db = fakeDb()
  const store = createSignupSessionStore({ admin: db.admin })
  const created = await createSession({
    store,
    accountId: 'acct-a',
    userId: 'user-1',
    mode: 'new_number',
    consent: false,
    now: NOW,
  })
  if (!created.ok) throw new Error('seed failed')
  db.calls.length = 0
  return { db, store, ...created, row: db.tables.whatsapp_signup_sessions[0] }
}

describe('signup session store', () => {
  it('creates a session and stores the state hash, never the state', async () => {
    const { state, session, row } = await seeded()
    expect(row).toMatchObject({
      account_id: 'acct-a',
      user_id: 'user-1',
      state_hash: hashState(state),
      mode: 'new_number',
      status: 'pending',
      completed_steps: [],
      consent_at: null,
      used_at: null,
      expires_at: new Date(NOW.getTime() + SESSION_TTL_MS).toISOString(),
    })
    expect(JSON.stringify(row)).not.toContain(state)
    expect(session.expiresAt).toEqual(new Date(NOW.getTime() + SESSION_TTL_MS))
  })

  it('reads a session by state hash and returns null for an unknown hash', async () => {
    const { db, store, state, session } = await seeded()
    expect(await store.findByStateHash(hashState(state))).toEqual(session)
    expect(await store.findByStateHash(hashState('other'))).toBeNull()
    expect(db.calls[0].columns).not.toContain('*')
  })

  it('claims with one conditional update and no read before it', async () => {
    const { db, store, session } = await seeded()
    const claimed = await store.claimPending(session.id, NOW)
    expect(claimed).toMatchObject({ status: 'exchanging', usedAt: NOW })
    expect(db.calls).toHaveLength(1)
    expect(db.calls[0]).toMatchObject({
      table: 'whatsapp_signup_sessions',
      action: 'update',
      values: { status: 'exchanging', used_at: NOW.toISOString() },
      filters: [
        ['eq', 'id', session.id],
        ['eq', 'status', 'pending'],
        ['gt', 'expires_at', NOW.toISOString()],
      ],
    })
  })

  it('claims once: a second claim returns null', async () => {
    const { store, session } = await seeded()
    expect(await store.claimPending(session.id, NOW)).not.toBeNull()
    expect(await store.claimPending(session.id, NOW)).toBeNull()
  })

  it('gives exactly one winner to two concurrent claims', async () => {
    const { store, session } = await seeded()
    const results = await Promise.all([
      store.claimPending(session.id, NOW),
      store.claimPending(session.id, NOW),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it.each([0, 1])('refuses a session %i ms past its expiry', async (late) => {
    const { store, session, row } = await seeded()
    const at = new Date(session.expiresAt.getTime() + late)
    expect(await store.claimPending(session.id, at)).toBeNull()
    expect(row).toMatchObject({ status: 'pending', used_at: null })
  })

  it.each(['exchanging', 'connected', 'needs_attention', 'failed'])(
    'refuses a session already in status %s',
    async (status) => {
      const { store, session, row } = await seeded()
      row.status = status
      expect(await store.claimPending(session.id, NOW)).toBeNull()
    },
  )

  it('works with claimSession: first call wins, replay and expiry are refused', async () => {
    const { store, state } = await seeded()
    const claim = (now: Date) =>
      claimSession({
        store,
        state,
        callerUserId: 'user-1',
        isStillAdmin: async () => true,
        now,
      })
    expect(await claim(new Date(NOW.getTime() + SESSION_TTL_MS))).toEqual({
      ok: false,
      reason: 'expired',
    })
    expect((await claim(NOW)).ok).toBe(true)
    expect(await claim(NOW)).toEqual({ ok: false, reason: 'replayed' })
  })

  it('updates only status and completed_steps', async () => {
    const { db, store, session } = await seeded()
    await store.update(session.id, {
      status: 'connected',
      completedSteps: ['exchange_code'],
      accountId: 'acct-b',
    } as never)
    expect(db.calls).toHaveLength(1)
    expect(db.calls[0].values).toEqual({
      status: 'connected',
      completed_steps: ['exchange_code'],
    })
    expect(db.calls[0].filters).toEqual([['eq', 'id', session.id]])
  })

  it.each(['pending', 'bogus', ''])(
    'refuses an update to status "%s" without touching the database',
    async (status) => {
      const { db, store, session } = await seeded()
      await expect(store.update(session.id, { status: status as never })).rejects.toThrow(
        'signup session update invalid',
      )
      expect(db.calls).toHaveLength(0)
    },
  )

  const operations: Array<[string, (s: ReturnType<typeof createSignupSessionStore>) => Promise<unknown>]> = [
    [
      'create',
      (s) =>
        s.insert({
          accountId: 'acct-a',
          userId: 'user-1',
          stateHash: SECRETS[2],
          mode: 'new_number',
          status: 'pending',
          completedSteps: [],
          consentAt: null,
          expiresAt: NOW,
          usedAt: null,
        }),
    ],
    ['read', (s) => s.findByStateHash(SECRETS[2])],
    ['claim', (s) => s.claimPending('row1', NOW)],
    ['update', (s) => s.update('row1', { status: 'failed' })],
  ]

  it.each(operations)('%s: a returned database error is replaced and not logged', async (name, op) => {
    const db = fakeDb()
    db.failure.error = leakyError()
    await expectCleanFailure(
      op(createSignupSessionStore({ admin: db.admin })),
      `signup session ${name} failed`,
    )
  })

  it.each(operations)('%s: a thrown client error is replaced and not logged', async (name, op) => {
    const db = fakeDb()
    db.failure.thrown = new Error(leakyError().message)
    await expectCleanFailure(
      op(createSignupSessionStore({ admin: db.admin })),
      `signup session ${name} failed`,
    )
  })
})

describe('isStillAdmin', () => {
  const member = (role: string, status = 'active', account = 'acct-a', user = 'user-1') => ({
    account_id: account,
    user_id: user,
    role,
    status,
  })
  const check = (rows: Row[], accountId = 'acct-a', userId = 'user-1') =>
    createIsStillAdmin({ admin: fakeDb({ account_memberships: rows }).admin })(accountId, userId)

  it.each(['owner', 'admin'])('is true for an active %s', async (role) => {
    expect(await check([member(role)])).toBe(true)
  })

  it.each(['manager', 'agent', 'viewer', 'unknown'])('is false for role %s', async (role) => {
    expect(await check([member(role)])).toBe(false)
  })

  it('is false for a suspended admin', async () => {
    expect(await check([member('admin', 'suspended')])).toBe(false)
  })

  it('is false for a removed member while others remain admins', async () => {
    expect(await check([member('owner', 'active', 'acct-a', 'user-2')])).toBe(false)
  })

  it('is false for an admin of a different account', async () => {
    expect(await check([member('owner', 'active', 'acct-b')])).toBe(false)
  })

  it('is false for empty ids without querying', async () => {
    const db = fakeDb()
    const isStillAdmin = createIsStillAdmin({ admin: db.admin })
    expect(await isStillAdmin('', 'user-1')).toBe(false)
    expect(await isStillAdmin('acct-a', '')).toBe(false)
    expect(db.calls).toHaveLength(0)
  })

  it.each(['error', 'thrown'] as const)(
    'throws a fixed message and logs nothing on a %s failure',
    async (kind) => {
      const db = fakeDb({ account_memberships: [member('owner')] })
      db.failure[kind] = kind === 'error' ? leakyError() : new Error(leakyError().message)
      await expectCleanFailure(
        createIsStillAdmin({ admin: db.admin })('acct-a', 'user-1'),
        'membership check failed',
      )
    },
  )

  it('makes claimSession refuse a downgraded admin without burning the session', async () => {
    const { db, store, state, row } = await seeded()
    db.tables.account_memberships = [member('agent')]
    const result = await claimSession({
      store,
      state,
      callerUserId: 'user-1',
      isStillAdmin: createIsStillAdmin({ admin: db.admin }),
      now: NOW,
    })
    expect(result).toEqual({ ok: false, reason: 'role_revoked' })
    expect(row.status).toBe('pending')
  })
})
