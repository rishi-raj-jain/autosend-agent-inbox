import crypto from 'node:crypto';
import { neon } from '@neon/ai-sdk-provider';
import { attachDatabasePool, waitUntil } from '@neon/functions';
import { generateText, type ModelMessage } from 'ai';
import { AwsClient } from 'aws4fetch';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
attachDatabasePool(pool);

const s3 = new AwsClient({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
  region: process.env.AWS_REGION,
  service: 's3',
});

const BUCKET = 'inbox-attachments';

const AUTOSEND_API = 'https://api.autosend.com/v1';

type Address = { email: string; name?: string | null };

type ReceivedEvent = {
  type: string;
  data: {
    inboundEmailId: string;
    from: Address;
    to: Address[];
    cc?: Address[];
    subject?: string;
    spamVerdict?: string;
    virusVerdict?: string;
    inReplyToEmailActivityId?: string | null;
    inReplyToInboundEmailId?: string | null;
  };
};

type InboundMessage = {
  id: string;
  messageId: string;
  from: Address;
  subject: string | null;
  text: string | null;
  html: string | null;
  headers: Record<string, string>;
  attachments: { attachmentId: string; filename: string; contentType: string; size: number; index: number }[];
};

type Agent = { address: string; name: string; from_email: string; instructions: string };

function isValidSignature(rawBody: string, signature: string | null, secret: string): boolean {
  if (!signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const given = Buffer.from(signature);
  return given.length === expected.length && crypto.timingSafeEqual(given, Buffer.from(expected));
}

async function autosend(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`${AUTOSEND_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${process.env.AUTOSEND_API_KEY}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
  if (!response.ok) throw new Error(`AutoSend ${path} returned ${response.status}: ${await response.text()}`);
  return response;
}

// Encode each part of the key, so file names with spaces or other characters still sign correctly.
function objectUrl(key: string): string {
  return `${process.env.AWS_ENDPOINT_URL_S3}/${BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

// The References header can hold at most 1000 characters, so drop the oldest IDs first.
function referencesHeader(previous: string | undefined, messageId: string): string {
  const ids = [...(previous ?? '').split(/\s+/).filter(Boolean), messageId];
  while (ids.length > 1 && ids.join(' ').length > 1000) ids.shift();
  return ids.join(' ');
}

async function answer(agent: Agent, conversationId: string, inboundId: string): Promise<void> {
  const { data: message } = (await (await autosend(`/inbound/messages/${inboundId}`)).json()) as {
    data: InboundMessage;
  };
  const body = message.text ?? message.html?.replace(/<[^>]+>/g, ' ') ?? '';

  await pool.query('UPDATE messages SET rfc_message_id = $2, body = $3 WHERE id = $1', [
    inboundId,
    message.messageId,
    body,
  ]);

  for (const attachment of message.attachments) {
    const file = await autosend(
      `/inbound/messages/${inboundId}/attachments/${attachment.attachmentId}?download=true`
    );
    const bytes = Buffer.from(await file.arrayBuffer());
    const key = `${conversationId}/${inboundId}/${attachment.index}-${attachment.filename}`;
    const upload = await s3.fetch(objectUrl(key), {
      method: 'PUT',
      body: bytes,
      headers: { 'Content-Type': attachment.contentType },
    });
    if (!upload.ok) throw new Error(`Object Storage PUT ${key} returned ${upload.status}`);

    // Keep the contents of small text files, such as CSV or JSON, so the model can read them.
    const isText = /^text\/|^application\/json/.test(attachment.contentType) && bytes.length <= 20_000;
    await pool.query(
      `INSERT INTO attachments (message_id, index, filename, content_type, size, storage_key, text_content)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT DO NOTHING`,
      [
        inboundId,
        attachment.index,
        attachment.filename,
        attachment.contentType,
        attachment.size,
        key,
        isText ? bytes.toString('utf8') : null,
      ]
    );
  }

  const { rows: history } = await pool.query<{
    direction: string;
    body: string;
    attachments: string | null;
  }>(
    `SELECT m.direction,
            m.body,
            string_agg(
              CASE WHEN a.text_content IS NULL THEN 'Attached file: ' || a.filename
                   ELSE 'Attached file ' || a.filename || E':\n' || a.text_content END,
              E'\n\n' ORDER BY a.index
            ) AS attachments
     FROM messages m
     LEFT JOIN attachments a ON a.message_id = m.id
     WHERE m.conversation_id = $1 AND m.body IS NOT NULL
     GROUP BY m.id
     ORDER BY m.created_at`,
    [conversationId]
  );

  const messages: ModelMessage[] = history.map((row) =>
    row.direction === 'inbound'
      ? {
          role: 'user',
          content: row.attachments ? `${row.body}\n\n${row.attachments}` : row.body,
        }
      : { role: 'assistant', content: row.body }
  );

  const { text } = await generateText({
    model: neon('gpt-5-mini'),
    system: `${agent.instructions}\n\nYou are answering an email. Reply in plain text, without a subject line. Sign the email as ${agent.name}.`,
    messages,
  });

  const subject = message.subject ?? '';
  const sent = (await (
    await autosend('/mails/send', {
      method: 'POST',
      body: JSON.stringify({
        from: { email: agent.from_email, name: agent.name },
        to: { email: message.from.email, name: message.from.name ?? undefined },
        replyTo: { email: agent.address },
        subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
        text,
        headers: {
          'In-Reply-To': message.messageId,
          References: referencesHeader(message.headers['references'], message.messageId),
        },
      }),
    })
  ).json()) as { data: { emailId: string } };

  await pool.query(
    `INSERT INTO messages (id, conversation_id, direction, from_email, to_email, subject, body, status)
     VALUES ($1, $2, 'outbound', $3, $4, $5, $6, 'sent')`,
    [sent.data.emailId, conversationId, agent.from_email, message.from.email.toLowerCase(), subject, text]
  );
  await pool.query(`UPDATE messages SET status = 'replied' WHERE id = $1`, [inboundId]);
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response('Use POST', { status: 405 });

    const secret = process.env.AUTOSEND_WEBHOOK_SECRET;
    if (!secret) return Response.json({ error: 'AUTOSEND_WEBHOOK_SECRET is not set' }, { status: 500 });

    const rawBody = await request.text();
    if (!isValidSignature(rawBody, request.headers.get('x-webhook-signature'), secret)) {
      return Response.json({ error: 'Invalid webhook signature' }, { status: 401 });
    }

    const event = JSON.parse(rawBody) as ReceivedEvent;
    if (event.type !== 'email.received') return new Response(null, { status: 200 });
    const { data } = event;

    const recipients = [...data.to, ...(data.cc ?? [])].map((address) => address.email.toLowerCase());
    const { rows: agents } = await pool.query<Agent>('SELECT * FROM agents WHERE address = ANY($1)', [
      recipients,
    ]);
    const agent = agents[0];
    if (!agent) return new Response(null, { status: 200 });

    const sender = data.from.email.toLowerCase();
    const parentId = data.inReplyToEmailActivityId ?? data.inReplyToInboundEmailId;
    const { rows: parents } = parentId
      ? await pool.query<{ conversation_id: string }>(
          `SELECT m.conversation_id
           FROM messages m JOIN conversations c ON c.id = m.conversation_id
           WHERE m.id = $1 AND c.agent_address = $2`,
          [parentId, agent.address]
        )
      : { rows: [] };
    const conversationId = parents[0]?.conversation_id ?? data.inboundEmailId;

    await pool.query(
      `INSERT INTO conversations (id, agent_address, contact_email, subject)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [conversationId, agent.address, sender, data.subject ?? null]
    );

    const blocked = data.spamVerdict === 'FAIL' || data.virusVerdict === 'FAIL' || sender === agent.from_email;
    const { rowCount } = await pool.query(
      `INSERT INTO messages (id, conversation_id, direction, from_email, to_email, subject, status)
       VALUES ($1, $2, 'inbound', $3, $4, $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      [data.inboundEmailId, conversationId, sender, agent.address, data.subject ?? null, blocked ? 'skipped' : 'received']
    );

    // A retry of a delivery that was already stored inserts no row, so the agent answers each email once.
    if (rowCount === 1 && !blocked) {
      waitUntil(
        answer(agent, conversationId, data.inboundEmailId).catch(async (error: unknown) => {
          console.error(error);
          await pool.query(`UPDATE messages SET status = 'failed', error = $2 WHERE id = $1`, [
            data.inboundEmailId,
            String(error),
          ]);
        })
      );
    }

    return new Response(null, { status: 200 });
  },
};
