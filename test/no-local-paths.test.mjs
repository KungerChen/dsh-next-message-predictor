// The repository is public: no file in it may name a location on someone's
// machine. Scripts find what they need through tools/lib/local-env.mjs
// (environment variables, the untracked tools/local.config.json, standard
// install locations); documentation uses placeholders such as <插件目录>.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Turn one .gitignore pattern into a matcher over repository-relative paths. */
function gitignoreRule(pattern) {
  const dirOnly = pattern.endsWith('/')
  const body = pattern.replace(/\/+$/u, '')
  const anchored = body.includes('/')
  const regex = body
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*\*/gu, '\u0000')
    .replace(/\*/gu, '[^/]*')
    .replace(/\u0000/gu, '.*')
  return { dirOnly, anchored, regex: new RegExp(anchored ? `^${regex}$` : `(?:^|/)${regex}$`, 'u') }
}

/** Whether the fallback walk should skip a repository-relative file path. */
function ignoredByGitignore(relative, rules) {
  const parts = relative.split('/')
  for (const rule of rules) {
    if (rule.dirOnly) {
      for (let i = 1; i < parts.length; i += 1) {
        if (rule.regex.test(parts.slice(0, i).join('/'))) return true
      }
      continue
    }
    if (rule.regex.test(relative) || rule.regex.test(parts[parts.length - 1])) return true
  }
  return false
}

/** Rules from the repository's .gitignore; ignore! negations are not used here. */
function gitignoreRules() {
  const rules = []
  try {
    for (const line of readFileSync(join(root, '.gitignore'), 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('!')) continue
      rules.push(gitignoreRule(trimmed))
    }
  } catch {
    /* no .gitignore: scan everything below */
  }
  return rules
}

/**
 * Tracked files, or (outside a usable git checkout) every file except the ones
 * .gitignore excludes. The fallback must keep the same promise as `git ls-files`:
 * files that a git checkout would ignore are not part of the repository, while
 * untracked files that would be committed (for example a new maintenance note)
 * are still scanned.
 */
function repositoryFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const files = out.split('\0').filter((name) => name !== '')
    if (files.length > 0) return files
  } catch {
    /* not a git checkout: walk the tree instead */
  }
  const rules = gitignoreRules()
  const skipped = new Set(['.git', 'node_modules'])
  const files = []
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir)) {
      if (skipped.has(name)) continue
      const full = join(dir, name)
      const relative = prefix === '' ? name : `${prefix}/${name}`
      if (statSync(full).isDirectory()) walk(full, relative)
      else if (!ignoredByGitignore(relative, rules)) files.push(relative)
    }
  }
  walk(root, '')
  return files
}

const TEXT_FILE = /\.(md|mjs|js|json|jsonl|ya?ml|ps1|svg|txt)$|^(NOTICE|LICENSE|\.gitignore|\.gitattributes)$/

/**
 * What counts as a machine location:
 * - a drive letter followed by at least one folder, with either kind of slash;
 * - a named user's home folder (under "Users" or "home"), unless the name is a
 *   placeholder or a variable.
 * The second test below shows the shapes; they are built from parts there so
 * this file does not trip its own scan.
 */
const PATTERNS = [
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/]+[A-Za-z0-9 _.()-]+[\\/]/g,
  /[\\/](?:Users|home)[\\/]+(?![<$%{*])[A-Za-z0-9._-]+/g,
]

/** Deliberate, made-up samples. Keep this list short and explain each entry. */
const ALLOWED = [
  // test/p2-context.test.mjs: a path-shaped string that redaction must leave alone.
  'D:/projects/app/',
]

test('no tracked file names a location on a particular machine', () => {
  const findings = []
  for (const file of repositoryFiles()) {
    if (!TEXT_FILE.test(file) && !TEXT_FILE.test(file.split('/').pop())) continue
    let text
    try {
      text = readFileSync(join(root, file), 'utf8')
    } catch {
      continue // listed by git but deleted in the working tree
    }
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      for (const pattern of PATTERNS) {
        for (const match of line.matchAll(pattern)) {
          if (ALLOWED.some((allowed) => line.slice(match.index).startsWith(allowed))) continue
          findings.push(`${file}:${index + 1}: ${match[0]}`)
        }
      }
    })
  }
  assert.deepEqual(findings, [], 'local paths found; use tools/lib/local-env.mjs in scripts and placeholders in documentation')
})

test('the scan recognises the shapes it is meant to catch', () => {
  const hit = (line) => PATTERNS.some((pattern) => new RegExp(pattern.source).test(line))
  const drive = 'Q:'
  assert.equal(hit(`${drive}\\Some Folder\\app.exe`), true)
  assert.equal(hit(`'${drive}/work/tool/index.js'`), true)
  assert.equal(hit(['C:', 'Users', 'someone', '.dsh'].join('\\')), true)
  assert.equal(hit(['', 'home', 'someone', '.dsh'].join('/')), true)
  // Placeholders, variables, URLs and ordinary prose are fine.
  assert.equal(hit('<DSH 安装目录>\\resources\\runtime\\cli\\bin\\dsh.cmd'), false)
  assert.equal(hit('$env:USERPROFILE\\.dsh\\sessions'), false)
  assert.equal(hit('http://127.0.0.1:3090/?token=<per-boot token>'), false)
  assert.equal(hit('https://github.com/owner/repo/blob/main/file.ts'), false)
  assert.equal(hit('scratch\\logs\\web-3090.url.txt'), false)
  assert.equal(hit('ratio a:b/c'), false)
})

test('the fallback walk honours .gitignore and still scans files that would be tracked', () => {
  const rules = gitignoreRules()
  assert.ok(rules.length > 0, '.gitignore rules were not read')
  // Ignored working output (logs, screenshots, isolated profiles, extracted code, local probes).
  assert.equal(ignoredByGitignore('scratch/logs/web-3090.out.log', rules), true)
  assert.equal(ignoredByGitignore('scratch/evidence/batch1-p1-report.json', rules), true)
  assert.equal(ignoredByGitignore(['scratch', 'data-home-focus-20261115-approved', 'home', 'storages', 'workspace.json'].join('/'), rules), true)
  assert.equal(ignoredByGitignore('scratch/asar-copy/cordis-lib.js', rules), true)
  assert.equal(ignoredByGitignore('scratch/extract-session-evidence.mjs', rules), true)
  assert.equal(ignoredByGitignore('scratch/probe-dom.mjs', rules), true)
  assert.equal(ignoredByGitignore('tools/local.config.json', rules), true)
  assert.equal(ignoredByGitignore('scratch/logs/deep/dir/file.log', rules), true)
  // Would-be-tracked content must still be scanned, including new documentation.
  assert.equal(ignoredByGitignore('docs/maintenance/20261117-release-0.8.0-prep.md', rules), false)
  assert.equal(ignoredByGitignore('src/host/context-builder.js', rules), false)
  assert.equal(ignoredByGitignore('README.md', rules), false)
  assert.equal(ignoredByGitignore('test/no-local-paths.test.mjs', rules), false)
  assert.equal(ignoredByGitignore('scratch/button-off-patch.json', rules), false)
  assert.equal(ignoredByGitignore('.gitignore', rules), false)
})
