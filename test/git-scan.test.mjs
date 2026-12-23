// Map scans repos the user merely opened, so a repo's own .git/config is untrusted. filterOverrides
// stops it from choosing a clean/smudge/process command for a scan's `git status`. No repo here
// defines a harmful filter command.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { filterOverrides } from '../bin/lib/git-scan.mjs'

// The machine's own config (git-lfs is often installed globally) must not decide these.
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = os.devNull

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
const mkrepo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenttrail-filter-'))
  after(() => fs.rmSync(dir, { recursive: true, force: true }))
  git(dir, 'init', '-q')
  return dir
}

test('filterOverrides empties every filter driver', () => {
  const dir = mkrepo()
  git(dir, 'config', 'filter.lfs.clean', 'cat')
  git(dir, 'config', 'filter.lfs.smudge', 'cat')
  git(dir, 'config', 'filter.crypt.process', 'cat')
  const off = (name) => ['clean=', 'smudge=', 'process=', 'required=false'].flatMap((kv) => ['-c', `filter.${name}.${kv}`])
  assert.deepEqual(filterOverrides(dir), [...off('lfs'), ...off('crypt')])
})

test('git status still works with the required driver that git lfs install sets up', () => {
  const dir = mkrepo()
  git(dir, 'config', 'filter.lfs.clean', 'cat')
  git(dir, 'config', 'filter.lfs.required', 'true')
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=lfs\n')
  fs.writeFileSync(path.join(dir, 'a.bin'), 'same\n')
  git(dir, 'add', '.')
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'x')
  fs.utimesSync(path.join(dir, 'a.bin'), 1, 1) // stat-dirty, so status has to read the content
  const off = filterOverrides(dir)
  assert.ok(off)
  assert.equal(git(dir, '--no-optional-locks', ...off, 'status', '--porcelain'), '')
})

test('filterOverrides fails closed on a filter name that could splice a value', () => {
  const dir = mkrepo()
  fs.appendFileSync(path.join(dir, '.git', 'config'), '[filter "a=b"]\n\tclean = cat\n')
  assert.equal(filterOverrides(dir), null)
})

test('filterOverrides has nothing to add when no filters are defined', () => {
  assert.deepEqual(filterOverrides(mkrepo()), [])
})
