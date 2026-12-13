import { logger, webhook, webhooks } from "@trigger.dev/sdk";
import { generateText as generateAiText } from "ai";
import { neon } from "@neon/ai-sdk-provider";
import { ensureSchema, getPool, registerMessage } from "./register-message.js";

// Telegram Bot API webhook endpoint.
// Verification: shared-secret in the `x-telegram-bot-api-secret-token` header
// (the header Telegram sends when `secret_token` is set on setWebhook).
// The endpoint's signing secret on Trigger.dev must equal that secret_token.
export const telegram = webhooks.endpoint.define({
  id: "telegram",
  source: webhooks.custom<TelegramUpdate>(
    {
      scheme: "shared-secret",
      placement: "header",
      fieldName: "x-telegram-bot-api-secret-token",
      idempotencyField: { from: "body", name: "update_id" },
    },
    {
      setupPrompt:
        "Set the Telegram Bot API webhook URL to this endpoint's URL, with secret_token set to this endpoint's signing secret (Telegram sends it as the x-telegram-bot-api-secret-token header).",
    },
  ),
});

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    text?: string;
    chat: { id: number };
    from?: { id?: number };
  };
}

const FALLBACK_REPLY =
  "Sorry, I could not generate a reply right now. Please try again.";

// Cheapest tool-capable model on the Neon AI Gateway (see register-message
// history in git log); override with NEON_AI_MODEL in the Trigger environment.
const AI_MODEL = process.env.NEON_AI_MODEL || "gpt-oss-20b";
const HISTORY_LIMIT = 20;

async function sendTelegramMessage(chatId: number, text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error("TELEGRAM_BOT_TOKEN is not set");
  }
  // TELEGRAM_API_BASE_URL only overrides for local testing with a mock API.
  const baseUrl =
    process.env.TELEGRAM_API_BASE_URL || "https://api.telegram.org";
  const res = await fetch(`${baseUrl}/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4096) }),
  });
  if (!res.ok) {
    throw new Error(`Telegram sendMessage failed: HTTP ${res.status}`);
  }
}

// Flow per message (fast reply first, DB registration second):
// 1. Dedupe-check + load chat history from Neon (read-only, fast).
// 2. Generate the reply, then SEND it on Telegram immediately.
// 3. Register the exchange in Neon via the `register-message` Trigger task,
//    queued per chat (concurrencyKey) so simultaneous messages' additions
//    are queued in order. triggerAndWait keeps this run alive until the
//    registration lands — the Telegram reply is already gone by then, and
//    the next queued run for this chat reads a complete history.
// The whole task is serialized (total: 1): if two messages arrive at once,
// the second run queues in Trigger until the first has replied + registered.
export const generateText = webhook({
  id: "generate-text",
  endpoint: telegram,
  concurrency: { total: 1 },
  retry: { maxAttempts: 3 },
  onEvent: async ({ event, ctx }) => {
    const message = event.message;
    const chatId = message?.chat?.id;
    const text = message?.text;
    const telegramMessageId = message?.message_id;

    if (!chatId || !text || telegramMessageId == null) {
      logger.log("Ignoring Telegram update without text message", { event });
      return;
    }

    if (text.startsWith("/start")) {
      await sendTelegramMessage(
        chatId,
        "Hello! Send me a message and I will reply.",
      );
      return;
    }

    await ensureSchema();
    const db = getPool();

    // Retry safety: if this update was already replied to and registered,
    // do not send a second Telegram reply.
    const existing = await db.query(
      `SELECT 1 FROM telegram_messages
       WHERE chat_id = $1 AND telegram_message_id = $2 AND role = 'assistant'`,
      [chatId, telegramMessageId],
    );
    if (existing.rows[0]) {
      logger.log("Already handled this Telegram update; skipping", {
        chatId,
        telegramMessageId,
      });
      return;
    }

    const history = await db.query<{ role: "user" | "assistant"; content: string }>(
      `SELECT role, content FROM telegram_messages
       WHERE chat_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [chatId, HISTORY_LIMIT],
    );
    const pastMessages = history.rows
      .reverse()
      .map((row: { role: "user" | "assistant"; content: string }) => ({
        role: row.role,
        content: row.content,
      }));

    const { text: generated } = await generateAiText({
      model: neon(AI_MODEL),
      instructions:
        "You are Puma, a helpful Telegram bot. Reply concisely and helpfully, keeping the conversation context in mind. Keep replies short enough for Telegram chat.",
      messages: [...pastMessages, { role: "user" as const, content: text }],
      maxOutputTokens: 1000,
    });
    const reply = generated.trim() || FALLBACK_REPLY;
    logger.log("Generated reply", { chatId, runId: ctx.run.id, reply });

    // Reply on Telegram FIRST.
    await sendTelegramMessage(chatId, reply);

    // Then register the exchange in Neon via Trigger (queued per chat).
    try {
      const result = await registerMessage.triggerAndWait(
        { chatId, telegramMessageId, userText: text, replyText: reply },
        {
          idempotencyKey: `register-${chatId}-${telegramMessageId}`,
          concurrencyKey: String(chatId),
        },
      );
      if (!result.ok) {
        logger.error("Register-message task failed", {
          chatId,
          telegramMessageId,
          error: result.error,
        });
      }
    } catch (err) {
      // The reply already reached Telegram; a registration failure must not
      // retry this run (that would resend the reply). The register task
      // itself retries, and this exchange may miss memory — logged loudly.
      logger.error("Failed to register Telegram exchange", {
        chatId,
        telegramMessageId,
        err,
      });
    }
    return;
  },
});
