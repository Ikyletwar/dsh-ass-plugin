/**
 * Autonomous Swarm Studio (ASS) — Host engine.
 *
 * One mission = one event-driven swarm:
 *   Lead plans JSON tasks -> members run in dependency waves -> live War Room
 *   -> Lead integration pass (may spawn specialists) -> Independent QA Auditor
 *   -> fix rounds until PASS or max rounds. Git checkpoint before/after waves
 *   and on-demand rollback. Agent thinking is never sent to peers.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const name = 'ass-swarm-studio';
export const inject = ['tools', 'webServer'];

const TAB_KIND = 'ass-war-room';
const MAX_MEMBERS = 24;
const MAX_WAR_MESSAGES = 250;
const MAX_LOGS = 20;
const MAX_WORKSPACE_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_CHECKPOINT_FILE_BYTES = 5 * 1024 * 1024;
const MAX_CHECKPOINT_BYTES = 50 * 1024 * 1024;
const MAX_CHECKPOINT_FILES = 2000;
const isBudgetError = (error) => /anggaran token misi habis/i.test(String(error?.message || error));
// Never auto-commit build/cache/binary dirs into the user's project during ASS checkpoints.
const ASS_HEAVY_EXCLUDES = [
  '.ass/', '.gradle/', '.gradle-home/', '.kotlin/', '.cxx/', '.externalNativeBuild/',
  '.dart_tool/', 'node_modules/', '__pycache__/', '.venv/', 'venv/', '.cache/', '.turbo/',
  '.next/', '.nuxt/', 'coverage/', 'target/', 'dist/', 'out/', '**/build/', '.idea/',
  '*.apk', '*.aab', '*.jar', '*.aar', '*.zip', '*.tar.gz', '*.tgz', '*.iso', '*.img',
  '*.mp4', '*.mov',
];

// ---- Minimal message helpers (plain data, no DSH package imports) ----
function createUserMessage({ content, source }) {
  return Object.freeze({ id: 'msg-' + randomUUID(), role: 'user', content, source });
}

function assertDiskSpace(cwd) {
  try {
    const stats = statfsSync(cwd);
    const free = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(free) && free < 200 * 1024 * 1024) {
      throw new Error(`ASS: ruang disk hampir penuh (${Math.round(free / 1048576)} MB bebas); kosongkan disk dulu.`);
    }
  } catch (error) {
    if (String(error?.message || '').startsWith('ASS:')) throw error;
  }
}

function createToolResultMessage({ callId, content, isError }) {
  return Object.freeze({
    id: 'msg-' + randomUUID(),
    role: 'tool',
    content,
    source: { kind: 'tool', callId },
    toolCallId: callId,
    isError: Boolean(isError),
  });
}

/** Local chunk-to-message assembler matching the dsh-llm stream chunk shapes. */
class BlockAssembler {
  constructor() {
    this.partials = new Map();
    this._usage = undefined;
    this._finish = { kind: 'stop' };
  }

  ensure(index, type) {
    let partial = this.partials.get(index);
    if (!partial) {
      partial = type === 'tool-call'
        ? { type, id: '', name: '', arguments: '' }
        : { type, text: '' };
      this.partials.set(index, partial);
    }
    return partial;
  }

  push(chunk) {
    if (!chunk || typeof chunk !== 'object') return;
    switch (chunk.type) {
      case 'usage':
        if (chunk.usage) this._usage = chunk.usage;
        break;
      case 'finish':
        if (chunk.reason) this._finish = chunk.reason;
        break;
      case 'block-start':
        this.ensure(Number(chunk.index) || 0, chunk.blockType || 'text');
        break;
      case 'text-delta':
        this.ensure(Number(chunk.index) || 0, 'text').text += typeof chunk.text === 'string' ? chunk.text : '';
        break;
      case 'reasoning-delta':
        this.ensure(Number(chunk.index) || 0, 'reasoning').text += typeof chunk.text === 'string' ? chunk.text : '';
        break;
      case 'tool-call-delta': {
        const partial = this.ensure(Number(chunk.index) || 0, 'tool-call');
        if (chunk.id) partial.id = chunk.id;
        if (chunk.name) partial.name = chunk.name;
        partial.arguments += typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : '';
        break;
      }
      case 'block-end':
        if (chunk.block) this.partials.set(Number(chunk.index) || 0, chunk.block);
        break;
      default:
        break;
    }
  }

  blocks() {
    return Array.from(this.partials.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, block]) => {
        if (block.type === 'tool-call') {
          return { type: 'tool-call', id: block.id || '', name: block.name || '', arguments: block.arguments || '' };
        }
        if (block.type === 'text' || block.type === 'reasoning') {
          return { type: block.type, text: block.text || '' };
        }
        return block;
      });
  }

  get usage() { return this._usage; }
  get finish() { return this._finish; }

  message(source) {
    return Object.freeze({
      id: 'msg-' + randomUUID(),
      role: 'assistant',
      content: this.blocks(),
      source: { kind: 'model', provider: source.provider, model: source.model },
    });
  }
}
const DATA_DIR = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'ass');
const STORE_FILE = path.join(DATA_DIR, 'store.json');

const ROLE_TITLES = {
  lead: 'Lead / Planner',
  engineer: 'Engineer',
  backend: 'Backend Engineer',
  frontend: 'Frontend Engineer',
  designer: 'Frontend Designer',
  integration: 'Integration Engineer',
  verifier: 'Verifier',
  security: 'Security Auditor',
  devops: 'DevOps / Tester',
  docs: 'Technical Writer',
  researcher: 'Researcher',
  qa: 'Independent QA Auditor',
};
const WRITER_ROLES = ['engineer', 'backend', 'frontend', 'designer', 'integration', 'verifier', 'security', 'devops', 'docs', 'researcher'];

const CHAT_TOOL = {
  name: 'chat_group',
  description: 'Post a short, useful message to the shared War Room (visible to the user and all other agents). Optionally reply to an earlier War Room message seq (reply_to_id) and mention a teammate (mention_agent). Use it for progress, findings, questions and blockers. Never include private chain-of-thought.',
  parameters: {
    type: 'object',
    properties: {
      message: { type: 'string', description: 'Message text (concise, 1-4 sentences).' },
      reply_to_id: { type: 'string', description: 'Optional seq of a prior War Room message you are replying to.' },
      mention_agent: { type: 'string', description: 'Optional teammate name to @mention.' },
      kind: { type: 'string', enum: ['message', 'progress', 'question', 'warning', 'done', 'plan'], description: 'Message kind (optional, default message).' },
    },
    required: ['message'],
    additionalProperties: false,
  },
};
const WORKSPACE_TOOL = {
  name: 'workspace_io',
  description: 'Operate inside the user\'s project workspace (sandboxed to the project root): read/write/append/list files and run terminal commands (action=run). Paths are relative to the project root; ../ traversal outside the root is rejected. ALWAYS write files with action=write (or action=append for chunks), never with shell heredoc: content_or_command holds up to 2MB of file content. For action=run put only a short shell command (max 12000 chars) in content_or_command.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['read', 'write', 'append', 'list', 'run'], description: 'read|write|append|list|run' },
      path: { type: 'string', description: 'Relative path inside the project root (default .). Used by read/write/list.' },
      content_or_command: { type: 'string', description: 'File content for action=write or append, or shell command for action=run.' },
      append: { type: 'boolean', description: 'With action=write, append instead of replacing the file. Useful for large files written in chunks.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
};
const PEER_TOOL = {
  name: 'peer_audit',
  description: 'Audit a teammate: optionally run a verification command in the project workspace, record passed/failed with notes, and notify the target agent in the War Room.',
  parameters: {
    type: 'object',
    properties: {
      target_agent: { type: 'string', description: 'Peer name to audit/notify (e.g. Backend-1). Omit to pick an available peer.' },
      verification_cmd: { type: 'string', description: 'Optional command to run as evidence (exit code 0 = pass).' },
      passed: { type: 'boolean', description: 'Whether the peer work passed the audit (defaults to verification_cmd exit code 0).' },
      audit_notes: { type: 'string', description: 'Concrete audit findings / request.' },
    },
    required: ['audit_notes'],
    additionalProperties: false,
  },
};
const SPAWN_TOOL = {
  name: 'spawn_specialist',
  description: 'Spawn a new specialist member when you discover a gap the current team cannot cover. Any agent may call it; the specialist joins the swarm and runs in the next wave.',
  parameters: {
    type: 'object',
    properties: {
      role_name: { type: 'string', enum: WRITER_ROLES, description: 'Specialist role.' },
      specialty_description: { type: 'string', description: 'Short specialty / title (optional).' },
      assigned_task: { type: 'string', description: 'Self-contained assignment for the specialist.' },
    },
    required: ['role_name', 'assigned_task'],
    additionalProperties: false,
  },
};
const FINISH_TOOL = {
  name: 'finish_task',
  description: 'Signal that your assignment is complete and record your final summary, artifacts and confidence (0-100). For the QA auditor the summary MUST start with a line "VERDICT: PASS" or "VERDICT: FAIL", contain findings, and list fixes as lines "FIX: <member name>: <instruction>".',
  parameters: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'Final summary / QA report.' },
      artifacts: { type: 'array', items: { type: 'string' }, description: 'Optional list of files/artifacts produced.' },
      confidence: { type: 'number', description: 'Optional confidence 0-100.' },
    },
    required: ['summary'],
    additionalProperties: false,
  },
};

const MEMBER_TOOLS = [CHAT_TOOL, WORKSPACE_TOOL, SPAWN_TOOL, PEER_TOOL, FINISH_TOOL];
const LEAD_REVIEW_TOOLS = MEMBER_TOOLS;

/* ------------------------------------------------------------------ */
/* Small pure helpers                                                  */
/* ------------------------------------------------------------------ */

const truncate = (value, max = 1000) => {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…[+${text.length - max} chars]` : text;
};

const slugify = (value, fallback = 'agent') => {
  const slug = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || fallback;
};

const extractText = (blocks) => blocks
  .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
  .map((block) => block.text)
  .join('\n')
  .trim();

const safeParseArgs = (raw) => {
  try {
    const parsed = JSON.parse(String(raw ?? '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

const parseJsonLoose = (text) => {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
};

const hasFixLines = (text) => /^\s*FIX\s*:/im.test(String(text ?? ''));

const parseFixLines = (text) => {
  const fixes = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^\s*FIX\s*:\s*([^:]+):\s*(.+)$/i.exec(line);
    if (match) fixes.push({ target: match[1].trim(), instruction: match[2].trim() });
    else if (/^\s*FIX\s*:\s*([^:]+)$/i.test(line) === false) continue;
  }
  // Lines like "FIX: <instruction>" (no target) are treated as broadcast.
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^\s*FIX\s*:\s*(.+)$/i.exec(line);
    if (match && !/^\s*FIX\s*:\s*[^:]+:\s*.+$/.test(line)) fixes.push({ target: '*', instruction: match[1].trim() });
  }
  return fixes.slice(0, 8);
};

const parseVerdict = (text) => {
  const value = String(text ?? '');
  const explicit = /VERDICT\s*[:\-]\s*(PASS|FAIL)/i.exec(value);
  if (explicit) return explicit[1].toUpperCase();
  const hasPass = /\bPASS\b/.test(value);
  const hasFail = /\bFAIL\b/.test(value);
  if (hasPass && !hasFail) return 'PASS';
  if (hasFail) return 'FAIL';
  return 'UNKNOWN';
};

const fallbackPlan = (objective) => ({
  approach: 'Rencana cadangan: kerjakan inti misi lalu verifikasi hasilnya.',
  tasks: [
    {
      id: 't1',
      title: 'Implementasi inti',
      description: 'Kerjakan inti misi berikut secara langsung di project workspace dan tulis hasilnya di sana: ' + truncate(objective, 1500),
      role: 'engineer',
      depends_on: [],
    },
    {
      id: 't2',
      title: 'Verifikasi & pengujian',
      description: 'Verifikasi dan uji hasil tugas implementasi terhadap tujuan misi; laporkan temuan dan perbaiki bila perlu: ' + truncate(objective, 1200),
      role: 'verifier',
      depends_on: ['t1'],
    },
  ],
  risks: [],
});

const normalizePlan = (raw, objective) => {
  if (!raw || !Array.isArray(raw.tasks) || raw.tasks.length === 0) return null;
  const tasks = [];
  const usedIds = new Set();
  for (let i = 0; i < raw.tasks.length && tasks.length < 4; i++) {
    const item = raw.tasks[i];
    if (!item || typeof item !== 'object') continue;
    const id = `t${tasks.length + 1}`;
    const role = WRITER_ROLES.includes(String(item.role || '').toLowerCase()) ? String(item.role).toLowerCase() : 'engineer';
    const title = String(item.title || '').trim() || `Tugas ${tasks.length + 1}`;
    const description = String(item.description || '').trim() || title;
    const dependsOn = Array.isArray(item.depends_on)
      ? item.depends_on.map((dep) => String(dep)).filter((dep) => tasks.some((task) => task.id === dep) && !usedIds.has(dep + id))
      : [];
    tasks.push({ id, title: truncate(title, 120), description: truncate(description, 2000), role, depends_on: dependsOn });
    usedIds.add(id);
  }
  if (!tasks.length) return null;
  const acceptance = [];
  if (Array.isArray(raw.acceptance)) {
    for (const item of raw.acceptance) {
      if (!item || typeof item !== 'object' || acceptance.length >= 8) continue;
      if (String(item.type || '').toLowerCase() === 'file') {
        const file = String(item.path || '').trim();
        if (!file || file.startsWith('/') || file.includes('..')) continue;
        const entry = { type: 'file', path: truncate(file, 400) };
        if (item.contains) entry.contains = truncate(String(item.contains), 400);
        acceptance.push(entry);
      } else if (String(item.type || '').toLowerCase() === 'command') {
        const command = String(item.command || '').trim();
        if (!command) continue;
        acceptance.push({ type: 'command', command: truncate(command, 1200) });
      }
    }
  }
  if (acceptance.length === 0) {
    const seen = new Set();
    const tokens = String(objective || '').match(/`([^`\n]+)`/g) || [];
    for (const raw of tokens) {
      if (acceptance.length >= 8) break;
      const token = raw.slice(1, -1).trim();
      if (!token || seen.has(token) || token.length > 240 || /\s/.test(token)) continue;
      seen.add(token);
      if (/\.(html?|css|m?js|cjs|jsx|tsx?|json|md|txt|ya?ml|py|rb|go|rs|java|c|cpp|sh)$/i.test(token) && !/^https?:/i.test(token)) {
        acceptance.push({ type: 'file', path: token });
      } else if (/^(node|npm|pnpm|yarn|bun|pytest|python3?|cargo|go test|bash|sh)\s+/i.test(token)) {
        acceptance.push({ type: 'command', command: truncate(token, 1200) });
      }
    }
  }
  return {
    approach: truncate(String(raw.approach || '').trim() || 'Lead menyusun rencana eksekusi.', 1500),
    risks: Array.isArray(raw.risks) ? raw.risks.slice(0, 6).map((risk) => truncate(String(risk), 300)) : [],
    tasks,
    acceptance,
    objective: truncate(objective, 2000),
  };
};

const scanEnvironment = (cwd) => {
  const lines = [];
  lines.push(`platform=${process.platform} node=${process.version}`);
  const entries = [];
  try {
    for (const entry of readdirSync(cwd)) {
      if (entries.length >= 60) break;
      if (entry === 'node_modules' || entry === '.git' || entry === '.ass') continue;
      let isDirectory = false;
      try { isDirectory = statSync(path.join(cwd, entry)).isDirectory(); } catch { /* ignore */ }
      entries.push(entry + (isDirectory ? '/' : ''));
    }
  } catch (error) {
    lines.push(`list_error=${error?.message || error}`);
  }
  lines.push('top_level=' + (entries.join(', ') || '(kosong)'));
  for (const [cmd, args] of [['git', ['--version']], ['python3', ['--version']], ['node', ['--version']]]) {
    const run = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 8000 });
    if (run.status === 0) lines.push(`${cmd}=${String(run.stdout || run.stderr || '').trim().split('\n')[0]}`);
  }
  for (const file of ['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml']) {
    try {
      const text = readFileSync(path.join(cwd, file), 'utf8');
      lines.push(`${file}: ${truncate(text.replace(/\s+/g, ' '), 420)}`);
    } catch { /* absent */ }
  }
  return truncate(lines.join('\n'), 2000);
};

const loadStore = () => {
  try {
    const parsed = JSON.parse(readFileSync(STORE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return { version: 1, sessions: parsed.sessions || {}, history: Array.isArray(parsed.history) ? parsed.history : [] };
    }
  } catch { /* fresh store */ }
  return { version: 1, sessions: {}, history: [] };
};
const store = loadStore();
let persistTimer = null;

const saveStore = () => {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const temp = STORE_FILE + '.tmp';
    writeFileSync(temp, JSON.stringify(store, null, 1));
    renameSync(temp, STORE_FILE);
  } catch (error) {
    try { rmSync(STORE_FILE + '.tmp', { force: true }); } catch { /* best effort */ }
    console.warn('[ass-swarm-studio] store save failed:', error?.message || error);
  }
};
const scheduleSaveStore = () => {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    saveStore();
  }, 400);
  if (typeof persistTimer.unref === 'function') persistTimer.unref();
};

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

const readJsonBody = async (request) => {
  if (!request.body) return {};
  const text = await request.text();
  if (text.length > 60000) throw new Error('payload too large');
  return text ? JSON.parse(text) : {};
};

const localSameOrigin = (request) => {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    const host = new URL(origin).host;
    const candidates = [request.headers.get('host'), request.headers.get('x-forwarded-host')];
    try { candidates.push(new URL(request.url).host); } catch { /* relative url */ }
    return candidates.some((value) => value && String(value).split(',')[0].trim() === host);
  } catch {
    return false;
  }
};

/* Node-style helpers for POST routes (resource routes only serve GET/HEAD). */
const localSameOriginNode = (req) => {
  const origin = req.headers?.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === String(req.headers?.host || '');
  } catch {
    return false;
  }
};
const readNodeBody = async (req, limit = 60000) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error('payload too large');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
};
const sendJsonNode = (res, body, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

/* ------------------------------------------------------------------ */
/* Swarm engine                                                        */
/* ------------------------------------------------------------------ */

const engines = new Map();

class SwarmEngine {
  constructor(ctx, sessionId, cwd) {
    this.ctx = ctx;
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.relCwd = path.relative(process.cwd(), cwd) || '.';
    this.runId = 'ass-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    this.status = 'IDLE';
    this.phase = 'Idle';
    this.round = 0;
    this.maxRounds = 3;
    this.maxConcurrency = 3;
    this.maxWaves = 12;
    this.maxTokensBudget = 350000;
    this.objective = '';
    this.chatContext = '';
    this.envSummary = '';
    this.model = null;
    this.plan = null;
    this.members = new Map();
    this.messages = [];
    this.notices = [];
    this.checkpoints = [];
    this.files = new Set();
    this.assay = { tokens: 0, inputTokens: 0, outputTokens: 0, turns: 0 };
    this.qa = null;
    this.gate = null;
    this.verdict = null;
    this.error = null;
    this.finalSummaryText = '';
    this.report = null;
    this.createdAt = Date.now();
    this.updatedAt = this.createdAt;
    this.finishedAt = null;
    this.gitInfo = { isRepo: false, root: cwd, remote: '', excludeReady: false };
    this.githubUrl = '';
    this.seq = 0;
    this.memberSeq = 0;
    this.signal = null;
    this.resolveDone = null;
    this.donePromise = null;
    this.internalAbort = null;
    this.paused = false;
    this._pausedPromise = null;
    this._pauseResolve = null;
    this.projectName = path.basename(cwd) || cwd;
    this.errorCounts = new Map();
  }

  /* ---------------- git ---------------- */

  git(args, timeout = 20000) {
    const run = spawnSync('git', args, { cwd: this.cwd, encoding: 'utf8', timeout });
    return { ok: run.status === 0, out: String(run.stdout || '').trim(), err: String(run.stderr || run.stdout || '').trim() };
  }

  initGit() {
    try {
      let inside = this.git(['rev-parse', '--is-inside-work-tree']);
      if (!inside.ok || inside.out !== 'true') {
        const init = this.git(['init', '-q']);
        if (!init.ok) this.notice('Git init gagal: ' + truncate(init.err, 200));
        inside = this.git(['rev-parse', '--is-inside-work-tree']);
      }
      if (inside.ok && inside.out === 'true') {
        const top = this.git(['rev-parse', '--show-toplevel']);
        const root = top.ok && top.out ? top.out : this.cwd;
        this.gitInfo = { ...this.gitInfo, isRepo: true, root };
        // Keep ASS state/worktrees out of every commit without touching .gitignore.
        const exclude = this.git(['rev-parse', '--git-path', 'info/exclude']);
        if (exclude.ok && exclude.out) {
          const excludePath = path.resolve(this.cwd, exclude.out);
          try {
            let existing = '';
            try { existing = readFileSync(excludePath, 'utf8'); } catch { /* new file */ }
            const present = new Set(existing.split(/\r?\n/));
            const missing = ASS_HEAVY_EXCLUDES.filter((pattern) => !present.has(pattern));
            if (missing.length) {
              appendFileSync(excludePath, (existing && !existing.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n');
            }
          } catch (error) {
            this.notice('Tidak bisa menulis .git/info/exclude: ' + truncate(error?.message || error, 160));
          }
        }
        const remote = this.git(['remote', 'get-url', 'origin']);
        if (remote.ok && remote.out) {
          const url = remote.out.replace(/^git@([^:]+):/, 'https://$1/').replace(/\.git$/, '');
          if (/github\.com/i.test(url)) this.githubUrl = url;
          this.gitInfo.remote = remote.out;
        }
      }
    } catch (error) {
      this.notice('Git init error: ' + truncate(error?.message || error, 200));
    }
  }

  checkpoint(label) {
    try {
      if (!this.gitInfo.isRepo) this.initGit();
      if (!this.gitInfo.isRepo) return null;
      // Pre-flight: never stage new files larger than MAX_CHECKPOINT_FILE_BYTES.
      const untracked = this.git(['ls-files', '-o', '--exclude-standard', '-z']);
      if (untracked.ok && untracked.out) {
        const oversized = [];
        for (const rel of untracked.out.split('\0').slice(0, 5000)) {
          if (!rel) continue;
          try {
            const st = statSync(path.resolve(this.cwd, rel));
            if (st.isFile() && st.size > MAX_CHECKPOINT_FILE_BYTES) oversized.push(rel);
          } catch { /* ignore */ }
        }
        if (oversized.length) {
          this.notice(`Checkpoint dilewati: file baru >${Math.round(MAX_CHECKPOINT_FILE_BYTES / 1048576)} MB (${truncate(oversized.slice(0, 3).join(', '), 160)}).`);
          return null;
        }
      }
      const add = this.git(['add', '-A', '--', '.']);
      if (!add.ok) {
        this.notice('Checkpoint add gagal: ' + truncate(add.err, 180));
        return null;
      }
      const staged = this.git(['diff', '--cached', '--numstat']);
      if (staged.ok && staged.out) {
        let added = 0;
        let count = 0;
        for (const line of staged.out.split('\n')) {
          const cols = line.split('\t');
          if (!cols[0]) continue;
          count += 1;
          const n = Number(cols[0]);
          if (Number.isFinite(n)) added += n;
        }
        if (added > MAX_CHECKPOINT_BYTES || count > MAX_CHECKPOINT_FILES) {
          this.git(['reset', '-q']);
          this.notice(`Checkpoint dilewati: perubahan terlalu besar (${count} file, ~${Math.round(added / 1048576)} MB).`);
          return null;
        }
      }
      const commit = this.git([
        '-c', 'user.name=Autonomous Swarm Studio',
        '-c', 'user.email=ass-swarm@local',
        'commit', '-q', '--no-verify', '--allow-empty', '-m', `ass-checkpoint: ${label}`, '--', '.',
      ]);
      if (!commit.ok) {
        this.notice('Checkpoint commit gagal: ' + truncate(commit.err, 180));
        return null;
      }
      const head = this.git(['rev-parse', 'HEAD']);
      if (!head.ok) return null;
      const cp = { sha: head.out, ts: Date.now(), label: truncate(String(label || ''), 120) };
      this.checkpoints.push(cp);
      this.touch();
      return cp;
    } catch (error) {
      this.notice('Checkpoint error: ' + truncate(error?.message || error, 180));
      return null;
    }
  }

  rollback(sha) {
    const wanted = String(sha || '').trim().toLowerCase();
    const cp = this.checkpoints.find((item) => item.sha === wanted || item.sha.startsWith(wanted));
    if (!cp) return { ok: false, error: 'sha bukan checkpoint ASS yang tercatat' };
    if (!/^[0-9a-f]{7,40}$/i.test(cp.sha)) return { ok: false, error: 'invalid checkpoint sha' };
    const target = cp.sha;
    if (!this.gitInfo.isRepo) return { ok: false, error: 'workspace bukan git repo' };
    const verify = this.git(['cat-file', '-e', target + '^{commit}']);
    if (!verify.ok) return { ok: false, error: 'checkpoint tidak ditemukan di repo' };
    // Remove files added after the checkpoint (only inside this workspace).
    const added = this.git(['diff', '--name-only', '--diff-filter=A', target, 'HEAD', '--', '.']);
    if (added.ok && added.out) {
      for (const rel of added.out.split('\n')) {
        if (!rel.trim()) continue;
        const absolute = path.resolve(this.gitInfo.root, rel);
        const relToCwd = path.relative(this.cwd, absolute);
        if (relToCwd.startsWith('..') || path.isAbsolute(relToCwd)) continue;
        try { rmSync(absolute, { force: true }); } catch { /* best effort */ }
      }
    }
    let restore = this.git(['restore', '--source', target, '--staged', '--worktree', '--', '.']);
    if (!restore.ok) restore = this.git(['checkout', target, '--', '.']);
    if (!restore.ok) return { ok: false, error: 'restore gagal: ' + truncate(restore.err, 240) };
    const clean = this.git(['clean', '-fd', '--', '.']);
    if (!clean.ok) this.notice('git clean gagal: ' + truncate(clean.err, 160));
    // Refresh working-tree file tracking after rollback.
    this.files.clear();
    this.warSay(null, `Rollback ke checkpoint ${target.slice(0, 7)} (${cp?.label || 'manual'}) selesai.`, 'system');
    this.touch();
    return { ok: true, sha: target, cleaned: clean.out || '' };
  }

  /* ---------------- messaging / state ---------------- */

  touch() {
    const now = Date.now();
    this.updatedAt = now;
    if (!this.finishedAt && now - (this.lastPersistAt || 0) >= 1200) {
      this.lastPersistAt = now;
      this.persistSession();
    }
    scheduleSaveStore();
  }

  notice(text) {
    this.notices.push({ ts: Date.now(), text: truncate(String(text), 500) });
    if (this.notices.length > 20) this.notices.splice(0, this.notices.length - 20);
    this.touch();
  }

  warSay(member, text, kind = 'message', extra = {}) {
    const body = String(text ?? '').trim();
    if (!body) return;
    const message = {
      seq: ++this.seq,
      ts: Date.now(),
      name: member?.name || 'System',
      role: member?.role || 'system',
      kind: kind || 'message',
      text: truncate(body, 3500),
      ...extra,
    };
    this.messages.push(message);
    if (this.messages.length > MAX_WAR_MESSAGES) this.messages.splice(0, this.messages.length - MAX_WAR_MESSAGES);
    this.touch();
  }

  setThinking(member, text) {
    if (!member) return;
    member.thinking = truncate(String(text ?? ''), 7000);
    member.thinkingAt = Date.now();
  }

  addLog(member, entry) {
    if (!member) return;
    member.logs.push({ ts: Date.now(), ...entry });
    if (member.logs.length > MAX_LOGS) member.logs.splice(0, member.logs.length - MAX_LOGS);
    this.touch();
  }

  pause() { this.paused = true; this.touch(); return { paused: true }; }

  resume() {
    this.paused = false;
    const resolve = this._pauseResolve;
    this._pauseResolve = null;
    this._pausedPromise = null;
    if (typeof resolve === 'function') resolve();
    this.touch();
    return { paused: false };
  }

  async waitIfPaused() {
    while (this.paused && !this.signal?.aborted) {
      if (!this._pausedPromise) {
        this._pausedPromise = new Promise((resolve) => { this._pauseResolve = resolve; });
      }
      await this._pausedPromise;
    }
  }

  abort(reason = 'dibatalkan') {
    try { this.internalAbort?.abort(new Error(reason)); } catch { /* ignore */ }
    this.paused = false;
    const resolve = this._pauseResolve;
    this._pauseResolve = null;
    this._pausedPromise = null;
    if (typeof resolve === 'function') resolve();
  }

  manualMessage(text) {
    const body = truncate(String(text ?? '').trim(), 1500);
    if (!body) return false;
    this.warSay({ name: 'User', role: 'user' }, body, 'user');
    for (const member of this.members.values()) {
      if (member.isWriter || member.role === 'qa') member.inbox.push({ from: 'User', text: body });
    }
    this.touch();
    return true;
  }

  /* ---------------- LLM ---------------- */

  scaled(maxTokens) {
    const length = this.objective.length + this.chatContext.length;
    const complexity = Math.min(1.5, Math.max(0.7, 0.7 + length / 2500));
    return Math.max(500, Math.round(maxTokens * complexity));
  }

  async complete({ system, messages, tools = [], maxTokens = 1200, purpose = 'member', onReasoning, signal }) {
    const llm = this.ctx.get('llm');
    if (!llm || typeof llm.stream !== 'function') throw new Error('LLM service tidak tersedia');
    if (this.assay.tokens > this.maxTokensBudget) throw new Error('anggaran token misi habis');
    await this.waitIfPaused();
    if (signal?.aborted) throw new Error('dibatalkan');
    if (this.model?.provider === '__test__') return this.fakeComplete({ tools, purpose });
    const timeout = 180000;
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(new Error('LLM timeout')); } catch { /* ignore */ } }, timeout);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const assembler = new BlockAssembler();
    let reasoning = '';
    try {
      const stream = llm.stream({
        provider: this.model.provider,
        model: this.model.model,
        ...(this.model.reasoningEffort ? { reasoningEffort: this.model.reasoningEffort } : {}),
        system,
        messages,
        tools,
        signal: combined,
        temperature: 0.3,
        maxTokens,
        sessionId: this.sessionId,
        purpose: 'ass-' + purpose,
      });
      for await (const chunk of stream) {
        assembler.push(chunk);
        if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
          reasoning += chunk.text;
          if (typeof onReasoning === 'function') onReasoning(reasoning);
        }
      }
    } finally {
      clearTimeout(timer);
    }
    const usage = assembler.usage || {};
    const inputTokens = Number(usage.inputTokens || 0);
    const outputTokens = Number(usage.outputTokens || 0);
    this.assay.inputTokens += inputTokens;
    this.assay.outputTokens += outputTokens;
    this.assay.tokens += inputTokens + outputTokens || Math.ceil((system?.length + 800) / 4 + reasoning.length / 4 + 200);
    const blocks = assembler.blocks();
    const finish = assembler.finish?.kind || 'stop';
    const message = assembler.message({ provider: this.model.provider, model: this.model.model });
    return { blocks, finish, message, text: extractText(blocks) };
  }

  fakeComplete({ tools, purpose }) {
    // Used only by local unit checks (model.route = { provider: '__test__' }).
    if (purpose === 'plan') {
      const text = JSON.stringify({
        approach: 'Test plan',
        risks: [],
        tasks: [{ id: 't1', title: 'Task one', description: 'Do the work', role: 'engineer', depends_on: [] }],
      });
      return Promise.resolve({ blocks: [{ type: 'text', text }], finish: 'stop', message: { role: 'assistant', content: [{ type: 'text', text }] }, text });
    }
    const hasFinishTool = tools.some((tool) => tool.name === FINISH_TOOL.name);
    if (purpose === 'qa-review') {
      const text = 'VERDICT: PASS\nSemua pemeriksaan lulus.';
      return Promise.resolve({ blocks: [{ type: 'text', text }], finish: 'stop', message: { role: 'assistant', content: [{ type: 'text', text }] }, text });
    }
    const text = hasFinishTool ? 'Selesai.' : 'Ringkasan: pekerjaan selesai.';
    return Promise.resolve({ blocks: [{ type: 'text', text }], finish: 'stop', message: { role: 'assistant', content: [{ type: 'text', text }] }, text });
  }

  /* ---------------- members ---------------- */

  addMember({ role, title, task, isWriter, dependsOn = [], name: preferredName }) {
    if (this.members.size >= MAX_MEMBERS) return null;
    const base = preferredName || `${ROLE_TITLES[role]?.split(/[ /]/)[0] || 'Agent'}-${this.memberSeq + 1}`;
    let name = base;
    let count = 1;
    while ([...this.members.values()].some((member) => member.name === name)) {
      count++;
      name = `${base}-${count}`;
    }
    const id = 'm' + (++this.memberSeq);
    const workspaceRel = this.relCwd || '.';
    const absolute = this.cwd;
    const member = {
      id,
      name,
      role,
      title: title || ROLE_TITLES[role] || role,
      task: task || { id: 'spawn-' + id, title: 'Specialist task', description: 'Bantu misi sesuai instruksi Lead.' },
      isWriter,
      status: 'pending',
      dependsOn: dependsOn.filter((dep) => [...this.members.values()].some((other) => other.task?.id === dep)),
      workspaceRel,
      workspaceAbs: absolute,
      files: [],
      inbox: [],
      output: '',
      thinking: '',
      thinkingAt: 0,
      activity: [],
      toolCalls: 0,
      turns: 0,
      finished: false,
      _retried: false,
      logs: [],
      artifacts: [],
      audits: [],
      confidence: null,
    };
    this.members.set(id, member);
    this.touch();
    return member;
  }

  memberSystem(member) {
    return [
      `You are ${member.name}, the ${member.title} in an autonomous multi-agent swarm (Autonomous Swarm Studio).`,
      'Work directly in the user\'s project workspace. Deliver real, concrete work — not plans about work.',
      '',
      'Tools you use to act:',
      '- workspace_io: read/write/list files in the project root, or run terminal commands (action=run, content_or_command="<shell command>"). All paths are relative to the project root; ../ outside the root is rejected.',
      '- ALWAYS write files with action=write or action=append (path + content_or_command); NEVER write file content through action=run/heredoc (shell commands are limited to 12000 chars). Files up to 2MB are accepted per write; for large files use a few append chunks. Keep each tool-call JSON valid and never truncate it mid-call.',
      '- chat_group: post short progress/findings/questions to the shared War Room (visible to the user and peers). Optional reply_to_id / mention_agent.',
      '- spawn_specialist: spawn a new specialist teammate when you find a gap the current team cannot cover.',
      '- peer_audit: audit a teammate (optionally run a verification command) and report passed/failed with notes.',
      '- finish_task: record your final summary, artifacts and confidence (0-100) and finish your assignment.',
      '',
      'Rules:',
      '- Keep private reasoning private; never put chain-of-thought in War Room messages. War Room messages are 1-4 concise sentences.',
      '- All file and terminal operations must stay inside the project workspace root. Never write outside it or fabricate results.',
      '- If your confidence is below 75%, inspect the actual files/config first and discuss with the team via chat_group before writing.',
      '- If something fails, read the real error, try a different strategy, and report honestly; never claim tests passed without running them.',
      '- Finish with finish_task, summarising exactly what you produced, the artifacts (files) and your confidence.',
      member.role === 'qa'
        ? '- As QA auditor your final summary MUST start with "VERDICT: PASS" or "VERDICT: FAIL", then findings; you MUST run real verification commands (tests/build/linter) with workspace_io action=run and cite exit codes as evidence; list required repairs as lines "FIX: <member name>: <instruction>".'
        : '',
    ].filter(Boolean).join('\n');
  }

  buildMemberPrompt(member, instruction = '') {
    const plan = this.plan;
    const planText = plan
      ? `Approach: ${plan.approach}\nTasks:\n` + plan.tasks.map((task) => `- [${task.id}] ${task.title} (${task.role})${task.depends_on?.length ? ' depends on ' + task.depends_on.join(',') : ''}: ${truncate(task.description, 500)}`).join('\n')
      : '(belum ada rencana)';
    const deps = (member.dependsOn || []).map((depId) => {
      const other = [...this.members.values()].find((item) => item.task?.id === depId);
      return other ? `- ${other.name} (${other.task?.title}): ${truncate(other.output || '(belum ada ringkasan)', 700)}` : null;
    }).filter(Boolean).join('\n');
    const recent = this.messages.slice(-10).map((message) => `- ${message.name}: ${truncate(message.text, 240)}`).join('\n') || '(kosong)';
    const inbox = (member.inbox || []).map((item) => `- from ${item.from}: ${truncate(item.text, 900)}`).join('\n');
    member.inbox = [];
    return [
      `MISSION OBJECTIVE:\n${truncate(this.objective, 3000)}`,
      this.chatContext ? `DIRECT CHAT CONTEXT (from the main chat):\n${truncate(this.chatContext, 1200)}` : '',
      `ENVIRONMENT:\n${this.envSummary}`,
      `TEAM PLAN:\n${planText}`,
      `YOUR ASSIGNMENT — ${member.name} (${member.title}):\nTask [${member.task?.id}]: ${member.task?.title}\n${member.task?.description}`,
      `Project workspace root (sandboxed to this project only): ${this.cwd}`,
      deps ? `DEPENDENCY RESULTS:\n${deps}` : '',
      inbox ? `MESSAGES IN YOUR INBOX:\n${inbox}` : '',
      instruction ? `EXTRA INSTRUCTION / FIX REQUEST:\n${instruction}` : '',
      `RECENT WAR ROOM:\n${recent}`,
      'Begin now. Use tools in the project root; finish with finish_task.',
    ].filter(Boolean).join('\n\n');
  }

  buildLeadReviewPrompt(lead, round) {
    const summaries = [...this.members.values()]
      .filter((member) => member.isWriter)
      .map((member) => `- ${member.name} (${member.title}, status=${member.status}): ${truncate(member.output || '(tidak ada output)', 700)}`)
      .join('\n');
    const files = [...this.files].slice(0, 40).join(', ') || '(belum terdeteksi)';
    return [
      `Round ${round} integration review. MISSION:\n${truncate(this.objective, 2500)}`,
      `ENVIRONMENT:\n${this.envSummary}`,
      `TEAM PLAN:\n${truncate(JSON.stringify(this.plan || {}), 2500)}`,
      `MEMBER SUMMARIES:\n${summaries || '(belum ada)'}`,
      `FILES CHANGED (so far): ${files}`,
      `RECENT WAR ROOM:\n${this.messages.slice(-14).map((m) => `- ${m.name}: ${truncate(m.text, 240)}`).join('\n')}`,
      'You are the Lead. Inspect the actual project deliverables with workspace_io (read/list, run tests if needed). Decide whether the mission needs repairs or an extra specialist (spawn_specialist — available to any agent). If nothing is missing, finish with finish_task and no FIX lines. Otherwise put one repair per line as "FIX: <member name>: <instruction>" in your final summary, then call finish_task.',
    ].join('\n\n');
  }

  buildQaPrompt(round) {
    const summaries = [...this.members.values()]
      .filter((member) => member.isWriter)
      .map((member) => `- ${member.name} (${member.title}, status=${member.status}): ${truncate(member.output || '(tidak ada output)', 700)}`)
      .join('\n');
    return [
      `Independent final QA audit, round ${round}. MISSION OBJECTIVE:\n${truncate(this.objective, 3000)}`,
      `ENVIRONMENT:\n${this.envSummary}`,
      `TEAM PLAN:\n${truncate(JSON.stringify(this.plan || {}), 2500)}`,
      `MEMBER SUMMARIES:\n${summaries || '(belum ada)'}`,
      `FILES CHANGED:\n${[...this.files].slice(0, 60).join('\n') || '(belum terdeteksi)'}`,
      `CHECKPOINTS: ${this.checkpoints.map((cp) => cp.sha.slice(0, 7) + ' ' + cp.label).join('; ')}`,
      this.qa ? `PREVIOUS QA REPORT:\n${truncate(this.qa.report, 2500)}` : '',
      `RECENT WAR ROOM:\n${this.messages.slice(-14).map((m) => `- ${m.name}: ${truncate(m.text, 240)}`).join('\n')}`,
      'You are the independent QA auditor. You MUST verify through real evidence: use workspace_io action=run to execute the project tests/build/linter (or a concrete verification command) in the project root and cite the exit code (0 = pass) in your report. Read the actual files too; never trust summaries alone. Your final summary MUST start with a line "VERDICT: PASS" or "VERDICT: FAIL", followed by concise findings. For each required repair add a line "FIX: <member name>: <instruction>" (use exact member names from the list above). Call finish_task at the end.',
    ].filter(Boolean).join('\n\n');
  }

  /* ---------------- agent turn loop ---------------- */

  async runAgentTurn(member, { promptText, tools, maxTurns = 8, phase }) {
    member.status = 'working';
    member.finished = false;
    this.touch();
    const system = this.memberSystem(member);
    const messages = [createUserMessage({ content: [{ type: 'text', text: promptText }], source: { kind: 'user' } })];
    let finalText = '';
    let invalidStreak = 0;
    let noToolStreak = 0;
    const requireFinish = Boolean(member.isWriter);
    member._tokenBoost = member._tokenBoost || 1;
    for (let turn = 1; turn <= maxTurns; turn++) {
      await this.waitIfPaused();
      if (this.signal?.aborted) throw new Error('dibatalkan');
      if (member.inbox.length) {
        const pending = member.inbox.splice(0, member.inbox.length)
          .map((item) => `- from ${item.from}: ${truncate(item.text, 900)}`)
          .join('\n');
        messages.push(createUserMessage({
          content: [{ type: 'text', text: `NEW MESSAGES FROM THE TEAM / USER (act on them now):\n${pending}` }],
          source: { kind: 'user' },
        }));
      }
      let turnReasoning = '';
      const baseTokens = member.role === 'qa' ? 2200 : 4500;
      const outputCap = Math.min(12000, Math.round(baseTokens * (member._tokenBoost || 1)));
      const result = await this.complete({
        system,
        messages,
        tools,
        maxTokens: this.scaled(outputCap),
        purpose: phase,
        signal: this.signal,
        onReasoning: (text) => {
          turnReasoning = text;
          this.setThinking(member, text);
        },
      });
      this.assay.turns++;
      member.turns++;
      const text = (result.text || '').trim();
      const calls = result.blocks.filter((block) => block && block.type === 'tool-call');
      messages.push(result.message);
      if (text) finalText = text;
      const toolsUsed = calls.map((call) => {
        const args = safeParseArgs(call.arguments) || {};
        const focus = args.action || args.path || args.file || args.command || args.query || '';
        return call.name + (focus ? ': ' + truncate(String(focus).replace(/\s+/g, ' '), 100) : '');
      });
      member.activity.push({
        ts: Date.now(),
        turn,
        phase,
        reasoning: truncate(turnReasoning, 2000),
        text: truncate(text, 700),
        tools: toolsUsed,
      });
      if (member.activity.length > 24) member.activity.splice(0, member.activity.length - 24);
      if (!calls.length) {
        if (!requireFinish || member.finished) break;
        noToolStreak++;
        const finishKind = String(result.finish || '').toLowerCase();
        if (/(length|max|token)/.test(finishKind)) {
          member._tokenBoost = Math.min(2.5, (member._tokenBoost || 1) * 1.5);
        }
        if (noToolStreak >= 2) {
          member.status = 'error';
          this.touch();
          throw new Error(`agen ${member.name} berhenti tanpa tool-call/finish_task${finishKind ? ' (finish: ' + finishKind + ')' : ''}; pekerjaan belum selesai`);
        }
        messages.push(createUserMessage({
          content: [{ type: 'text', text: 'You ended your turn without any tool call and without finish_task. Your assignment is NOT complete. Do not just describe what you will do: continue now by calling workspace_io (read/list/write/append/run), verify the files exist, then call finish_task with the summary of actual artifacts.' }],
          source: { kind: 'user' },
        }));
        continue;
      }
      noToolStreak = 0;
      for (const call of calls) {
        let output;
        let isError = false;
        let argsValid = true;
        let callArgs = {};
        try {
          const parsed = JSON.parse(String(call.arguments ?? '{}'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) callArgs = parsed;
          else argsValid = false;
        } catch {
          argsValid = false;
        }
        if (!argsValid) {
          isError = true;
          output = { error: 'Argumen tool call bukan JSON valid atau terpotong. Kirim ulang panggilan yang benar: sertakan action dan content_or_command, dan tulis file dalam potongan lebih kecil.' };
        } else {
          try {
            output = await this.execAgentTool(member, call.name, callArgs, phase);
          } catch (error) {
            isError = true;
            output = { error: truncate(error?.message || error, 600) };
          }
        }
        member.toolCalls++;
        messages.push(createToolResultMessage({
          callId: call.id,
          content: [{ type: 'text', text: truncate(JSON.stringify(output ?? null), 12000) }],
          isError,
        }));
        if (!argsValid) {
          invalidStreak++;
          member._tokenBoost = Math.min(2.5, (member._tokenBoost || 1) * 1.5);
          messages.push(createUserMessage({
            content: [{ type: 'text', text: 'PERBAIKI: panggilan tool sebelumnya gagal di-parse karena argumen JSON tidak valid/terpotong. Jangan mengulang panggilan yang sama; pecah file menjadi beberapa tulisan kecil dengan action=write/append dan pastikan JSON valid.' }],
            source: { kind: 'user' },
          }));
        } else {
          invalidStreak = 0;
        }
        if (member.finished && call.name === FINISH_TOOL.name) break;
      }
      if (member.finished || invalidStreak >= 3) break;
    }
    if (finalText && (!member.finished || !member.output)) member.output = truncate(finalText, 6000);
    if (requireFinish && !member.finished) {
      member.status = 'error';
      this.touch();
      throw new Error(`agen ${member.name} berakhir tanpa finish_task; pekerjaan belum dianggap selesai`);
    }
    member.status = 'done';
    this.touch();
    return member.output;
  }

  async execAgentTool(member, toolName, args, phase) {
    if (toolName === CHAT_TOOL.name) {
      const text = truncate(String(args.message ?? args.text ?? '').trim(), 2500);
      if (!text) return { error: 'message required' };
      const mentionTarget = String(args.mention_agent || '').trim();
      let mention = '';
      if (mentionTarget) {
        const target = [...this.members.values()].find((other) => other.name.toLowerCase() === mentionTarget.toLowerCase());
        if (target) mention = target.name;
      }
      const kind = ['message', 'progress', 'question', 'warning', 'done', 'plan'].includes(args.kind) ? args.kind : 'message';
      const replyTo = args.reply_to_id !== undefined && args.reply_to_id !== null && String(args.reply_to_id).trim() !== ''
        ? String(args.reply_to_id).trim()
        : undefined;
      this.warSay(member, mention ? `@${mention} ${text}` : text, kind, { replyTo, mention });
      return { ok: true };
    }
    if (toolName === WORKSPACE_TOOL.name) {
      return this.workspaceIo(member, args);
    }
    if (toolName === PEER_TOOL.name) {
      const notes = truncate(String(args.audit_notes ?? args.question ?? '').trim(), 1500);
      const cmdText = String(args.verification_cmd || '').trim();
      if (!notes && !cmdText) return { error: 'audit_notes required' };
      const peers = [...this.members.values()].filter((other) => other.id !== member.id);
      let peer = args.target_agent
        ? peers.find((other) => other.name.toLowerCase() === String(args.target_agent).trim().toLowerCase())
        : undefined;
      if (!peer) {
        const idle = peers.filter((other) => other.status !== 'working');
        peer = idle.find((other) => other.isWriter) || idle.find((other) => other.role === 'qa') || peers[0];
      }
      const verification = cmdText ? this.runCommand(member, cmdText) : null;
      const passed = typeof args.passed === 'boolean' ? args.passed : (verification ? verification.exitCode === 0 : false);
      const evidence = verification ? ` [cmd: ${truncate(verification.command, 140)} → exit ${verification.exitCode}]` : '';
      member.audits.push({ ts: Date.now(), target: peer?.name || null, passed, command: verification?.command || null, exitCode: verification?.exitCode ?? null, notes: truncate(notes, 400) });
      if (member.audits.length > 20) member.audits.splice(0, member.audits.length - 20);
      if (peer) {
        peer.inbox.push({ from: member.name, text: `[peer_audit ${passed ? 'PASS' : 'FAIL'}] ${notes}${evidence}` });
        this.warSay(member, `@${peer.name} ${notes || '(verifikasi)'}${evidence}`, 'peer-audit');
      } else {
        this.warSay(member, `${notes || '(verifikasi)'}${evidence}`, 'peer-audit');
      }
      return { target: peer?.name || null, passed, exitCode: verification?.exitCode ?? null, delivered: peer?.name || null };
    }
    if (toolName === SPAWN_TOOL.name) {
      const roleRaw = String(args.role_name ?? args.role ?? '').toLowerCase();
      const role = WRITER_ROLES.includes(roleRaw) ? roleRaw : 'engineer';
      const specialty = truncate(String(args.specialty_description || '').trim(), 160);
      const taskText = truncate(String(args.assigned_task ?? args.task ?? '').trim(), 1500);
      if (!taskText) return { error: 'assigned_task required' };
      const spawned = this.addMember({
        role,
        title: specialty || ROLE_TITLES[role] || role,
        task: { id: 'spawn-' + (this.memberSeq + 1), title: taskText.split('\n')[0].slice(0, 80), description: taskText },
        isWriter: true,
        dependsOn: [],
      });
      if (!spawned) return { error: 'team sudah mencapai batas maksimum' };
      this.warSay(member, `Spawn spesialis ${spawned.name} (${spawned.title}): ${truncate(taskText, 300)}`, 'plan');
      return { spawned: spawned.name, role, title: spawned.title };
    }
    if (toolName === FINISH_TOOL.name) {
      const summary = truncate(String(args.summary || '').trim(), 6000);
      const artifacts = Array.isArray(args.artifacts)
        ? args.artifacts.map((item) => truncate(String(item), 300)).filter(Boolean).slice(0, 30)
        : [];
      const confidenceNum = Number(args.confidence);
      const confidence = Number.isFinite(confidenceNum) ? Math.max(0, Math.min(100, Math.round(confidenceNum))) : null;
      member.finished = true;
      member.output = summary || member.output;
      member.status = 'done';
      if (artifacts.length) member.artifacts = artifacts;
      if (confidence !== null) member.confidence = confidence;
      if (summary) this.warSay(member, 'Selesai: ' + truncate(summary, 700), 'done');
      return { ok: true, recorded: true };
    }
    return { error: 'unknown tool: ' + toolName };
  }

  resolveProjectPath(rel) {
    const root = path.resolve(this.cwd);
    const target = path.resolve(root, rel || '.');
    const relPath = path.relative(root, target);
    if (relPath.startsWith('..') || path.isAbsolute(relPath)) return { ok: false, error: 'path di luar project workspace ditolak' };
    return { ok: true, root, target, rel: relPath.split(path.sep).join('/') || '.' };
  }

  runCommand(member, rawCommand) {
    const command = String(rawCommand || '').trim();
    if (!command) return { error: 'command required' };
    if (command.length > 12000) return { error: 'command terlalu panjang (maks 12000); gunakan action=write/append untuk menulis file' };
    const startedAt = Date.now();
    const run = spawnSync(command, { cwd: this.cwd, shell: true, encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 });
    const timedOut = Boolean(run.error && run.error.code === 'ETIMEDOUT');
    const exitCode = typeof run.status === 'number' ? run.status : -1;
    const stdout = truncate(String(run.stdout || ''), 8000);
    const stderr = truncate(String(run.stderr || run.error?.message || ''), 4000);
    const ms = Date.now() - startedAt;
    this.addLog(member, { kind: 'terminal', command, exitCode, stdout: truncate(stdout, 4000), stderr: truncate(stderr, 2500), ms, timedOut });
    const head = `$ ${truncate(command, 160)}\n→ exit ${exitCode}${timedOut ? ' (timeout 60s)' : ''} • ${ms}ms`;
    this.warSay(member, [head, stdout.trim() ? truncate(stdout.trim(), 500) : '', stderr.trim() ? 'err: ' + truncate(stderr.trim(), 400) : ''].filter(Boolean).join('\n'), 'progress');
    return { ok: exitCode === 0, command, exitCode, stdout, stderr, timedOut, ms };
  }

  workspaceIo(member, args) {
    let action = String(args.action || '').trim().toLowerCase();
    const rel = String(args.path || args.file_path || args.file || '').trim() || '.';
    const contentValue = args.content_or_command ?? args.content ?? args.text;
    const commandValue = args.content_or_command ?? args.command;
    if (!action) {
      if (commandValue !== undefined && args.path === undefined) action = 'run';
      else if (contentValue !== undefined) action = 'write';
      else if (args.path !== undefined) action = 'read';
    }
    if (action === 'write' || action === 'append') {
      const content = contentValue;
      if (content === undefined || content === null) return { error: 'content_or_command required for write' };
      const text = String(content);
      const bytes = Buffer.byteLength(text);
      if (bytes > MAX_WORKSPACE_WRITE_BYTES) {
        return { error: `file terlalu besar (${bytes} byte > ${MAX_WORKSPACE_WRITE_BYTES} byte); pecah penulisan atau gunakan action=run` };
      }
      const resolved = this.resolveProjectPath(rel);
      if (!resolved.ok) return { error: resolved.error };
      if (!resolved.rel || resolved.rel === '.') return { error: 'path file wajib diisi' };
      try {
        mkdirSync(path.dirname(resolved.target), { recursive: true });
        if (action === 'append' || args.append === true) appendFileSync(resolved.target, text, 'utf8');
        else writeFileSync(resolved.target, text, 'utf8');
        const relPath = resolved.rel;
        if (!member.files.includes(relPath)) member.files.push(relPath);
        this.files.add(relPath);
        this.addLog(member, { kind: 'file', action: action === 'append' || args.append === true ? 'append' : 'write', path: relPath, bytes });
        this.warSay(member, `Menulis ${relPath} (${text.length} chars).`, 'progress');
        this.touch();
        return { ok: true, path: relPath, bytes, appended: action === 'append' || args.append === true };
      } catch (error) {
        return { error: truncate(error?.message || error, 300) };
      }
    }
    if (action === 'read') {
      const resolved = this.resolveProjectPath(rel);
      if (!resolved.ok) return { error: resolved.error };
      if (resolved.rel === '.' || resolved.rel === '') return { error: 'path adalah direktori; gunakan action=list' };
      try {
        const text = readFileSync(resolved.target, 'utf8');
        return { ok: true, path: resolved.rel, content: truncate(text, 18000), truncated: text.length > 18000 };
      } catch (error) {
        return { error: truncate(error?.message || error, 300) };
      }
    }
    if (action === 'list') {
      const resolved = this.resolveProjectPath(rel);
      if (!resolved.ok) return { error: resolved.error };
      const out = [];
      const walk = (dir, prefix, depth) => {
        if (out.length >= 200 || depth > 2) return;
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          if (out.length >= 200) break;
          if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.ass') continue;
          const relEntry = prefix ? `${prefix}/${entry.name}` : entry.name;
          out.push(relEntry + (entry.isDirectory() ? '/' : ''));
          if (entry.isDirectory()) walk(path.join(dir, entry.name), relEntry, depth + 1);
        }
      };
      walk(resolved.target, '', 0);
      return { ok: true, path: resolved.rel, entries: out };
    }
    if (action === 'run' || action === 'shell' || action === 'exec') {
      const command = args.content_or_command ?? args.command;
      return this.runCommand(member, command);
    }
    return { error: 'action must be read|write|list|run' };
  }

  /* ---------------- phases ---------------- */

  async planMission() {
    const lead = this.addMember({
      name: 'Lead',
      role: 'lead',
      title: ROLE_TITLES.lead,
      task: { id: 'lead', title: 'Planning & integration', description: 'Plan the team, review deliverables and produce the final summary.' },
      isWriter: false,
    });
    if (!lead) throw new Error('tidak bisa membuat Lead');
    lead.status = 'working';
    const system = [
      'You are the Lead Planner of an autonomous multi-agent swarm (Autonomous Swarm Studio).',
      'Produce a concrete, minimal, executable plan as STRICT JSON only (no markdown fences, no prose).',
      'Shape: {"approach":"...","risks":["..."],"tasks":[{"id":"t1","title":"...","description":"...","role":"engineer","depends_on":[]}],"acceptance":[{"type":"file","path":"relative/path.ext","contains":"optional text"},{"type":"command","command":"npm test"}]}.',
      'Rules: 2 to 4 tasks; roles allowed: ' + WRITER_ROLES.join(', ') + '.',
      'Each task must be self-contained, concrete (deliverables + acceptance), sized for one agent turn.',
      'Use depends_on only for true ordering; independent tasks can run in parallel.',
      'The first task should make progress on the core objective immediately; never assign a pure "planning" task.',
      'acceptance MUST contain 1 to 5 deterministic machine-checkable checks that prove the objective is done: "file" checks with a workspace-relative path (and optional "contains" substring), or "command" checks with a shell command that exits 0. Never use commands that are interactive, destructive, or need network credentials.',
    ].join('\n');
    const prompt = [
      `MISSION OBJECTIVE:\n${truncate(this.objective, 3000)}`,
      this.chatContext ? `DIRECT CHAT CONTEXT:\n${truncate(this.chatContext, 1200)}` : '',
      `ENVIRONMENT:\n${this.envSummary}`,
      'Return the plan JSON now.',
    ].filter(Boolean).join('\n\n');
    let plan = null;
    try {
      let lastError = null;
      for (let attempt = 1; attempt <= 2 && !plan; attempt++) {
        const attemptPrompt = attempt === 1
          ? prompt
          : prompt + '\n\nRETRY: output sebelumnya tidak valid atau terpotong. Kembalikan HANYA satu objek JSON valid dan ringkas, tanpa markdown fence, tanpa prosa, persis dengan shape yang diminta.';
        const result = await this.complete({
          system,
          messages: [createUserMessage({ content: [{ type: 'text', text: attemptPrompt }], source: { kind: 'user' } })],
          tools: [],
          maxTokens: this.scaled(2200),
          purpose: 'plan',
          signal: this.signal,
          onReasoning: (text) => this.setThinking(lead, text),
        });
        this.setThinking(lead, '');
        plan = normalizePlan(parseJsonLoose(result.text || ''), this.objective);
        if (!plan) lastError = new Error('JSON rencana tidak valid');
      }
      if (!plan) throw lastError || new Error('JSON rencana tidak valid');
    } catch (error) {
      if (this.signal?.aborted) throw error;
      this.notice('Lead planner gagal (' + truncate(error?.message || error, 160) + '); memakai rencana cadangan.');
      plan = fallbackPlan(this.objective);
    }
    this.plan = plan;
    if (this.maxTokensBudget < 450000) {
      this.maxTokensBudget = Math.max(this.maxTokensBudget, Math.min(750000, 150000 + plan.tasks.length * 100000));
    }
    lead.output = plan.approach;
    lead.status = 'done';
    this.warSay(lead, `Rencana: ${plan.approach}`, 'plan');
    if (plan.risks?.length) this.warSay(lead, `Risiko: ${plan.risks.join('; ')}`, 'plan');
    for (const task of plan.tasks) {
      const member = this.addMember({
        role: task.role,
        title: ROLE_TITLES[task.role] || task.role,
        task,
        isWriter: true,
        dependsOn: task.depends_on,
      });
      if (!member) { this.notice('Batas anggota tim tercapai; tugas dilewati: ' + task.title); continue; }
      this.warSay(lead, `@${member.name} — ${task.title}: ${truncate(task.description, 400)}`, 'plan');
    }
    this.touch();
  }

  async runMemberWithRetry(member, phase, instruction = '') {
    if (!member) return;
    let pivot = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const retryNote = attempt === 1 ? '' : `\nCatatan: percobaan sebelumnya gagal; ulangi dengan langkah aman dan laporkan apa adanya.${pivot ? '\nSTRATEGY PIVOT: kesalahan yang sama sudah terulang; ganti pendekatan/alat, jangan ulangi langkah yang sama.' : ''}`;
        const prompt = this.buildMemberPrompt(member, (instruction + retryNote).trim());
        await this.runAgentTurn(member, { promptText: prompt, tools: MEMBER_TOOLS, maxTurns: 10, phase });
        return;
      } catch (error) {
        if (this.signal?.aborted) { member.status = 'error'; throw error; }
        if (isBudgetError(error)) { member.status = 'error'; this.setThinking(member, ''); throw error; }
        const signature = truncate(String(error?.message || error), 120);
        const seen = (this.errorCounts.get(signature) || 0) + 1;
        this.errorCounts.set(signature, seen);
        if (seen >= 2) pivot = true;
        this.warSay(null, `Agent ${member.name} gagal (attempt ${attempt}): ${truncate(error?.message || error, 240)}${pivot ? ' — strategy pivot' : ''}`, 'error');
        this.notice(`Agent ${member.name} gagal: ${truncate(error?.message || error, 160)}. ${attempt === 1 ? (pivot ? 'Kesalahan serupa terulang; mencoba ulang dengan strategy pivot.' : 'Mencoba ulang otomatis.') : 'Dilanjutkan tanpa menghentikan swarm.'}`);
        if (attempt === 2) {
          member.status = 'error';
          if (!member.output) member.output = 'GAGAL: ' + truncate(error?.message || error, 300);
          this.setThinking(member, '');
          return;
        }
        this.setThinking(member, '');
      }
    }
  }

  async runWaves() {
    for (let guard = 0; guard < this.maxWaves; guard++) {
      await this.waitIfPaused();
      if (this.signal?.aborted) throw new Error('dibatalkan');
      const pending = [...this.members.values()].filter((member) => member.isWriter && member.status === 'pending');
      if (!pending.length) break;
      const depsDone = (member) => (member.dependsOn || []).every((depId) => {
        const dep = [...this.members.values()].find((other) => other.task?.id === depId);
        return !dep || dep.status === 'done' || dep.status === 'error';
      });
      let ready = pending.filter(depsDone).slice(0, this.maxConcurrency);
      if (!ready.length) ready = pending.slice(0, Math.min(2, this.maxConcurrency));
      this.phase = 'Eksekusi wave';
      this.touch();
      await Promise.all(ready.map((member) => this.runMemberWithRetry(member, 'wave')));
      this.checkpoint(`setelah wave: ${ready.map((member) => member.name).join(', ')}`);
    }
  }

  async runLeadReview(round) {
    const lead = [...this.members.values()].find((member) => member.role === 'lead');
    if (!lead) return;
    lead.output = '';
    try {
      await this.runAgentTurn(lead, {
        promptText: this.buildLeadReviewPrompt(lead, round),
        tools: LEAD_REVIEW_TOOLS,
        maxTurns: 5,
        phase: 'lead-review',
      });
    } catch (error) {
      if (this.signal?.aborted) throw error;
      if (isBudgetError(error)) throw error;
      this.notice('Lead review gagal: ' + truncate(error?.message || error, 180));
    } finally {
      this.setThinking(lead, '');
    }
  }

  async runQa(round) {
    let auditor = [...this.members.values()].find((member) => member.role === 'qa');
    if (!auditor) {
      auditor = this.addMember({
        name: 'Auditor',
        role: 'qa',
        title: ROLE_TITLES.qa,
        task: { id: 'qa', title: 'Independent QA audit', description: 'Audit the deliverables against the objective and issue a VERDICT.' },
        isWriter: false,
      });
    }
    if (!auditor) return { verdict: 'UNKNOWN', report: 'Auditor tidak bisa dibuat (batas anggota).', fixes: [], round };
    auditor.output = '';
    try {
      await this.runAgentTurn(auditor, {
        promptText: this.buildQaPrompt(round),
        tools: MEMBER_TOOLS,
        maxTurns: 6,
        phase: 'qa-review',
      });
    } catch (error) {
      if (this.signal?.aborted) throw error;
      if (isBudgetError(error)) throw error;
      this.notice('QA auditor gagal: ' + truncate(error?.message || error, 180));
      return { verdict: 'UNKNOWN', report: 'QA gagal: ' + truncate(error?.message || error, 300), fixes: [], round };
    }
    const report = auditor.output || '(QA tidak menghasilkan laporan)';
    return { verdict: parseVerdict(report), report: truncate(report, 6000), fixes: parseFixLines(report), round };
  }

  applyFixes(fixes, source) {
    const writers = [...this.members.values()].filter((member) => member.isWriter);
    const assignments = new Map();
    for (const fix of fixes || []) {
      const target = String(fix.target || '*').toLowerCase();
      let matched = writers.filter((member) =>
        member.name.toLowerCase() === target
        || member.name.toLowerCase().includes(target)
        || member.title.toLowerCase().includes(target)
        || member.role.toLowerCase() === target);
      if (target === '*' || target === 'semua' || target === 'all' || !matched.length) matched = writers;
      for (const member of matched) {
        if (!assignments.has(member.id)) assignments.set(member.id, []);
        assignments.get(member.id).push(fix.instruction);
      }
    }
    for (const [memberId, instructions] of assignments) {
      const member = this.members.get(memberId);
      if (!member) continue;
      member.inbox.push({ from: source, text: instructions.join('\n') });
      member.finished = false;
      member.status = 'pending';
    }
    this.touch();
    return assignments.size;
  }

  runAcceptanceGate() {
    const checks = [];
    const planChecks = Array.isArray(this.plan?.acceptance) ? this.plan.acceptance : [];
    for (const item of planChecks) {
      if (item.type === 'file') {
        const target = path.resolve(this.cwd, item.path);
        const inside = target === this.cwd || target.startsWith(this.cwd + path.sep);
        let ok = false;
        let evidence = '';
        if (inside) {
          try {
            const stat = statSync(target);
            ok = stat.isFile();
            evidence = ok ? `${item.path} ada` : `${item.path} bukan file`;
            if (ok && item.contains) {
              const text = readFileSync(target, 'utf8');
              ok = text.includes(item.contains);
              evidence = ok ? `${item.path} memuat teks yang diminta` : `${item.path} tidak memuat teks yang diminta`;
            }
          } catch {
            evidence = `${item.path} tidak ditemukan`;
          }
        } else {
          evidence = `${item.path} di luar workspace`;
        }
        checks.push({ check: `file:${item.path}`, ok, evidence });
      } else if (item.type === 'command') {
        const run = this.runCommand(null, item.command);
        const ok = run.exitCode === 0;
        const tail = truncate(String(run.stderr || run.stdout || '').trim(), 240);
        checks.push({ check: `cmd:${truncate(item.command, 160)}`, ok, evidence: `exit ${run.exitCode}${tail ? ' — ' + tail : ''}` });
      }
    }
    if (!checks.length) {
      for (const file of [...this.files].slice(0, 10)) {
        const target = path.resolve(this.cwd, file);
        const inside = target === this.cwd || target.startsWith(this.cwd + path.sep);
        let ok = false;
        try { ok = inside && statSync(target).isFile(); } catch { ok = false; }
        checks.push({ check: `file:${file}`, ok, evidence: ok ? `${file} ada` : `${file} tidak ditemukan` });
      }
    }
    const failed = checks.filter((check) => !check.ok);
    const verdict = !checks.length ? 'UNKNOWN' : failed.length ? 'FAIL' : 'PASS';
    return { verdict, checks, at: Date.now() };
  }

  fallbackSummary() {
    const lines = [];
    lines.push(`Status: ${this.status}; verdict: ${this.verdict || 'UNKNOWN'}.`);
    lines.push(`Tujuan: ${truncate(this.objective, 300)}`);
    const tasks = [...this.members.values()].filter((member) => member.isWriter);
    if (tasks.length) {
      lines.push('Anggota:');
      for (const member of tasks) lines.push(`- ${member.name} (${member.title}): ${truncate(member.output || member.status, 220)}`);
    }
    if (this.files.size) lines.push('File: ' + [...this.files].slice(0, 30).join(', '));
    if (this.qa) lines.push(`QA: ${this.qa.verdict} — ${truncate(this.qa.report, 900)}`);
    if (this.gate) lines.push(`Acceptance gate: ${this.gate.verdict} — ${this.gate.checks.map((check) => `${check.check}: ${check.ok ? 'lulus' : 'gagal'} (${check.evidence})`).join('; ') || 'tidak ada cek'}`);
    if (this.checkpoints.length) lines.push('Checkpoint terakhir: ' + this.checkpoints[this.checkpoints.length - 1].sha.slice(0, 7));
    if (this.githubUrl) lines.push('Repo: ' + this.githubUrl);
    return lines.join('\n');
  }

  async finalSummary() {
    const lead = [...this.members.values()].find((member) => member.role === 'lead');
    const draft = this.fallbackSummary();
    try {
      const prompt = [
        `MISSION:\n${truncate(this.objective, 2500)}`,
        `FINAL STATE DRAFT (authoritative, do not contradict):\n${this.fallbackSummary()}`,
        `USER CONTEXT:\n${truncate(this.chatContext, 800)}`,
        'Write the final report for the user\'s main chat in the user\'s language (Indonesian if the mission is Indonesian). Structure: outcome first, what was produced (files), QA verdict, remaining risks/limits, latest checkpoint sha, repo link if any. Be concise (<= 220 words), honest, no markdown tables.',
      ].join('\n\n');
      const result = await this.complete({
        system: 'You are the Lead of an autonomous swarm writing the final mission report. Report only facts present in the draft; never invent results. Plain text, concise.',
        messages: [createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })],
        tools: [],
        maxTokens: 900,
        purpose: 'summary',
        signal: this.signal,
        onReasoning: (text) => this.setThinking(lead, text),
      });
      this.setThinking(lead, '');
      this.finalSummaryText = (result.text || '').trim() || draft;
    } catch (error) {
      this.finalSummaryText = draft;
    }
  }

  /* ---------------- lifecycle ---------------- */

  async run() {
    try {
      this.status = 'PLANNING';
      this.touch();
      this.warSay(null, `Misi dimulai — ${truncate(this.objective, 400)}`, 'system');
      await this.planMission();
      if (this.signal?.aborted) throw new Error('dibatalkan');
      this.status = 'RUNNING';
      await this.runWaves();
      const lead = [...this.members.values()].find((member) => member.role === 'lead');
      for (let round = 1; round <= this.maxRounds; round++) {
        await this.waitIfPaused();
        if (this.signal?.aborted) throw new Error('dibatalkan');
        this.round = round;
        this.warSay(null, `— Round ${round}/${this.maxRounds}: Lead review —`, 'system');
        this.phase = 'Integrasi & review';
        await this.runLeadReview(round);
        if (this.signal?.aborted) throw new Error('dibatalkan');
        await this.runWaves(); // spawned specialists / pending fixes
        const leadFixes = parseFixLines(lead?.output || '');
        if (leadFixes.length) {
          this.applyFixes(leadFixes, 'Lead');
          this.warSay(null, `Lead meminta ${leadFixes.length} perbaikan.`, 'system');
          await this.runWaves();
          this.checkpoint(`round ${round}: perbaikan dari Lead`);
        }
        this.phase = 'QA & Audit';
        this.warSay(null, `— Round ${round}/${this.maxRounds}: QA audit —`, 'system');
        const preGate = this.runAcceptanceGate();
        let qa;
        let gate;
        if (preGate.verdict === 'FAIL') {
          qa = {
            verdict: 'FAIL',
            report: 'Acceptance gate FAIL sebelum auditor: ' + preGate.checks.filter((check) => !check.ok).map((check) => `${check.check}: ${check.evidence}`).join('; '),
            fixes: [],
            round,
          };
          gate = preGate;
        } else {
          qa = await this.runQa(round);
          gate = this.runAcceptanceGate();
        }
        this.gate = gate;
        const failedWriters = [...this.members.values()].filter((member) => member.isWriter && member.status === 'error');
        let effective;
        if (failedWriters.length) effective = 'FAIL';
        else if (gate.verdict === 'FAIL' || qa.verdict === 'FAIL') effective = 'FAIL';
        else if (gate.verdict === 'PASS') effective = 'PASS';
        else effective = qa.verdict;
        this.qa = { verdict: qa.verdict, report: qa.report, round };
        this.verdict = effective;
        const gateNote = gate.checks.length
          ? ` Gate: ${gate.verdict} (${gate.checks.filter((check) => check.ok).length}/${gate.checks.length} cek lulus).`
          : ' Gate: tidak ada acceptance check.';
        const failedNote = failedWriters.length
          ? ` Agen gagal: ${failedWriters.map((member) => member.name).join(', ')}.`
          : '';
        this.warSay(null, `QA: ${effective}.${gateNote}${failedNote}`, effective === 'PASS' ? 'done' : 'warning');
        if (effective === 'PASS') { this.verdict = 'PASS'; break; }
        if (round >= this.maxRounds) break;
        if (effective === 'UNKNOWN' && !qa.fixes.length) break;
        let fixes = qa.fixes;
        if (!fixes.length) {
          const gateFailures = gate.checks.filter((check) => !check.ok).map((check) => `- ${check.check}: ${check.evidence}`).join('\n');
          fixes = [{ target: '*', instruction: 'QA menemukan masalah. Perbaiki berdasarkan laporan QA berikut:\n' + truncate(qa.report, 2200) + (gateFailures ? '\n\nGagal acceptance gate:\n' + gateFailures : '') }];
        }
        this.applyFixes(fixes, 'QA');
        this.warSay(null, `QA meminta perbaikan (${fixes.length} instruksi).`, 'system');
        await this.runWaves();
        this.checkpoint(`round ${round}: perbaikan dari QA`);
      }
      await this.waitIfPaused();
      this.status = this.verdict === 'PASS' ? 'DONE' : 'NEEDS_REVIEW';
      this.phase = this.verdict === 'PASS' ? 'Selesai' : 'Selesai — perlu verifikasi';
      await this.finalSummary();
      this.warSay(lead || null, truncate(this.finalSummaryText, 1200), 'final');
    } catch (error) {
      this.error = truncate(error?.message || error, 600);
      this.status = this.signal?.aborted ? 'ABORTED' : isBudgetError(error) ? 'NEEDS_REVIEW' : 'ERROR';
      this.phase = isBudgetError(error) ? 'Selesai — anggaran token habis' : 'Gagal';
      this.verdict = this.verdict || 'UNKNOWN';
      this.finalSummaryText = this.fallbackSummary();
      this.warSay(null, `Swarm berhenti: ${this.error}. Ringkasan darurat disusun.`, 'error');
      this.notice('Swarm berhenti: ' + truncate(this.error, 200));
    } finally {
      this.resume();
      this.setThinking(null, '');
      for (const member of this.members.values()) member.status = member.status === 'working' ? 'done' : member.status;
      this.finishedAt = Date.now();
      this.report = this.buildReport();
      this.persistSession();
      store.history.unshift({
        runId: this.runId,
        sessionId: this.sessionId,
        ts: this.finishedAt,
        status: this.status,
        verdict: this.verdict || 'UNKNOWN',
        objective: truncate(this.objective, 400),
        summary: truncate(this.finalSummaryText, 4000),
        files: [...this.files].slice(0, 60),
        members: [...this.members.values()].map((member) => ({ name: member.name, title: member.title, status: member.status })),
        checkpoints: this.checkpoints.slice(-10),
        githubUrl: this.githubUrl || '',
        tokens: this.assay.tokens,
        elapsedMs: this.finishedAt - this.createdAt,
      });
      store.history = store.history.slice(0, 25);
      saveStore();
      if (typeof this.resolveDone === 'function') this.resolveDone(this.report);
    }
  }

  persistSession() {
    try {
      store.sessions[this.sessionId] = { ts: Date.now(), state: this.snapshot() };
      const keys = Object.keys(store.sessions).sort((a, b) => (store.sessions[b].ts || 0) - (store.sessions[a].ts || 0));
      for (const key of keys.slice(8)) delete store.sessions[key];
    } catch (error) {
      console.warn('[ass-swarm-studio] persist failed:', error?.message || error);
    }
  }

  start(objective, chatContext, model, signal) {
    this.objective = objective;
    this.chatContext = chatContext || '';
    this.model = model;
    this.internalAbort = new AbortController();
    const internal = this.internalAbort.signal;
    if (signal) {
      if (typeof AbortSignal.any === 'function') {
        this.signal = AbortSignal.any([signal, internal]);
      } else {
        this.signal = internal;
        if (signal.aborted) this.internalAbort.abort();
        else signal.addEventListener('abort', () => { try { this.internalAbort.abort(); } catch { /* ignore */ } }, { once: true });
      }
    } else {
      this.signal = internal;
    }
    this.envSummary = scanEnvironment(this.cwd);
    this.initGit();
    this.status = 'PLANNING';
    this.phase = 'Plan';
    this.touch();
    this.checkpoint('sebelum misi');
    const done = new Promise((resolve) => { this.resolveDone = resolve; });
    this.donePromise = done;
    this.run().catch((error) => {
      this.error = truncate(error?.message || error, 600);
      this.status = 'ERROR';
      this.report = this.buildReport();
      if (typeof this.resolveDone === 'function') this.resolveDone(this.report);
    });
    return done;
  }

  buildReport() {
    const members = [...this.members.values()].map((member) => ({
      name: member.name,
      title: member.title,
      role: member.role,
      status: member.status,
      task: member.task?.title || '',
      summary: truncate(member.output || '', 900),
      files: member.files.slice(0, 30),
      toolCalls: member.toolCalls,
      turns: member.turns,
    }));
    return {
      ok: this.status === 'DONE',
      status: this.status,
      verdict: this.verdict || 'UNKNOWN',
      missionId: this.runId,
      objective: this.objective,
      summary: truncate(this.finalSummaryText || '', 6000),
      qa: this.qa ? { verdict: this.qa.verdict, round: this.qa.round, report: truncate(this.qa.report, 5000) } : null,
      gate: this.gate || null,
      members,
      files: [...this.files].slice(0, 80),
      checkpoints: this.checkpoints.slice(-10),
      githubUrl: this.githubUrl || '',
      tokens: this.assay.tokens,
      turns: this.assay.turns,
      warRoomMessages: this.messages.length,
      elapsedMs: (this.finishedAt || Date.now()) - this.createdAt,
      error: this.error || null,
      workspace: this.relCwd,
      tabKind: TAB_KIND,
    };
  }

  snapshot() {
    const members = [...this.members.values()].map((member) => ({
      id: member.id,
      name: member.name,
      title: member.title,
      role: member.role,
      status: member.status,
      task: member.task ? { id: member.task.id, title: member.task.title, description: truncate(member.task.description, 500) } : null,
      dependsOn: member.dependsOn || [],
      workspace: member.workspaceRel,
      files: member.files.slice(0, 40),
      toolCalls: member.toolCalls,
      turns: member.turns,
      output: truncate(member.output || '', 1800),
      thinking: truncate(member.thinking || '', 6000),
      thinkingAt: member.thinkingAt,
      activity: (member.activity || []).slice(-12),
      inbox: member.inbox.length,
      isWriter: member.isWriter,
      confidence: member.confidence ?? null,
      artifacts: (member.artifacts || []).slice(0, 30),
      audits: (member.audits || []).slice(-5),
      inboxItems: member.inbox.slice(-6),
      logs: (member.logs || []).slice(-MAX_LOGS),
    }));
    try {
      const status = this.git(['status', '--porcelain', '--', '.']);
      if (status.ok && status.out) {
        for (const line of status.out.split('\n')) {
          const file = line.slice(3).trim();
          if (file) this.files.add(file);
        }
      }
    } catch { /* ignore */ }
    return {
      sessionId: this.sessionId,
      runId: this.runId,
      status: this.status,
      phase: this.phase,
      round: this.round,
      maxRounds: this.maxRounds,
      objective: this.objective,
      chatContext: truncate(this.chatContext, 800),
      verdict: this.verdict || null,
      error: this.error || null,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      finishedAt: this.finishedAt || null,
      paused: Boolean(this.paused),
      model: this.model,
      workspace: this.relCwd,
      projectName: this.projectName,
      assay: {
        agents: members.length,
        busy: members.filter((member) => member.status === 'working').length,
        tokens: this.assay.tokens,
        inputTokens: this.assay.inputTokens,
        outputTokens: this.assay.outputTokens,
        turns: this.assay.turns,
      },
      members,
      plan: this.plan,
      messages: this.messages.slice(-150),
      checkpoints: this.checkpoints.slice(-12),
      lastCheckpoint: this.checkpoints[this.checkpoints.length - 1] || null,
      git: { isRepo: this.gitInfo.isRepo, githubUrl: this.githubUrl || '' },
      qa: this.qa ? { verdict: this.qa.verdict, round: this.qa.round, report: truncate(this.qa.report, 5000) } : null,
      gate: this.gate || null,
      notices: this.notices.slice(-5),
      finalSummary: truncate(this.finalSummaryText || '', 6000),
      report: this.report,
      files: [...this.files].slice(0, 80),
      tabKind: TAB_KIND,
      empty: false,
    };
  }
}

const emptyState = (sessionId, cwd) => ({
  sessionId,
  projectName: cwd ? (path.basename(cwd) || cwd) : '',
  workspace: cwd ? (path.relative(process.cwd(), cwd) || '.') : '.',
  paused: false,
  lastCheckpoint: null,
  empty: true,
  status: 'IDLE',
  phase: 'Belum ada misi',
  assay: { agents: 0, busy: 0, tokens: 0, turns: 0 },
  members: [],
  messages: [],
  checkpoints: [],
  files: [],
  notices: [],
  git: { isRepo: false, githubUrl: '' },
  tabKind: TAB_KIND,
});

/* ------------------------------------------------------------------ */
/* Host model route / context resolution                               */
/* ------------------------------------------------------------------ */

const pickRoute = (selection) => {
  if (!selection || typeof selection !== 'object') return null;
  if (typeof selection.provider === 'string' && selection.provider && typeof selection.model === 'string' && selection.model) {
    const route = { provider: selection.provider, model: selection.model };
    if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort) {
      route.reasoningEffort = selection.reasoningEffort;
    }
    return route;
  }
  for (const key of ['route', 'selection', 'model', 'current']) {
    if (selection[key] && typeof selection[key] === 'object') {
      const nested = pickRoute(selection[key]);
      if (nested) return nested;
    }
  }
  return null;
};

const resolveModelRoute = (ctx, sessionId, exec) => {
  try {
    const route = pickRoute(exec?.agent?.model?.current?.());
    if (route) return route;
  } catch { /* ignore */ }
  try {
    const agents = ctx.get('agents');
    const agent = (typeof agents?.get === 'function' ? agents.get(sessionId) : undefined)
      || (typeof agents?.currentInitiator === 'function' ? agents.currentInitiator() : undefined);
    const route = pickRoute(agent?.options) || pickRoute(agent?.model?.current?.());
    if (route) return route;
  } catch { /* ignore */ }
  try {
    const route = pickRoute(ctx.get('agentDefaultModel')?.currentSelection?.());
    if (route) return route;
  } catch { /* ignore */ }
  throw new Error('ASS: route model LLM sesi tidak ditemukan (pilih default model dulu).');
};

const resolveCwd = (ctx, sessionId) => {
  try {
    const sessions = ctx.get('sessions');
    const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined;
    if (session) {
      try {
        const working = ctx.get('workingDirectory')?.get?.(session);
        if (typeof working === 'string' && working) return working;
      } catch { /* ignore */ }
      const cwd = session.header?.cwd || session.snapshot?.header?.cwd || session.cwd;
      if (typeof cwd === 'string' && cwd) return cwd;
    }
  } catch { /* ignore */ }
  return process.cwd();
};

const findSessionIdFromExec = (ctx, exec, sessionId) => {
  if (typeof sessionId === 'string' && sessionId) return sessionId;
  const initiator = exec?.agent || ctx.get('agents')?.currentInitiator?.();
  return initiator?.session?.id || initiator?.id || null;
};

/* ------------------------------------------------------------------ */
/* Plugin apply                                                        */
/* ------------------------------------------------------------------ */

export function apply(ctx) {
  ctx.inject(['tools'], (sctx) => {
    sctx.effect(() => sctx.tools.register({
      name: 'run_autonomous_swarm_studio',
      description: 'Launch an autonomous multi-agent swarm (Autonomous Swarm Studio) on a mission. The swarm plans with a Lead, runs specialist agents in parallel in the user\'s project workspace (file read/write/list and terminal tools, sandboxed to the project root) with a War Room shown automatically in the DSH right sidebar, checkpoints git before/after waves, lets the user pause/resume or send manual instructions from the panel, supports emergency git rollback, and finishes with an evidence-based independent QA audit. Domain-agnostic: use it for multi-step tasks that benefit from team collaboration, parallel independent workstreams, peer review, and verified results. Consider this tool ONLY when the user explicitly asks for a swarm/team/ASS or when the task clearly matches the provided user context; do not call it for simple single-step tasks. Returns the final mission report (status, QA verdict, summary, files, checkpoints).',
      parameters: {
        type: 'object',
        properties: {
          mission_objective: { type: 'string', description: 'The full mission objective. Be specific: goal, constraints, acceptance criteria, and expected deliverables.' },
          context_from_chat: { type: 'string', description: 'Relevant context from the current chat (requirements, decisions, snippets) that agents cannot see.' },
        },
        required: ['mission_objective'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render(args, value) {
          if (!value || typeof value !== 'object') return [{ type: 'text', text: 'ASS selesai tanpa laporan.' }];
          const lines = [];
          lines.push(`Mission ID: ${value.missionId || '-'}`);
          lines.push(`Status: ${value.status || '-'} | QA verdict: ${value.verdict || 'UNKNOWN'} | Tokens: ${value.tokens ?? 0} | Turn: ${value.turns ?? 0}`);
          lines.push('');
          lines.push('Final summary:');
          lines.push(value.summary || '(kosong)');
          if (value.files?.length) lines.push('\nFiles: ' + value.files.slice(0, 40).join(', '));
          if (value.qa?.report) lines.push('\nQA report:\n' + truncate(value.qa.report, 2500));
          if (value.checkpoints?.length) lines.push('\nCheckpoints: ' + value.checkpoints.slice(-3).map((cp) => `${cp.sha.slice(0, 7)} (${cp.label})`).join('; '));
          if (value.githubUrl) lines.push('GitHub: ' + value.githubUrl);
          if (value.error) lines.push('\nError: ' + value.error);
          lines.push('\nWar Room & rollback: buka tab ASS di right sidebar DSH (terbuka otomatis saat misi dimulai).');
          return [{ type: 'text', text: truncate(lines.join('\n'), 6000) }];
        },
      },
      host: 'independent',
      async execute(args, exec) {
        const input = args && typeof args === 'object' ? args : {};
        const objective = String(input.mission_objective ?? '').trim();
        if (!objective) throw new Error('ASS: mission_objective wajib diisi');
        const sessionId = findSessionIdFromExec(ctx, exec);
        if (!sessionId) throw new Error('ASS: sesi panggilan tidak ditemukan');
        const existing = engines.get(sessionId);
        if (existing && ['PLANNING', 'RUNNING'].includes(existing.status)) {
          throw new Error(`ASS: masih ada misi aktif (${existing.runId}) untuk sesi ini; tunggu selesai sebelum memulai misi baru.`);
        }
        const cwd = resolveCwd(ctx, sessionId);
        assertDiskSpace(cwd);
        const model = resolveModelRoute(ctx, sessionId, exec);
        assertDiskSpace(cwd);
        const engine = new SwarmEngine(ctx, sessionId, cwd);
        engines.set(sessionId, engine);
        return engine.start(objective, String(input.context_from_chat ?? ''), model, exec?.signal);
      },
    }));
  });

  ctx.inject(['webServer'], (sctx) => {
    sctx.effect(() => sctx.webServer.register({
      kind: 'exact',
      path: '/ass/state',
      auth: 'anonymous',
      resource: async (request) => {
        if (!localSameOrigin(request)) return new Response('forbidden', { status: 403 });
        if (request.method !== 'GET') return jsonResponse({ ok: false, error: 'method not allowed' }, 405);
        const sessionId = new URL(request.url, 'http://local').searchParams.get('sessionId') || '';
        if (!sessionId) return jsonResponse({ ok: false, error: 'sessionId required' }, 400);
        const engine = engines.get(sessionId);
        if (engine) return jsonResponse({ ok: true, state: engine.snapshot() });
        const fresh = loadStore();
        const stored = fresh.sessions[sessionId] || store.sessions[sessionId];
        return jsonResponse({ ok: true, state: stored?.state || emptyState(sessionId, resolveCwd(ctx, sessionId)), history: fresh.history.filter((item) => item.sessionId === sessionId).slice(0, 8) });
      },
    }));
    sctx.effect(() => sctx.webServer.register({
      kind: 'exact',
      path: '/ass/control',
      auth: 'anonymous',
      async handler(req, res) {
        if (!localSameOriginNode(req)) return sendJsonNode(res, { ok: false, error: 'forbidden' }, 403);
        if (req.method !== 'POST') return sendJsonNode(res, { ok: false, error: 'method not allowed' }, 405);
        try {
          const body = await readNodeBody(req);
          const sessionId = String(body.sessionId || '').trim();
          if (!sessionId) return sendJsonNode(res, { ok: false, error: 'sessionId required' }, 400);
          const action = String(body.action || '').trim();
          const engine = engines.get(sessionId);
          const active = Boolean(engine && ['PLANNING', 'RUNNING'].includes(engine.status));
          if (action === 'pause') {
            if (!engine) return sendJsonNode(res, { ok: false, error: 'tidak ada misi untuk sesi ini' }, 404);
            engine.pause();
            return sendJsonNode(res, { ok: true, paused: true, state: engine.snapshot() });
          }
          if (action === 'resume') {
            if (!engine) return sendJsonNode(res, { ok: false, error: 'tidak ada misi untuk sesi ini' }, 404);
            engine.resume();
            return sendJsonNode(res, { ok: true, paused: false, state: engine.snapshot() });
          }
          if (action === 'message') {
            const text = String(body.text || '').trim();
            if (!text) return sendJsonNode(res, { ok: false, error: 'text required' }, 400);
            if (!active) return sendJsonNode(res, { ok: false, error: 'tidak ada misi aktif; gunakan action=launch untuk memulai' }, 409);
            engine.manualMessage(text);
            return sendJsonNode(res, { ok: true, state: engine.snapshot() });
          }
          if (action === 'launch') {
            const objective = String(body.objective || '').trim();
            if (!objective) return sendJsonNode(res, { ok: false, error: 'objective required' }, 400);
            if (active) return sendJsonNode(res, { ok: false, error: 'masih ada misi aktif untuk sesi ini' }, 409);
            const cwd = resolveCwd(ctx, sessionId);
            const model = resolveModelRoute(ctx, sessionId, null);
            const created = new SwarmEngine(ctx, sessionId, cwd);
            engines.set(sessionId, created);
            created.start(objective, String(body.context || ''), model, null);
            return sendJsonNode(res, { ok: true, runId: created.runId, state: created.snapshot() });
          }
          return sendJsonNode(res, { ok: false, error: 'action tidak dikenal (pause|resume|message|launch)' }, 400);
        } catch (error) {
          return sendJsonNode(res, { ok: false, error: truncate(error?.message || error, 300) }, 400);
        }
      },
    }));
    sctx.effect(() => sctx.webServer.register({
      kind: 'exact',
      path: '/ass/rollback',
      auth: 'anonymous',
      async handler(req, res) {
        if (!localSameOriginNode(req)) return sendJsonNode(res, { ok: false, error: 'forbidden' }, 403);
        if (req.method !== 'POST') return sendJsonNode(res, { ok: false, error: 'method not allowed' }, 405);
        try {
          const body = await readNodeBody(req);
          const sessionId = String(body.sessionId || '');
          const engine = engines.get(sessionId);
          if (!engine) return sendJsonNode(res, { ok: false, error: 'tidak ada misi untuk sesi ini' }, 404);
          if (['PLANNING', 'RUNNING'].includes(engine.status)) {
            // Emergency rollback: abort all active agents first, then restore the checkpoint.
            engine.abort('rollback darurat');
            if (engine.donePromise) {
              await Promise.race([
                engine.donePromise.catch(() => {}),
                new Promise((resolve) => setTimeout(resolve, 12000)),
              ]);
            }
            if (['PLANNING', 'RUNNING'].includes(engine.status)) {
              return sendJsonNode(res, { ok: false, error: 'agen belum berhenti dalam 12 detik; rollback dibatalkan, coba lagi' }, 504);
            }
          }
          const result = engine.rollback(String(body.sha || ''));
          if (result.ok) engine.persistSession();
          return sendJsonNode(res, result, result.ok ? 200 : 400);
        } catch (error) {
          return sendJsonNode(res, { ok: false, error: truncate(error?.message || error, 300) }, 400);
        }
      },
    }));
  });
}
