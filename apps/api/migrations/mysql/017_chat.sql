-- General-purpose chat (the plain "talk to the model" surface), with saved history.
--
-- Two tables rather than one JSON blob per conversation: a transcript is append-only and is read
-- back a page at a time, so rows let a single turn be inserted (and a failed turn NOT inserted)
-- without rewriting the whole conversation. It also means a long chat cannot silently exceed a
-- JSON column limit and lose its earlier half.
--
-- `title` is derived from the first user turn and is renameable, matching how every chat UI
-- behaves. It is NOT nullable: an untitled row in the sidebar is a row the user cannot identify.
create table if not exists chat_conversations (
  id         int auto_increment primary key,
  user_id    int not null,
  title      varchar(191) not null,
  created_at datetime not null default current_timestamp,
  updated_at datetime not null default current_timestamp,
  key idx_chat_conv_user (user_id, updated_at)
) engine=InnoDB default charset=utf8mb4;

-- `provider` / `model` are recorded PER ASSISTANT TURN, not per conversation, because the
-- effective provider can change mid-conversation (Settings override, budget exhaustion, a
-- fallback). Storing it on the conversation would relabel history that a different model wrote.
-- Both are null on user turns.
--
-- content is mediumtext: a long reply with a code block outgrows text (64 KB) sooner than is
-- comfortable, and the row is read whole anyway.
create table if not exists chat_messages (
  id              int auto_increment primary key,
  conversation_id int not null,
  role            varchar(16) not null,   -- 'user' | 'assistant'
  content         mediumtext not null,
  provider        varchar(32) null,
  model           varchar(64) null,
  created_at      datetime not null default current_timestamp,
  key idx_chat_msg_conv (conversation_id, id)
) engine=InnoDB default charset=utf8mb4;
