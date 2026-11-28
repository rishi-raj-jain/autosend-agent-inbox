import { defineConfig } from '@neon/config/v1';

export default defineConfig({
  aiGateway: true,
  buckets: {
    'inbox-attachments': {},
  },
  functions: {
    agentinbox: {
      name: 'Agent inbox',
      source: './functions/agent-inbox.ts',
      env: {
        AUTOSEND_API_KEY: { value: process.env.AUTOSEND_API_KEY, required: true },
        AUTOSEND_WEBHOOK_SECRET: { value: process.env.AUTOSEND_WEBHOOK_SECRET, required: false },
      },
    },
  },
});
