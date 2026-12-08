import type { NewSignupSession, SignupSession, SignupSessionStore } from './session'

/** In-memory store with the same atomic-claim semantics as the SQL. */
export function memoryStore(): SignupSessionStore & { rows: SignupSession[] } {
  const rows: SignupSession[] = []
  let n = 0
  return {
    rows,
    async insert(row: NewSignupSession) {
      const s: SignupSession = { ...row, id: `s${++n}`, createdAt: new Date() }
      rows.push(s)
      return { ...s }
    },
    async findByStateHash(h) {
      const s = rows.find((r) => r.stateHash === h)
      return s ? { ...s } : null
    },
    async claimPending(id, now) {
      const s = rows.find((r) => r.id === id)
      if (!s || s.status !== 'pending' || s.expiresAt.getTime() <= now.getTime()) return null
      s.status = 'exchanging'
      s.usedAt = now
      return { ...s }
    },
    async update(id, patch) {
      Object.assign(rows.find((r) => r.id === id)!, patch)
    },
  }
}

import type {
  ConnectionStatus,
  ConnectionStore,
  StoredConnection,
  UpsertConnectionInput,
} from './connection-store'

/** In-memory ConnectionStore; records every write so tests can assert on it. */
export function memoryConnectionStore(): ConnectionStore & {
  rows: Map<string, StoredConnection>
  writes: UpsertConnectionInput[]
  statuses: Array<[string, ConnectionStatus]>
  reasons: string[]
} {
  const rows = new Map<string, StoredConnection>()
  const writes: UpsertConnectionInput[] = []
  const statuses: Array<[string, ConnectionStatus]> = []
  const reasons: string[] = []
  return {
    reasons,
    rows,
    writes,
    statuses,
    async getByAccount(accountId) {
      return rows.get(accountId) ?? null
    },
    async getSetupState(accountId) {
      const row = rows.get(accountId)
      if (!row) return null
      return {
        phoneNumberId: row.phoneNumberId,
        wabaId: row.wabaId,
        legacyConnected: row.status === 'connected',
        connectionStatus: row.status,
        coexistence: writes.some((w) => w.accountId === accountId && w.coexistence === true),
        lastError: reasons.at(-1) ?? null,
      }
    },
    // No clock here: a `pending_setup` row counts as held.
    async claimSetup(accountId, { includeUntracked }) {
      const row = rows.get(accountId)
      if (!row) return false
      const free =
        row.status === 'needs_attention' || (includeUntracked && row.status === 'disconnected')
      if (free) row.status = 'pending_setup'
      return free
    },
    async upsertConnection(input) {
      writes.push(input)
      rows.set(input.accountId, {
        accountId: input.accountId,
        phoneNumberId: input.phoneNumberId,
        wabaId: input.wabaId,
        status: input.status,
        registeredAt: input.registeredAt,
        subscribedAppsAt: input.subscribedAppsAt,
      })
    },
    async markStatus(accountId, status, reasonCode) {
      const row = rows.get(accountId)
      if (!row) return { ok: false, reason: 'not_found' }
      row.status = status
      statuses.push([accountId, status])
      if (reasonCode) reasons.push(reasonCode)
      return { ok: true }
    },
  }
}
