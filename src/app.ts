import { Hono } from 'hono'

const app = new Hono()

app.get('/', (c) => {
  return c.text('Hello Hono!')
})

interface TelegramMessage {
  message_id?: number
  chat?: { id?: number }
  text?: string
}

interface TelegramUpdate {
  update_id?: number
  message?: TelegramMessage
}

async function sendMessage(chatId: number, text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN
  if (!token) {
    console.warn('TELEGRAM_BOT_TOKEN is not set; skipping sendMessage')
    return
  }

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }),
  })

  if (!res.ok) {
    console.error(`Telegram sendMessage failed: HTTP ${res.status}`)
  }
}

// Telegram webhook: POST JSON Update objects here (see AGENTS.md > Telegram Bot API Docs).
// Verify `secret_token` via the X-Telegram-Bot-Api-Secret-Token header when configured.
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
  const chatId = message?.chat?.id
  const text = message?.text

  if (message && chatId && text) {
    try {
      const reply = text.startsWith('/start')
        ? 'Hello! Send me a message and I will echo it back.'
        : `Echo: ${text}`
      await sendMessage(chatId, reply)
    } catch (err) {
      console.error('Telegram webhook handler failed:', err)
    }
  }

  return c.json({ ok: true })
})

export default app
