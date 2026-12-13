import { Hono } from 'hono'

const app = new Hono()

app.get('/', (c) => {
  return c.text('Hello Hono!')
})

interface TelegramUpdate {
  update_id?: number
  message?: {
    message_id?: number
    chat?: { id?: number }
    text?: string
    caption?: string
    // File metadata only; the Trigger task downloads the actual file.
    // Photos/videos are not forwarded (unsupported input).
    document?: {
      file_id: string
      file_name?: string
      mime_type?: string
      file_size?: number
    }
  }
}

// Telegram webhook: verify the secret, then forward the update to the
// Trigger.dev webhook endpoint, whose `generate-text` task owns the
// AI reply, conversation memory (Neon Postgres), and Telegram sendMessage.
// All of that logic lives in src/trigger/generate-text.ts, not here.
app.post('/telegram/webhook', async (c) => {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET
  if (secret && c.req.header('x-telegram-bot-api-secret-token') !== secret) {
    return c.json({ ok: false }, 401)
  }

  let update: TelegramUpdate
  try {
    update = await c.req.json<TelegramUpdate>()
  } catch {
    return c.json({ ok: false }, 400)
  }

  const message = update.message
  if (!message?.chat?.id || (!message?.text && !message?.document)) {
    // Edits, reactions, photos/videos, service messages, etc.: nothing to reply to.
    return c.json({ ok: true })
  }

  const webhookUrl = process.env.TRIGGER_WEBHOOK_URL
  if (!webhookUrl) {
    console.error('TRIGGER_WEBHOOK_URL is not set; cannot forward Telegram update')
    return c.json({ ok: false }, 502)
  }

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // Trigger verifies this shared-secret header against the endpoint's
        // signing secret, which is set to the same value as TELEGRAM_WEBHOOK_SECRET.
        'x-telegram-bot-api-secret-token': secret ?? '',
      },
      body: JSON.stringify(update),
    })
    if (!res.ok) {
      console.error(`Trigger webhook delivery failed: HTTP ${res.status}`)
      // Non-2xx makes Telegram retry the update; Trigger deduplicates by update_id.
      return c.json({ ok: false }, 502)
    }
  } catch (err) {
    console.error('Failed to forward Telegram update to Trigger.dev:', err)
    return c.json({ ok: false }, 502)
  }

  return c.json({ ok: true })
})

export default app
