import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CREDENTIAL_COLUMNS, setCredentialsDbForTests } from '@/lib/credentials/server'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'

import {
  createWhatsAppConfigStore,
  type ConnectionStatus,
  type UpsertConnectionInput,
} from './connection-store'
import { readStoredPin } from './stored-pin'

type Row = Record<string, unknown>
type Op = { op: 'select' | 'update' | 'insert'; payload?: Row; cols?: string; filters: Array<[string, unknown]> }

/** Fake supabase-js chain. `fail` makes writes return, or reject with, an error that echoes the payload. */
function fakeDb(opts: { existing?: Row | null; readError?: boolean; fail?: 'return' | 'throw' } = {}) {
  const ops: Op[] = []
  const db = {
    from() {
      const cur: Op = { op: 'select', filters: [] }
      const writeResult = () => {
        ops.push(cur)
        const echo = { message: `db echo ${JSON.stringify(cur.payload)}` }
        if (opts.fail === 'throw') throw new Error(echo.message)
        if (opts.fail === 'return') return { data: null, error: echo }
        return { data: opts.existing ? [{ account_id: 'acct-A' }] : [], error: null }
      }
      const b = {
        select(cols: string) {
          cur.cols = cols
          return b
        },
        eq(c: string, v: unknown) {
          cur.filters.push([c, v])
          return b
        },
        update(p: Row) {
          cur.op = 'update'
          cur.payload = p
          return b
        },
        insert(p: Row) {
          cur.op = 'insert'
          cur.payload = p
          return b
        },
        async maybeSingle() {
          ops.push(cur)
          return { data: opts.existing ?? null, error: opts.readError ? { message: 'db' } : null }
        },
        then(res: (v: unknown) => unknown, rej: (e: unknown) => unknown) {
          return new Promise((resolve) => resolve(writeResult())).then(res, rej)
        },
      }
      return b
    },
  }
  const writes = () => ops.filter((o) => o.op !== 'select')
  return { db: db as never, ops, writes }
}

const TOKEN = 'EAAB-secret-business-token'
const PIN = '482913'
const GCM = /^[0-9a-f]{24}:[0-9a-f]+:[0-9a-f]{32}$/

const input: UpsertConnectionInput = {
  accountId: 'acct-A',
  connectedBy: 'user-1',
  phoneNumberId: '555',
  wabaId: '999',
  accessToken: TOKEN,
  status: 'connected',
  registeredAt: null,
  subscribedAppsAt: null,
}

const CONSOLE = ['log', 'info', 'warn', 'error', 'debug'] as const
let logged: unknown[][] = []

beforeEach(() => {
  logged = []
  for (const m of CONSOLE) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void logged.push(args))
  }
})
afterEach(() => {
  setCredentialsDbForTests(null)
  vi.restoreAllMocks()
})

/** No secret (plain or as written) in the given value or in anything logged. */
function expectNoSecrets(value: unknown, ...extra: string[]) {
  const text =
    value instanceof Error
      ? `${value.message} ${value.stack} ${String(value.cause)}`
      : JSON.stringify(value ?? null)
  const logs = logged.flat().map(String).join(' ')
  for (const secret of [TOKEN, PIN, ...extra]) {
    expect(text).not.toContain(secret)
    expect(logs).not.toContain(secret)
  }
}

describe('two_step_pin classification', () => {
  it('is listed as a credential column', () => {
    expect(CREDENTIAL_COLUMNS.whatsapp_config).toContain('two_step_pin')
  })
})

describe('upsertConnection: 071 columns and PIN', () => {
  it.each([
    ['insert', null],
    ['update', { id: 'row1', coexistence: false }],
  ] as const)('%s stores the PIN encrypted, and it round-trips', async (op, existing) => {
    const f = fakeDb({ existing })
    const out = await createWhatsAppConfigStore({ admin: f.db }).upsertConnection({
      ...input,
      connectionMethod: 'embedded_signup',
      coexistence: false,
      tokenKind: 'business_integration',
      twoStepPin: PIN,
    })
    const w = f.writes()[0]
    expect(w.op).toBe(op)
    expect(w.payload).toMatchObject({
      connection_method: 'embedded_signup',
      coexistence: false,
      connection_status: 'connected',
      token_kind: 'business_integration',
      connected_by: 'user-1',
    })
    const stored = w.payload!.two_step_pin as string
    expect(stored).toMatch(GCM)
    expect(stored).not.toBe(PIN)
    expect(decrypt(stored)).toBe(PIN)
    expect(decrypt(w.payload!.access_token as string)).toBe(TOKEN)
    expect(out).toBeUndefined()
    expectNoSecrets(out)
  })

  it('omitted optional fields are not written, so a stored PIN survives', async () => {
    const f = fakeDb({ existing: { id: 'row1', coexistence: false } })
    await createWhatsAppConfigStore({ admin: f.db }).upsertConnection({ ...input, status: 'pending_setup' })
    const p = f.writes()[0].payload!
    expect(p.connection_status).toBe('pending_setup')
    for (const col of ['two_step_pin', 'connection_method', 'coexistence', 'token_kind']) {
      expect(p).not.toHaveProperty(col)
    }
  })

  it.each([
    ['coexistence flag', { coexistence: true }],
    ['coexistence method', { connectionMethod: 'coexistence' }],
  ] as const)('%s: clears the PIN column', async (_name, extra) => {
    const f = fakeDb({ existing: { id: 'row1', coexistence: false } })
    await createWhatsAppConfigStore({ admin: f.db }).upsertConnection({ ...input, ...extra })
    expect(f.writes()[0].payload).toMatchObject({ coexistence: true, two_step_pin: null })
  })

  it.each([
    ['coexistence flag', { coexistence: true }, null],
    ['coexistence method', { connectionMethod: 'coexistence' }, null],
    ['stored coexistence row', {}, { id: 'row1', coexistence: true }],
  ] as const)('%s: refuses a PIN and writes nothing', async (_name, extra, existing) => {
    const f = fakeDb({ existing })
    const e = await createWhatsAppConfigStore({ admin: f.db })
      .upsertConnection({ ...input, ...extra, twoStepPin: PIN })
      .catch((x) => x)
    expect(e.message).toBe('connection store input invalid')
    expect(f.writes()).toHaveLength(0)
    expectNoSecrets(e)
  })

  it.each([
    ['status', { status: 'bogus' }],
    ['connection method', { connectionMethod: 'bogus' }],
    ['token kind', { tokenKind: 'bogus' }],
    ['PIN shape', { twoStepPin: '12ab' }],
    ['empty PIN', { twoStepPin: '' }],
    ['contradictory coexistence', { connectionMethod: 'coexistence', coexistence: false }],
  ])('rejects a bad %s before touching the database', async (_name, bad) => {
    const f = fakeDb()
    const e = await createWhatsAppConfigStore({ admin: f.db })
      .upsertConnection({ ...input, ...(bad as Partial<UpsertConnectionInput>) })
      .catch((x) => x)
    expect(e.message).toBe('connection store input invalid')
    expect(f.ops).toHaveLength(0)
    expectNoSecrets(e, 'bogus', '12ab')
  })

  it.each(['return', 'throw'] as const)(
    'a database error that echoes the row (%s) never reaches the caller or the logs',
    async (fail) => {
      const f = fakeDb({ existing: { id: 'row1', coexistence: false }, fail })
      const e = await createWhatsAppConfigStore({ admin: f.db })
        .upsertConnection({ ...input, twoStepPin: PIN })
        .catch((x) => x)
      expect(e.message).toBe('connection store write failed')
      const p = f.writes()[0].payload!
      expectNoSecrets(e, p.access_token as string, p.two_step_pin as string)
    },
  )

  it('an encryption failure that echoes its input is replaced', async () => {
    const f = fakeDb()
    const e = await createWhatsAppConfigStore({
      admin: f.db,
      encrypt: (plain) => {
        throw new Error(`cannot encrypt ${plain}`)
      },
    })
      .upsertConnection({ ...input, twoStepPin: PIN })
      .catch((x) => x)
    expect(e.message).toBe('connection store write failed')
    expectNoSecrets(e)
  })
})

describe('markStatus', () => {
  it.each(['pending_setup', 'connected', 'needs_attention', 'disconnected'] as const)(
    '%s writes only connection_status and updated_at, scoped to the account',
    async (status) => {
      const f = fakeDb({ existing: { id: 'row1' } })
      const out = await createWhatsAppConfigStore({ admin: f.db }).markStatus('acct-A', status)
      expect(out).toEqual({ ok: true })
      expect(f.ops).toHaveLength(1)
      const [w] = f.ops
      expect(w.op).toBe('update')
      expect(Object.keys(w.payload!).sort()).toEqual(['connection_status', 'updated_at'])
      expect(w.payload!.connection_status).toBe(status)
      expect(w.filters).toEqual([['account_id', 'acct-A']])
      expect(w.cols).toBe('account_id')
      expectNoSecrets(out)
    },
  )

  it.each(['bogus', '', 'Connected', 'failed'])('rejects %j without a database call', async (bad) => {
    const f = fakeDb({ existing: { id: 'row1' } })
    const out = await createWhatsAppConfigStore({ admin: f.db }).markStatus('acct-A', bad as ConnectionStatus)
    expect(out).toEqual({ ok: false, reason: 'invalid_status' })
    expect(f.ops).toHaveLength(0)
  })

  it('reports not_found when no row matched, and throws a generic error on failure', async () => {
    const none = fakeDb()
    expect(await createWhatsAppConfigStore({ admin: none.db }).markStatus('acct-A', 'connected')).toEqual({
      ok: false,
      reason: 'not_found',
    })
    const broken = fakeDb({ fail: 'return' })
    await expect(
      createWhatsAppConfigStore({ admin: broken.db }).markStatus('acct-A', 'connected'),
    ).rejects.toThrow('connection store write failed')
    expectNoSecrets(null)
  })
})

describe('readStoredPin', () => {
  it('decrypts the stored PIN, reading only the two columns of that account', async () => {
    const f = fakeDb({ existing: { two_step_pin: encrypt(PIN), coexistence: false } })
    setCredentialsDbForTests(f.db)
    expect(await readStoredPin('acct-A')).toBe(PIN)
    expect(f.ops[0].cols).toBe('two_step_pin, coexistence')
    expect(f.ops[0].filters).toEqual([['account_id', 'acct-A']])
    expect(logged).toEqual([])
  })

  it.each([
    ['no row', null],
    ['no PIN', { two_step_pin: null, coexistence: false }],
    ['a coexistence row', { two_step_pin: encrypt(PIN), coexistence: true }],
  ])('returns null for %s', async (_name, existing) => {
    setCredentialsDbForTests(fakeDb({ existing }).db)
    expect(await readStoredPin('acct-A')).toBeNull()
  })

  it('throws a generic error on a database failure', async () => {
    setCredentialsDbForTests(fakeDb({ readError: true }).db)
    await expect(readStoredPin('acct-A')).rejects.toThrow('stored PIN read failed')
  })

  it('throws without the ciphertext or PIN when decryption fails', async () => {
    const good = encrypt(PIN)
    const tampered = good.slice(0, -1) + (good.endsWith('0') ? '1' : '0')
    setCredentialsDbForTests(fakeDb({ existing: { two_step_pin: tampered, coexistence: false } }).db)
    const e = await readStoredPin('acct-A').catch((x) => x)
    expect(e.message).toBe('stored PIN could not be decrypted')
    expectNoSecrets(e, tampered)
  })
})
