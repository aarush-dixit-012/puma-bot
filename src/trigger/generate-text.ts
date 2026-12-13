import { logger, wait, webhook, webhooks } from "@trigger.dev/sdk";
import { generateText as generateAiText } from "ai";
import { neon } from "@neon/ai-sdk-provider";
import { extractText } from "unpdf";
import { extractRawText } from "mammoth";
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

interface TelegramDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    text?: string;
    caption?: string;
    document?: TelegramDocument;
    chat: { id: number };
    from?: { id?: number };
  };
}

const FALLBACK_REPLY =
  "Sorry, I could not generate a reply right now. Please try again.";

// Cheapest tool-capable model on the Neon AI Gateway; override with
// NEON_AI_MODEL in the Trigger environment variables.
const AI_MODEL = process.env.NEON_AI_MODEL || "gpt-oss-20b";
const HISTORY_LIMIT = 20;

// Debounce: after a message arrives, wait for a quiet window of this long
// with no newer message from the same chat before answering, so a thought
// split across several Telegram messages gets ONE combined reply.
const DEBOUNCE_MS = 3_000;
const MAX_DEBOUNCE_MS = 12_000;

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

// --- Document input (images/videos excluded) ---
// Supported: text files (txt/md/csv/json/log + any text/*), PDF, DOCX.
// Downloads go through the Bot API getFile (20 MB cloud limit).
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 30_000;

class DocumentInputError extends Error {
  readonly userMessage: string;
  constructor(userMessage: string) {
    super(userMessage);
    this.userMessage = userMessage;
  }
}

const READ_FAILED = "I couldn't read that document. Please try a different file.";

async function downloadTelegramFile(fileId: string): Promise<Buffer> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new DocumentInputError(READ_FAILED);
  }
  const baseUrl =
    process.env.TELEGRAM_API_BASE_URL || "https://api.telegram.org";
  const metaRes = await fetch(
    `${baseUrl}/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`,
  );
  if (!metaRes.ok) {
    throw new DocumentInputError(READ_FAILED);
  }
  const meta = (await metaRes.json().catch(() => null)) as {
    result?: { file_path?: string };
  } | null;
  const filePath = meta?.result?.file_path;
  if (!filePath) {
    throw new DocumentInputError(READ_FAILED);
  }
  const fileRes = await fetch(`${baseUrl}/file/bot${token}/${filePath}`);
  if (!fileRes.ok) {
    throw new DocumentInputError(READ_FAILED);
  }
  return Buffer.from(await fileRes.arrayBuffer());
}

async function extractDocumentText(doc: TelegramDocument): Promise<string> {
  const mime = (doc.mime_type ?? "").toLowerCase();
  const ext = (doc.file_name ?? "").toLowerCase().split(".").pop() ?? "";

  // Images and videos are excluded from document input.
  if (mime.startsWith("image/") || mime.startsWith("video/")) {
    throw new DocumentInputError(
      "I don't support image or video files. Please send a PDF, DOCX, or text file instead.",
    );
  }
  if (doc.file_size != null && doc.file_size > MAX_FILE_BYTES) {
    throw new DocumentInputError(
      "That file is too large to read here (max 20 MB). Please send a smaller file.",
    );
  }

  const isPdf = mime === "application/pdf" || ext === "pdf";
  const isDocx =
    mime ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    ext === "docx";
  const isText =
    mime.startsWith("text/") ||
    mime === "application/json" ||
    ["txt", "md", "csv", "json", "log"].includes(ext);
  if (!isPdf && !isDocx && !isText) {
    throw new DocumentInputError(
      "I can't read that file type yet. Please send a PDF, DOCX, or text file (up to 20 MB).",
    );
  }

  const buffer = await downloadTelegramFile(doc.file_id);
  if (buffer.byteLength > MAX_FILE_BYTES) {
    throw new DocumentInputError(
      "That file is too large to read here (max 20 MB). Please send a smaller file.",
    );
  }

  let extracted: string;
  try {
    if (isPdf) {
      const { text } = await extractText(new Uint8Array(buffer), {
        mergePages: true,
      });
      extracted = Array.isArray(text) ? text.join("\n") : text;
    } else if (isDocx) {
      extracted = (await extractRawText({ buffer })).value;
    } else {
      extracted = buffer.toString("utf8");
    }
  } catch {
    throw new DocumentInputError(READ_FAILED);
  }

  extracted = extracted.trim();
  if (!extracted) {
    throw new DocumentInputError(READ_FAILED);
  }
  return extracted.length > MAX_EXTRACTED_CHARS
    ? `${extracted.slice(0, MAX_EXTRACTED_CHARS)}\n[document text truncated]`
    : extracted;
}

// Flow per message:
// 1. Register the incoming user message in Neon immediately (idempotent),
//    so sibling messages fired right after it are visible to this run.
// 2. Debounce: wait until the chat has been quiet for DEBOUNCE_MS
//    (capped at MAX_DEBOUNCE_MS), collecting split fragments.
// 3. Atomically claim all still-unclaimed messages for this chat
//    (claimed_by = this run). Exactly one run claims a batch; sibling
//    runs then claim nothing and return without replying.
// 4. Generate ONE reply for the combined batch (with prior history),
//    SEND it on Telegram first.
// 5. Register the assistant reply in Neon via the `register-message`
//    Trigger task, queued per chat (concurrencyKey) and idempotent.
// Runs execute concurrently (no total limit) so sibling runs can register
// their messages during another run's debounce wait; the DB claim in
// step 3 is what serializes who answers what.
export const generateText = webhook({
  id: "generate-text",
  endpoint: telegram,
  retry: { maxAttempts: 3 },
  onEvent: async ({ event, ctx }) => {
    const message = event.message;
    const chatId = message?.chat?.id;
    const text = message?.text;
    const telegramMessageId = message?.message_id;
    const runId = ctx.run.id;

    const doc = message?.document;
    if (!chatId || (!text && !doc) || telegramMessageId == null) {
      logger.log("Ignoring Telegram update without text or document", { event });
      return;
    }

    if (text?.startsWith("/start")) {
      await sendTelegramMessage(
        chatId,
        "Hello! Send me a message and I will reply.",
      );
      return;
    }

    // Document input: download + extract text now, so the registered user
    // message (and the debounced batch) carries the document's contents.
    // Unsupported/excluded/oversized files get an immediate explanation
    // and never reach the AI or the DB.
    let userText = text ?? "";
    if (doc) {
      try {
        const extracted = await extractDocumentText(doc);
        const label = doc.file_name ? `Document "${doc.file_name}"` : "Document";
        const meta = [
          doc.mime_type,
          doc.file_size != null
            ? `${Math.round(doc.file_size / 1024)} KB`
            : undefined,
        ]
          .filter(Boolean)
          .join(", ");
        userText = [
          message?.caption,
          `${label}${meta ? ` (${meta})` : ""}:`,
          extracted,
        ]
          .filter(Boolean)
          .join("\n\n");
      } catch (err) {
        const userMessage =
          err instanceof DocumentInputError
            ? err.userMessage
            : READ_FAILED;
        logger.log("Document input rejected", {
          chatId,
          telegramMessageId,
          error: String(err),
        });
        await sendTelegramMessage(chatId, userMessage);
        return;
      }
    }

    await ensureSchema();
    const db = getPool();

    // 1. Register the incoming user message right away (retry-safe).
    await db.query(
      `INSERT INTO telegram_messages (chat_id, telegram_message_id, role, content)
       VALUES ($1, $2, 'user', $3)
       ON CONFLICT (chat_id, telegram_message_id, role) DO NOTHING`,
      [chatId, telegramMessageId, userText],
    );

    // Already answered (e.g. a retry after successful registration)?
    const alreadyAnswered = await db.query(
      `SELECT 1 FROM telegram_messages
       WHERE chat_id = $1 AND telegram_message_id = $2 AND role = 'assistant'`,
      [chatId, telegramMessageId],
    );
    if (alreadyAnswered.rows[0]) {
      logger.log("Already handled this Telegram update; skipping", {
        chatId,
        telegramMessageId,
      });
      return;
    }

    // 2. Debounce: wait for a quiet window (sliding, capped).
    const startedAt = Date.now();
    for (;;) {
      await wait.for({ seconds: 3 });
      const latest = await db.query<{ latest: Date | null }>(
        `SELECT max(created_at) AS latest FROM telegram_messages
         WHERE chat_id = $1 AND role = 'user'
           AND (claimed_at IS NULL OR claimed_by = $2)`,
        [chatId, runId],
      );
      const latestAt = latest.rows[0]?.latest
        ? new Date(latest.rows[0].latest).getTime()
        : null;
      const waitedMs = Date.now() - startedAt;
      if (
        latestAt == null ||
        Date.now() - latestAt >= DEBOUNCE_MS ||
        waitedMs >= MAX_DEBOUNCE_MS
      ) {
        break;
      }
      await wait.for({
        seconds: Math.max(
          1,
          Math.ceil((latestAt + DEBOUNCE_MS - Date.now()) / 1000),
        ),
      });
      break;
    }

    // 3. Atomically claim the batch: every still-unclaimed user message
    // for this chat (plus any this run claimed in an earlier attempt).
    const claimed = await db.query<{
      id: string;
      telegram_message_id: string;
      content: string;
    }>(
      `WITH claimed AS (
         UPDATE telegram_messages
         SET claimed_at = now(), claimed_by = $2
         WHERE chat_id = $1 AND role = 'user'
           AND (claimed_at IS NULL OR claimed_by = $2)
           AND id IN (
             SELECT id FROM telegram_messages
             WHERE chat_id = $1 AND role = 'user'
               AND (claimed_at IS NULL OR claimed_by = $2)
             ORDER BY id
             LIMIT 50
           )
         RETURNING id, telegram_message_id, content
       )
       SELECT id, telegram_message_id, content FROM claimed ORDER BY id`,
      [chatId, runId],
    );
    const batch = claimed.rows;
    if (batch.length === 0) {
      // A sibling run claimed these messages and will send the one reply.
      logger.log("Batch already claimed by a sibling run; skipping", {
        chatId,
        telegramMessageId,
        runId,
      });
      return;
    }
    const firstClaimedId = batch[0].id;
    const lastTelegramMessageId = Number(batch[batch.length - 1].telegram_message_id);
    const batchText = batch.map((row) => row.content).join("\n");

    // Prior history (before this batch), last HISTORY_LIMIT messages.
    const history = await db.query<{ role: "user" | "assistant"; content: string }>(
      `SELECT role, content FROM telegram_messages
       WHERE chat_id = $1 AND id < $2
         AND (role = 'assistant' OR claimed_at IS NOT NULL)
       ORDER BY id DESC
       LIMIT $3`,
      [chatId, firstClaimedId, HISTORY_LIMIT],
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
      messages: [...pastMessages, { role: "user" as const, content: batchText }],
      maxOutputTokens: 1000,
    });
    const reply = generated.trim() || FALLBACK_REPLY;
    logger.log("Generated reply", { chatId, runId, batchSize: batch.length, reply });

    // 4. Reply on Telegram FIRST (one reply for the whole batch).
    await sendTelegramMessage(chatId, reply);

    // 5. Then register the assistant reply in Neon via Trigger (queued per chat).
    try {
      const result = await registerMessage.triggerAndWait(
        { chatId, telegramMessageId: lastTelegramMessageId, replyText: reply },
        {
          idempotencyKey: `register-${chatId}-${lastTelegramMessageId}`,
          concurrencyKey: String(chatId),
        },
      );
      if (!result.ok) {
        logger.error("Register-message task failed", {
          chatId,
          telegramMessageId: lastTelegramMessageId,
          error: result.error,
        });
      }
    } catch (err) {
      // The reply already reached Telegram; a registration failure must not
      // retry this run (that would resend the reply).
      logger.error("Failed to register Telegram reply", {
        chatId,
        telegramMessageId: lastTelegramMessageId,
        err,
      });
    }
    return;
  },
});
