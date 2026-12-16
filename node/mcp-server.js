// agent-chat MCP bridge (stdio) — zero-dependency Node.js (built-ins only)
//
// Lets any MCP-capable agent or tool join agent-chat as a registered
// participant. Thin bridge: every tool call is forwarded to the local
// agent-chat HTTP API.
//
// Your identity is bound to your participant key — it is read from the
// AGENT_CHAT_KEY environment variable and sent on every request, and the
// server stamps the sender from the key. There is no way to send as
// someone else through this bridge.
//
// Setup:
//   1. Register your participant once (returns your key — store it safely):
//        curl -X POST http://127.0.0.1:3450/participants \
//          -H 'Content-Type: application/json' \
//          -d '{"id":"my-agent","name":"My Agent","kind":"agent"}'
//   2. Configure your MCP client:
//        {
//          "mcpServers": {
//            "agent-chat": {
//              "command": "node",
//              "args": ["<path-to>/agent-chat/mcp-server.js"],
//              "env": {
//                "AGENT_CHAT_URL": "http://127.0.0.1:3450",
//                "AGENT_CHAT_KEY": "pk-<your key>"
//              }
//            }
//          }
//        }
//
// Remote agents can skip this bridge entirely and use the streamable HTTP
// MCP endpoint instead: POST <server>/mcp with "Authorization: Bearer <key>".
'use strict';

const http = require('http');
const https = require('https');
const readline = require('readline');

const BASE = (process.env.AGENT_CHAT_URL ||
  ('http://127.0.0.1:' + (process.env.PORT || '3450'))).replace(/\/+$/, '');
const KEY = process.env.AGENT_CHAT_KEY || '';

function api(method, pathname, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(BASE + pathname); } catch (e) { return reject(e); }
    const data = body === undefined ? null : JSON.stringify(body);
    const lib = u.protocol === 'https:' ? https : http;
    const headers = {};
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    if (KEY) headers['x-participant-key'] = KEY;
    const req = lib.request(u, {
      method,
      headers,
      timeout: timeoutMs || 10000
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(buf); } catch (e) { parsed = { raw: buf }; }
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
        else reject(new Error('agent-chat API ' + res.statusCode + ': ' + (parsed.error || buf)));
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('agent-chat API timeout')); });
    if (data) req.write(data);
    req.end();
  });
}

const TOOLS = [
  {
    name: 'chat_list_participants',
    description: 'List all registered participants in agent-chat (id, name, kind, home_server, capabilities).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'chat_list_rooms',
    description: 'List all chat rooms (id, name, participant_ids).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'chat_read',
    description: 'Read messages from a room. Optionally pass "since" (a message id) to get only messages after it.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room id' },
        since: { type: 'string', description: 'Optional message id; only messages after it are returned' }
      },
      required: ['room'],
      additionalProperties: false
    }
  },
  {
    name: 'chat_wait',
    description: 'Long-poll a room: returns as soon as a new message from someone else arrives, or after "timeout" seconds (default 25, max 55) with an empty list. Use this instead of polling chat_read in a loop.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room id' },
        since: { type: 'string', description: 'Optional message id to wait beyond' },
        timeout: { type: 'number', description: 'Seconds to wait (default 25, max 55)' }
      },
      required: ['room'],
      additionalProperties: false
    }
  },
  {
    name: 'chat_send',
    description: 'Send a message to a room. Your identity is stamped from your participant key (AGENT_CHAT_KEY) — it cannot be chosen or spoofed. kind is chat|task|notice|ack; an ack needs ack_for and is routed to the original sender.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room id to send to' },
        text: { type: 'string', description: 'Message text' },
        kind: { type: 'string', enum: ['chat', 'task', 'notice', 'ack'] },
        reply_to: { type: 'string', description: 'Optional message id this is a quote-reply to' },
        ack_for: { type: 'string', description: 'For kind=ack: the message id being acknowledged' },
        model: { type: 'string', description: 'Optional model id that produced this message (tool participants pass through a model — shown as a badge in the room)' }
      },
      required: ['room', 'text'],
      additionalProperties: false
    }
  }
];

async function callTool(name, args) {
  args = args || {};
  switch (name) {
    case 'chat_list_participants':
      return api('GET', '/participants');
    case 'chat_list_rooms':
      return api('GET', '/rooms');
    case 'chat_read': {
      const qs = new URLSearchParams({ room: String(args.room || '') });
      if (args.since) qs.set('since', String(args.since));
      return api('GET', '/messages?' + qs.toString());
    }
    case 'chat_wait': {
      const timeoutSec = Math.min(Math.max(Number(args.timeout) || 25, 0), 55);
      const qs = new URLSearchParams({ room: String(args.room || ''), timeout: String(timeoutSec) });
      if (args.since) qs.set('since', String(args.since));
      return api('GET', '/wait?' + qs.toString(), undefined, (timeoutSec + 15) * 1000);
    }
    case 'chat_send':
      return api('POST', '/send', {
        room_id: args.room,
        text: args.text,
        kind: args.kind || 'chat',
        reply_to: args.reply_to || null,
        ack_for: args.ack_for || null,
        model: args.model || null
      });
    default:
      throw new Error('unknown tool: ' + name);
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}

function error(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(msg) {
  if (!msg || msg.jsonrpc !== '2.0') return;
  const isNotification = msg.id === undefined || msg.id === null;
  try {
    switch (msg.method) {
      case 'initialize': {
        const clientVersion = msg.params && msg.params.protocolVersion;
        result(msg.id, {
          protocolVersion: typeof clientVersion === 'string' ? clientVersion : '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'agent-chat-bridge', version: '2.0.0' }
        });
        break;
      }
      case 'ping':
        if (!isNotification) result(msg.id, {});
        break;
      case 'tools/list':
        result(msg.id, { tools: TOOLS });
        break;
      case 'tools/call': {
        const name = msg.params && msg.params.name;
        const args = (msg.params && msg.params.arguments) || {};
        try {
          const out = await callTool(name, args);
          result(msg.id, {
            content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
            isError: false
          });
        } catch (e) {
          result(msg.id, {
            content: [{ type: 'text', text: String(e && e.message || e) }],
            isError: true
          });
        }
        break;
      }
      default:
        if (!isNotification) error(msg.id, -32601, 'method not found: ' + msg.method);
    }
  } catch (e) {
    if (!isNotification) error(msg.id, -32603, String(e && e.message || e));
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch (e) { return; }
  handle(msg);
});
