require('dotenv').config();
const express = require('express');
const path = require('path');
const { Client } = require('discord.js-selfbot-v13');

const app = express();

const PORT = parseInt(process.env.PORT, 10) || 3000;
const DISCORD_TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const TARGET_CHANNEL_ID = (process.env.TARGET_CHANNEL_ID || '').trim();
const TARGET_BOT_ID = (process.env.TARGET_BOT_ID || '761562078095867916').trim();
const SLASH_COMMAND_NAME = (process.env.SLASH_COMMAND_NAME || 'up').trim();

const BASE_INTERVAL_MINUTES = parseInt(process.env.BASE_INTERVAL_MINUTES, 10) || 120;
const RANDOM_JITTER_MIN_MINUTES = parseInt(process.env.RANDOM_JITTER_MIN_MINUTES, 10) || 1;
const RANDOM_JITTER_MAX_MINUTES = parseInt(process.env.RANDOM_JITTER_MAX_MINUTES, 10) || 15;

const state = {
  serverStartTime: new Date().toISOString(),
  botStatus: 'INITIALIZING',
  botUser: null,
  lastExecutedAt: null,
  nextExecutionAt: null,
  nextDelayMs: null,
  executionCount: 0,
  lastError: null,
  isExecuting: false,
  logs: []
};

function addLog(level, message) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message
  };
  state.logs.unshift(entry);
  if (state.logs.length > 100) {
    state.logs.pop();
  }
  console.log(`[${entry.timestamp}] [${level}] ${message}`);
}

process.on('uncaughtException', (err) => {
  state.lastError = err.message;
  addLog('ERROR', `Uncaught Exception: ${err.message}`);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  state.lastError = msg;
  addLog('ERROR', `Unhandled Rejection: ${msg}`);
});

function calculateNextDelayMs() {
  const minMs = RANDOM_JITTER_MIN_MINUTES * 60 * 1000;
  const maxMs = RANDOM_JITTER_MAX_MINUTES * 60 * 1000;
  const effectiveMaxMs = Math.max(minMs, maxMs);
  const jitterMs = Math.floor(Math.random() * (effectiveMaxMs - minMs + 1)) + minMs;
  const baseMs = BASE_INTERVAL_MINUTES * 60 * 1000;
  return baseMs + jitterMs;
}

const client = new Client({
  checkUpdate: false
});

let scheduledTimeout = null;

function scheduleNextExecution() {
  if (scheduledTimeout) {
    clearTimeout(scheduledTimeout);
    scheduledTimeout = null;
  }

  const delayMs = calculateNextDelayMs();
  const nextDate = new Date(Date.now() + delayMs);
  state.nextDelayMs = delayMs;
  state.nextExecutionAt = nextDate.toISOString();

  const totalMinutes = (delayMs / 60000).toFixed(2);
  addLog('INFO', `Next execution scheduled in ${totalMinutes} minutes (at ${nextDate.toISOString()}).`);

  scheduledTimeout = setTimeout(async () => {
    await executeScheduledSlashCommand();
    scheduleNextExecution();
  }, delayMs);
}

async function executeScheduledSlashCommand() {
  if (state.isExecuting) {
    addLog('WARN', 'Execution already in progress. Skipping duplicate trigger.');
    return { success: false, message: 'Execution already in progress.' };
  }

  if (!client.isReady()) {
    const msg = 'Discord client is not ready. Cannot execute slash command.';
    addLog('WARN', msg);
    return { success: false, message: msg };
  }

  if (!TARGET_CHANNEL_ID) {
    const msg = 'TARGET_CHANNEL_ID is empty. Set it in environment variables.';
    state.lastError = msg;
    addLog('ERROR', msg);
    return { success: false, message: msg };
  }

  state.isExecuting = true;

  try {
    const channel = await client.channels.fetch(TARGET_CHANNEL_ID);
    if (!channel || typeof channel.sendSlash !== 'function') {
      throw new Error(`Channel ${TARGET_CHANNEL_ID} could not be fetched or does not support slash commands.`);
    }

    await channel.sendSlash(TARGET_BOT_ID, SLASH_COMMAND_NAME);

    const now = new Date();
    state.lastExecutedAt = now.toISOString();
    state.executionCount += 1;
    state.lastError = null;
    addLog('INFO', `Successfully sent "/${SLASH_COMMAND_NAME}" to bot ${TARGET_BOT_ID} in channel ${TARGET_CHANNEL_ID}.`);
    return { success: true, message: `Sent /${SLASH_COMMAND_NAME} successfully.` };
  } catch (err) {
    state.lastError = err.message;
    addLog('ERROR', `Failed to send slash command: ${err.message}`);
    return { success: false, message: err.message };
  } finally {
    state.isExecuting = false;
  }
}

client.on('ready', async () => {
  state.botStatus = 'ONLINE';
  state.botUser = `${client.user.tag} (${client.user.id})`;
  addLog('INFO', `Authenticated with Discord as ${state.botUser}`);

  await executeScheduledSlashCommand();
  scheduleNextExecution();
});

client.on('disconnect', () => {
  state.botStatus = 'DISCONNECTED';
  addLog('WARN', 'Disconnected from Discord gateway.');
});

client.on('reconnecting', () => {
  state.botStatus = 'RECONNECTING';
  addLog('INFO', 'Reconnecting to Discord gateway...');
});

client.on('error', (err) => {
  state.lastError = err.message;
  addLog('ERROR', `Discord client error: ${err.message}`);
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'OK',
    botStatus: state.botStatus,
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

app.get('/api/status', (req, res) => {
  res.status(200).json({
    serverStartTime: state.serverStartTime,
    uptimeSeconds: Math.floor(process.uptime()),
    botStatus: state.botStatus,
    botUser: state.botUser,
    configValid: Boolean(DISCORD_TOKEN && TARGET_CHANNEL_ID),
    targetChannelConfigured: Boolean(TARGET_CHANNEL_ID),
    targetBotId: TARGET_BOT_ID,
    commandText: `/${SLASH_COMMAND_NAME}`,
    intervalPolicy: `${BASE_INTERVAL_MINUTES}m + random(${RANDOM_JITTER_MIN_MINUTES}m~${RANDOM_JITTER_MAX_MINUTES}m)`,
    lastExecutedAt: state.lastExecutedAt,
    nextExecutionAt: state.nextExecutionAt,
    executionCount: state.executionCount,
    isExecuting: state.isExecuting,
    lastError: state.lastError,
    logs: state.logs
  });
});

app.post('/api/trigger', async (req, res) => {
  if (state.botStatus !== 'ONLINE') {
    return res.status(503).json({
      success: false,
      message: `Cannot trigger command while bot status is ${state.botStatus}.`
    });
  }

  const result = await executeScheduledSlashCommand();
  if (result.success) {
    scheduleNextExecution();
    return res.status(200).json(result);
  }
  return res.status(500).json(result);
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  addLog('INFO', `HTTP server started on 0.0.0.0:${PORT}`);

  if (!DISCORD_TOKEN) {
    state.botStatus = 'CONFIG_MISSING';
    state.lastError = 'DISCORD_TOKEN is not set in environment variables.';
    addLog('ERROR', state.lastError);
    return;
  }

  if (!TARGET_CHANNEL_ID) {
    addLog('WARN', 'TARGET_CHANNEL_ID is not set yet. Login will proceed, but command execution will fail until configured.');
  }

  client.login(DISCORD_TOKEN).catch((err) => {
    state.botStatus = 'LOGIN_FAILED';
    state.lastError = err.message;
    addLog('ERROR', `Discord login failed: ${err.message}`);
  });
});
