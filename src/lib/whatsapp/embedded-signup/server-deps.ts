import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'

import { findPhoneClaimByOtherAccount } from '@/lib/whatsapp/claim'

import { createIsStillAdmin } from './admin-check'
import { createWhatsAppConfigStore } from './connection-store'
import { defaultMeta, type FinishDeps, type ResumeDeps } from './finish'
import { createSignupSessionStore } from './session-store'
import { readStoredPin } from './stored-pin'
import { readStoredToken } from './stored-token'

/** The real adapters, all over one service-role client. */
export function createFinishDeps(admin: SupabaseClient): FinishDeps {
  return {
    sessions: createSignupSessionStore({ admin }),
    connections: createWhatsAppConfigStore({ admin }),
    isStillAdmin: createIsStillAdmin({ admin }),
    isClaimedByOtherAccount: (args) => findPhoneClaimByOtherAccount({ admin, ...args }),
    meta: defaultMeta(),
    readStoredPin,
  }
}

export function createResumeDeps(admin: SupabaseClient): ResumeDeps {
  return {
    connections: createWhatsAppConfigStore({ admin }),
    isStillAdmin: createIsStillAdmin({ admin }),
    meta: defaultMeta(),
    readStoredPin,
    readStoredToken,
  }
}
