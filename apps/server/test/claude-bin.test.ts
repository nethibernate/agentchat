import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  claudeModelId, compareVersions, findClaude, findDesktopClaude, findWindowsDesktopClaude,
  isThirdPartyClaude, normalizeClaudeModels, parseClaudeAuthStatus, runInTerminal, shellPath,
} from '../src/agents/claude-bin.ts';
import { agentEnv } from '../src/agents/env.ts';

function touch(p: string) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, 'bin');
  return p;
}

test('compareVersions compares semver segments and prereleases numerically', () => {
  assert.ok(compareVersions('2.1.345', '2.1.40') > 0);
  assert.ok(compareVersions('2.1.40', '2.1.40-alpha.1') > 0);
  assert.ok(compareVersions('2.1.40-beta.2', '2.1.40-beta.10') < 0);
  assert.equal(compareVersions('2.1.40', '2.1.40'), 0);
});

test('findClaude prioritizes explicit/env override, then CLI, then npm native bin, then Desktop', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentchat-claude-bin-'));
  try {
    const home = join(root, 'home');
    const appData = join(root, 'roaming');
    const localAppData = join(root, 'local');
    const baseEnv = { PATH: '', APPDATA: appData, LOCALAPPDATA: localAppData };

    // Nothing installed -> null (never falls back to node_modules).
    assert.equal(findClaude({ env: baseEnv, platform: 'win32', home }), null);

    // Windows Claude Desktop MSIX + 3p fallback: prefers .verified over unverified, then highest semver.
    const oldVerified = touch(join(localAppData, 'Claude-Data', 'claude_abc', 'claude-code', '2.1.40', 'h1', 'claude.exe'));
    touch(join(localAppData, 'Claude-Data', 'claude_abc', 'claude-code', '2.1.40', 'h1', '.verified'));
    const newerUnverified = touch(join(localAppData, 'Claude-Data', 'claude_abc', 'claude-code', '2.1.500', 'h2', 'claude.exe'));
    const newestVerified3p = touch(join(localAppData, 'Packages', 'Claude_pzs8sx', 'LocalCache', 'Local', 'Claude-3p', 'claude-code', '2.1.345', 'h3', 'claude.exe'));
    touch(join(localAppData, 'Packages', 'Claude_pzs8sx', 'LocalCache', 'Local', 'Claude-3p', 'claude-code', '2.1.345', 'h3', '.verified'));

    const foundDesktop = findWindowsDesktopClaude({ LOCALAPPDATA: localAppData, APPDATA: appData });
    assert.equal(foundDesktop, newestVerified3p);
    assert.notEqual(foundDesktop, newerUnverified);
    assert.notEqual(foundDesktop, oldVerified);
    assert.equal(isThirdPartyClaude(newestVerified3p), true);
    assert.equal(isThirdPartyClaude(oldVerified), false);
    assert.equal(findClaude({ env: baseEnv, platform: 'win32', home }), newestVerified3p);

    // npm global @anthropic-ai/claude-code native binary beats Desktop fallback.
    const npmBin = touch(join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
    assert.equal(findClaude({ env: baseEnv, platform: 'win32', home }), npmBin);

    // ~/.local/bin CLI beats npm global fallback.
    const localCli = touch(join(home, '.local', 'bin', 'claude.exe'));
    assert.equal(findClaude({ env: baseEnv, platform: 'win32', home }), localCli);

    // CLAUDE_CODE_EXECUTABLE / AGENTCHAT_CLAUDE_EXE override beats everything (quotes stripped).
    const custom = touch(join(root, 'custom', 'claude.exe'));
    assert.equal(findClaude({ env: { ...baseEnv, CLAUDE_CODE_EXECUTABLE: `"${custom}"` }, platform: 'win32', home }), custom);
    assert.equal(findClaude({ env: { ...baseEnv, AGENTCHAT_CLAUDE_EXE: custom }, platform: 'win32', home }), custom);

    // Explicit Windows .cmd maps to its sibling native claude.exe; bare .cmd without sibling exe is ignored.
    const cmdWithExe = touch(join(appData, 'npm', 'claude.cmd'));
    assert.equal(findClaude({ env: { ...baseEnv, CLAUDE_CODE_EXECUTABLE: cmdWithExe }, platform: 'win32', home }), npmBin);
    const bareCmd = touch(join(root, 'orphan', 'claude.cmd'));
    assert.equal(findClaude({ env: { ...baseEnv, CLAUDE_CODE_EXECUTABLE: bareCmd }, platform: 'win32', home }), localCli);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findClaude sorts POSIX nvm versions by semver (v22.13.0 > v22.9.0 > v8.17.0)', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentchat-claude-nvm-'));
  try {
    touch(join(root, '.nvm', 'versions', 'node', 'v8.17.0', 'bin', 'claude'));
    touch(join(root, '.nvm', 'versions', 'node', 'v22.9.0', 'bin', 'claude'));
    const newest = touch(join(root, '.nvm', 'versions', 'node', 'v22.13.0', 'bin', 'claude'));
    assert.equal(findClaude({ env: { PATH: '' }, platform: 'linux', home: root }), newest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findDesktopClaude discovers verified macOS Claude Desktop built-in binary', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentchat-claude-mac-'));
  try {
    const v1 = touch(join(root, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.10', 'h1', 'claude.app', 'Contents', 'MacOS', 'claude'));
    touch(join(root, 'Library', 'Application Support', 'Claude', 'claude-code', '2.1.10', 'h1', '.verified'));
    const v2 = touch(join(root, 'Library', 'Application Support', 'Claude-3p', 'claude-code', '2.1.99', 'h2', 'claude.app', 'Contents', 'MacOS', 'claude'));
    touch(join(root, 'Library', 'Application Support', 'Claude-3p', 'claude-code', '2.1.99', 'h2', '.verified'));
    assert.equal(findDesktopClaude(root), v2);
    assert.notEqual(findDesktopClaude(root), v1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseClaudeAuthStatus classifies subscription, apiKey, none, and unknown outputs', () => {
  assert.equal(parseClaudeAuthStatus('{"loggedIn":true,"authMethod":"claude.ai"}'), 'subscription');
  assert.equal(parseClaudeAuthStatus('info\n{"loggedIn":true,"authMethod":"oauth_token","apiProvider":"firstParty"}\n'), 'subscription');
  assert.equal(parseClaudeAuthStatus('{"loggedIn":true,"authMethod":"api_key"}'), 'apiKey');
  assert.equal(parseClaudeAuthStatus('{"loggedIn":false}'), 'none');
  assert.equal(parseClaudeAuthStatus('unknown command: auth'), undefined);
  assert.equal(parseClaudeAuthStatus(''), undefined);
});

test('normalizeClaudeModels deduplicates aliases/default and preserves canonical AgentChat model IDs', () => {
  assert.equal(claudeModelId('claude-opus-5-5[1M]'), 'claude-opus-5.5');
  assert.equal(claudeModelId('claude-haiku-4-5-20251001'), 'claude-haiku-4.5');
  assert.equal(claudeModelId('claude-sonnet-4-6'), 'claude-sonnet-4.6');
  // Bedrock inference-profile ARNs must not collide when truncated to 32 chars.
  assert.equal(
    claudeModelId('arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6-v1:0'),
    'claude-sonnet-4.6',
  );
  assert.equal(
    claudeModelId('arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.anthropic.claude-opus-4-6-v1:0'),
    'claude-opus-4.6',
  );
  // Reserved mention names are prefixed so they never collide with @all / @所有人.
  assert.equal(claudeModelId('all'), 'claude-all');
  assert.equal(claudeModelId('所有人'), 'claude-所有人');

  const models = normalizeClaudeModels([
    { value: 'default', resolvedModel: 'claude-opus-5-5[1m]', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'opus', resolvedModel: 'claude-opus-5-5[1M]', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'fable', resolvedModel: 'claude-fable-5-2[1M]', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5[1M]', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'haiku', resolvedModel: 'claude-haiku-5-5', supportsEffort: false },
    { value: 'claude-opus-5-5[1M]', resolvedModel: 'claude-opus-5-5[1m]', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ]);

  assert.deepEqual(models.map(m => m.id), ['claude-opus-5.5', 'claude-fable-5.2', 'claude-sonnet-5.5', 'claude-haiku-5.5']);
  assert.equal(models[0]!.defaultEffort, 'high');
  assert.equal(models[0]!.note, '1M 上下文');
  assert.equal(models[2]!.defaultEffort, 'medium');
  assert.deepEqual(models[3]!.efforts, []);
  assert.equal(models[3]!.defaultEffort, '');

  // When default resolves to a model not covered by other rows, keep it.
  const onlyDefault = normalizeClaudeModels([{ value: 'default', resolvedModel: 'claude-custom-1-0' }]);
  assert.equal(onlyDefault.length, 1);
  assert.equal(onlyDefault[0]!.id, 'claude-custom-1.0');
  assert.equal(onlyDefault[0]!.model, '');
});

test('shellPath and runInTerminal format platform-appropriate login commands', () => {
  assert.equal(shellPath("C:\\Program Files\\Claude's\\claude.exe", 'win32'), "& 'C:\\Program Files\\Claude''s\\claude.exe'");
  assert.match(runInTerminal('C:\\a\\claude.exe', 'auth login', 'win32'), /PowerShell.*& 'C:\\a\\claude\.exe' auth login/);
  assert.equal(shellPath('/Applications/Claude App/claude', 'darwin'), "'/Applications/Claude App/claude'");
  assert.equal(shellPath('/usr/local/bin/claude', 'darwin'), '/usr/local/bin/claude');
});

test('agentEnv(claude-code) strips host-managed markers even when CLAUDECODE is absent', () => {
  const env = agentEnv('claude-code', {
    PATH: '/usr/bin',
    ANTHROPIC_BASE_URL: 'https://gateway.example',
    CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
  });
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://gateway.example');
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
  assert.equal(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, undefined);
});
