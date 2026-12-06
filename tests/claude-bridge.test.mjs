import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  buildClaudeChildEnv,
  buildClaudePermissionArgs,
  buildClaudeResumeCommand,
  clearClaudeCaches,
  detectClaudeBinary,
  isClaudeDesktopGuiPath,
  listClaudeModels,
  prepareClaudeImages,
  readClaudeConfigDefaults,
  runClaudeExec
} from '../lib/claude-bridge.mjs';

// An explicit proxy setting bypasses host proxy discovery. Every CLI call is mocked.
const env = { HTTPS_PROXY: 'http://proxy.invalid:8080' };
const version = '2.1.42';
const windowsHome = 'C:\\FakeHome';
const localAppData = win32.join(windowsHome, 'AppData', 'Local');
const macDesktop = '/Applications/Claude.app/Contents/MacOS/Claude';
const windowsDesktop = win32.join(localAppData, 'AnthropicClaude', 'claude.exe');
const cliPath = '/mock/bin/claude';
const sessionId = 'c0ffee00-1111-4222-8333-abcdef123456';
const fable = 'claude-fable-5-2[1m]';

function probeResult(stdout = '', exitCode = 0) {
  return { ok: exitCode === 0, exitCode, stdout, stderr: '' };
}

test('isClaudeDesktopGuiPath identifies Windows and macOS Desktop executables', () => {
  assert.equal(isClaudeDesktopGuiPath(windowsDesktop), true);
  assert.equal(isClaudeDesktopGuiPath(windowsDesktop.toUpperCase().replaceAll('\\', '/')), true);
  assert.equal(isClaudeDesktopGuiPath(macDesktop), true);
  assert.equal(isClaudeDesktopGuiPath(win32.join(localAppData, 'Programs', 'claude-code', 'claude.exe')), false);
  assert.equal(isClaudeDesktopGuiPath('/opt/homebrew/bin/claude'), false);
});

for (const [platform, lookup, desktopPath] of [
  ['win32', 'where.exe', windowsDesktop],
  ['darwin', 'which', macDesktop]
]) {
  test(`detectClaudeBinary skips the ${platform} Desktop executable returned by ${lookup}`, async () => {
    const calls = [];
    const detected = await detectClaudeBinary({
      force: true,
      platform,
      home: platform === 'win32' ? windowsHome : '/Users/fake',
      env: { ...env, LOCALAPPDATA: localAppData },
      existsFn: path => path === desktopPath,
      readdirFn: () => [],
      execFn: async (cmd, args) => {
        calls.push([cmd, args]);
        return probeResult(cmd === lookup ? `${desktopPath}\r\n` : `${version} (Claude Code)\n`);
      }
    });
    assert.deepEqual(calls, [[lookup, ['claude']]]);
    assert.equal(detected.available, false);
    assert.equal(detected.path, '');
  });
}

test('detectClaudeBinary skips a PATH alias that resolves to Claude Desktop', async t => {
  const { root } = makeImageWorkspace(t);
  const desktop = join(root, 'Claude.app', 'Contents', 'MacOS');
  mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, 'Claude'), 'Desktop executable fixture');
  const alias = join(root, 'bin');
  symlinkSync(desktop, alias, 'junction');
  const calls = [];
  const detected = await detectClaudeBinary({
    force: true, platform: 'darwin', home: root, env, existsFn: () => false,
    execFn: async cmd => {
      calls.push(cmd);
      return probeResult(cmd === 'which' ? `${join(alias, 'Claude')}\n` : `${version} (Claude Code)\n`);
    }
  });
  assert.deepEqual(calls, ['which']);
  assert.equal(detected.available, false);
});

for (const output of [version, `${version} (Other CLI)`]) {
  test(`detectClaudeBinary rejects unmarked version output ${JSON.stringify(output)}`, async () => {
    const detected = await detectClaudeBinary({
      force: true, platform: 'linux', home: '/home/fake', env, existsFn: () => false,
      execFn: async cmd => probeResult(cmd === 'which' ? `${cliPath}\n` : `${output}\n`)
    });
    assert.equal(detected.available, false);
  });
}

for (const useNative of [true, false]) {
  test(`detectClaudeBinary resolves the Windows npm shim to ${useNative ? 'bin/claude.exe' : 'Node with cli.js'}`, async () => {
    const npmDir = 'C:\\FakeRoaming\\npm';
    const nodePath = 'C:\\Program Files\\nodejs\\node.exe';
    const shim = win32.join(npmDir, 'claude.cmd');
    const pkg = win32.join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code');
    const nativePath = win32.join(pkg, 'bin', 'claude.exe');
    const cliJsPath = win32.join(pkg, 'cli.js');
    const installed = new Set([nativePath, nodePath, cliJsPath]);
    const calls = [];
    const detected = await detectClaudeBinary({
      force: true,
      platform: 'win32',
      arch: 'x64',
      home: windowsHome,
      env: { ...env, PATH: npmDir },
      nodePath,
      existsFn: path => installed.has(win32.normalize(path)),
      execFn: async (cmd, args) => {
        calls.push([win32.normalize(cmd), args.map(arg => win32.normalize(arg))]);
        if (cmd === 'where.exe') return probeResult(`${shim}\r\n`);
        if (win32.normalize(cmd) === nativePath && !useNative) return probeResult('', 1);
        return probeResult(`${version} (Claude Code)\n`);
      }
    });
    assert.deepEqual(calls, [
      ['where.exe', ['claude']],
      [nativePath, ['--version']],
      ...(useNative ? [] : [[nodePath, [cliJsPath, '--version']]])
    ]);
    assert.equal(detected.available, true);
    assert.equal(win32.normalize(detected.path), useNative ? nativePath : nodePath);
    assert.equal(detected.cliJsPath && win32.normalize(detected.cliJsPath), useNative ? undefined : cliJsPath);
    assert.equal(detected.source, useNative ? 'claude-npm' : 'claude-npm-js');
    assert.equal(detected.version, version);
    assert.equal(detected.fromPath, true);
  });
}

for (const [platform, location] of [
  ['darwin', 'local'], ['linux', 'local'], ['darwin', 'Homebrew'], ['darwin', 'nvm'], ['linux', 'nvm']
]) {
  test(`detectClaudeBinary finds the ${platform} ${location} fallback after a PATH miss`, async () => {
    const home = platform === 'darwin' ? '/Users/fake' : '/home/fake';
    const nvmRoot = join(home, '.nvm', 'versions', 'node');
    const fallbacks = {
      local: join(home, '.local', 'bin', 'claude'),
      Homebrew: '/opt/homebrew/bin/claude',
      nvm: join(nvmRoot, 'v22.13.0', 'bin', 'claude')
    };
    const olderNvm = join(nvmRoot, 'v9.9.9', 'bin', 'claude');
    const expected = fallbacks[location];
    const calls = [];
    const detected = await detectClaudeBinary({
      force: true,
      platform,
      home,
      env,
      existsFn: path => path === expected || (location === 'nvm' && path === olderNvm),
      readdirFn: path => location === 'nvm' && path === nvmRoot ? [
        { name: 'v9.9.9', isDirectory: () => true },
        { name: 'v22.13.0', isDirectory: () => true }
      ] : [],
      execFn: async (cmd, args) => {
        calls.push([cmd, args]);
        return cmd === 'which' ? probeResult('', 1) : probeResult(`${version} (Claude Code)\n`);
      }
    });
    assert.deepEqual(calls, [['which', ['claude']], [expected, ['--version']]]);
    assert.equal(detected.available, true);
    assert.equal(detected.path, expected);
    assert.equal(detected.fromPath, false);
  });
}

const parentFlags = {
  CLAUDECODE: '1',
  CLAUDE_CODE_ENTRYPOINT: 'parent',
  CLAUDE_CODE_SESSION_ID: 'parent-code-session',
  CLAUDE_SESSION_ID: 'parent-session',
  CLAUDE_CODE_SIMPLE: '1',
  CLAUDE_CODE_SAFE_MODE: '1'
};
const credentials = { ANTHROPIC_API_KEY: 'fixture-api-key', ANTHROPIC_AUTH_TOKEN: 'fixture-auth-token' };

test('buildClaudeChildEnv strips parent flags, preserves credentials by default, and forces NO_COLOR', async () => {
  const base = { ...env, ...parentFlags, ...credentials, NO_COLOR: '0', KEEP_ME: 'yes' };
  assert.deepEqual(await buildClaudeChildEnv(base, { platform: 'linux' }), {
    ...env, ...credentials, KEEP_ME: 'yes', NO_COLOR: '1'
  });
  assert.equal(base.ANTHROPIC_API_KEY, credentials.ANTHROPIC_API_KEY);
  assert.equal(base.NO_COLOR, '0');
});

test('buildClaudeChildEnv strips credentials when stripEnvApiKey is true', async () => {
  const childEnv = await buildClaudeChildEnv({ ...env, ...parentFlags, ...credentials }, {
    platform: 'linux', stripEnvApiKey: true
  });
  assert.deepEqual(childEnv, { ...env, NO_COLOR: '1' });
});

test('buildClaudeChildEnv preserves credentials for Bedrock', async () => {
  const bedrockEnv = { ...env, CLAUDE_CODE_USE_BEDROCK: '1' };
  const childEnv = await buildClaudeChildEnv({ ...bedrockEnv, ...parentFlags, ...credentials }, { platform: 'linux' });
  assert.deepEqual(childEnv, { ...bedrockEnv, ...credentials, NO_COLOR: '1' });
});

test('buildClaudeChildEnv fills in a missing or stale Git Bash path on Windows', async () => {
  const programFiles = 'C:\\Program Files';
  const bashPath = win32.join(programFiles, 'Git', 'bin', 'bash.exe');
  for (const configured of [{}, { CLAUDE_CODE_GIT_BASH_PATH: 'C:\\missing\\bash.exe' }]) {
    const childEnv = await buildClaudeChildEnv({ ...env, ProgramFiles: programFiles, ...configured }, {
      home: windowsHome,
      platform: 'win32',
      existsFn: path => win32.normalize(path) === bashPath
    });
    assert.equal(win32.normalize(childEnv.CLAUDE_CODE_GIT_BASH_PATH), bashPath);
    assert.equal(childEnv.NO_COLOR, '1');
  }
});

test('buildClaudeChildEnv removes a stale Git Bash path when discovery fails', async () => {
  const childEnv = await buildClaudeChildEnv({ ...env, CLAUDE_CODE_GIT_BASH_PATH: 'C:\\missing\\bash.exe' }, {
    platform: 'win32', existsFn: () => false
  });
  assert.equal(Object.hasOwn(childEnv, 'CLAUDE_CODE_GIT_BASH_PATH'), false);
});

test('buildClaudeChildEnv retries Git Bash discovery after a miss', async t => {
  const { root } = makeImageWorkspace(t);
  const bin = join(root, 'Git', 'bin');
  const bashPath = join(bin, 'bash.exe');
  const base = { ...env, ProgramFiles: root, 'ProgramFiles(x86)': root, LOCALAPPDATA: root };
  const options = { platform: 'win32', home: root };
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', path => path === bashPath && exists(path));
  syncBuiltinESMExports();
  clearClaudeCaches();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    clearClaudeCaches();
  });
  const before = await buildClaudeChildEnv(base, options);
  assert.equal(Object.hasOwn(before, 'CLAUDE_CODE_GIT_BASH_PATH'), false);
  mkdirSync(bin, { recursive: true });
  writeFileSync(bashPath, 'Git Bash fixture');
  assert.equal((await buildClaudeChildEnv(base, options)).CLAUDE_CODE_GIT_BASH_PATH, bashPath);
});

function configFixture() {
  const home = join(tmpdir(), 'agy-mock-claude-home');
  const files = new Map([
    [join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', effortLevel: 'xhigh' })],
    [join(home, '.claude.json'), JSON.stringify({
      additionalModelOptionsCache: [{ value: fable, label: 'Fable (1M)', description: 'Research · Coding' }]
    })]
  ]);
  return {
    home,
    env,
    existsFn: path => files.has(path) || path === join(home, '.claude'),
    statFn: path => ({ isFile: () => files.has(path), size: Buffer.byteLength(files.get(path)) }),
    readFileFn: path => files.get(path)
  };
}

test('readClaudeConfigDefaults reads settings and dynamic model metadata from the Claude home files', () => {
  assert.deepEqual(readClaudeConfigDefaults(configFixture()), {
    model: 'opus',
    reasoningEffort: 'xhigh',
    additionalModels: [{ model: fable, displayName: 'Fable (1M)', description: 'Research / Coding' }]
  });
});

test('listClaudeModels exposes config defaults and a 1M Fable option when auth status reports logged out', async () => {
  const calls = [];
  const catalog = await listClaudeModels({
    ...configFixture(),
    force: true,
    platform: 'linux',
    readdirFn: () => [],
    execFn: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'which') return probeResult(`${cliPath}\n`);
      if (args[0] === '--version') return probeResult(`${version} (Claude Code)\n`);
      return probeResult(JSON.stringify({ loggedIn: false, authMethod: 'none' }), 1);
    }
  });
  assert.deepEqual(calls, [['which', ['claude']], [cliPath, ['--version']], [cliPath, ['auth', 'status', '--json']]]);
  assert.equal(catalog.available, true);
  assert.equal(catalog.loggedIn, false);
  assert.equal(catalog.authMethod, 'none');
  assert.equal(catalog.defaultModel, 'opus');
  assert.equal(catalog.defaultEffort, 'xhigh');
  assert.equal(catalog.defaultContextWindow, 200_000);
  assert.deepEqual(catalog.models.filter(model => model.isDefault).map(model => model.model), ['opus']);
  const dynamic = catalog.models.find(model => model.model === fable);
  assert.ok(dynamic);
  assert.equal(dynamic.displayName, 'Fable (1M)');
  assert.equal(dynamic.description, 'Research / Coding');
  assert.equal(dynamic.contextWindow, 1_000_000);
  assert.equal(dynamic.defaultReasoningEffort, 'xhigh');
});

test('buildClaudePermissionArgs returns the exact flags for each supported tier', () => {
  assert.deepEqual(buildClaudePermissionArgs('read-only'), [
    '--restricted', '--strict-mcp-config', '--permission-mode', 'plan',
    '--permission-prompts', 'none', '--tools', 'Read,Glob,Grep'
  ]);
  assert.deepEqual(buildClaudePermissionArgs('workspace-write'), [
    '--restricted', '--strict-mcp-config', '--permission-mode', 'acceptEdits',
    '--permission-prompts', 'none', '--tools', 'Read,Glob,Grep,Edit,Write'
  ]);
  assert.deepEqual(buildClaudePermissionArgs('full-access'), [
    '--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions'
  ]);
});

test('buildClaudePermissionArgs rejects workspace-exec', () => {
  assert.throws(() => buildClaudePermissionArgs('workspace-exec'), { code: 'unsupported-permission' });
});

const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

function makeImageWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-claude-images-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  return { root, cwd };
}

test('prepareClaudeImages confines absolute and parent-relative paths to the workspace', t => {
  const { root, cwd } = makeImageWorkspace(t);
  const outside = join(root, 'outside.png');
  writeFileSync(outside, pngHeader);
  for (const permission of ['read-only', 'workspace-write']) {
    for (const path of [outside, '../outside.png']) {
      const prepared = prepareClaudeImages([path], { cwd, permission });
      assert.equal(prepared.ok, false, `${permission}: ${path}`);
      assert.equal(prepared.code, 'PATH_ESCAPE');
    }
  }
  assert.deepEqual(prepareClaudeImages(['../outside.png'], { cwd, permission: 'full-access' }), {
    ok: true, images: [realpathSync(outside)], imageBlocks: []
  });
});

test('prepareClaudeImages rejects a fake PNG and a valid header in an oversized file', t => {
  const { cwd } = makeImageWorkspace(t);
  writeFileSync(join(cwd, 'fake.png'), 'Plain text masquerading as a PNG.');
  const oversized = join(cwd, 'oversized.png');
  writeFileSync(oversized, pngHeader);
  truncateSync(oversized, 5 * 1024 * 1024 + 1);

  const fake = prepareClaudeImages(['fake.png'], { cwd, encode: true });
  assert.equal(fake.ok, false);
  assert.equal(fake.code, 'invalid-image');
  assert.match(fake.error, /unsupported image format/i);
  const large = prepareClaudeImages(['oversized.png'], { cwd, encode: true });
  assert.equal(large.ok, false);
  assert.equal(large.code, 'invalid-image');
  assert.match(large.error, /exceeds 5 MiB limit/i);
});

test('prepareClaudeImages encodes a PNG signature as a base64 image block', t => {
  const { cwd } = makeImageWorkspace(t);
  const image = join(cwd, 'valid.png');
  writeFileSync(image, pngHeader);
  const realImage = realpathSync(image);
  const open = t.mock.method(fs, 'openSync');
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.deepEqual(prepareClaudeImages(['valid.png'], { cwd, encode: true }), {
    ok: true,
    images: [realImage],
    imageBlocks: [{ type: 'image', source: {
      type: 'base64', media_type: 'image/png', data: pngHeader.toString('base64')
    } }]
  });
  assert.equal(open.mock.calls.filter(({ arguments: args }) => args[0] === realImage).length, 1);
});

test('buildClaudeResumeCommand rejects an invalid UUID and quotes a Windows executable path with spaces', () => {
  const options = { binPath: 'C:\\Path With Space\\claude.exe', platform: 'win32' };
  assert.equal(buildClaudeResumeCommand({ ...options, sessionId: 'invalid-uuid' }), '');
  assert.equal(buildClaudeResumeCommand({ ...options, sessionId }), `& 'C:\\Path With Space\\claude.exe' --resume ${sessionId}`);
  assert.equal(buildClaudeResumeCommand({ ...options, binPath: "C:\\Jane's Folder\\claude.exe", sessionId }),
    `& 'C:\\Jane''s Folder\\claude.exe' --resume ${sessionId}`);
});

test('buildClaudeResumeCommand quotes each PowerShell metacharacter in a Windows executable path', () => {
  const options = { sessionId, platform: 'win32' };
  for (const character of "'&();$`{},#@%") {
    const binPath = `C:\\tools\\claude${character}code.exe`;
    const quotedPath = binPath.replaceAll("'", "''");
    assert.equal(buildClaudeResumeCommand({ ...options, binPath }), `& '${quotedPath}' --resume ${sessionId}`, character);
  }
  assert.equal(buildClaudeResumeCommand({ ...options, binPath: 'C:\\tools\\claude.exe' }),
    `C:\\tools\\claude.exe --resume ${sessionId}`);
});

function makeClaudeSpawn(events, { exitCode = 0, stderr = '' } = {}) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    queueMicrotask(() => {
      for (const [index, event] of events.entries()) {
        // Leave the last record unterminated to exercise the flush on close.
        child.stdout.write(JSON.stringify(event) + (index === events.length - 1 ? '' : '\n'));
      }
      child.stdout.end();
      child.stderr.end(stderr);
      child.emit('exit', exitCode);
      child.emit('close', exitCode);
    });
    return child;
  };
}

function runClaudeFixture(events, { exitCode, stderr, ...options } = {}) {
  let clock = 10_000;
  return runClaudeExec({
    binPath: cliPath,
    prompt: 'Fixture prompt',
    platform: 'linux',
    env,
    timeoutMs: 0,
    idleTimeoutMs: 0,
    now: () => (clock += 1_000),
    ...options,
    spawnFn: makeClaudeSpawn(events, { exitCode, stderr })
  });
}

const success = { type: 'result', subtype: 'success' };

test('runClaudeExec discards an oversized NDJSON line across chunks and resumes at the next record', () => {
  // Isolate the parser so a stuck synchronous loop can be terminated by the test runner.
  const bridgeUrl = new URL('../lib/claude-bridge.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { EventEmitter } from 'node:events';
    import { PassThrough } from 'node:stream';
    import { runClaudeExec } from ${JSON.stringify(bridgeUrl)};
    const result = await runClaudeExec({
      binPath: ${JSON.stringify(cliPath)}, prompt: 'Fixture prompt', platform: 'linux',
      env: ${JSON.stringify(env)}, timeoutMs: 0, idleTimeoutMs: 0,
      spawnFn() {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        queueMicrotask(() => {
          child.stdout.write('x'.repeat(8 * 1024 * 1024 + 1));
          child.stdout.write('still oversized');
          child.stdout.end('end of oversized line\\n' + JSON.stringify({ type: 'result', subtype: 'success', result: 'Recovered' }) + '\\n');
          child.stderr.end();
          child.emit('close', 0);
        });
        return child;
      }
    });
    process.stdout.write(result.text);
  `], { encoding: 'utf8', timeout: 5_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'Recovered');
});

function textDelta(text, parentToolUseId = null) {
  return {
    type: 'stream_event',
    parent_tool_use_id: parentToolUseId,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
  };
}

test('runClaudeExec reconciles streamed deltas with the matching complete assistant block', async () => {
  const snapshots = [];
  const result = await runClaudeFixture([
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_main', model: fable } } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    textDelta('Hello, '),
    textDelta('世界'),
    { type: 'assistant', message: { id: 'msg_main', content: [{ type: 'text', text: 'Hello, 世界!' }] } },
    success
  ], { onStepUpdate: snapshot => snapshots.push(snapshot) });

  assert.deepEqual(snapshots.filter(s => s.eventType === 'text_delta').map(s => s.finalText), [
    'Hello,', 'Hello, 世界'
  ]);
  const complete = snapshots.find(s => s.eventType === 'assistant');
  assert.equal(complete.finalText, 'Hello, 世界!');
  assert.equal(result.text, 'Hello, 世界!');
  assert.deepEqual(result.steps.map(step => step.text), ['Hello, 世界!']);
});

test('runClaudeExec replaces only the matching streamed subagent message on each parent tool card', async () => {
  const parentId = 'tool_agent';
  const otherParentId = 'tool_other_agent';
  const messageId = 'msg_subagent_report';
  const snapshots = [];
  const result = await runClaudeFixture([
    { type: 'assistant', message: { id: 'msg_main', content: [
      { type: 'text', text: 'Main answer' },
      { type: 'tool_use', id: parentId, name: 'Agent', input: { description: 'Inspect fixtures' } },
      { type: 'tool_use', id: otherParentId, name: 'Agent' }
    ] } },
    { type: 'assistant', parent_tool_use_id: parentId, message: {
      id: 'msg_subagent_intro', content: [{ type: 'text', text: 'Earlier message' }]
    } },
    { type: 'stream_event', parent_tool_use_id: parentId, event: {
      type: 'message_start', message: { id: messageId }
    } },
    textDelta('Streaming ', parentId),
    { type: 'stream_event', parent_tool_use_id: otherParentId, event: {
      type: 'message_start', message: { id: messageId }
    } },
    textDelta('Other draft', otherParentId),
    textDelta('progress', parentId),
    { type: 'assistant', parent_tool_use_id: parentId, message: {
      id: messageId, content: [{ type: 'text', text: 'Subagent report' }]
    } },
    { type: 'assistant', parent_tool_use_id: otherParentId, message: {
      id: messageId, content: [{ type: 'text', text: 'Other report' }]
    } },
    success
  ], { onStepUpdate: snapshot => snapshots.push(snapshot) });

  assert.deepEqual(snapshots.filter(s => s.eventType === 'subagent.delta').map(s => s.steps[0].toolCalls.map(tool => tool.output)), [
    ['Earlier message\nStreaming ', ''],
    ['Earlier message\nStreaming ', 'Other draft'],
    ['Earlier message\nStreaming progress', 'Other draft']
  ]);
  assert.equal(snapshots.find(s => s.eventType === 'subagent.assistant').finalText, 'Main answer');
  assert.equal(result.text, 'Main answer');
  assert.deepEqual(result.steps.map(step => step.text), ['Main answer']);
  assert.deepEqual(result.steps[0].toolCalls.map(tool => tool.output), ['Earlier message\nSubagent report', 'Other report']);
});

test('runClaudeExec reconciles subagent deltas sent without a message ID or start event', async () => {
  const parentId = 'tool_agent';
  const report = { type: 'assistant', parent_tool_use_id: parentId, message: {
    id: 'msg_subagent_report', content: [{ type: 'text', text: 'Subagent report' }]
  } };
  const result = await runClaudeFixture([
    { type: 'assistant', message: { id: 'msg_main', content: [
      { type: 'tool_use', id: parentId, name: 'Agent' }
    ] } },
    textDelta('Subagent ', parentId),
    textDelta('report', parentId),
    report,
    report,
    success
  ]);
  assert.equal(result.steps[0].toolCalls[0].output, 'Subagent report');
});

test('runClaudeExec counts snake_case tool_use_result diffs and excludes staged changes', async () => {
  const cwd = join(tmpdir(), 'agy-mock-claude-workspace');
  const result = await runClaudeFixture([
    { type: 'assistant', message: { id: 'msg_tools', content: [
      { type: 'tool_use', id: 'tool_edit', name: 'Edit', input: { file_path: join(cwd, 'src', 'actual.txt') } },
      { type: 'tool_use', id: 'tool_staged', name: 'Edit', input: { file_path: join(cwd, 'src', 'staged.txt') } }
    ] } },
    { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'tool_edit', content: 'Edit applied' }
    ] }, tool_use_result: {
      file_path: join(cwd, 'src', 'actual.txt'),
      structuredPatch: [{ lines: [' unchanged', '-old', '---old marker', '+new', '+++new marker', '\\ No newline at end of file'] }]
    } },
    { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'tool_staged', content: 'Edit staged' }
    ] }, tool_use_result: {
      file_path: join(cwd, 'src', 'staged.txt'),
      staged: true,
      structuredPatch: [{ lines: ['-pending old', '+pending new'] }]
    } },
    success
  ], { cwd, permission: 'workspace-write' });

  assert.deepEqual(result.touchedFiles, [{ path: 'src/actual.txt', added: 2, removed: 2 }]);
  assert.equal(result.totalAdded, 2);
  assert.equal(result.totalRemoved, 2);
  const [applied, staged] = result.steps[0].toolCalls;
  assert.equal(applied.summary, 'src/actual.txt (+2 -2)');
  assert.equal(applied.status, 'completed');
  assert.equal(applied.output, 'Edit applied');
  assert.equal(staged.status, 'completed');
  assert.equal(staged.output, 'Edit staged');
  assert.equal(staged.added, 0);
  assert.equal(staged.removed, 0);
});

test('runClaudeExec omits raw Write input from snapshots emitted before tool completion', async () => {
  const snapshots = [];
  const content = 'Full contents of the proposed file';
  await runClaudeFixture([
    { type: 'assistant', message: { id: 'msg_write', content: [
      { type: 'tool_use', id: 'tool_write', name: 'Write', input: { file_path: 'new.txt', content } }
    ] } },
    success
  ], { onStepUpdate: snapshot => snapshots.push(snapshot) });

  const tool = snapshots.find(s => s.eventType === 'assistant').steps[0].toolCalls[0];
  assert.equal(tool.name, 'Write');
  assert.equal(Object.hasOwn(tool, '_rawInput'), false);
  assert.equal(JSON.stringify(snapshots).includes(content), false);
});

test('runClaudeExec tracks per-result turn usage and keeps the context ring on the latest main message', async () => {
  const early = { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 };
  const latest = { input_tokens: 20, cache_read_input_tokens: 600, cache_creation_input_tokens: 380, output_tokens: 3 };
  const firstResult = {
    ...success,
    result_index: 0,
    model_usage_since_last_result: {
      [fable]: { inputTokens: 100, cacheReadInputTokens: 200, cacheCreationInputTokens: 50, outputTokens: 35 },
      haiku: { inputTokens: 20, cacheReadInputTokens: 30, outputTokens: 5 }
    }
  };
  const result = await runClaudeFixture([
    { type: 'assistant', message: { id: 'msg_early', model: fable, usage: early } },
    firstResult,
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_latest', model: fable, usage: early } } },
    { type: 'assistant', message: { id: 'msg_latest', model: fable, usage: latest } },
    { type: 'assistant', parent_tool_use_id: 'tool_agent', message: {
      id: 'msg_subagent', model: 'haiku', usage: { input_tokens: 3_000, output_tokens: 10 }
    } },
    firstResult,
    {
      ...success,
      result_index: 1,
      usage: { input_tokens: 50_000, output_tokens: 1_000 },
      modelUsage: { haiku: { contextWindow: 200_000 }, [fable]: { contextWindow: 500_000 } },
      model_usage_since_last_result: { [fable]: { input_tokens: 5, cache_read_input_tokens: 15, output_tokens: 2 } }
    }
  ]);

  assert.deepEqual(result.usage, { inputTokens: 420, cachedInputTokens: 245, outputTokens: 42, totalTokens: 462 });
  assert.equal(result.model, fable);
  assert.equal(result.lastInputTokens, 1_000);
  assert.equal(result.lastCachedTokens, 600);
  assert.equal(result.contextWindow, 500_000);
  assert.deepEqual(result.claudeContextWindow, {
    usedTokens: 1_000, cachedTokens: 600, newInputTokens: 400, maxTokens: 500_000,
    maxSource: 'runtime', usedPercent: 0.2, cacheHitPercent: 60
  });
});

for (const delta of [undefined, {}]) {
  test(`runClaudeExec uses distinct message usage when result deltas are ${delta ? 'empty' : 'absent'}`, async () => {
    const result = await runClaudeFixture([
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_main', model: fable,
        usage: { input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 1 }
      } } },
      { type: 'assistant', message: { id: 'msg_main', model: fable,
        usage: { input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 8 }
      } },
      { type: 'assistant', parent_tool_use_id: 'tool_agent', message: { id: 'msg_sub',
        usage: { input_tokens: 400, output_tokens: 2 }
      } },
      { ...success, usage: { input_tokens: 50_000, output_tokens: 1_000 }, model_usage_since_last_result: delta }
    ]);
    assert.deepEqual(result.usage, { inputTokens: 500, cachedInputTokens: 60, outputTokens: 10, totalTokens: 510 });
    assert.equal(result.claudeContextWindow.usedTokens, 100);
    assert.equal(result.claudeContextWindow.cacheHitPercent, 60);
    assert.equal(result.claudeContextWindow.maxTokens, 1_000_000);
    assert.equal(result.claudeContextWindow.maxSource, 'inferred');
  });
}

test('runClaudeExec falls back to result.usage when there is no message usage or result delta', async () => {
  const result = await runClaudeFixture([
    { ...success, usage: { input_tokens: 3, cache_creation_input_tokens: 5, cache_read_input_tokens: 7, output_tokens: 2 } }
  ]);
  assert.deepEqual(result.usage, {
    inputTokens: 15, cachedInputTokens: 7, newInputTokens: 8, outputTokens: 2, totalTokens: 17
  });
  assert.equal(result.claudeContextWindow, null);
});

test('runClaudeExec maps a logged-out CLI failure on stderr to claude-not-logged-in', async () => {
  await assert.rejects(runClaudeFixture([], { exitCode: 1, stderr: 'Not logged in. Please run /login.\n' }), {
    code: 'claude-not-logged-in', status: 401, exitCode: 1, message: /claude auth login/
  });
});

test('runClaudeExec maps a rate-limited result to rate_limit_exceeded with status 429', async () => {
  await assert.rejects(runClaudeFixture([
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['rate_limit_error: retry later'] }
  ], { exitCode: 0 }), {
    code: 'rate_limit_exceeded', status: 429, exitCode: 0, message: 'rate_limit_error: retry later'
  });
});
