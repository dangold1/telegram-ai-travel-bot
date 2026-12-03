export type Migration = { id: string; statements: string[] };

// Statements are idempotent, so a migration interrupted halfway can simply run again.
export const migrations: Migration[] = [
  {
    id: "001_init",
    statements: [
      `create table if not exists conversations (
        id uuid primary key,
        owner_id text not null,
        channel text not null check (channel in ('web', 'telegram')),
        thread_id uuid not null unique,
        created_at timestamptz not null default clock_timestamp(),
        updated_at timestamptz not null default clock_timestamp()
      )`,
      `create table if not exists messages (
        id uuid primary key,
        conversation_id uuid not null references conversations (id) on delete cascade,
        role text not null check (role in ('user', 'assistant')),
        content text not null,
        status text not null check (status in ('pending', 'completed', 'failed')),
        created_at timestamptz not null default clock_timestamp()
      )`,
      `create table if not exists processed_telegram_updates (
        update_id bigint primary key,
        status text not null check (status in ('processing', 'completed', 'failed')),
        created_at timestamptz not null default clock_timestamp()
      )`,
      `create index if not exists messages_conversation_created_idx
        on messages (conversation_id, created_at)`,
      `create index if not exists conversations_owner_updated_idx
        on conversations (owner_id, updated_at)`,
      `create unique index if not exists conversations_telegram_owner_idx
        on conversations (owner_id) where channel = 'telegram'`,
    ],
  },
  {
    // What a later attempt needs to deliver a stored reply without running the Agent again. The
    // reply text stays in `messages`; `last_error` holds a category, never content.
    id: "002_telegram_delivery_retry",
    statements: [
      `alter table processed_telegram_updates add column if not exists chat_id bigint`,
      `alter table processed_telegram_updates add column if not exists reply_message_id uuid
        references messages (id) on delete set null`,
      `alter table processed_telegram_updates add column if not exists delivered_chunks int not null default 0`,
      `alter table processed_telegram_updates add column if not exists attempts int not null default 0`,
      `alter table processed_telegram_updates add column if not exists next_attempt_at timestamptz`,
      `alter table processed_telegram_updates add column if not exists last_error text`,
      `alter table processed_telegram_updates drop constraint if exists processed_telegram_updates_status_check`,
      `alter table processed_telegram_updates add constraint processed_telegram_updates_status_check
        check (status in ('processing', 'completed', 'retrying', 'failed'))`,
      `create index if not exists processed_telegram_updates_due_idx
        on processed_telegram_updates (next_attempt_at) where status = 'retrying'`,
    ],
  },
  {
    // A user message whose run the user cancelled. Like a failed one, it can be sent again.
    id: "003_message_cancelled",
    statements: [
      `alter table messages drop constraint if exists messages_status_check`,
      `alter table messages add constraint messages_status_check
        check (status in ('pending', 'completed', 'failed', 'cancelled'))`,
    ],
  },
];
