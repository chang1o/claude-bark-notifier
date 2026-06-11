#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { request } from 'node:https';

const HOME = process.env.HOME || process.env.USERPROFILE || '';
const CODEX_HOME = process.env.CODEX_HOME || join(HOME, '.codex');
const DATA_HOME = process.env.AGENT_WATCH_HOME || CODEX_HOME;
const DEVICE_KEY_PATH = process.env.BARK_DEVICE_KEY_FILE || join(DATA_HOME, 'secrets', 'bark_device_key');
const STATE_PATH = join(DATA_HOME, 'state', 'agent-watch-notify.json');
const LOG_PATH = join(DATA_HOME, 'log', 'agent-watch-notify.jsonl');
const BARK_ENDPOINT = process.env.BARK_ENDPOINT || 'https://api.day.app/push';
const DEFAULT_GROUP = process.env.AGENT_WATCH_GROUP || 'agent-watch';
const RECENT_SESSION_DAYS = 45;
const BODY_LIMIT = 950;
const FAILURE_RETRY_MS = 10 * 60 * 1000;

const HIGH_SIGNAL_PATTERNS = [
  /\b(goal|目标)\b.*\b(complete|completed|done|完成)\b/i,
  /\b(needs?|requires?|waiting for)\b.{0,30}\b(user|approval|permission|input|credentials?|login|otp)\b/i,
  /需要你|等待你|需要确认|需要授权|需要登录|需要验证码|缺少凭证|人工介入/u,
  /\b(blocked|stuck|failed|error|exception|timed out|timeout)\b/i,
  /失败|阻塞|卡住|报错|异常|超时/u,
  /\b(pr opened|pull request|deployment|ci|tests?)\b.{0,40}\b(pass|passed|failed|ready|complete|done)\b/i,
  /测试通过|测试失败|部署完成|部署失败|PR 已|已开 PR|可以 review/u,
];

const LOW_SIGNAL_PATTERNS = [
  /^\s*(ok|好的|收到|继续|我会|马上|正在|开始)/i,
  /\b(progress|working|checking|inspecting|reading|searching)\b/i,
  /正在|准备|我先|我会先|继续检查/u,
];

function safeString(value) {
  return typeof value === 'string' ? value : '';
}

function parseJson(value, fallback = null) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function argvValue(name, fallback = '') {
  const index = process.argv.indexOf(name);
  if (index < 0 || index + 1 >= process.argv.length) return fallback;
  return process.argv[index + 1] || fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function clampText(value, max = BODY_LIMIT) {
  const text = safeString(value).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function sha(value, length = 16) {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

function redactSecrets(value) {
  return safeString(value)
    .replace(/[0-9a-f]{64}/gi, '<redacted-token>')
    .replace(/(api\.day\.app\/)[A-Za-z0-9_-]{8,}/g, '$1<redacted-key>');
}

async function appendLog(entry) {
  await mkdir(dirname(LOG_PATH), { recursive: true, mode: 0o700 }).catch(() => {});
  await appendFile(LOG_PATH, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`).catch(() => {});
}

async function readDeviceKey() {
  const envKey = safeString(process.env.BARK_DEVICE_KEY).trim();
  if (envKey) return envKey;
  return (await readFile(DEVICE_KEY_PATH, 'utf8')).trim();
}

async function readState() {
  if (!existsSync(STATE_PATH)) return { sent: {}, failures: {} };
  const parsed = parseJson(await readFile(STATE_PATH, 'utf8').catch(() => ''), null);
  if (!parsed || typeof parsed !== 'object') return { sent: {}, failures: {} };
  return {
    sent: parsed.sent && typeof parsed.sent === 'object' ? parsed.sent : {},
    failures: parsed.failures && typeof parsed.failures === 'object' ? parsed.failures : {},
  };
}

async function writeState(state) {
  await mkdir(dirname(STATE_PATH), { recursive: true, mode: 0o700 });
  await writeFile(STATE_PATH, JSON.stringify(state, null, 2), { mode: 0o600 });
}

function postJson(url, body) {
  return new Promise((resolvePromise, rejectPromise) => {
    const endpoint = new URL(url);
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = request({
      method: 'POST',
      protocol: endpoint.protocol,
      hostname: endpoint.hostname,
      port: endpoint.port || undefined,
      path: `${endpoint.pathname}${endpoint.search}`,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(data.length),
      },
      timeout: 5000,
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if ((response.statusCode || 0) >= 200 && (response.statusCode || 0) < 300) {
          resolvePromise({ statusCode: response.statusCode, body: text });
          return;
        }
        rejectPromise(new Error(`HTTP ${response.statusCode}: ${text.slice(0, 300)}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', rejectPromise);
    req.write(data);
    req.end();
  });
}

function confidenceFor(event, text, explicitReason = '') {
  const haystack = `${event}\n${explicitReason}\n${text}`.trim();
  if (!haystack) return { shouldNotify: false, confidence: 0, reason: 'empty' };
  if (/goal[-_ ]?complete|\/goal|update_goal/i.test(haystack)) {
    return { shouldNotify: true, confidence: 1, reason: 'goal-complete' };
  }
  if (/explicit|manual|user-requested|force/i.test(explicitReason)) {
    return { shouldNotify: true, confidence: 0.95, reason: 'explicit' };
  }
  if (/permission|approval|idle|waiting|needs-input|blocked/i.test(event)) {
    return { shouldNotify: true, confidence: 0.9, reason: event };
  }
  const high = HIGH_SIGNAL_PATTERNS.some(pattern => pattern.test(haystack));
  if (!high) return { shouldNotify: false, confidence: 0.15, reason: 'no-high-signal' };
  const low = LOW_SIGNAL_PATTERNS.some(pattern => pattern.test(haystack));
  return low
    ? { shouldNotify: false, confidence: 0.45, reason: 'progress-only' }
    : { shouldNotify: true, confidence: 0.75, reason: 'high-signal' };
}

function buildPayload({ title, body, level = '', group = DEFAULT_GROUP, url = '' }) {
  return {
    device_key: '',
    title: clampText(title || 'Agent Watch', 120),
    body: clampText(body || title || 'Agent notification'),
    group,
    level: level || process.env.BARK_LEVEL || 'timeSensitive',
    sound: process.env.BARK_SOUND || undefined,
    url: url || process.env.BARK_TAP_URL || undefined,
  };
}

function dedupeIdFor(input) {
  return [
    input.kind || 'manual',
    input.id || '',
    sha(`${input.title || ''}\n${input.body || ''}\n${input.reason || ''}`),
  ].filter(Boolean).join(':');
}

async function maybeSend(input) {
  const decision = input.force
    ? { shouldNotify: true, confidence: 1, reason: input.reason || 'forced' }
    : confidenceFor(input.kind || '', `${input.title || ''}\n${input.body || ''}`, input.reason || '');
  const id = dedupeIdFor(input);
  const resultBase = { ...decision, id, title: input.title || '', body: input.body || '' };
  if (!decision.shouldNotify) {
    await appendLog({ event: 'skipped', id, decision });
    return { sent: false, ...resultBase };
  }

  const state = await readState();
  const deviceKey = await readDeviceKey();
  const deviceKeyHash = sha(deviceKey);
  if (state.sent[id]) return { sent: false, deduped: true, ...resultBase };

  const previousFailure = state.failures[id];
  if (
    previousFailure &&
    previousFailure.deviceKeyHash === deviceKeyHash &&
    Date.now() - Date.parse(previousFailure.lastFailedAt || '') < FAILURE_RETRY_MS
  ) {
    return { sent: false, retrySuppressed: true, ...resultBase };
  }

  if (process.env.AGENT_WATCH_DRY_RUN === '1') {
    await appendLog({ event: 'dry_run', id, decision, title: input.title, body: input.body });
    return { sent: false, dryRun: true, ...resultBase };
  }

  const payload = buildPayload(input);
  payload.device_key = deviceKey;
  try {
    const response = await postJson(BARK_ENDPOINT, payload);
    state.sent[id] = {
      sentAt: new Date().toISOString(),
      title: clampText(input.title || '', 120),
      reason: decision.reason,
    };
    delete state.failures[id];
    await writeState(state);
    await appendLog({ event: 'sent', id, decision, status_code: response.statusCode, response: redactSecrets(response.body).slice(0, 300) });
    return { sent: true, statusCode: response.statusCode, ...resultBase };
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300);
    state.failures[id] = { lastFailedAt: new Date().toISOString(), deviceKeyHash, error: message };
    await writeState(state);
    await appendLog({ event: 'send_failed', id, decision, error: message });
    return { sent: false, error: message, ...resultBase };
  }
}

function parseCodexPayloadArg() {
  const candidate = process.argv[process.argv.length - 1] || '';
  if (!candidate || candidate.startsWith('-')) return {};
  return parseJson(candidate, {}) || {};
}

function runPreviousNotify(rawPayload) {
  const previous = parseJson(argvValue('--previous-notify'), null);
  if (!Array.isArray(previous) || previous.length === 0 || !rawPayload) return;
  const [command, ...args] = previous.map(String);
  const result = spawnSync(command, [...args, rawPayload], { stdio: 'ignore', env: process.env });
  if (result.error || (typeof result.status === 'number' && result.status !== 0)) {
    appendLog({ event: 'previous_notify_failed', status: result.status ?? null, error: result.error?.message || null });
  }
}

function recentDayDirs() {
  const dirs = [];
  const now = new Date();
  for (let offset = 0; offset < RECENT_SESSION_DAYS; offset += 1) {
    const day = new Date(now.getTime() - offset * 24 * 60 * 60 * 1000);
    dirs.push(join(
      CODEX_HOME,
      'sessions',
      String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, '0'),
      String(day.getDate()).padStart(2, '0'),
    ));
  }
  return dirs;
}

function candidateIds(payload) {
  return [payload?.thread_id, payload?.['thread-id'], payload?.session_id, payload?.['session-id'], payload?.id]
    .map(value => safeString(value).trim())
    .filter(Boolean);
}

function directTranscriptPath(payload) {
  const value = safeString(payload?.transcript_path || payload?.transcriptPath || payload?.['transcript-path']).trim();
  if (!value) return '';
  const path = resolve(value);
  return existsSync(path) ? path : '';
}

async function findCodexTranscript(payload) {
  const direct = directTranscriptPath(payload);
  if (direct) return direct;
  const ids = candidateIds(payload);
  for (const dir of recentDayDirs()) {
    if (!existsSync(dir)) continue;
    const names = await readdir(dir).catch(() => []);
    for (const name of names) {
      if (name.endsWith('.jsonl') && ids.some(id => name.includes(id))) return join(dir, name);
    }
  }
  let newest = null;
  for (const dir of recentDayDirs().slice(0, 3)) {
    if (!existsSync(dir)) continue;
    for (const name of await readdir(dir).catch(() => [])) {
      if (!name.endsWith('.jsonl')) continue;
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      if (info && (!newest || info.mtimeMs > newest.mtimeMs)) newest = { path, mtimeMs: info.mtimeMs };
    }
  }
  return newest?.path || '';
}

function parseGoalStatusOutput(output) {
  const parsed = parseJson(safeString(output).trim(), null);
  const goal = parsed?.goal && typeof parsed.goal === 'object' ? parsed.goal : null;
  if (!goal) return null;
  const status = safeString(goal.status).toLowerCase();
  if (status !== 'complete' && status !== 'completed') return null;
  return {
    objective: safeString(goal.objective).trim(),
    tokensUsed: goal.tokensUsed ?? goal.tokens_used ?? null,
    timeUsedSeconds: goal.timeUsedSeconds ?? goal.time_used_seconds ?? null,
  };
}

function parseUpdateGoalArgs(argumentsText) {
  const parsed = parseJson(safeString(argumentsText), {});
  const status = safeString(parsed?.status).toLowerCase();
  return status === 'complete' || status === 'completed';
}

async function codexGoalEvents(transcriptPath) {
  const content = await readFile(transcriptPath, 'utf8').catch(() => '');
  if (!content) return [];
  const calls = new Map();
  const events = [];
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const record = parseJson(lines[index], null);
    const payload = record?.payload;
    if (!payload || typeof payload !== 'object') continue;
    if (record.type === 'response_item' && payload.type === 'function_call' && payload.name === 'update_goal') {
      if (parseUpdateGoalArgs(payload.arguments)) calls.set(payload.call_id, { callId: safeString(payload.call_id), line: index + 1 });
    } else if (record.type === 'response_item' && payload.type === 'function_call_output') {
      const call = calls.get(payload.call_id);
      const goal = call ? parseGoalStatusOutput(payload.output) : null;
      if (goal) events.push({ ...call, goal, transcriptPath });
    }
  }
  return events;
}

function formatDuration(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return '';
  const minutes = Math.floor(value / 60);
  const remainder = Math.floor(value % 60);
  return minutes <= 0 ? `${remainder}s` : `${minutes}m${String(remainder).padStart(2, '0')}s`;
}

function formatNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? new Intl.NumberFormat('en-US').format(number) : '';
}

async function handleCodexNotifyHook() {
  const rawPayload = process.argv[process.argv.length - 1] || '';
  runPreviousNotify(rawPayload);
  const payload = parseCodexPayloadArg();
  const transcriptPath = await findCodexTranscript(payload);
  if (!transcriptPath) return;
  const events = await codexGoalEvents(transcriptPath);
  for (const event of events) {
    const cwd = safeString(payload.cwd).trim();
    const project = cwd ? basename(cwd) : 'Codex';
    const parts = [
      event.goal.objective || 'Goal completed',
      `项目：${project}`,
      event.goal.timeUsedSeconds !== null ? `耗时：${formatDuration(event.goal.timeUsedSeconds)}` : '',
      event.goal.tokensUsed !== null ? `Tokens：${formatNumber(event.goal.tokensUsed)}` : '',
    ].filter(Boolean);
    await maybeSend({
      kind: 'codex-goal-complete',
      id: `${transcriptPath}:${event.callId || event.line}`,
      title: 'Codex /goal 完成',
      body: parts.join('\n'),
      reason: 'goal-complete',
      force: true,
      group: 'codex-goal',
    });
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8');
}

function textFromClaudeContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(part => {
      if (!part || typeof part !== 'object') return '';
      if (part.type === 'text') return safeString(part.text);
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function extractClaudeLastAssistantText(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return '';
  const result = spawnSync('tail', ['-n', '80', transcriptPath], { encoding: 'utf8' });
  const lines = safeString(result.stdout).split(/\r?\n/).filter(Boolean);
  for (const line of [...lines].reverse()) {
    const record = parseJson(line, null);
    if (record?.type !== 'assistant') continue;
    const message = record.message && typeof record.message === 'object' ? record.message : {};
    const content = Array.isArray(message.content) ? message.content : [];
    if (content.some(part => part?.type === 'tool_use')) continue;
    const text = textFromClaudeContent(message.content);
    if (text.trim()) return text.trim();
  }
  return lines.slice(-8).join('\n').slice(-1200);
}

async function handleClaudeHook() {
  const input = parseJson(await readStdin(), {}) || {};
  const hook = safeString(input.hook_event_name || input.event || '').trim();
  const message = safeString(input.message || input.notification || '').trim();
  const transcriptPath = safeString(input.transcript_path || input.transcriptPath || '').trim();
  const project = safeString(input.cwd || input.project_dir || process.env.CLAUDE_PROJECT_DIR || '').trim();
  const tail = hook === 'Notification' ? '' : extractClaudeLastAssistantText(transcriptPath);
  const body = hook === 'Notification'
    ? message
    : clampText(tail.replace(/\\n/g, '\n').replace(/\\"/g, '"'), 600);
  const eventKind = hook === 'Notification'
    ? (/permission/i.test(message) ? 'claude-permission' : /idle|waiting/i.test(message) ? 'claude-waiting' : 'claude-notification')
    : `claude-${hook.toLowerCase() || 'hook'}`;
  const title = hook === 'Notification'
    ? 'Claude Code 需要注意'
    : hook === 'SubagentStop'
      ? 'Claude 子任务结束'
      : 'Claude Code 状态';
  const result = await maybeSend({
    kind: eventKind,
    id: `${hook}:${transcriptPath || sha(message)}:${sha(body)}`,
    title,
    body: [project ? `项目：${basename(project)}` : '', body || hook].filter(Boolean).join('\n'),
    reason: eventKind,
    group: 'claude-code',
  });
  process.stdout.write(JSON.stringify({ suppressOutput: true, agentWatchNotify: { sent: result.sent, reason: result.reason } }));
}

async function handleSend() {
  const input = {
    kind: argvValue('--event', 'manual'),
    id: argvValue('--id', ''),
    title: argvValue('--title', 'Agent Watch'),
    body: argvValue('--body', ''),
    reason: argvValue('--reason', hasFlag('--force') ? 'explicit' : ''),
    level: argvValue('--level', ''),
    group: argvValue('--group', DEFAULT_GROUP),
    url: argvValue('--url', ''),
    force: hasFlag('--force') || hasFlag('--send'),
  };
  const result = await maybeSend(input);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function handleDecide() {
  const result = confidenceFor(
    argvValue('--event', 'manual'),
    `${argvValue('--title')}\n${argvValue('--body')}`,
    argvValue('--reason'),
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function handleTest() {
  const result = await maybeSend({
    kind: 'manual-test',
    id: `manual-test:${Date.now()}`,
    title: 'Agent Watch 测试',
    body: 'Apple Watch/Bark 通知策略层可用。/goal 默认提醒，其他事件由 agent 按策略决定。',
    reason: 'explicit',
    force: true,
    group: DEFAULT_GROUP,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.sent) process.exitCode = 1;
}

async function main() {
  if (hasFlag('--test')) return await handleTest();
  if (hasFlag('--codex-notify-hook')) return await handleCodexNotifyHook();
  if (hasFlag('--claude-hook')) return await handleClaudeHook();
  if (hasFlag('--decide')) return await handleDecide();
  if (hasFlag('--send')) return await handleSend();
  process.stdout.write('Usage: agent-watch-notify.mjs --send|--decide|--test|--codex-notify-hook|--claude-hook\n');
}

main().catch(async error => {
  const message = redactSecrets(error instanceof Error ? error.message : String(error));
  await appendLog({ event: 'fatal', error: message });
  if (hasFlag('--send') || hasFlag('--test') || hasFlag('--decide')) {
    console.error(message);
    process.exit(1);
  }
  process.exit(0);
});
