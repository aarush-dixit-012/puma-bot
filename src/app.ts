import { Hono } from 'hono'
import { generateText } from 'ai'
import { neon } from '@neon/ai-sdk-provider'

const app = new Hono()

app.get('/', (c) => {
  return c.text('Hello Hono!')
})

// Cheapest tool-capable model on the Neon AI Gateway catalog (models.dev `neon` provider:
// $0.07 input / $0.30 output per 1M tokens, tool_call=true; verified empirically with
// multi-step AI SDK tool calling). Override with NEON_AI_MODEL.
const AI_MODEL = process.env.NEON_AI_MODEL || 'gpt-oss-20b'

const FALLBACK_REPLY = 'Sorry, I could not generate a reply right now. Please try again.'

interface TelegramMessage {
  message_id?: number
  chat?: { id?: number }
  text?: string
}

interface TelegramUpdate {
  update_id?: number
  message?: TelegramMessage
}

async function generateReply(text: string): Promise<string> {
  const { text: reply } = await generateText({
    model: neon(AI_MODEL),
    instructions:
      'You are Puma, a helpful Telegram bot. Reply concisely and helpfully to the user message. Keep replies short enough for Telegram chat.',
    prompt: text,
    maxOutputTokens: 1000,
  })

  return reply.trim() || FALLBACK_REPLY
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
// Non-/start messages are answered with the AI SDK + Neon AI Gateway (see generateReply).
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
        ? 'Hello! Send me a message and I will reply.'
        : await generateReply(text)
      // Telegram sendMessage accepts at most 4096 characters.
      await sendMessage(chatId, reply.slice(0, 4096))
    } catch (err) {
      console.error('Telegram webhook handler failed:', err)
      try {
        await sendMessage(chatId, FALLBACK_REPLY)
      } catch {
        // Nothing else to do; the update is still acknowledged below.
      }
    }
  }

  return c.json({ ok: true })
})

export default app
