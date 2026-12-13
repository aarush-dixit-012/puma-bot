import { logger, task } from "@trigger.dev/sdk";
import pg from "pg";

// All Neon DB writes for Telegram conversations live in Trigger tasks
// (this file) — Hono does no database work anymore.
//
// Memory model, one row per chat message:
// - telegram_message_id is the Telegram message id of the *user* message
//   this row belongs to (the assistant reply reuses it, role distinguishes).
// - sent_at is set when the row is registered, which happens only after
//   the reply was already sent on Telegram (see generateText).

let pool: pg.Pool | undefined;
let schemaReady: Promise<void> | undefined;

export function getPool(): pg.Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set");
  }
  pool ??= new pg.Pool({ connectionString });
  return pool;
}

export function ensureSchema(): Promise<void> {
  schemaReady ??= (async () => {
    await getPool().query(`
      CREATE TABLE IF NOT EXISTS telegram_messages (
        id BIGSERIAL PRIMARY KEY,
        chat_id BIGINT NOT NULL,
        telegram_message_id BIGINT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        sent_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (chat_id, telegram_message_id, role)
      )
    `);
    await getPool().query(
      `CREATE INDEX IF NOT EXISTS telegram_messages_chat_idx
       ON telegram_messages (chat_id, id)`,
    );
  })();
  return schemaReady;
}

export interface RegisterMessagePayload {
  chatId: number;
  telegramMessageId: number;
  userText: string;
  replyText: string;
}

// Queued per chat: runs triggered with the same concurrencyKey execute
// one at a time, so simultaneous messages' DB additions are queued in
// order instead of racing each other.
export const registerMessage = task({
  id: "register-message",
  concurrency: { perKey: 1 },
  retry: { maxAttempts: 5 },
  run: async (payload: RegisterMessagePayload) => {
    const { chatId, telegramMessageId, userText, replyText } = payload;
    await ensureSchema();

    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO telegram_messages (chat_id, telegram_message_id, role, content)
         VALUES ($1, $2, 'user', $3)
         ON CONFLICT (chat_id, telegram_message_id, role) DO NOTHING`,
        [chatId, telegramMessageId, userText],
      );
      await client.query(
        `INSERT INTO telegram_messages (chat_id, telegram_message_id, role, content, sent_at)
         VALUES ($1, $2, 'assistant', $3, now())
         ON CONFLICT (chat_id, telegram_message_id, role) DO NOTHING`,
        [chatId, telegramMessageId, replyText],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    logger.log("Registered Telegram exchange", { chatId, telegramMessageId });
    return { registered: true, chatId, telegramMessageId };
  },
});
