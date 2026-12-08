import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'

import type { SignupSession, SignupSessionStore, SignupStatus } from './session'

/**
 * `whatsapp_signup_sessions`-backed `SignupSessionStore` (migration 070).
 *
 * `admin` MUST be a service-role client: 070 gives `authenticated` no write
 * grant and withholds `state_hash`.
 *
 * Errors carry a fixed message only. A database error can echo the row or the
 * filter values (including the state hash), so it is never passed on or logged.
 */

const COLUMNS =
  'id, account_id, user_id, state_hash, mode, status, completed_steps, consent_at, expires_at, used_at, created_at'

// `pending` is deliberately absent: moving a row back to it would make a used
// session claimable again.
const UPDATABLE_STATUSES: readonly SignupStatus[] = [
  'exchanging',
  'connected',
  'needs_attention',
  'failed',
]

interface SessionRow {
  id: string
  account_id: string
  user_id: string
  state_hash: string
  mode: SignupSession['mode']
  status: SignupStatus
  completed_steps: unknown
  consent_at: string | null
  expires_at: string
  used_at: string | null
  created_at: string
}

const toDate = (value: string | null) => (value === null ? null : new Date(value))

function toSession(row: SessionRow): SignupSession {
  return {
    id: row.id,
    accountId: row.account_id,
    userId: row.user_id,
    stateHash: row.state_hash,
    mode: row.mode,
    status: row.status,
    completedSteps: Array.isArray(row.completed_steps)
      ? row.completed_steps.filter((s): s is string => typeof s === 'string')
      : [],
    consentAt: toDate(row.consent_at),
    expiresAt: new Date(row.expires_at),
    usedAt: toDate(row.used_at),
    createdAt: new Date(row.created_at),
  }
}

/** Run one query; any returned or thrown error becomes `message`. */
async function run(
  message: string,
  query: () => PromiseLike<{ data: unknown; error: unknown }>,
): Promise<unknown> {
  try {
    const { data, error } = await query()
    if (!error) return data
  } catch {
    // fall through to the fixed message
  }
  throw new Error(message)
}

export function createSignupSessionStore(deps: {
  admin: Pick<SupabaseClient, 'from'>
}): SignupSessionStore {
  const table = () => deps.admin.from('whatsapp_signup_sessions')

  return {
    async insert(row) {
      const data = await run('signup session create failed', () =>
        table()
          .insert({
            account_id: row.accountId,
            user_id: row.userId,
            state_hash: row.stateHash,
            mode: row.mode,
            status: row.status,
            completed_steps: row.completedSteps,
            consent_at: row.consentAt?.toISOString() ?? null,
            expires_at: row.expiresAt.toISOString(),
            used_at: row.usedAt?.toISOString() ?? null,
          })
          .select(COLUMNS)
          .single(),
      )
      if (!data) throw new Error('signup session create failed')
      return toSession(data as SessionRow)
    },

    async findByStateHash(stateHash) {
      const data = await run('signup session read failed', () =>
        table().select(COLUMNS).eq('state_hash', stateHash).maybeSingle(),
      )
      return data ? toSession(data as SessionRow) : null
    },

    async claimPending(id, now) {
      // One UPDATE … WHERE … RETURNING, with no read before it: Postgres
      // re-checks `status` under the row lock, so only one caller gets the row.
      const at = now.toISOString()
      const data = await run('signup session claim failed', () =>
        table()
          .update({ status: 'exchanging', used_at: at })
          .eq('id', id)
          .eq('status', 'pending')
          .gt('expires_at', at)
          .select(COLUMNS)
          .maybeSingle(),
      )
      return data ? toSession(data as SessionRow) : null
    },

    async update(id, patch) {
      const { status, completedSteps } = patch
      if (status !== undefined && !UPDATABLE_STATUSES.includes(status)) {
        throw new Error('signup session update invalid')
      }
      if (status === undefined && completedSteps === undefined) return
      await run('signup session update failed', () =>
        table()
          .update({
            ...(status !== undefined && { status }),
            ...(completedSteps !== undefined && { completed_steps: completedSteps }),
          })
          .eq('id', id),
      )
    },
  }
}
