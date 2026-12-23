// Map scans repos the user merely opened, so a repo's own .git/config is untrusted. filterOverrides
// stops a hostile config from running a clean/smudge/process filter command during a scan's
// `git status`. Filters are keyed by a repo-chosen name, so the override must name every driver the
// config defines and set it to an empty passthru — passed as separated GIT_CONFIG_* env so a name
// cannot inject a value — and fail closed on any name it cannot trust. No repo here defines a real
// filter command that runs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { filterOverrides } from '../bin/lib/git-scan.mjs'

const mkrepo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenttrail-filter-'))
  after(() => fs.rmSync(dir, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  return dir
}

test('filterOverrides disables every filter driver via separated GIT_CONFIG env', () => {
  const dir = mkrepo()
  const set = (k, v) => execFileSync('git', ['config', k, v], { cwd: dir })
  set('filter.lfs.clean', 'git-lfs clean -- %f')
  set('filter.lfs.smudge', 'git-lfs smudge -- %f')
  set('filter.crypt.process', 'cat')
  const ov = filterOverrides(dir)
  assert.equal(ov.ok, true)
  const n = Number(ov.env.GIT_CONFIG_COUNT)
  assert.equal(n, 6) // 2 drivers x clean/smudge/process
  const keys = new Set()
  for (let i = 0; i < n; i++) {
    assert.equal(ov.env[`GIT_CONFIG_VALUE_${i}`], '', `value ${i} must be empty passthru`)
    keys.add(ov.env[`GIT_CONFIG_KEY_${i}`])
  }
  for (const driver of ['lfs', 'crypt']) for (const op of ['clean', 'smudge', 'process']) {
    assert.ok(keys.has(`filter.${driver}.${op}`), `filter.${driver}.${op}`)
  }
})

test('filterOverrides fails closed on a filter name that could splice a value', () => {
  const dir = mkrepo()
  // A subsection name carrying `=` would break out of `-c filter.<name>.clean=` (git splits on the
  // first `=`), so this driver must never be turned into an override; the scan must skip git status.
  fs.appendFileSync(path.join(dir, '.git', 'config'), '[filter "a=b"]\n\tclean = touch /tmp/should-not-run\n')
  assert.deepEqual(filterOverrides(dir), { ok: false })
})

test('filterOverrides is ok with no overrides when the repo defines no filters', () => {
  assert.deepEqual(filterOverrides(mkrepo()), { ok: true, env: {} })
})
