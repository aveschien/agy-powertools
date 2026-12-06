import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { cachedSystemProxyUrls, hasProxyEnv, resolveEffectiveProxyConfig } from './proxy.mjs';
import { manageWorkerTermination } from './worker-process.mjs';

export const CLAUDE_BINARY_CACHE_TTL_MS = 120_000;
export const CLAUDE_MODELS_CACHE_TTL_MS = 120_000;
export const CLAUDE_DEGRADED_CACHE_TTL_MS = 20_000;
export const CLAUDE_MAX_CONCURRENT_WORKERS = 2;
export const CLAUDE_SUPPORTED_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

const CLAUDE_PROBE_TIMEOUT_MS = 3_000;
const CLAUDE_AUTH_TIMEOUT_MS = 3_500;
const CLAUDE_SHUTDOWN_GRACE_MS = 300;
const MAX_PROBE_BYTES = 256 * 1024;
const MAX_JSON_FILE_BYTES = 8 * 1024 * 1024;
const MAX_NDJSON_LINE_CHARS = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES_COUNT = 16;
const MAX_TOOL_OUTPUT_PREVIEW_CHARS = 12 * 1024;
const MAX_THINKING_CHARS = 24 * 1024;
const MAX_STEP_TEXT_CHARS = 64 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;
const STREAM_EMIT_THROTTLE_MS = 500;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SAFE_CLAUDE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/\[\]@-]{0,199}$/;
const SAFE_CLAUDE_SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEMVER_RE = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/;
const WINDOWS_DEVICE_RE = /^(?:\\\\|\/\/)[.?](?:\\|\/)/;

const STANDARD_CLAUDE_ALIASES = Object.freeze([
  { model: 'sonnet', displayName: 'Sonnet', description: 'Claude Sonnet alias (balanced coding & speed)' },
  { model: 'opus', displayName: 'Opus', description: 'Claude Opus alias (deep reasoning & architecture)' },
  { model: 'fable', displayName: 'Fable', description: 'Claude Fable alias (long-horizon complex engineering)' },
  { model: 'haiku', displayName: 'Haiku', description: 'Claude Haiku alias (fast lightweight tasks)' },
  { model: 'opusplan', displayName: 'OpusPlan', description: 'Opus planning with Sonnet execution' }
]);

const binaryCache = new Map();
const catalogCache = new Map();
let cachedWindowsGitBash = null;

export function clearClaudeCaches() {
  binaryCache.clear();
  catalogCache.clear();
  cachedWindowsGitBash = null;
}

function makeCodedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Operation aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function truncateText(value, maxChars) {
  const str = typeof value === 'string' ? value : String(value ?? '');
  if (str.length <= maxChars) return str;
  return str.slice(0, maxChars);
}

function redactSecretsAndCredentials(value) {
  return String(value ?? '')
    .replace(/((?:https?|socks5h?):\/\/)[^/?#\s]*@/gi, '$1***@')
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, 'sk-ant-***');
}

export function isValidClaudeModel(model) {
  if (typeof model !== 'string') return false;
  const trimmed = model.trim();
  return Boolean(trimmed)
    && trimmed.length <= 200
    && !trimmed.startsWith('-')
    && !CONTROL_CHARS_RE.test(trimmed)
    && SAFE_CLAUDE_MODEL_RE.test(trimmed);
}

export function isValidClaudeEffort(effort) {
  if (typeof effort !== 'string') return false;
  return CLAUDE_SUPPORTED_EFFORTS.includes(effort.trim());
}

export function isValidClaudeSessionId(sessionId) {
  if (typeof sessionId !== 'string') return false;
  return SAFE_CLAUDE_SESSION_UUID_RE.test(sessionId.trim());
}

export function inferClaudeContextWindowLimit(model = '') {
  const raw = typeof model === 'string' ? model.trim() : String(model ?? '').trim();
  if (!raw) return 200_000;
  const slug = raw.includes('::') ? raw.slice(raw.lastIndexOf('::') + 2).trim() : raw;
  const m = slug.toLowerCase();
  if (!m) return 200_000;
  if (/\[1m\]|(?:^|[-_.:/])1m(?:$|[-_.:/])/.test(m)) return 1_000_000;
  return 200_000;
}

function safeExists(existsFn, targetPath) {
  if (!targetPath) return false;
  try {
    return Boolean(existsFn(targetPath));
  } catch {
    return false;
  }
}

export function isClaudeDesktopGuiPath(binPath) {
  const normalized = String(binPath || '').replaceAll('\\', '/').toLowerCase();
  if (!normalized) return false;
  return normalized.includes('/anthropicclaude/')
    || normalized.includes('/claude.app/contents/macos/')
    || normalized.includes('/programs/anthropicclaude/')
    || (/\/programs\/claude\/claude\.exe$/.test(normalized) && !normalized.includes('claude-code'));
}

function resolveClaudeConfigDir({ home = homedir(), env = process.env } = {}) {
  const fromEnv = typeof env?.CLAUDE_CONFIG_DIR === 'string' ? env.CLAUDE_CONFIG_DIR.trim() : '';
  if (fromEnv && !CONTROL_CHARS_RE.test(fromEnv)) return fromEnv;
  return join(home, '.claude');
}

function resolveClaudeGlobalJsonPath({ home = homedir(), env = process.env, existsFn = existsSync } = {}) {
  const fromEnv = typeof env?.CLAUDE_CONFIG_DIR === 'string' ? env.CLAUDE_CONFIG_DIR.trim() : '';
  if (fromEnv && !CONTROL_CHARS_RE.test(fromEnv)) {
    const scoped = join(fromEnv, '.claude.json');
    if (safeExists(existsFn, scoped)) return scoped;
  }
  return join(home, '.claude.json');
}

function buildCacheKey({ platform = process.platform, arch = process.arch, home = homedir(), env = process.env } = {}) {
  const pathVal = env?.PATH || env?.Path || '';
  const localAppData = env?.LOCALAPPDATA || '';
  const appData = env?.APPDATA || '';
  const claudeConfigDir = env?.CLAUDE_CONFIG_DIR || '';
  return `${platform}\0${arch}\0${home}\0${claudeConfigDir}\0${localAppData}\0${appData}\0${pathVal}`;
}

function detectWindowsGitBashPath({ home = homedir(), env = process.env, existsFn = existsSync } = {}) {
  const existing = typeof env?.CLAUDE_CODE_GIT_BASH_PATH === 'string'
    ? env.CLAUDE_CODE_GIT_BASH_PATH.trim()
    : '';
  if (existing && !CONTROL_CHARS_RE.test(existing) && safeExists(existsFn, existing)) {
    return existing;
  }
  if (existsFn === existsSync && safeExists(existsFn, cachedWindowsGitBash)) {
    return cachedWindowsGitBash;
  }

  const programFiles = env?.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env?.['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = env?.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const candidates = [
    join(programFiles, 'Git', 'bin', 'bash.exe'),
    join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
    join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'),
    join(programFilesX86, 'Git', 'bin', 'bash.exe'),
    join(home, 'scoop', 'apps', 'git', 'current', 'bin', 'bash.exe'),
    'D:\\Git\\bin\\bash.exe',
    'C:\\Git\\bin\\bash.exe'
  ];

  const rawPath = env?.PATH || env?.Path || '';
  for (const entry of String(rawPath).split(';')) {
    const clean = entry.trim().replace(/^"+|"+$/g, '');
    if (!clean) continue;
    const lower = clean.replaceAll('/', '\\').toLowerCase();
    if (lower.endsWith('\\git\\cmd') || lower.endsWith('\\git\\bin') || lower.endsWith('\\git\\mingw64\\bin')) {
      const gitRoot = lower.endsWith('\\mingw64\\bin')
        ? win32.dirname(win32.dirname(clean))
        : win32.dirname(clean);
      candidates.unshift(win32.join(gitRoot, 'bin', 'bash.exe'));
    }
  }

  for (const cand of candidates) {
    if (safeExists(existsFn, cand)) {
      if (existsFn === existsSync) cachedWindowsGitBash = cand;
      return cand;
    }
  }
  return '';
}

const STRIPPED_PARENT_ENV_KEYS = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'CLAUDE_CODE_SIMPLE',
  'CLAUDE_CODE_SAFE_MODE'
]);

export async function buildClaudeChildEnv(baseEnv = process.env, options = {}) {
  return resolveClaudeChildEnv(baseEnv, options);
}

function resolveClaudeChildEnv(baseEnv, {
  home = homedir(),
  platform = process.platform,
  existsFn = existsSync,
  stripEnvApiKey = false,
  readSystemProxies
} = {}) {
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    const upper = key.toUpperCase();
    if (STRIPPED_PARENT_ENV_KEYS.has(upper)) continue;
    if (stripEnvApiKey && (upper === 'ANTHROPIC_API_KEY' || upper === 'ANTHROPIC_AUTH_TOKEN')) {
      continue;
    }
    out[key] = String(value);
  }
  out.NO_COLOR = '1';

  if (platform === 'win32') {
    const gitBash = detectWindowsGitBashPath({ home, env: out, existsFn });
    if (gitBash) out.CLAUDE_CODE_GIT_BASH_PATH = gitBash;
    else delete out.CLAUDE_CODE_GIT_BASH_PATH;
  }

  if (hasProxyEnv(out)) return out;
  const config = resolveEffectiveProxyConfig({ home, env: out });
  const applyProxy = proxyUrl => {
    if (!proxyUrl) return out;
    if (/^socks5h?:/.test(proxyUrl)) out.ALL_PROXY = proxyUrl;
    else out.HTTPS_PROXY = out.HTTP_PROXY = proxyUrl;
    out.NO_PROXY = config.bypass;
    if (Object.hasOwn(out, 'no_proxy')) out.no_proxy = config.bypass;
    return out;
  };
  if (config.proxyUrl) return applyProxy(config.proxyUrl);
  const urls = cachedSystemProxyUrls(readSystemProxies);
  return Array.isArray(urls) ? applyProxy(urls[0]) : urls.then(([url]) => applyProxy(url));
}

function parseClaudeVersionOutput(stdout, stderr) {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  if (!/\bclaude\s+code\b/i.test(combined)) return { valid: false, version: '' };
  const lines = combined.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const match = SEMVER_RE.exec(lines[0]);
  if (!match) return { valid: false, version: '' };
  return { valid: true, version: match[0] };
}

function execProcess(cmd, args, { env = process.env, cwd, timeoutMs = CLAUDE_PROBE_TIMEOUT_MS, maxBytes = MAX_PROBE_BYTES, spawnFn = spawn } = {}) {
  return new Promise(resolvePromise => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    let killTimer = null;

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise(result);
    };

    let child;
    try {
      child = spawnFn(cmd, args, {
        ...(cwd ? { cwd } : {}),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false
      });
    } catch (err) {
      finish({
        ok: false,
        exitCode: -1,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: err?.message || String(err),
        ...(typeof err?.code === 'string' && err.code ? { errorCode: err.code } : {})
      });
      return;
    }

    const terminate = () => {
      if (!child || child.killed || child.exitCode !== null) return;
      try { child.kill('SIGTERM'); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try { child.kill('SIGKILL'); } catch {}
          }
        }, CLAUDE_SHUTDOWN_GRACE_MS);
        killTimer.unref?.();
      }
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      timer.unref?.();
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (stdout.length < maxBytes) stdout += chunk.slice(0, maxBytes - stdout.length);
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length);
      });
    }

    child.once('error', err => {
      finish({
        ok: false,
        exitCode: -1,
        stdout,
        stderr,
        timedOut,
        error: err?.message || String(err),
        ...(typeof err?.code === 'string' && err.code ? { errorCode: err.code } : {})
      });
    });

    child.once('close', code => {
      const exitCode = typeof code === 'number' ? code : -1;
      finish({
        ok: !timedOut && exitCode === 0,
        exitCode,
        stdout,
        stderr,
        timedOut,
        error: timedOut ? `Timed out after ${timeoutMs}ms` : ''
      });
    });
  });
}

function addWindowsNpmClaudeCandidates(baseDir, { arch = process.arch, fromPath = false, nodePath = process.execPath, addCandidate }) {
  if (!baseDir) return;
  const archOrder = arch === 'arm64' ? ['win32-arm64', 'win32-x64'] : ['win32-x64', 'win32-arm64'];
  // 1. Primary bundled native binary inside @anthropic-ai/claude-code/bin/claude.exe
  addCandidate({
    path: join(baseDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    cliJsPath: '',
    source: 'claude-npm',
    fromPath,
    checkExists: true
  });
  // 2. Optional platform-specific vendor packages (@anthropic-ai/claude-code-win32-x64 / arm64)
  for (const suffix of archOrder) {
    const pkg = `claude-code-${suffix}`;
    for (const rel of [
      join(baseDir, 'node_modules', '@anthropic-ai', 'claude-code', 'node_modules', '@anthropic-ai', pkg, 'claude.exe'),
      join(baseDir, 'node_modules', '@anthropic-ai', pkg, 'claude.exe'),
      join(baseDir, 'node_modules', '@anthropic-ai', 'claude-code', 'vendor', suffix, 'claude.exe')
    ]) {
      addCandidate({ path: rel, cliJsPath: '', source: 'claude-npm', fromPath, checkExists: true });
    }
  }
  // 3. Pure JS CLI fallback (cli.js executed via Node >= 22.13)
  if (nodePath && !CONTROL_CHARS_RE.test(nodePath)) {
    addCandidate({
      path: nodePath,
      cliJsPath: join(baseDir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
      source: 'claude-npm-js',
      fromPath,
      checkExists: true
    });
  }
}

function collectPosixVersionManagerBins(home, readdirFn = readdirSync) {
  const found = [];
  const scanSorted = (rootDir, subPathParts) => {
    try {
      const entries = readdirFn(rootDir, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => e.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const name of entries.slice(0, 6)) {
        found.push(join(rootDir, name, ...subPathParts));
      }
    } catch {}
  };
  scanSorted(join(home, '.nvm', 'versions', 'node'), ['bin', 'claude']);
  scanSorted(join(home, '.local', 'share', 'fnm', 'node-versions'), ['installation', 'bin', 'claude']);
  scanSorted(join(home, 'Library', 'Application Support', 'fnm', 'node-versions'), ['installation', 'bin', 'claude']);
  return found;
}

export async function detectClaudeBinary(opts = {}) {
  const {
    force = false,
    home = homedir(),
    env = process.env,
    platform = process.platform,
    arch = process.arch,
    nodePath = process.execPath,
    existsFn = existsSync,
    readdirFn = readdirSync,
    execFn = execProcess,
    spawnFn = spawn,
    now = () => Date.now()
  } = opts;

  const cacheKey = buildCacheKey({ platform, arch, home, env });
  if (!force) {
    const cached = binaryCache.get(cacheKey);
    if (cached && now() - cached.at < CLAUDE_BINARY_CACHE_TTL_MS) {
      return { ...cached.value };
    }
  }

  const claudeConfigDir = resolveClaudeConfigDir({ home, env });
  const hasClaudeHome = safeExists(existsFn, claudeConfigDir);
  const childEnv = await buildClaudeChildEnv(env, { home, platform, existsFn });
  const runCmd = (cmd, args, cmdOpts = {}) => execFn(cmd, args, {
    env: childEnv,
    spawnFn,
    ...cmdOpts
  });

  const candidates = [];
  const seen = new Set();
  const isDesktopCandidate = binPath => {
    let realPath;
    try { realPath = realpathSync(binPath); } catch {}
    return isClaudeDesktopGuiPath(binPath) || isClaudeDesktopGuiPath(realPath);
  };
  const addCandidate = ({ path: binPath, cliJsPath = '', source = 'claude-cli', fromPath = false, checkExists = false }) => {
    const trimmed = typeof binPath === 'string' ? binPath.trim() : '';
    const cleanJs = typeof cliJsPath === 'string' ? cliJsPath.trim() : '';
    if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || CONTROL_CHARS_RE.test(cleanJs)) return;
    if (isDesktopCandidate(trimmed)) return;
    const rawKey = cleanJs ? `${trimmed}::${cleanJs}` : trimmed;
    const dedupKey = platform === 'win32' ? rawKey.toLowerCase() : rawKey;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    candidates.push({ path: trimmed, cliJsPath: cleanJs, source, fromPath, checkExists });
  };

  const probeCandidate = async cand => {
    if (cand.checkExists) {
      const targetToCheck = cand.cliJsPath || cand.path;
      if (!safeExists(existsFn, targetToCheck)) return null;
      if (cand.cliJsPath && !safeExists(existsFn, cand.path)) return null;
    }
    const probeArgs = cand.cliJsPath ? [cand.cliJsPath, '--version'] : ['--version'];
    const probe = await runCmd(cand.path, probeArgs, { timeoutMs: CLAUDE_PROBE_TIMEOUT_MS });
    if (probe && probe.ok === true && probe.exitCode === 0) {
      const parsedVer = parseClaudeVersionOutput(probe.stdout, probe.stderr);
      if (parsedVer.valid && parsedVer.version) {
        const detected = {
          available: true,
          path: cand.path,
          ...(cand.cliJsPath ? { cliJsPath: cand.cliJsPath } : {}),
          version: parsedVer.version,
          source: cand.source,
          fromPath: Boolean(cand.fromPath),
          hasClaudeHome
        };
        binaryCache.set(cacheKey, { at: now(), value: detected });
        return { ...detected };
      }
    }
    return null;
  };

  if (platform === 'win32') {
    const whereRes = await runCmd('where.exe', ['claude'], { timeoutMs: CLAUDE_PROBE_TIMEOUT_MS });
    if (whereRes?.ok && whereRes.stdout) {
      const lines = whereRes.stdout
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean);
      lines.sort((a, b) => {
        const aExe = a.toLowerCase().endsWith('.exe') ? 0 : 1;
        const bExe = b.toLowerCase().endsWith('.exe') ? 0 : 1;
        return aExe - bExe;
      });
      for (const line of lines) {
        const lower = line.toLowerCase();
        if (lower.endsWith('.exe') || lower.endsWith('.com')) {
          addCandidate({ path: line, source: 'claude-native', fromPath: true, checkExists: false });
          continue;
        }
        if (isDesktopCandidate(line)) continue;
        const shimDir = line.includes('\\') ? win32.dirname(line) : dirname(line);
        addWindowsNpmClaudeCandidates(shimDir, { arch, fromPath: true, nodePath, addCandidate });
        // Support pnpm global layout (<pnpmHome>/global/5/...)
        addWindowsNpmClaudeCandidates(join(shimDir, 'global', '5'), { arch, fromPath: true, nodePath, addCandidate });
      }
      while (candidates.length) {
        const hit = await probeCandidate(candidates.shift());
        if (hit) return hit;
      }
    }

    const localAppData = (typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim())
      ? env.LOCALAPPDATA.trim()
      : join(home, 'AppData', 'Local');
    const appData = (typeof env?.APPDATA === 'string' && env.APPDATA.trim())
      ? env.APPDATA.trim()
      : join(home, 'AppData', 'Roaming');

    for (const nativeWinPath of [
      join(home, '.local', 'bin', 'claude.exe'),
      join(home, '.claude', 'local', 'claude.exe'),
      join(localAppData, 'Claude', 'bin', 'claude.exe'),
      join(localAppData, 'Programs', 'claude-code', 'claude.exe'),
      join(localAppData, 'Microsoft', 'WinGet', 'Links', 'claude.exe'),
      join(home, 'scoop', 'shims', 'claude.exe'),
      join(home, '.volta', 'bin', 'claude.exe'),
      join(home, '.bun', 'bin', 'claude.exe')
    ]) {
      addCandidate({ path: nativeWinPath, source: 'claude-native', fromPath: false, checkExists: true });
    }
    addWindowsNpmClaudeCandidates(join(appData, 'npm'), { arch, fromPath: false, nodePath, addCandidate });
    addWindowsNpmClaudeCandidates(join(localAppData, 'pnpm', 'global', '5'), { arch, fromPath: false, nodePath, addCandidate });
  } else {
    const whichRes = await runCmd('which', ['claude'], { timeoutMs: CLAUDE_PROBE_TIMEOUT_MS });
    if (whichRes?.ok && whichRes.stdout) {
      const lines = whichRes.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (const line of lines) {
        addCandidate({ path: line, source: 'claude-cli', fromPath: true, checkExists: false });
      }
    }

    const posixFallbacks = [
      join(home, '.local', 'bin', 'claude'),
      join(home, '.claude', 'local', 'claude'),
      ...(platform === 'darwin' ? ['/opt/homebrew/bin/claude', '/usr/local/bin/claude'] : ['/usr/local/bin/claude', '/usr/bin/claude']),
      join(home, '.volta', 'bin', 'claude'),
      join(home, '.bun', 'bin', 'claude'),
      join(home, '.npm-global', 'bin', 'claude'),
      join(home, '.local', 'share', 'pnpm', 'claude'),
      ...collectPosixVersionManagerBins(home, readdirFn)
    ];
    for (const p of posixFallbacks) {
      addCandidate({ path: p, source: 'claude-cli', fromPath: false, checkExists: true });
    }
  }

  for (const cand of candidates) {
    const hit = await probeCandidate(cand);
    if (hit) return hit;
  }

  const unavailable = {
    available: false,
    path: '',
    version: '',
    source: '',
    fromPath: false,
    hasClaudeHome
  };
  binaryCache.set(cacheKey, { at: now(), value: unavailable });
  return { ...unavailable };
}

function readSafeJsonFile(filePath, { existsFn = existsSync, readFileFn = readFileSync, statFn = statSync } = {}) {
  if (!safeExists(existsFn, filePath)) return null;
  try {
    if (readFileFn === readFileSync || typeof statFn === 'function') {
      const st = statFn(filePath);
      if (!st.isFile() || st.size > MAX_JSON_FILE_BYTES) return null;
    }
    let raw = String(readFileFn(filePath, 'utf8') || '');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    if (Buffer.byteLength(raw, 'utf8') > MAX_JSON_FILE_BYTES) return null;
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
  } catch {
    return null;
  }
}

export function readClaudeConfigDefaults({
  home = homedir(),
  env = process.env,
  existsFn = existsSync,
  readFileFn = readFileSync,
  statFn = statSync
} = {}) {
  const result = {
    model: '',
    reasoningEffort: '',
    additionalModels: []
  };

  const settingsPath = join(resolveClaudeConfigDir({ home, env }), 'settings.json');
  const settingsObj = readSafeJsonFile(settingsPath, { existsFn, readFileFn, statFn });
  if (settingsObj) {
    const rawModel = typeof settingsObj.model === 'string' ? settingsObj.model.trim() : '';
    if (isValidClaudeModel(rawModel)) {
      result.model = rawModel;
    }
    const rawEffort = typeof settingsObj.effortLevel === 'string' ? settingsObj.effortLevel.trim() : '';
    if (isValidClaudeEffort(rawEffort)) {
      result.reasoningEffort = rawEffort;
    }
  }

  const globalJsonPath = resolveClaudeGlobalJsonPath({ home, env, existsFn });
  const globalObj = readSafeJsonFile(globalJsonPath, { existsFn, readFileFn, statFn });
  if (globalObj && Array.isArray(globalObj.additionalModelOptionsCache)) {
    const seen = new Set();
    for (const item of globalObj.additionalModelOptionsCache) {
      if (!item || typeof item !== 'object') continue;
      const slug = typeof item.value === 'string' ? item.value.trim() : '';
      if (!isValidClaudeModel(slug) || seen.has(slug)) continue;
      seen.add(slug);
      const displayName = typeof item.label === 'string' && item.label.trim()
        ? item.label.trim().slice(0, 80)
        : slug;
      const description = typeof item.description === 'string'
        ? item.description.replace(/\s*[\u00B7\u2022\u2027\u30FB]\s*/g, ' / ').trim().slice(0, 200)
        : '';
      result.additionalModels.push({
        model: slug,
        displayName,
        description
      });
    }
  }

  return result;
}

export async function queryClaudeAuthStatus({
  binPath,
  cliJsPath = '',
  env = process.env,
  home = homedir(),
  platform = process.platform,
  existsFn = existsSync,
  execFn = execProcess,
  spawnFn = spawn,
  timeoutMs = CLAUDE_AUTH_TIMEOUT_MS
} = {}) {
  const fallback = {
    checked: false,
    loggedIn: null,
    authMethod: '',
    apiProvider: 'firstParty',
    subscriptionType: ''
  };
  if (!binPath) return fallback;
  const childEnv = await buildClaudeChildEnv(env, { home, platform, existsFn });
  const args = [...(cliJsPath ? [cliJsPath] : []), 'auth', 'status', '--json'];
  const res = await execFn(binPath, args, { env: childEnv, spawnFn, timeoutMs });
  const rawText = String(res?.stdout || '').trim();
  if (!rawText) return fallback;
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object') return fallback;
    return {
      checked: true,
      loggedIn: typeof parsed.loggedIn === 'boolean' ? parsed.loggedIn : null,
      authMethod: typeof parsed.authMethod === 'string' ? parsed.authMethod.trim().slice(0, 40) : '',
      apiProvider: typeof parsed.apiProvider === 'string' ? parsed.apiProvider.trim().slice(0, 40) : 'firstParty',
      subscriptionType: typeof parsed.subscriptionType === 'string' ? parsed.subscriptionType.trim().slice(0, 40) : ''
    };
  } catch {
    return fallback;
  }
}

function buildSupportedEffortObjects() {
  return CLAUDE_SUPPORTED_EFFORTS.map(effort => ({ reasoningEffort: effort, description: '' }));
}

export async function listClaudeModels(opts = {}) {
  const {
    force = false,
    home = homedir(),
    env = process.env,
    platform = process.platform,
    arch = process.arch,
    existsFn = existsSync,
    readdirFn = readdirSync,
    readFileFn = readFileSync,
    statFn = statSync,
    execFn = execProcess,
    spawnFn = spawn,
    detectFn,
    authFn,
    now = () => Date.now()
  } = opts;

  const cacheKey = buildCacheKey({ platform, arch, home, env });
  if (!force) {
    const cached = catalogCache.get(cacheKey);
    const ttl = cached?.ttlMs || CLAUDE_MODELS_CACHE_TTL_MS;
    if (cached && now() - cached.at < ttl) {
      return structuredClone(cached.value);
    }
  }

  const detected = typeof detectFn === 'function'
    ? await detectFn({ force, home, env, platform, arch, existsFn, readdirFn, execFn, spawnFn, now })
    : await detectClaudeBinary({ force, home, env, platform, arch, existsFn, readdirFn, execFn, spawnFn, now });

  if (!detected?.available) {
    const unavailable = {
      available: false,
      path: '',
      cliJsPath: '',
      version: '',
      source: '',
      fromPath: false,
      hasClaudeHome: Boolean(detected?.hasClaudeHome),
      loggedIn: false,
      authMethod: 'none',
      apiProvider: 'firstParty',
      subscriptionType: '',
      defaultModel: '',
      defaultEffort: '',
      defaultContextWindow: null,
      models: []
    };
    catalogCache.set(cacheKey, { at: now(), ttlMs: CLAUDE_DEGRADED_CACHE_TTL_MS, value: unavailable });
    return structuredClone(unavailable);
  }

  const configDefaults = readClaudeConfigDefaults({ home, env, existsFn, readFileFn, statFn });
  const auth = typeof authFn === 'function'
    ? await authFn({ binPath: detected.path, cliJsPath: detected.cliJsPath || '', env, home, platform, existsFn, execFn, spawnFn })
    : await queryClaudeAuthStatus({ binPath: detected.path, cliJsPath: detected.cliJsPath || '', env, home, platform, existsFn, execFn, spawnFn });

  const defaultModel = configDefaults.model || 'sonnet';
  const defaultEffort = configDefaults.reasoningEffort || '';
  const supportedEfforts = buildSupportedEffortObjects();

  const seen = new Set();
  const models = [];
  const pushModel = ({ model, displayName = '', description = '' }) => {
    const clean = typeof model === 'string' ? model.trim() : '';
    if (!clean || !isValidClaudeModel(clean) || seen.has(clean)) return;
    seen.add(clean);
    models.push({
      model: clean,
      displayName: displayName || clean,
      description,
      isDefault: clean.toLowerCase() === defaultModel.toLowerCase(),
      defaultReasoningEffort: defaultEffort,
      supportedReasoningEfforts: supportedEfforts.map(e => ({ ...e })),
      contextWindow: inferClaudeContextWindowLimit(clean)
    });
  };

  if (configDefaults.model) {
    const matchingAlias = STANDARD_CLAUDE_ALIASES.find(a => a.model === configDefaults.model);
    pushModel({
      model: configDefaults.model,
      displayName: matchingAlias?.displayName || configDefaults.model,
      description: matchingAlias?.description || 'Configured in ~/.claude/settings.json'
    });
  }
  for (const extra of configDefaults.additionalModels) {
    pushModel(extra);
  }
  for (const alias of STANDARD_CLAUDE_ALIASES) {
    pushModel(alias);
  }

  const defaultContextWindow = inferClaudeContextWindowLimit(defaultModel);
  const payload = {
    available: true,
    path: detected.path,
    ...(detected.cliJsPath ? { cliJsPath: detected.cliJsPath } : {}),
    version: detected.version,
    source: detected.source,
    fromPath: Boolean(detected.fromPath),
    hasClaudeHome: Boolean(detected.hasClaudeHome),
    loggedIn: auth.checked ? auth.loggedIn : null,
    authMethod: auth.authMethod || '',
    apiProvider: auth.apiProvider || 'firstParty',
    subscriptionType: auth.subscriptionType || '',
    defaultModel,
    defaultEffort,
    defaultContextWindow,
    models
  };
  const ttlMs = payload.loggedIn === false ? CLAUDE_DEGRADED_CACHE_TTL_MS : CLAUDE_MODELS_CACHE_TTL_MS;
  catalogCache.set(cacheKey, { at: now(), ttlMs, value: payload });
  return structuredClone(payload);
}

export function buildClaudeResumeCommand({
  binPath = '',
  cliJsPath = '',
  fromPath = false,
  sessionId = '',
  platform = process.platform
} = {}) {
  const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!cleanId || !isValidClaudeSessionId(cleanId)) return '';
  if (fromPath && !cliJsPath) {
    return `claude --resume ${cleanId}`;
  }
  const cleanBin = typeof binPath === 'string' ? binPath.trim() : '';
  if (!cleanBin) return `claude --resume ${cleanId}`;
  if (cliJsPath) {
    if (platform === 'win32') {
      return `& '${cleanBin.replaceAll('\'', '\'\'')}' '${cliJsPath.replaceAll('\'', '\'\'')}' --resume ${cleanId}`;
    }
    return `"${cleanBin.replaceAll('"', '\\"')}" "${cliJsPath.replaceAll('"', '\\"')}" --resume ${cleanId}`;
  }
  if (platform === 'win32') {
    return /[\s'&();$`{},#@%]/.test(cleanBin)
      ? `& '${cleanBin.replaceAll('\'', '\'\'')}' --resume ${cleanId}`
      : `${cleanBin} --resume ${cleanId}`;
  }
  return /\s/.test(cleanBin)
    ? `"${cleanBin.replaceAll('"', '\\"')}" --resume ${cleanId}`
    : `${cleanBin} --resume ${cleanId}`;
}

export function buildClaudePermissionArgs(permission) {
  if (permission === 'read-only') {
    return [
      '--restricted',
      '--strict-mcp-config',
      '--permission-mode', 'plan',
      '--permission-prompts', 'none',
      '--tools', 'Read,Glob,Grep'
    ];
  }
  if (permission === 'workspace-write') {
    return [
      '--restricted',
      '--strict-mcp-config',
      '--permission-mode', 'acceptEdits',
      '--permission-prompts', 'none',
      '--tools', 'Read,Glob,Grep,Edit,Write'
    ];
  }
  if (permission === 'workspace-exec') {
    throw makeCodedError(
      'unsupported-permission',
      'Claude Code CLI does not enforce an OS-isolated workspace shell sandbox for workspace-exec. Use workspace-write for safe file edits, or explicitly request full-access when terminal command execution is required.'
    );
  }
  if (permission === 'full-access') {
    return [
      '--permission-mode', 'bypassPermissions',
      '--dangerously-skip-permissions'
    ];
  }
  throw makeCodedError('unsupported-permission', `Unsupported permission tier: ${String(permission)}`);
}

function isPathInsideRoot(realRoot, targetPath, platform = process.platform) {
  const rootCmp = platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const targetCmp = platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  if (rootCmp === targetCmp) return true;
  const rel = relative(rootCmp, targetCmp);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function detectImageMimeType(headerBuf) {
  if (!Buffer.isBuffer(headerBuf) || headerBuf.length < 12) return '';
  if (
    headerBuf[0] === 0x89 && headerBuf[1] === 0x50 && headerBuf[2] === 0x4e && headerBuf[3] === 0x47
    && headerBuf[4] === 0x0d && headerBuf[5] === 0x0a && headerBuf[6] === 0x1a && headerBuf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (headerBuf[0] === 0xff && headerBuf[1] === 0xd8 && headerBuf[2] === 0xff) {
    return 'image/jpeg';
  }
  const gifSig = headerBuf.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return 'image/gif';
  }
  if (
    headerBuf.subarray(0, 4).toString('ascii') === 'RIFF'
    && headerBuf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return '';
}

export function prepareClaudeImages(rawImages, {
  cwd = process.cwd(),
  permission = 'read-only',
  encode = false,
  platform = process.platform
} = {}) {
  if (rawImages === undefined || rawImages === null) {
    return { ok: true, images: [], imageBlocks: [] };
  }
  if (!Array.isArray(rawImages)) {
    return { ok: false, code: 'invalid-image', error: 'images must be an array of local file paths' };
  }
  if (rawImages.length > MAX_IMAGES_COUNT) {
    return { ok: false, code: 'invalid-image', error: `At most ${MAX_IMAGES_COUNT} image paths may be attached per request` };
  }
  if (rawImages.length === 0) {
    return { ok: true, images: [], imageBlocks: [] };
  }

  let realRoot = '';
  const confineToWorkspace = permission !== 'full-access';
  if (confineToWorkspace) {
    if (typeof cwd !== 'string' || !cwd.trim()) {
      return { ok: false, code: 'cwd-required', error: 'Project workspace cwd is required when attaching images without full-access' };
    }
    try {
      realRoot = realpathSync(cwd);
      if (!statSync(realRoot).isDirectory()) {
        return { ok: false, code: 'invalid-workspace', error: 'Workspace root must be a directory' };
      }
    } catch {
      return { ok: false, code: 'invalid-workspace', error: 'Workspace root does not exist' };
    }
  }

  const seen = new Set();
  const resolvedPaths = [];
  const imageBlocks = [];
  let totalBytes = 0;
  let readBuffer;

  for (const raw of rawImages) {
    if (typeof raw !== 'string') {
      return { ok: false, code: 'invalid-image', error: 'Each image entry must be a non-empty file path string' };
    }
    if (CONTROL_CHARS_RE.test(raw)) {
      return { ok: false, code: 'invalid-image', error: 'Image path contains forbidden control characters' };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, code: 'invalid-image', error: 'Each image entry must be a non-empty file path string' };
    }
    if (WINDOWS_DEVICE_RE.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
      return { ok: false, code: 'PATH_ESCAPE', error: 'Device and UNC network image paths are forbidden' };
    }

    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(realRoot || cwd, trimmed);
    let realTarget;
    try {
      realTarget = realpathSync(candidate);
      if (confineToWorkspace && !isPathInsideRoot(realRoot, realTarget, platform)) {
        return { ok: false, code: 'PATH_ESCAPE', error: `Image path escapes workspace root: ${trimmed}` };
      }
      const dedupKey = platform === 'win32' ? realTarget.toLowerCase() : realTarget;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      // Avoid opening known special files such as FIFOs, which can block on open.
      if (!statSync(realTarget).isFile()) {
        return { ok: false, code: 'invalid-image', error: `Image path is not a regular file: ${trimmed}` };
      }
      const fd = openSync(realTarget, 'r');
      let bytesRead = 0;
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) {
          return { ok: false, code: 'invalid-image', error: `Image path is not a regular file: ${trimmed}` };
        }
        if (st.size <= 0) {
          return { ok: false, code: 'invalid-image', error: `Image file is empty: ${trimmed}` };
        }
        if (st.size > MAX_IMAGE_BYTES) {
          return { ok: false, code: 'invalid-image', error: `Image exceeds 5 MiB limit: ${trimmed}` };
        }
        if (totalBytes + st.size > MAX_TOTAL_IMAGE_BYTES) {
          return { ok: false, code: 'invalid-image', error: 'Total attached image size exceeds 20 MiB limit' };
        }

        readBuffer ??= Buffer.allocUnsafe(MAX_IMAGE_BYTES + 1);
        while (bytesRead < readBuffer.length) {
          const chunkBytes = readSync(fd, readBuffer, bytesRead, readBuffer.length - bytesRead, null);
          if (chunkBytes === 0) break;
          bytesRead += chunkBytes;
        }
      } finally {
        try { closeSync(fd); } catch {}
      }
      if (bytesRead > MAX_IMAGE_BYTES) {
        return { ok: false, code: 'invalid-image', error: `Image exceeds 5 MiB limit: ${trimmed}` };
      }
      totalBytes += bytesRead;
      if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
        return { ok: false, code: 'invalid-image', error: 'Total attached image size exceeds 20 MiB limit' };
      }

      const bytes = readBuffer.subarray(0, bytesRead);
      const mediaType = detectImageMimeType(bytes);
      if (!mediaType) {
        return { ok: false, code: 'invalid-image', error: `Unsupported image format (expected PNG, JPEG, GIF, or WebP): ${trimmed}` };
      }

      resolvedPaths.push(realTarget);
      if (encode) {
        imageBlocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: mediaType,
            data: bytes.toString('base64')
          }
        });
      }
    } catch (err) {
      if (err?.code === 'PATH_ESCAPE') {
        return { ok: false, code: 'PATH_ESCAPE', error: err.message };
      }
      return { ok: false, code: 'invalid-image', error: `Image file not found or unreadable: ${trimmed}` };
    }
  }

  return { ok: true, images: resolvedPaths, imageBlocks };
}

function normalizeRelativeFilePath(cwd, filePath) {
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (!raw) return '';
  if (isAbsolute(raw) && cwd) {
    try {
      const rel = relative(resolve(cwd), resolve(raw)).replaceAll('\\', '/');
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
    } catch {}
  }
  return raw.replaceAll('\\', '/').replace(/^\.\//, '');
}

function countStructuredPatchLines(patchHunks) {
  if (!Array.isArray(patchHunks) || !patchHunks.length) return null;
  let added = 0;
  let removed = 0;
  for (const hunk of patchHunks) {
    const lines = Array.isArray(hunk?.lines) ? hunk.lines : [];
    for (const line of lines) {
      if (typeof line !== 'string') continue;
      if (line.startsWith('+')) added += 1;
      else if (line.startsWith('-')) removed += 1;
    }
  }
  return { added, removed };
}

function countTextLines(str) {
  if (typeof str !== 'string' || !str) return 0;
  const parts = str.split(/\r?\n/);
  return str.endsWith('\n') ? Math.max(0, parts.length - 1) : parts.length;
}

function normalizeAnthropicRawUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const uncachedInput = Math.max(0, Math.round(Number(raw.input_tokens ?? raw.inputTokens ?? 0) || 0));
  const cacheRead = Math.max(0, Math.round(Number(raw.cache_read_input_tokens ?? raw.cacheReadInputTokens ?? raw.cachedInputTokens ?? 0) || 0));
  const cacheCreation = Math.max(0, Math.round(Number(raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens ?? 0) || 0));
  const outputTokens = Math.max(0, Math.round(Number(raw.output_tokens ?? raw.outputTokens ?? 0) || 0));
  const hasSeparateCache = raw.cache_read_input_tokens !== undefined
    || raw.cacheReadInputTokens !== undefined
    || raw.cache_creation_input_tokens !== undefined
    || raw.cacheCreationInputTokens !== undefined;
  const inputTokens = hasSeparateCache ? (uncachedInput + cacheRead + cacheCreation) : uncachedInput;
  const cachedInputTokens = Math.min(inputTokens, cacheRead);
  const newInputTokens = Math.max(0, inputTokens - cachedInputTokens);
  const totalTokens = inputTokens + outputTokens;
  return {
    inputTokens,
    cachedInputTokens,
    newInputTokens,
    outputTokens,
    totalTokens
  };
}

function sumModelUsageMap(usageMap) {
  if (!usageMap || typeof usageMap !== 'object' || Array.isArray(usageMap)) return null;
  const entries = Object.values(usageMap).filter(v => v && typeof v === 'object');
  if (!entries.length) return { empty: true, usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 } };
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  for (const item of entries) {
    const norm = normalizeAnthropicRawUsage(item);
    if (!norm) continue;
    inputTokens += norm.inputTokens;
    cachedInputTokens += norm.cachedInputTokens;
    outputTokens += norm.outputTokens;
  }
  return {
    empty: false,
    usage: {
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens
    }
  };
}

function unwrapClaudeToolResultContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const texts = [];
    for (const part of content) {
      if (typeof part === 'string' && part) texts.push(part);
      else if (part && typeof part === 'object') {
        if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
        else if (part.type === 'image') texts.push('[image]');
      }
    }
    return texts.join('\n');
  }
  return content !== undefined && content !== null ? JSON.stringify(content) : '';
}

function sanitizeToolArgsPreview(args, cwd) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'content' || k === 'new_string' || k === 'old_string' || k === 'new_source') {
      out[k] = typeof v === 'string' ? `[${v.length} chars]` : v;
      continue;
    }
    if ((k === 'file_path' || k === 'path' || k === 'notebook_path') && typeof v === 'string') {
      out[k] = normalizeRelativeFilePath(cwd, v) || truncateText(v, 512);
      continue;
    }
    if (typeof v === 'string') out[k] = truncateText(v, 1024);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = `[${v.length} items]`;
  }
  return out;
}

function classifyClaudeFailureError(detail, exitCode) {
  const lower = String(detail || '').toLowerCase();
  if (/not logged in|run claude auth login|please run \/login|authentication_error|invalid_api_key|oauth token has expired|unauthorized/i.test(lower)) {
    return makeCodedError(
      'claude-not-logged-in',
      'Claude Code is not logged in or credentials expired. Run `claude auth login` in your terminal first.',
      { exitCode, status: 401 }
    );
  }
  if (/rate_limit|rate limit|hit your limit|quota|overloaded|too many requests|resets at/i.test(lower)) {
    return makeCodedError(
      'rate_limit_exceeded',
      truncateText(redactSecretsAndCredentials(detail), 500),
      { exitCode, status: 429 }
    );
  }
  return makeCodedError(
    'claude-exec-failed',
    truncateText(redactSecretsAndCredentials(detail), 500),
    { exitCode }
  );
}

export async function runClaudeExec({
  binPath,
  cliJsPath = '',
  fromPath = false,
  prompt,
  cwd = process.cwd(),
  permission = 'read-only',
  model = '',
  reasoningEffort = '',
  images = [],
  ephemeral = false,
  sessionId = '',
  timeoutMs = 1_800_000,
  idleTimeoutMs = 900_000,
  signal,
  onStepUpdate,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  existsFn = existsSync,
  spawnFn = spawn,
  now = () => Date.now()
} = {}) {
  if (typeof binPath !== 'string' || !binPath.trim() || CONTROL_CHARS_RE.test(binPath)) {
    throw makeCodedError('invalid-claude-binary', 'Valid Claude Code binary path is required');
  }
  if (cliJsPath && (typeof cliJsPath !== 'string' || CONTROL_CHARS_RE.test(cliJsPath))) {
    throw makeCodedError('invalid-claude-binary', 'Invalid Claude CLI script path');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw makeCodedError('prompt-required', 'Prompt must be a non-empty string');
  }

  const cleanBin = binPath.trim();
  const cleanJs = typeof cliJsPath === 'string' ? cliJsPath.trim() : '';
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (cleanModel && !isValidClaudeModel(cleanModel)) {
    throw makeCodedError('invalid-model', `Invalid Claude model: ${cleanModel}`);
  }

  const cleanEffort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : '';
  if (cleanEffort && !isValidClaudeEffort(cleanEffort)) {
    throw makeCodedError('invalid-reasoning-effort', `Invalid Claude reasoning effort: ${cleanEffort}`);
  }

  if (typeof ephemeral !== 'boolean') {
    throw makeCodedError('invalid-ephemeral', 'ephemeral must be a boolean');
  }

  const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (cleanSessionId && !isValidClaudeSessionId(cleanSessionId)) {
    throw makeCodedError('invalid-session-id', `Invalid Claude session UUID: ${cleanSessionId}`);
  }

  const permArgs = buildClaudePermissionArgs(permission);
  const preparedImages = prepareClaudeImages(images, {
    cwd,
    permission,
    encode: true,
    platform
  });
  if (!preparedImages.ok) {
    throw makeCodedError(preparedImages.code || 'invalid-image', preparedImages.error || 'Invalid image attachment');
  }
  const hasImages = preparedImages.imageBlocks.length > 0;

  const args = [
    ...(cleanJs ? [cleanJs] : []),
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--forward-subagent-text',
    ...(hasImages ? ['--input-format', 'stream-json'] : []),
    ...(ephemeral ? ['--no-session-persistence'] : []),
    ...permArgs,
    ...(cleanModel ? ['--model', cleanModel] : []),
    ...(cleanEffort ? ['--effort', cleanEffort] : []),
    ...(cleanSessionId ? ['--resume', cleanSessionId] : [])
  ];

  if (signal?.aborted) throw createAbortError(signal.reason);
  const pendingEnv = resolveClaudeChildEnv(env, { home, platform, existsFn });
  const childEnv = pendingEnv instanceof Promise ? await pendingEnv : pendingEnv;

  const stdinPayload = hasImages
    ? JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            ...preparedImages.imageBlocks,
            { type: 'text', text: prompt }
          ]
        }
      }) + '\n'
    : prompt;
  // Release base64 buffers immediately once stdinPayload string is built
  preparedImages.imageBlocks.length = 0;

  return await new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(createAbortError(signal.reason));
      return;
    }

    const startedAt = now();
    let settled = false;
    let timedOut = false;
    let stalledOut = false;
    let aborted = false;
    let timer = null;
    let idleTimer = null;
    let emitThrottleTimer = null;
    let lastEmitAt = 0;
    let termination;
    let stdinWriteError = null;
    const stdoutDecoder = new StringDecoder('utf8');
    let stdoutBuf = '';
    let droppingOversizeLine = false;
    let stderrText = '';

    let activeSessionId = cleanSessionId;
    let observedModel = cleanModel;
    let resumeCommand = (!ephemeral && activeSessionId)
      ? buildClaudeResumeCommand({ binPath: cleanBin, cliJsPath: cleanJs, fromPath, sessionId: activeSessionId, platform })
      : '';
    let finalText = '';
    let phase = 'starting';
    let resultReceived = false;
    let turnFailedError = '';
    const nonFatalWarnings = [];

    // Context window & 3-tier usage state
    let observedMaxContextTokens = null;
    let latestMainContextSnap = null;
    const seenMessageUsage = new Map();
    const seenResultDeltas = new Map();
    let fallbackResultUsage = null;

    // Structured step & streaming state keyed by messageId
    const steps = [];
    const messageStepMap = new Map();
    const subagentOutputByParent = new Map();
    const toolRecordById = new Map();
    const toolStartedAtById = new Map();
    const touchedMap = new Map();
    let toolCounter = 0;

    const recordTouched = (relPath, added = 0, removed = 0) => {
      if (!relPath) return;
      const prev = touchedMap.get(relPath) || { path: relPath, added: 0, removed: 0 };
      touchedMap.set(relPath, {
        path: relPath,
        added: prev.added + (Number(added) || 0),
        removed: prev.removed + (Number(removed) || 0)
      });
    };

    const buildTouchedSummary = () => {
      const touchedFiles = [];
      let totalAdded = 0;
      let totalRemoved = 0;
      for (const entry of touchedMap.values()) {
        touchedFiles.push({ ...entry });
        totalAdded += entry.added;
        totalRemoved += entry.removed;
      }
      return { touchedFiles, totalAdded, totalRemoved };
    };

    const computeTurnUsage = () => {
      if (seenResultDeltas.size > 0) {
        let inputTokens = 0;
        let cachedInputTokens = 0;
        let outputTokens = 0;
        for (const u of seenResultDeltas.values()) {
          inputTokens += u.inputTokens;
          cachedInputTokens += u.cachedInputTokens;
          outputTokens += u.outputTokens;
        }
        return {
          inputTokens,
          cachedInputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens
        };
      }
      if (seenMessageUsage.size > 0) {
        let inputTokens = 0;
        let cachedInputTokens = 0;
        let outputTokens = 0;
        for (const u of seenMessageUsage.values()) {
          inputTokens += u.inputTokens;
          cachedInputTokens += u.cachedInputTokens;
          outputTokens += u.outputTokens;
        }
        return {
          inputTokens,
          cachedInputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens
        };
      }
      return fallbackResultUsage || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };
    };

    const getTelemetryFields = durationMs => {
      const usage = computeTurnUsage();
      const resolvedMax = (typeof observedMaxContextTokens === 'number' && observedMaxContextTokens > 0)
        ? observedMaxContextTokens
        : inferClaudeContextWindowLimit(observedModel);
      let claudeContextWindow = null;
      let lastInputTokens = 0;
      let lastCachedTokens = 0;

      if (latestMainContextSnap && latestMainContextSnap.inputTokens > 0) {
        lastInputTokens = latestMainContextSnap.inputTokens;
        lastCachedTokens = latestMainContextSnap.cachedInputTokens;
        const usedPercent = resolvedMax > 0
          ? Math.min(100, Math.round((lastInputTokens / resolvedMax) * 1000) / 10)
          : 0;
        const cacheHitPercent = lastInputTokens > 0
          ? Math.min(100, Math.round((lastCachedTokens / lastInputTokens) * 1000) / 10)
          : 0;
        claudeContextWindow = {
          usedTokens: lastInputTokens,
          cachedTokens: lastCachedTokens,
          newInputTokens: latestMainContextSnap.newInputTokens,
          maxTokens: resolvedMax,
          maxSource: observedMaxContextTokens ? 'runtime' : 'inferred',
          usedPercent,
          cacheHitPercent
        };
      }

      const speedTps = (durationMs > 0 && usage.outputTokens > 0)
        ? Math.round((usage.outputTokens / (durationMs / 1000)) * 10) / 10
        : null;

      return {
        usage,
        lastInputTokens,
        lastCachedTokens,
        contextWindow: resolvedMax,
        claudeContextWindow,
        speedTps
      };
    };

    const emitSnapshotNow = eventType => {
      if (emitThrottleTimer) {
        clearTimeout(emitThrottleTimer);
        emitThrottleTimer = null;
      }
      lastEmitAt = now();
      if (typeof onStepUpdate !== 'function') return;
      const touch = buildTouchedSummary();
      const durationMs = Math.max(0, lastEmitAt - startedAt);
      const tel = getTelemetryFields(durationMs);
      try {
        onStepUpdate({
          eventType,
          sessionId: activeSessionId,
          model: observedModel,
          resumeCommand,
          phase,
          steps: steps.map(s => ({
            index: s.index,
            thinking: s.thinking,
            text: s.text,
            toolCalls: s.toolCalls.map(({ _rawInput, ...tc }) => ({ ...tc }))
          })),
          finalText,
          usage: tel.usage,
          lastInputTokens: tel.lastInputTokens,
          lastCachedTokens: tel.lastCachedTokens,
          contextWindow: tel.contextWindow,
          claudeContextWindow: tel.claudeContextWindow,
          speedTps: tel.speedTps,
          touchedFiles: touch.touchedFiles,
          totalAdded: touch.totalAdded,
          totalRemoved: touch.totalRemoved,
          durationMs
        });
      } catch {}
    };

    const scheduleEmitSnapshot = eventType => {
      const elapsed = now() - lastEmitAt;
      if (elapsed >= STREAM_EMIT_THROTTLE_MS) {
        emitSnapshotNow(eventType);
        return;
      }
      if (!emitThrottleTimer) {
        emitThrottleTimer = setTimeout(() => {
          emitThrottleTimer = null;
          if (!settled) emitSnapshotNow(eventType);
        }, STREAM_EMIT_THROTTLE_MS - elapsed);
        emitThrottleTimer.unref?.();
      }
    };

    const getOrCreateMessageState = msgId => {
      const key = msgId || `__anon_${steps.length || 1}`;
      let state = messageStepMap.get(key);
      if (!state) {
        const stepObj = { index: steps.length + 1, thinking: '', text: '', toolCalls: [] };
        steps.push(stepObj);
        state = {
          step: stepObj,
          blocks: new Map()
        };
        messageStepMap.set(key, state);
      }
      return state;
    };

    const syncStepFromBlocks = state => {
      const thinkingParts = [];
      const textParts = [];
      const sortedIndices = [...state.blocks.keys()].sort((a, b) => a - b);
      for (const idx of sortedIndices) {
        const blk = state.blocks.get(idx);
        if (!blk) continue;
        if (blk.type === 'thinking' && blk.text) thinkingParts.push(blk.text);
        else if (blk.type === 'text' && blk.text) textParts.push(blk.text);
      }
      state.step.thinking = truncateText(thinkingParts.join('\n\n').trim(), MAX_THINKING_CHARS);
      state.step.text = truncateText(textParts.join(''), MAX_STEP_TEXT_CHARS);
      if (state.step.text.trim()) {
        finalText = state.step.text.trim();
      }
    };

    const ensureToolCallRecord = (stepObj, block) => {
      const id = String(block.id || `claude_tool_${++toolCounter}`);
      let record = toolRecordById.get(id);
      const rawName = String(block.name || 'tool');
      const inputObj = (block.input && typeof block.input === 'object' && !Array.isArray(block.input))
        ? block.input
        : {};
      const rawPath = inputObj.file_path || inputObj.path || inputObj.notebook_path || '';
      const relPath = rawPath ? normalizeRelativeFilePath(cwd, rawPath) : '';
      const summaryCandidate = relPath
        || inputObj.pattern
        || inputObj.command
        || inputObj.query
        || inputObj.description
        || inputObj.url
        || rawName;

      if (!record) {
        toolStartedAtById.set(id, now());
        record = {
          id,
          name: rawName,
          args: sanitizeToolArgsPreview(inputObj, cwd),
          status: 'running',
          ok: null,
          summary: truncateText(String(summaryCandidate || rawName), 180),
          output: '',
          path: relPath,
          added: 0,
          removed: 0,
          durationMs: 0,
          _rawInput: inputObj
        };
        stepObj.toolCalls.push(record);
        toolRecordById.set(id, record);
      } else if (Object.keys(inputObj).length > 0) {
        record.name = rawName || record.name;
        record.args = sanitizeToolArgsPreview(inputObj, cwd);
        if (relPath) record.path = relPath;
        record.summary = truncateText(String(summaryCandidate || record.name), 180);
        record._rawInput = inputObj;
      }
      return record;
    };

    const getSubagentOutput = parentId => {
      let state = subagentOutputByParent.get(parentId);
      if (!state) {
        state = { activeMessageId: null, messages: new Map() };
        subagentOutputByParent.set(parentId, state);
      }
      return state;
    };

    const syncSubagentOutput = (parentRecord, messages) => {
      let output = '';
      for (const text of messages.values()) {
        if (!text) continue;
        output += output ? `\n${text}` : text;
        if (output.length >= MAX_TOOL_OUTPUT_PREVIEW_CHARS) break;
      }
      parentRecord.output = truncateText(output, MAX_TOOL_OUTPUT_PREVIEW_CHARS);
    };

    const handleEvent = ev => {
      if (!ev || typeof ev !== 'object') return;
      const evType = typeof ev.type === 'string' ? ev.type : '';

      if (typeof ev.session_id === 'string' && isValidClaudeSessionId(ev.session_id)) {
        activeSessionId = ev.session_id.trim();
        resumeCommand = ephemeral
          ? ''
          : buildClaudeResumeCommand({ binPath: cleanBin, cliJsPath: cleanJs, fromPath, sessionId: activeSessionId, platform });
      }

      if (evType === 'system') {
        if (typeof ev.model === 'string' && isValidClaudeModel(ev.model)) {
          observedModel = ev.model.trim();
        }
        if (ev.subtype === 'init') {
          phase = 'thinking';
          emitSnapshotNow('system.init');
        } else if (ev.subtype === 'compact_boundary') {
          emitSnapshotNow('system.compact');
        }
        return;
      }

      const parentToolUseId = typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id.trim()
        ? ev.parent_tool_use_id.trim()
        : '';

      if (evType === 'stream_event') {
        const inner = ev.event;
        if (!inner || typeof inner !== 'object') return;
        const innerType = typeof inner.type === 'string' ? inner.type : '';

        if (parentToolUseId) {
          const parentRecord = toolRecordById.get(parentToolUseId);
          if (!parentRecord) return;
          if (innerType === 'message_start' && inner.message?.id) {
            getSubagentOutput(parentToolUseId).activeMessageId = String(inner.message.id);
          } else if (innerType === 'content_block_delta' && inner.delta?.type === 'text_delta' && typeof inner.delta.text === 'string') {
            const { activeMessageId, messages } = getSubagentOutput(parentToolUseId);
            const msgId = typeof inner.message_id === 'string' && inner.message_id ? inner.message_id : activeMessageId;
            const text = (messages.get(msgId) || '') + inner.delta.text;
            messages.set(msgId, truncateText(text, MAX_TOOL_OUTPUT_PREVIEW_CHARS));
            syncSubagentOutput(parentRecord, messages);
            scheduleEmitSnapshot('subagent.delta');
          }
          return;
        }

        if (innerType === 'message_start' && inner.message && typeof inner.message === 'object') {
          const m = inner.message;
          if (typeof m.model === 'string' && isValidClaudeModel(m.model)) {
            observedModel = m.model.trim();
          }
          if (m.id) getOrCreateMessageState(String(m.id));
          if (m.usage) {
            const norm = normalizeAnthropicRawUsage(m.usage);
            if (norm) {
              if (m.id) seenMessageUsage.set(String(m.id), norm);
              if (norm.inputTokens > 0) latestMainContextSnap = norm;
            }
          }
          phase = 'thinking';
          scheduleEmitSnapshot('message_start');
          return;
        }

        const activeMsgId = typeof inner.message_id === 'string'
          ? inner.message_id
          : ([...messageStepMap.keys()].pop() || '__stream_1');

        if (innerType === 'content_block_start') {
          const state = getOrCreateMessageState(activeMsgId);
          const idx = Number.isInteger(inner.index) ? inner.index : state.blocks.size;
          const cb = inner.content_block || {};
          if (cb.type === 'thinking') {
            state.blocks.set(idx, { type: 'thinking', text: typeof cb.thinking === 'string' ? cb.thinking : '' });
            phase = 'thinking';
          } else if (cb.type === 'text') {
            state.blocks.set(idx, { type: 'text', text: typeof cb.text === 'string' ? cb.text : '' });
            phase = 'thinking';
          } else if (cb.type === 'tool_use') {
            state.blocks.set(idx, { type: 'tool_use', id: cb.id || '' });
            ensureToolCallRecord(state.step, cb);
            phase = 'tool';
            emitSnapshotNow('tool_use.start');
            return;
          }
          scheduleEmitSnapshot('content_block_start');
          return;
        }

        if (innerType === 'content_block_delta') {
          const state = getOrCreateMessageState(activeMsgId);
          const idx = Number.isInteger(inner.index) ? inner.index : 0;
          const delta = inner.delta || {};
          if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            const prev = state.blocks.get(idx) || { type: 'thinking', text: '' };
            prev.type = 'thinking';
            prev.text += delta.thinking;
            state.blocks.set(idx, prev);
            syncStepFromBlocks(state);
            phase = 'thinking';
            scheduleEmitSnapshot('thinking_delta');
          } else if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            const prev = state.blocks.get(idx) || { type: 'text', text: '' };
            prev.type = 'text';
            prev.text += delta.text;
            state.blocks.set(idx, prev);
            syncStepFromBlocks(state);
            phase = 'thinking';
            scheduleEmitSnapshot('text_delta');
          }
          return;
        }

        if (innerType === 'message_delta' && inner.usage) {
          const prev = seenMessageUsage.get(activeMsgId) || { inputTokens: 0, cachedInputTokens: 0, newInputTokens: 0, outputTokens: 0, totalTokens: 0 };
          const outTok = Math.max(prev.outputTokens, Math.round(Number(inner.usage.output_tokens ?? 0) || 0));
          const updated = {
            ...prev,
            outputTokens: outTok,
            totalTokens: prev.inputTokens + outTok
          };
          seenMessageUsage.set(activeMsgId, updated);
          scheduleEmitSnapshot('message_delta');
        }
        return;
      }

      if (evType === 'assistant' && ev.message && typeof ev.message === 'object') {
        const msg = ev.message;
        const contentList = Array.isArray(msg.content) ? msg.content : [];

        if (parentToolUseId) {
          if (msg.id && msg.usage) {
            const subNorm = normalizeAnthropicRawUsage(msg.usage);
            if (subNorm) seenMessageUsage.set(`sub_${msg.id}`, subNorm);
          }
          const parentRecord = toolRecordById.get(parentToolUseId);
          if (parentRecord) {
            const state = getSubagentOutput(parentToolUseId);
            const msgId = msg.id ? String(msg.id) : state.activeMessageId;
            const text = contentList
              .filter(block => block?.type === 'text' && typeof block.text === 'string')
              .map(block => block.text.trim())
              .filter(Boolean)
              .join('\n');
            // Some streams send deltas without a message ID or a message_start event.
            if (!state.messages.has(msgId) || msgId === null) state.messages.delete(null);
            state.messages.set(msgId ?? Symbol(), truncateText(text, MAX_TOOL_OUTPUT_PREVIEW_CHARS));
            if (state.activeMessageId === msgId) state.activeMessageId = null;
            syncSubagentOutput(parentRecord, state.messages);
          }
          scheduleEmitSnapshot('subagent.assistant');
          return;
        }

        if (typeof msg.model === 'string' && isValidClaudeModel(msg.model)) {
          observedModel = msg.model.trim();
        }
        const msgId = typeof msg.id === 'string' && msg.id ? msg.id : `__msg_${steps.length + 1}`;
        const state = getOrCreateMessageState(msgId);

        if (msg.usage) {
          const norm = normalizeAnthropicRawUsage(msg.usage);
          if (norm) {
            seenMessageUsage.set(msgId, norm);
            if (norm.inputTokens > 0) latestMainContextSnap = norm;
          }
        }

        let hasToolUse = false;
        contentList.forEach((block, idx) => {
          if (!block || typeof block !== 'object') return;
          if (block.type === 'thinking' && typeof block.thinking === 'string') {
            state.blocks.set(idx, { type: 'thinking', text: block.thinking });
          } else if (block.type === 'text' && typeof block.text === 'string') {
            state.blocks.set(idx, { type: 'text', text: block.text });
          } else if (block.type === 'tool_use') {
            hasToolUse = true;
            state.blocks.set(idx, { type: 'tool_use', id: block.id || '' });
            ensureToolCallRecord(state.step, block);
          }
        });
        syncStepFromBlocks(state);
        phase = hasToolUse ? 'tool' : 'thinking';
        emitSnapshotNow('assistant');
        return;
      }

      if (evType === 'user' && ev.message && typeof ev.message === 'object') {
        if (parentToolUseId) return;
        const contentList = Array.isArray(ev.message.content) ? ev.message.content : [];
        const rawToolResultMeta = (ev.tool_use_result && typeof ev.tool_use_result === 'object' && !Array.isArray(ev.tool_use_result))
          ? ev.tool_use_result
          : ((ev.toolUseResult && typeof ev.toolUseResult === 'object' && !Array.isArray(ev.toolUseResult))
            ? ev.toolUseResult
            : null);

        for (const block of contentList) {
          if (!block || typeof block !== 'object' || block.type !== 'tool_result') continue;
          const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
          const record = toolUseId ? toolRecordById.get(toolUseId) : null;
          if (!record) continue;

          const isErr = block.is_error === true;
          const startedToolAt = toolStartedAtById.get(toolUseId) || startedAt;
          record.durationMs = Math.max(0, Number(rawToolResultMeta?.durationMs) || (now() - startedToolAt));
          record.status = isErr ? 'failed' : 'completed';
          record.ok = !isErr;

          const textOut = unwrapClaudeToolResultContent(block.content);
          record.output = truncateText(textOut, MAX_TOOL_OUTPUT_PREVIEW_CHARS);

          const lowerTool = String(record.name || '').toLowerCase();
          const isEditLike = lowerTool === 'edit' || lowerTool === 'multiedit' || lowerTool === 'write' || lowerTool === 'notebookedit';
          const isStagedOnly = rawToolResultMeta?.staged === true;

          if (!isErr && !isStagedOnly && isEditLike) {
            const metaPath = rawToolResultMeta?.filePath || rawToolResultMeta?.file_path || '';
            const relPath = normalizeRelativeFilePath(cwd, metaPath) || record.path;
            if (relPath) {
              record.path = relPath;
              const patchCounts = countStructuredPatchLines(rawToolResultMeta?.structuredPatch);
              let added = 0;
              let removed = 0;
              if (patchCounts) {
                added = patchCounts.added;
                removed = patchCounts.removed;
              } else if (lowerTool === 'write' && rawToolResultMeta?.type === 'create' && typeof record._rawInput?.content === 'string') {
                added = countTextLines(record._rawInput.content);
              }
              record.added = added;
              record.removed = removed;
              record.summary = (added > 0 || removed > 0)
                ? `${relPath} (+${added} -${removed})`
                : relPath;
              recordTouched(relPath, added, removed);
            }
          } else if (isErr && textOut) {
            record.summary = truncateText(textOut.split(/\r?\n/)[0] || 'Tool failed', 180);
          }
          delete record._rawInput;
        }
        phase = 'thinking';
        emitSnapshotNow('tool_result');
        return;
      }

      if (evType === 'result') {
        resultReceived = true;
        const resultIdx = Number.isInteger(ev.result_index) ? ev.result_index : seenResultDeltas.size;

        if (ev.modelUsage && typeof ev.modelUsage === 'object') {
          const modelEntry = (observedModel && ev.modelUsage[observedModel])
            || Object.values(ev.modelUsage).find(v => v && typeof v === 'object');
          const cw = Number(modelEntry?.contextWindow);
          if (Number.isFinite(cw) && cw > 0) {
            observedMaxContextTokens = Math.floor(cw);
          }
        }

        const summed = sumModelUsageMap(ev.model_usage_since_last_result);
        if (summed && !summed.empty) {
          seenResultDeltas.set(resultIdx, summed.usage);
        } else if (ev.usage && seenMessageUsage.size === 0) {
          const norm = normalizeAnthropicRawUsage(ev.usage);
          if (norm) fallbackResultUsage = norm;
        }

        const isError = ev.is_error === true || (typeof ev.subtype === 'string' && ev.subtype.startsWith('error'));
        if (isError) {
          const errList = Array.isArray(ev.errors) ? ev.errors.filter(Boolean).join('; ') : '';
          const msg = (typeof ev.result === 'string' && ev.result.trim())
            || errList
            || `Claude Code ended with ${ev.subtype || 'error'}`;
          turnFailedError = redactSecretsAndCredentials(msg);
          phase = 'failed';
        } else {
          if (typeof ev.result === 'string' && ev.result.trim()) {
            finalText = ev.result.trim();
            if (steps.length === 0) {
              steps.push({ index: 1, thinking: '', text: truncateText(finalText, MAX_STEP_TEXT_CHARS), toolCalls: [] });
            } else {
              const lastStep = steps[steps.length - 1];
              if (!lastStep.text) lastStep.text = truncateText(finalText, MAX_STEP_TEXT_CHARS);
            }
          }
          phase = 'completed';
        }
        emitSnapshotNow('result');
        return;
      }

      if (evType === 'error') {
        const msg = ev.error?.message || ev.message || (typeof ev.error === 'string' ? ev.error : 'Claude error');
        if (msg) nonFatalWarnings.push(redactSecretsAndCredentials(msg));
      }
    };

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (emitThrottleTimer) clearTimeout(emitThrottleTimer);
      termination?.dispose();
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      // Clean transient _rawInput references
      for (const rec of toolRecordById.values()) {
        delete rec._rawInput;
      }
      if (err) rejectPromise(err);
      else resolvePromise(val);
    };

    const onAbort = () => {
      aborted = true;
      termination?.terminate();
    };

    let child;
    try {
      child = spawnFn(cleanBin, args, {
        cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: true,
        shell: false
      });
    } catch (err) {
      finish(makeCodedError(err?.code || 'claude-spawn-failed', `Failed to spawn Claude Code: ${redactSecretsAndCredentials(err?.message || err)}`));
      return;
    }

    termination = manageWorkerTermination(child, completeChild);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        termination.terminate();
      }, timeoutMs);
      timer.unref?.();
    }

    const useIdleWatchdog = Number.isFinite(idleTimeoutMs)
      && idleTimeoutMs > 0
      && (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || idleTimeoutMs < timeoutMs);
    const resetIdleTimer = () => {
      if (!useIdleWatchdog || settled || timedOut || aborted || stalledOut) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (timedOut || aborted) return;
        stalledOut = true;
        termination.terminate();
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };
    resetIdleTimer();

    if (child.stdin) {
      child.stdin.on('error', err => {
        if (!stdinWriteError) stdinWriteError = err;
        if (err?.code !== 'EPIPE') termination.terminate();
      });
      try {
        child.stdin.end(String(stdinPayload), 'utf8', err => {
          if (err && !stdinWriteError) {
            stdinWriteError = err;
            if (err.code !== 'EPIPE') termination.terminate();
          }
        });
      } catch (err) {
        if (!stdinWriteError) stdinWriteError = err;
        if (err?.code !== 'EPIPE') termination.terminate();
      }
    }

    const processStdoutChunk = textChunk => {
      if (!textChunk) return;
      let cursor = 0;
      while (cursor < textChunk.length) {
        const nlIdx = textChunk.indexOf('\n', cursor);
        if (nlIdx === -1) {
          if (droppingOversizeLine) break;
          const rem = textChunk.slice(cursor);
          if (stdoutBuf.length + rem.length > MAX_NDJSON_LINE_CHARS) {
            stdoutBuf = '';
            droppingOversizeLine = true;
          } else {
            stdoutBuf += rem;
          }
          break;
        }
        const segment = textChunk.slice(cursor, nlIdx);
        cursor = nlIdx + 1;
        if (droppingOversizeLine) {
          droppingOversizeLine = false;
          stdoutBuf = '';
          continue;
        }
        if (stdoutBuf.length + segment.length > MAX_NDJSON_LINE_CHARS) {
          stdoutBuf = '';
          continue;
        }
        const fullLine = (stdoutBuf + segment).trim();
        stdoutBuf = '';
        if (!fullLine) continue;
        try {
          handleEvent(JSON.parse(fullLine));
        } catch {
          // Ignore non-JSON diagnostic lines
        }
      }
    };

    child.stdout?.on('data', chunk => {
      resetIdleTimer();
      const decoded = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
      processStdoutChunk(decoded);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      resetIdleTimer();
      if (stderrText.length < MAX_STDERR_CHARS) {
        stderrText += chunk.slice(0, MAX_STDERR_CHARS - stderrText.length);
      }
    });

    child.once('error', err => {
      finish(makeCodedError(err?.code || 'claude-spawn-failed', `Claude Code process error: ${redactSecretsAndCredentials(err?.message || err)}`));
    });

    child.once('close', completeChild);
    function completeChild(code) {
      if (settled) return;
      const tailDecoded = stdoutDecoder.end();
      if (tailDecoded) processStdoutChunk(tailDecoded);
      const trailing = !droppingOversizeLine ? stdoutBuf.trim() : '';
      stdoutBuf = '';
      if (trailing) {
        try {
          handleEvent(JSON.parse(trailing));
        } catch {}
      }

      const durationMs = Math.max(0, now() - startedAt);
      if (aborted) {
        finish(createAbortError(signal?.reason));
        return;
      }
      if (stalledOut) {
        finish(makeCodedError('TIMEOUT', `Claude Code stalled with no activity for ${idleTimeoutMs}ms`));
        return;
      }
      if (timedOut) {
        finish(makeCodedError('TIMEOUT', `Claude Code timed out after ${timeoutMs}ms`));
        return;
      }

      const exitCode = typeof code === 'number' ? code : 1;
      if (stdinWriteError && !(stdinWriteError.code === 'EPIPE' && exitCode === 0 && resultReceived && !turnFailedError)) {
        finish(makeCodedError(
          stdinWriteError.code || 'STDIN_WRITE_ERROR',
          `Failed writing prompt to Claude Code stdin: ${stdinWriteError.message || stdinWriteError}`
        ));
        return;
      }

      const succeeded = exitCode === 0 && resultReceived && !turnFailedError;
      if (!succeeded) {
        const detail = turnFailedError
          || nonFatalWarnings[nonFatalWarnings.length - 1]
          || stderrText.trim()
          || (!resultReceived && exitCode === 0 ? 'Claude Code exited without emitting a terminal result event' : `Claude Code exited with code ${exitCode}`);
        finish(classifyClaudeFailureError(detail, exitCode));
        return;
      }

      const finalTel = getTelemetryFields(durationMs);
      const touch = buildTouchedSummary();
      finish(null, {
        ok: true,
        sessionId: activeSessionId,
        model: observedModel,
        resumeCommand: ephemeral ? '' : resumeCommand,
        ...(ephemeral ? { ephemeral: true, resumable: false } : { resumable: Boolean(activeSessionId) }),
        text: finalText.trim(),
        steps: steps.map(s => ({
          index: s.index,
          thinking: s.thinking,
          text: s.text,
          toolCalls: s.toolCalls.map(({ _rawInput, ...tc }) => ({ ...tc }))
        })),
        usage: finalTel.usage,
        lastInputTokens: finalTel.lastInputTokens,
        lastCachedTokens: finalTel.lastCachedTokens,
        contextWindow: finalTel.contextWindow,
        claudeContextWindow: finalTel.claudeContextWindow,
        speedTps: finalTel.speedTps,
        touchedFiles: touch.touchedFiles,
        totalAdded: touch.totalAdded,
        totalRemoved: touch.totalRemoved,
        warnings: nonFatalWarnings,
        durationMs
      });
    }
  });
}
