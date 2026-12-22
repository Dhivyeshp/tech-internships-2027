#!/usr/bin/env node
// Posts newly listed roles to Discord. Runs after update.mjs.
//
//   DISCORD_WEBHOOK_URL=... node scripts/notify.mjs
//
// data/notified.json remembers every role already handled, so a role is announced once even if
// its board flickers or an earlier run failed. The first run only records what is already listed.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = path.join(ROOT, 'config.json');
const DATA_PATH = path.join(ROOT, 'data', 'listings.json');
const STATE_PATH = path.join(ROOT, 'data', 'notified.json');
const MAX_MESSAGE = 1900; // Discord's limit is 2000 characters.
const FORGET_AFTER_DAYS = 180;
const DAY_MS = 86_400_000;

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const plain = (text) => String(text).replace(/\s+/g, ' ').replace(/([\\*_~`|<>[\]])/g, '\\$1').trim();

async function send(webhook, content) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // flags 4 = no link previews; allowed_mentions stops a job title from pinging anyone.
        body: JSON.stringify({ content, flags: 4, allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      // The original error can contain the webhook URL, which is a secret.
      throw new Error('Could not reach the Discord webhook.');
    }
    if (res.ok) return;
    if (res.status !== 429 || attempt === 4) throw new Error(`Discord returned HTTP ${res.status}`);
    const body = await res.json().catch(() => ({}));
    await sleep(Math.min(Number(body.retry_after) || 2, 30) * 1000);
  }
}

// Same role posted once per city -> one line.
function groupRoles(listings) {
  const groups = new Map();
  for (const l of listings) {
    const id = `${l.company}|${l.title.toLowerCase()}`;
    const g = groups.get(id) ?? { ...l, keys: [], locations: [] };
    g.keys.push(l.key);
    for (const loc of l.locations) if (!g.locations.includes(loc)) g.locations.push(loc);
    groups.set(id, g);
  }
  return [...groups.values()];
}

function formatRole(r) {
  const shown = r.locations.slice(0, 3).join(' / ');
  const more = r.locations.length > 3 ? ` +${r.locations.length - 3} more` : '';
  const where = shown ? `\n${clip(plain(shown), 200)}${more}` : '';
  return `**${clip(plain(r.company), 80)}**: ${clip(plain(r.title), 200)}${where}\n<${r.url}>`;
}

function toMessages(roles) {
  const messages = [];
  let current = { text: `🎓 **${roles.length} new role${roles.length === 1 ? '' : 's'}**`, keys: [] };
  for (const r of roles) {
    const block = `\n\n${formatRole(r)}`;
    if (current.keys.length && current.text.length + block.length > MAX_MESSAGE) {
      messages.push(current);
      current = { text: '', keys: [] };
    }
    current.text += block;
    current.keys.push(...r.keys);
  }
  if (current.keys.length) messages.push(current);
  return messages;
}

async function main() {
  const webhook = process.env.DISCORD_WEBHOOK_URL?.trim();
  if (!webhook) {
    console.log('DISCORD_WEBHOOK_URL is not set; skipping alerts.');
    return;
  }

  const config = await readJson(CONFIG_PATH);
  const levels = config.settings?.notifyLevels ?? ['intern'];
  const { listings } = await readJson(DATA_PATH, { listings: [] });
  const state = await readJson(STATE_PATH, null);
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const notified = { ...state?.notified };

  const save = async () => {
    const live = new Set(listings.map((l) => l.key));
    const kept = Object.entries(notified)
      .filter(([key, date]) => live.has(key) || (now - new Date(date)) / DAY_MS <= FORGET_AFTER_DAYS)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    await writeFile(STATE_PATH, JSON.stringify({ notified: Object.fromEntries(kept) }, null, 2) + '\n');
  };

  if (!state) {
    await send(webhook, `✅ Job alerts are on. Tracking ${config.companies.length} companies; new roles will show up here.`);
    for (const l of listings) notified[l.key] = today;
    await save();
    console.log(`First run: recorded ${listings.length} existing roles without announcing them.`);
    return;
  }

  const fresh = listings.filter((l) => !notified[l.key]);
  const wanted = fresh.filter((l) => levels.includes(l.level));
  // Record the levels we don't announce too, so turning one on later doesn't send a backlog.
  for (const l of fresh) if (!levels.includes(l.level)) notified[l.key] = today;

  const messages = toMessages(groupRoles(wanted));
  try {
    for (const [i, message] of messages.entries()) {
      if (i > 0) await sleep(500);
      await send(webhook, message.text.trim());
      for (const key of message.keys) notified[key] = today;
    }
  } finally {
    // Keep what was delivered; anything unsent is retried on the next run.
    if (fresh.length) await save();
  }
  console.log(`Announced ${wanted.length} new postings in ${messages.length} messages.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
