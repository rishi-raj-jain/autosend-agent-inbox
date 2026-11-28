CREATE TABLE agents (
  address      text PRIMARY KEY,
  name         text NOT NULL,
  from_email   text NOT NULL,
  instructions text NOT NULL
);

CREATE TABLE conversations (
  id            text PRIMARY KEY,
  agent_address text NOT NULL REFERENCES agents (address) ON UPDATE CASCADE,
  contact_email text NOT NULL,
  subject       text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE messages (
  id              text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations (id),
  direction       text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  rfc_message_id  text,
  from_email      text NOT NULL,
  to_email        text NOT NULL,
  subject         text,
  body            text,
  status          text NOT NULL,
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at);

CREATE TABLE attachments (
  message_id   text NOT NULL REFERENCES messages (id),
  index        int NOT NULL,
  filename     text NOT NULL,
  content_type text,
  size         int,
  storage_key  text NOT NULL,
  text_content text,
  PRIMARY KEY (message_id, index)
);
