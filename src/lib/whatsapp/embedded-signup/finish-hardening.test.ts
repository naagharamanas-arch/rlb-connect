import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setCredentialsDbForTests } from '@/lib/credentials/server'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'
import type { RawPhoneConnectionFacts } from '@/lib/whatsapp/connection-status'
import { MetaApiError } from '@/lib/whatsapp/meta-api'

import { createWhatsAppConfigStore } from './connection-store'
import { finishEmbeddedSignup, type FinishDeps, type FinishInput } from './finish'
import { createSession, type SignupMode } from './session'
import { readStoredPin } from './stored-pin'
import { memoryConnectionStore, memoryStore } from './test-support'

const APP_ID = '972901605572832'
const TOKEN = 'EAAB-business-token-SECRET'
const CODE = 'single-use-code-SECRET'
const PIN = '482913'
const T0 = new Date('2026-12-08T10:00:00Z')
const LIVE: RawPhoneConnectionFacts = {
  isOnBizApp: false,
  platformType: 'CLOUD_API',
  accountMode: 'LIVE',
}

/** An error whose text carries every secret, to prove none of it escapes. */
const leaky = () => new Error(`boom ${TOKEN} ${CODE} ${PIN}`)

let logs: Array<ReturnType<typeof vi.spyOn>>
beforeEach(() => {
  vi.stubEnv('META_APP_ID', APP_ID)
  vi.stubEnv('ES_COEXISTENCE_ENABLED', '1')
  logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined),
  )
})
afterEach(() => {
  setCredentialsDbForTests(null)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function expectNoSecrets(value: unknown) {
  const seen = JSON.stringify(value)
  for (const secret of [TOKEN, CODE, PIN]) expect(seen).not.toContain(secret)
  for (const log of logs) expect(log).not.toHaveBeenCalled()
}

type RegisterResult = { success: boolean; alreadyRegistered: boolean }

function fakeMeta(facts: RawPhoneConnectionFacts = LIVE) {
  return {
    exchangeCodeForToken: vi.fn(async () => ({
      accessToken: TOKEN,
      tokenType: 'bearer',
      expiresInSeconds: null,
    })),
    debugToken: vi.fn(async () => ({
      appId: APP_ID,
      isValid: true,
      type: 'USER',
      scopes: [],
      expiresAt: 0,
      granularScopes: [{ scope: 'whatsapp_business_management', targetIds: ['111'] }],
    })),
    getWabaPhoneNumberDetails: vi.fn(async () => [{ id: '555', platformType: null }]),
    getPhoneConnectionKind: vi.fn(async () => facts),
    subscribeWabaToApp: vi.fn(async () => undefined),
    registerPhoneNumber: vi.fn<(args: { pin: string }) => Promise<RegisterResult>>(async () => ({
      success: true,
      alreadyRegistered: false,
    })),
  }
}

async function setup(opts: { facts?: RawPhoneConnectionFacts; mode?: SignupMode } = {}) {
  const sessions = memoryStore()
  const connections = memoryConnectionStore()
  const meta = fakeMeta(opts.facts)
  const deps = {
    sessions,
    connections,
    meta: meta as unknown as FinishDeps['meta'],
    isStillAdmin: vi.fn(async () => true),
    isClaimedByOtherAccount: vi.fn(async () => ({ claimed: false, error: null })),
    generatePin: vi.fn(() => PIN),
    readStoredPin: vi.fn<FinishDeps['readStoredPin']>(async () => null),
    now: () => new Date(T0.getTime() + 1000),
  } satisfies FinishDeps
  const newInput = async (userId = 'user-1'): Promise<FinishInput> => {
    const created = await createSession({
      store: sessions,
      accountId: 'acct-A',
      userId,
      mode: opts.mode ?? 'new_number',
      consent: true,
      now: T0,
    })
    if (!created.ok) throw new Error('setup')
    return { state: created.state, code: CODE, callerUserId: userId }
  }
  return { deps, meta, sessions, connections, newInput, input: await newInput() }
}

describe('register guard', () => {
  it('registers an explicitly identified live Cloud API number', async () => {
    const t = await setup()
    expect((await finishEmbeddedSignup(t.deps, t.input)).ok).toBe(true)
    expect(t.meta.registerPhoneNumber).toHaveBeenCalledTimes(1)
    expect(t.connections.writes[0]).toMatchObject({
      connectionMethod: 'embedded_signup',
      coexistence: false,
      connectedBy: 'user-1',
    })
  })

  const blocked: Array<[string, RawPhoneConnectionFacts, string]> = [
    ['no facts at all', {}, 'number_type_unconfirmed'],
    ['isOnBizApp null', { isOnBizApp: null, accountMode: 'LIVE' }, 'number_type_unconfirmed'],
    ['account mode unknown', { isOnBizApp: false, accountMode: null }, 'number_type_unconfirmed'],
    ['unexpected account mode', { isOnBizApp: false, accountMode: 'X' }, 'number_type_unconfirmed'],
    ['cloud platform only', { platformType: 'CLOUD_API' }, 'number_type_unconfirmed'],
    ['test number', { isOnBizApp: false, accountMode: 'SANDBOX' }, 'test_number'],
    ['test number, app flag unknown', { accountMode: 'sandbox' }, 'test_number'],
  ]

  it.each(blocked)('%s: never registers, ends needs_attention', async (_n, facts, reason) => {
    const t = await setup({ facts })
    const r = await finishEmbeddedSignup(t.deps, t.input)
    expect(r).toMatchObject({ ok: false, reason, step: 'register', resumable: true })
    expect(t.meta.registerPhoneNumber).not.toHaveBeenCalled()
    expect(t.deps.generatePin).not.toHaveBeenCalled()
    expect(t.connections.writes.map((w) => w.status)).toEqual(['pending_setup'])
    expect(t.connections.writes[0].twoStepPin).toBeUndefined()
    expect(t.connections.statuses).toEqual([['acct-A', 'needs_attention']])
    expect(t.connections.reasons).toEqual([`embedded_signup:${reason}`])
    expect(t.sessions.rows[0].status).toBe('needs_attention')
    expectNoSecrets([r, t.connections.reasons])
  })

  it('leaves method and coexistence unset when Meta does not say which kind it is', async () => {
    const t = await setup({ facts: {} })
    await finishEmbeddedSignup(t.deps, t.input)
    expect(t.connections.writes[0]).not.toHaveProperty('connectionMethod')
    expect(t.connections.writes[0]).not.toHaveProperty('coexistence')
  })

  it.each(['rejects', 'throws a Meta error', 'times out'])(
    'lookup %s: never registers, ends needs_attention',
    async (how) => {
      const t = await setup()
      t.deps.meta.getPhoneConnectionKind =
        how === 'times out'
          ? () => new Promise<RawPhoneConnectionFacts>(() => undefined)
          : async () => {
              throw how === 'rejects'
                ? leaky()
                : new MetaApiError(`bad ${TOKEN}`, { code: 1, httpStatus: 500 })
            }
      const r = await finishEmbeddedSignup({ ...t.deps, lookupTimeoutMs: 5 }, t.input)
      expect(r).toMatchObject({ ok: false, reason: 'number_type_unconfirmed', resumable: true })
      expect(t.meta.registerPhoneNumber).not.toHaveBeenCalled()
      expect(t.connections.statuses).toEqual([['acct-A', 'needs_attention']])
      expectNoSecrets(r)
    },
  )

  it('coexistence: connected, never registered, no PIN read, generated or stored', async () => {
    const t = await setup({ facts: { isOnBizApp: true, accountMode: 'LIVE' } })
    const r = await finishEmbeddedSignup(t.deps, t.input)
    expect(r).toMatchObject({ ok: true, coexistence: true })
    expect(t.meta.registerPhoneNumber).not.toHaveBeenCalled()
    expect(t.deps.generatePin).not.toHaveBeenCalled()
    expect(t.deps.readStoredPin).not.toHaveBeenCalled()
    for (const write of t.connections.writes) {
      expect(write).toMatchObject({ connectionMethod: 'coexistence', coexistence: true })
      expect(write.twoStepPin).toBeUndefined()
    }
  })

  it('coexistence-mode session with an unidentified number stores nothing', async () => {
    const t = await setup({ mode: 'coexistence', facts: {} })
    const r = await finishEmbeddedSignup(t.deps, t.input)
    expect(r).toMatchObject({ ok: false, reason: 'coexistence_not_confirmed' })
    expect(t.connections.writes).toHaveLength(0)
    expect(t.meta.registerPhoneNumber).not.toHaveBeenCalled()
  })

  it('SMB refusal: the final write is coexistence and carries no PIN', async () => {
    const t = await setup()
    t.meta.registerPhoneNumber.mockRejectedValue(new Error('not available for SMB businesses'))
    expect(await finishEmbeddedSignup(t.deps, t.input)).toMatchObject({ coexistence: true })
    const last = t.connections.writes.at(-1)!
    expect(last).toMatchObject({
      status: 'connected',
      connectionMethod: 'coexistence',
      coexistence: true,
    })
    expect(last.twoStepPin).toBeUndefined()
  })
})

describe('PIN', () => {
  it('is handed to the store before /register is called', async () => {
    const t = await setup()
    let storedAtRegister: unknown
    t.meta.registerPhoneNumber.mockImplementation(async () => {
      storedAtRegister = t.connections.writes.at(-1)?.twoStepPin
      return { success: true, alreadyRegistered: false }
    })
    const r = await finishEmbeddedSignup(t.deps, t.input)
    expect(storedAtRegister).toBe(PIN)
    expectNoSecrets([r, t.sessions.rows])
  })

  it('does not call /register when storing the PIN fails', async () => {
    const t = await setup()
    t.deps.connections.upsertConnection = async () => {
      throw leaky()
    }
    const r = await finishEmbeddedSignup(t.deps, t.input)
    expect(r).toMatchObject({ ok: false, reason: 'store_error', resumable: false })
    expect(t.meta.registerPhoneNumber).not.toHaveBeenCalled()
    expectNoSecrets(r)
  })

  it('is reused on retry, with no new one generated', async () => {
    const t = await setup()
    t.meta.registerPhoneNumber.mockRejectedValueOnce(leaky())
    expect(await finishEmbeddedSignup(t.deps, t.input)).toMatchObject({ step: 'register' })
    t.deps.readStoredPin.mockResolvedValue(PIN)
    t.deps.generatePin.mockClear()
    t.deps.generatePin.mockReturnValue('000000')
    const r = await finishEmbeddedSignup(t.deps, await t.newInput())
    expect(r.ok).toBe(true)
    expect(t.deps.generatePin).not.toHaveBeenCalled()
    expect(t.meta.registerPhoneNumber.mock.calls.map(([a]) => a.pin)).toEqual([PIN, PIN])
    expectNoSecrets(r)
  })

  it('unreadable stored PIN: no replacement, no /register, token still saved', async () => {
    const t = await setup()
    t.meta.registerPhoneNumber.mockRejectedValueOnce(leaky())
    await finishEmbeddedSignup(t.deps, t.input)
    t.deps.readStoredPin.mockRejectedValue(leaky())
    t.deps.generatePin.mockClear()
    const r = await finishEmbeddedSignup(t.deps, await t.newInput())
    expect(r).toMatchObject({ ok: false, reason: 'store_error', step: 'register', resumable: true })
    expect(t.deps.generatePin).not.toHaveBeenCalled()
    expect(t.meta.registerPhoneNumber).toHaveBeenCalledTimes(1)
    expect(t.connections.writes.at(-1)!.twoStepPin).toBeUndefined()
    expectNoSecrets(r)
  })
})

describe('failure after the connection row is saved', () => {
  it.each([
    ['subscribe', 'meta_error'],
    ['register', 'meta_error'],
    ['final write', 'store_error'],
  ])('%s throws: needs_attention, not connected', async (where, reason) => {
    const t = await setup()
    if (where === 'subscribe') t.meta.subscribeWabaToApp.mockRejectedValue(leaky())
    if (where === 'register') t.meta.registerPhoneNumber.mockRejectedValue(leaky())
    if (where === 'final write') {
      const write = t.connections.upsertConnection
      // Applied, then reported as failed: the worst case for a lost response.
      t.deps.connections.upsertConnection = async (input) => {
        await write(input)
        if (input.status === 'connected') throw leaky()
      }
    }
    const r = await finishEmbeddedSignup(t.deps, t.input)
    expect(r).toMatchObject({ ok: false, reason, resumable: true })
    expect(t.connections.writes.at(-1)!.status).toBe('pending_setup')
    expect(t.connections.rows.get('acct-A')!.status).toBe('needs_attention')
    expect(t.sessions.rows[0].status).toBe('needs_attention')
    expectNoSecrets(r)
  })

  it('still returns the safe error when the cleanup calls throw too', async () => {
    const t = await setup()
    t.meta.subscribeWabaToApp.mockRejectedValue(leaky())
    t.deps.connections.markStatus = async () => {
      throw leaky()
    }
    t.deps.sessions.update = async () => {
      throw leaky()
    }
    const r = await finishEmbeddedSignup(t.deps, t.input)
    expect(r).toMatchObject({ ok: false, reason: 'meta_error', step: 'subscribe_waba' })
    expect(t.connections.writes.map((w) => w.status)).toEqual(['pending_setup'])
    expectNoSecrets(r)
  })

  it.each(['new', 'already connected'])(
    'a session record failure on a %s connection keeps the success',
    async (kind) => {
      const t = await setup()
      if (kind === 'already connected') await finishEmbeddedSignup(t.deps, t.input)
      const input = kind === 'new' ? t.input : await t.newInput()
      t.deps.sessions.update = async () => {
        throw leaky()
      }
      const r = await finishEmbeddedSignup(t.deps, input)
      expect(r).toMatchObject({ ok: true, alreadyConnected: kind !== 'new' })
      expect(t.connections.statuses).toEqual([])
      expectNoSecrets(r)
    },
  )

  it('a failing claim check returns a safe error and stores nothing', async () => {
    const t = await setup()
    t.deps.isClaimedByOtherAccount.mockRejectedValue(leaky())
    const r = await finishEmbeddedSignup(t.deps, t.input)
    expect(r).toMatchObject({ ok: false, reason: 'claim_check_failed' })
    expect(t.connections.writes).toHaveLength(0)
    expectNoSecrets(r)
  })
})

describe('failures before the code is exchanged', () => {
  it.each(['session lookup', 'admin check'])(
    '%s throws: session stays pending, and the same code then works',
    async (where) => {
      const t = await setup()
      if (where === 'admin check') t.deps.isStillAdmin.mockRejectedValueOnce(leaky())
      else vi.spyOn(t.sessions, 'findByStateHash').mockRejectedValueOnce(leaky())
      const r = await finishEmbeddedSignup(t.deps, t.input)
      expect(r).toMatchObject({ ok: false, reason: 'session_unavailable', resumable: false })
      expect(t.meta.exchangeCodeForToken).not.toHaveBeenCalled()
      expect(t.sessions.rows[0].status).toBe('pending')
      expectNoSecrets(r)
      expect((await finishEmbeddedSignup(t.deps, t.input)).ok).toBe(true)
    },
  )

  it('claim throws: reported as unknown, code not exchanged', async () => {
    const t = await setup()
    vi.spyOn(t.sessions, 'claimPending').mockRejectedValueOnce(leaky())
    const r = await finishEmbeddedSignup(t.deps, t.input)
    expect(r).toMatchObject({ ok: false, reason: 'session_claim_unknown' })
    expect(t.meta.exchangeCodeForToken).not.toHaveBeenCalled()
    expectNoSecrets(r)
  })

  it('missing app id: refused without claiming the session', async () => {
    const t = await setup()
    vi.stubEnv('META_APP_ID', '')
    const r = await finishEmbeddedSignup(t.deps, t.input)
    expect(r).toMatchObject({ ok: false, reason: 'not_configured' })
    expect(t.sessions.rows[0].status).toBe('pending')
    expect(t.meta.exchangeCodeForToken).not.toHaveBeenCalled()
  })
})

/** One stateful `whatsapp_config` row, for the real store and the real PIN reader. */
function configDb() {
  const state: { row: Record<string, unknown> | null } = { row: null }
  const from = () => {
    let write: (() => void) | null = null
    const builder = {
      select: () => builder,
      eq: () => builder,
      insert(values: Record<string, unknown>) {
        write = () => {
          state.row = { id: 'cfg1', coexistence: false, ...values }
        }
        return builder
      },
      update(values: Record<string, unknown>) {
        write = () => {
          if (state.row) Object.assign(state.row, values)
        }
        return builder
      },
      maybeSingle: async () => ({ data: state.row && { ...state.row }, error: null }),
      then(resolve: (v: unknown) => unknown) {
        write?.()
        return Promise.resolve({
          data: state.row ? [{ account_id: 'acct-A' }] : [],
          error: null,
        }).then(resolve)
      },
    }
    return builder
  }
  return { db: { from } as never, state }
}

describe('with the real connection store and PIN reader', () => {
  async function real() {
    const t = await setup()
    const { db, state } = configDb()
    setCredentialsDbForTests(db)
    const connections = createWhatsAppConfigStore({ admin: db })
    return { ...t, state, deps: { ...t.deps, connections, readStoredPin } }
  }

  it('stores the PIN encrypted before /register and reuses it on retry', async () => {
    const t = await real()
    let atRegister = ''
    t.meta.registerPhoneNumber.mockImplementationOnce(async () => {
      atRegister = t.state.row!.two_step_pin as string
      throw leaky()
    })
    await finishEmbeddedSignup(t.deps, t.input)
    expect(atRegister).not.toContain(PIN)
    expect(decrypt(atRegister)).toBe(PIN)
    expect(t.state.row).toMatchObject({
      connection_status: 'needs_attention',
      status: 'disconnected',
      last_registration_error: 'embedded_signup:meta_error',
    })

    t.deps.generatePin.mockReturnValue('000000')
    const r = await finishEmbeddedSignup(t.deps, await t.newInput('user-2'))
    expect(r.ok).toBe(true)
    expect(t.meta.registerPhoneNumber.mock.calls.map(([a]) => a.pin)).toEqual([PIN, PIN])
    // The retry was another admin: the first connector is kept.
    expect(t.state.row).toMatchObject({
      connected_by: 'user-1',
      connection_status: 'connected',
      last_registration_error: null,
    })
    expectNoSecrets([r, t.state.row])
  })

  it('fills connected_by on an existing row that has none', async () => {
    const t = await real()
    t.state.row = {
      id: 'cfg1',
      account_id: 'acct-A',
      phone_number_id: '555',
      status: 'disconnected',
      coexistence: false,
      connected_by: null,
    }
    await finishEmbeddedSignup(t.deps, t.input)
    expect(t.state.row.connected_by).toBe('user-1')
  })

  it('SMB refusal clears the stored PIN, also when the final write first fails', async () => {
    const t = await real()
    t.meta.registerPhoneNumber.mockRejectedValue(new Error('not available for SMB businesses'))
    const upsert = t.deps.connections.upsertConnection
    t.deps.connections.upsertConnection = async (input) => {
      if (input.status === 'connected') throw leaky()
      await upsert(input)
    }
    await finishEmbeddedSignup(t.deps, t.input)
    expect(t.state.row).toMatchObject({ two_step_pin: null, coexistence: true })
  })

  it('a coexistence row ends with no PIN, even if one was left behind', async () => {
    const t = await real()
    t.state.row = {
      id: 'cfg1',
      account_id: 'acct-A',
      phone_number_id: '555',
      status: 'disconnected',
      two_step_pin: encrypt(PIN),
    }
    t.meta.getPhoneConnectionKind.mockResolvedValue({ isOnBizApp: true })
    await finishEmbeddedSignup(t.deps, t.input)
    expect(t.state.row).toMatchObject({ two_step_pin: null, coexistence: true })
    expect(t.meta.registerPhoneNumber).not.toHaveBeenCalled()
  })

  it('markStatus refuses free text as a reason', async () => {
    const t = await real()
    const result = await t.deps.connections.markStatus(
      'acct-A',
      'needs_attention',
      `embedded_signup:${TOKEN}`,
    )
    expect(result).toEqual({ ok: false, reason: 'invalid_reason' })
  })
})
