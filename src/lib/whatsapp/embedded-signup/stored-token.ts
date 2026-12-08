import 'server-only'

import { fetchWhatsAppConfig } from '@/lib/credentials/server'
import { decrypt } from '@/lib/whatsapp/encryption'

/**
 * The account's stored access token, decrypted, so `resume` can finish a setup
 * without a new code. `null` = no row or no token.
 *
 * The caller must already have authorised the request and must pass an account
 * id it derived itself. Never return or log the result.
 */
export async function readStoredToken(accountId: string): Promise<string | null> {
  const { data, error } = await fetchWhatsAppConfig(accountId, 'access_token')
  if (error) throw new Error('stored token read failed')
  if (!data?.access_token) return null
  try {
    return decrypt(data.access_token)
  } catch {
    throw new Error('stored token could not be decrypted')
  }
}
