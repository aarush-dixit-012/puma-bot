import { logger, task } from "@trigger.dev/sdk";
import pg from "pg";

// All Neon DB writes for Telegram conversations live in Trigger tasks
// (this file registers assistant replies; generate-text registers incoming
// user messages immediately so debounce batching can claim them).
//
// Memory model, one row per chat message:
// - telegram_message_id is the Telegram message id of the *user* message
//   this row belongs to (an assistant reply reuses the id of the last user
//   message it answered, role distinguishes).
// - User rows carry claimed_at/claimed_by once a generate-text run has
//   claimed them as part of a batch to answer.
// - sent_at on an assistant row is set when it is registered, which happens
//   only after the reply was already sent on Telegram (see generate-text).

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
    const db = getPool();
    await db.query(`
      CREATE TABLE IF NOT EXISTS telegram_messages (
        id BIGSERIAL PRIMARY KEY,
        chat_id BIGINT NOT NULL,
        telegram_message_id BIGINT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        sent_at TIMESTAMPTZ,
        claimed_at TIMESTAMPTZ,
        claimed_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (chat_id, telegram_message_id, role)
      )
    `);
    await db.query(
      `ALTER TABLE telegram_messages ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ`,
    );
    await db.query(
      `ALTER TABLE telegram_messages ADD COLUMN IF NOT EXISTS claimed_by TEXT`,
    );
    await db.query(
      `CREATE INDEX IF NOT EXISTS telegram_messages_chat_idx
       ON telegram_messages (chat_id, id)`,
    );
    // Legacy rows (registered before batching existed): user rows whose
    // paired assistant reply is already stored count as claimed/answered,
    // so the next batch claim does not re-answer them.
    await db.query(`
      UPDATE telegram_messages u
      SET claimed_at = u.created_at, claimed_by = 'legacy'
      WHERE u.role = 'user' AND u.claimed_at IS NULL
        AND EXISTS (
          SELECT 1 FROM telegram_messages a
          WHERE a.chat_id = u.chat_id
            AND a.telegram_message_id = u.telegram_message_id
            AND a.role = 'assistant'
        )
    `);
  })();
  return schemaReady;
}

export interface RegisterMessagePayload {
  chatId: number;
  /** Telegram id of the last user message in the answered batch. */
  telegramMessageId: number;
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
    const { chatId, telegramMessageId, replyText } = payload;
    await ensureSchema();

    await getPool().query(
      `INSERT INTO telegram_messages (chat_id, telegram_message_id, role, content, sent_at)
       VALUES ($1, $2, 'assistant', $3, now())
       ON CONFLICT (chat_id, telegram_message_id, role) DO NOTHING`,
      [chatId, telegramMessageId, replyText],
    );

    logger.log("Registered Telegram reply", { chatId, telegramMessageId });
    return { registered: true, chatId, telegramMessageId };
  },
});
