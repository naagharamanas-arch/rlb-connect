import 'server-only'

import { fetchWhatsAppConfig } from '@/lib/credentials/server'
import { decrypt } from '@/lib/whatsapp/encryption'

/**
 * The account's stored two-step-verification PIN, decrypted, for SERVER code
 * that has to talk to Meta with it. `null` = no row, no PIN, or a coexistence
 * number (which never uses one).
 *
 * The caller must already have authorised the request and must pass an account
 * id it derived itself. Never return or log the result.
 */
export async function readStoredPin(accountId: string): Promise<string | null> {
  const { data, error } = await fetchWhatsAppConfig(accountId, 'two_step_pin, coexistence')
  if (error) throw new Error('stored PIN read failed')
  if (!data?.two_step_pin || data.coexistence) return null
  try {
    return decrypt(data.two_step_pin)
  } catch {
    throw new Error('stored PIN could not be decrypted')
  }
}
