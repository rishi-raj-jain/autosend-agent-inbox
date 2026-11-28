# AutoSend agent inbox on Neon

An AI agent with its own email address. AutoSend receives email on the project's default receiving domain and sends an `email.received` webhook to a Neon Function. The function stores the conversation in Postgres and the attachments in Neon Object Storage, writes an answer with Neon AI Gateway, and replies in the same email thread.

The full walkthrough is in the guide: [Give your AI agent an email inbox with AutoSend and Neon](https://neon.com/guides/autosend-agent-inbox).

## Setup

```bash
npm install
cp .env.example .env.local   # add your AutoSend API key
neon link                    # pick a project in a region with Neon Functions
npm run db:schema            # create the tables
npm run deploy               # deploy the function, the bucket, and AI Gateway
```

Then add an agent row to the `agents` table, create an AutoSend webhook for `email.received` that points at the function URL (`neon functions get agentinbox`), add its secret to `.env.local` as `AUTOSEND_WEBHOOK_SECRET`, and deploy again.

## Files

- `functions/agent-inbox.ts`: the webhook handler and the agent
- `neon.ts`: declares the function, the `inbox-attachments` bucket, and AI Gateway
- `schema.sql`: the `agents`, `conversations`, `messages`, and `attachments` tables
