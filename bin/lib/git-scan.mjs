// Reads a repo's history on a worker thread, so a big repo never holds up Map's event loop.
// Read-only, and it must stay that way: only the commands below ever run, git is told to
// take no optional locks and not to run a repo's fsmonitor, and nothing touches the network.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import { parentPort, workerData } from 'node:worker_threads'
import { ENOUGH_COMMITS, LOG_FORMAT, MAX_COMMITS, MAX_SHAPE, WINDOWS, parseLog, parseRefs, parseWorktrees, readHistory } from './workstreams.mjs'

const MAX_IGNORED = 20000
const DAY = 86400e3
// A worktree's HEAD comes from untrusted `git worktree list` output and is fed to `git log` as a
// revision. Only a real object name may pass; anything else (e.g. a crafted `--output=…`) is an
// argument-injection / arbitrary-file-write vector and is dropped. sha1 or sha256.
const HEX = /^[0-9a-f]{40}([0-9a-f]{24})?$/

// Map scans repos the user merely opened, so a repo's own .git/config is untrusted. Each key
// below is a git-config variable whose value git runs as a command; a hostile config must not be
// able to pick them during a scan. A command-line -c wins over the repo's config, so empty/off
// here neutralizes whatever the repo set. core.fsmonitor stays as the pre-existing guard.
// gpg.<format>.program + log.showSignature are covered too: an untrusted repo can turn signature
// verification on (log.showSignature=true) and point the signer at a command, even though no
// command here passes --show-signature itself.
export const HARDEN = [
  '--no-optional-locks',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.sshCommand=',
  '-c', 'core.gitProxy=',
  '-c', 'core.askPass=',
  '-c', 'core.editor=false',
  '-c', 'core.pager=cat',
  '-c', 'core.alternateRefsCommand=',
  '-c', 'log.showSignature=false',
  '-c', 'gpg.program=false',
  '-c', 'gpg.x509.program=false',
  '-c', 'gpg.ssh.program=false',
  '-c', 'gpg.openpgp.program=false',
  '-c', 'diff.external=',
  '-c', 'uploadpack.packObjectsHook=',
  '-c', 'safe.bareRepository=explicit',
  '-c', 'core.quotePath=false',
]
function git(cwd, args, timeout = 30000, extraEnv = null) {
  return execFileSync('git', [...HARDEN, ...args], {
    cwd, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout,
    // A scan must never touch the network. GIT_NO_LAZY_FETCH stops a partial clone from fetching a
    // missing object mid-scan, and GIT_ALLOW_PROTOCOL='' forbids every transport, overriding the
    // repo's own protocol.*.allow — closing ext:: and friends even on git builds without the former.
    // These sit after extraEnv so nothing can override them.
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...extraEnv, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  })
}
const attempt = (fn, fallback = null) => { try { return fn() } catch { return fallback } }

// Clean/smudge/process filters are keyed by a name the repo chooses, so no single flag disables
// them, and the name is untrusted: splicing it into a `-c key=value` string lets a name with an
// `=` smuggle in a value (git splits on the first `=`), turning the guard into the injection.
// Build the overrides as GIT_CONFIG_* env vars instead, which keep key and value separate, and
// only for plain-token names. Anything else — a read failure, an unparseable record, or an unsafe
// name — returns { ok: false }, and the caller must then NOT run a working-tree-reading command on
// the repo (fail closed). Reading config never executes a filter. An empty value is a no-op
// passthru, so a normal repo (e.g. git-lfs) keeps working.
const SAFE_FILTER_NAME = /^[A-Za-z0-9._-]+$/
export function filterOverrides(repo) {
  let text
  try {
    text = git(repo, ['config', '-z', '--get-regexp', '^filter\\.'])
  } catch (e) {
    if (e && e.status === 1) return { ok: true, env: {} } // exit 1 = no filter config, nothing to do
    return { ok: false } // read failed: fail closed
  }
  const names = new Set()
  for (const rec of text.split('\0')) {
    if (!rec) continue
    const m = rec.split('\n', 1)[0].match(/^filter\.(.*)\.(?:clean|smudge|process)$/s)
    if (!m || !SAFE_FILTER_NAME.test(m[1])) return { ok: false }
    names.add(m[1])
  }
  const env = {}
  let i = 0
  for (const n of names) for (const op of ['clean', 'smudge', 'process']) {
    env[`GIT_CONFIG_KEY_${i}`] = `filter.${n}.${op}`
    env[`GIT_CONFIG_VALUE_${i}`] = ''
    i += 1
  }
  if (i) env.GIT_CONFIG_COUNT = String(i)
  return { ok: true, env }
}

function history(repo, detached, prefix, now) {
  const log = (extra) => parseLog(git(repo, ['log', '--no-show-signature', '--branches', '--remotes', `--max-count=${MAX_COMMITS}`, `--format=${LOG_FORMAT}`, '--name-only', '--no-renames', ...extra, '--end-of-options', ...detached]), prefix)
  for (const days of WINDOWS) {
    const commits = log([`--since=${Math.floor((now - days * DAY) / 1000)}`])
    if (commits.filter((c) => c.parents.length < 2).length >= ENOUGH_COMMITS) return { commits, days }
  }
  return { commits: log([]), days: null } // a repo this quiet shows what it has, however old
}

function scan({ repo, live, keep, print, ignoredDue }) {
  const prefix = attempt(() => git(repo, ['rev-parse', '--show-prefix']).trim())
  if (prefix === null) return { git: false }
  const refsText = git(repo, ['for-each-ref', '--format=%(objectname)%00%(refname)', 'refs/heads', 'refs/remotes'])
  const worktreesText = git(repo, ['worktree', 'list', '--porcelain'])
  const seen = crypto.createHash('sha1').update(`${refsText}\0${worktreesText}\0${live.join('\0')}`).digest('hex')
  if (seen === print) return { same: true }
  const refs = parseRefs(refsText), worktrees = parseWorktrees(worktreesText)
  const ignored = ignoredDue ? attempt(() => git(repo, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']).split('\0').filter(Boolean).slice(0, MAX_IGNORED).map((p) => p.replace(/\/$/, ''))) : null
  if (!refs.length) return { git: true, empty: true, print: seen, ignored }
  const now = Date.now()
  const branchTips = new Set(refs.map((r) => r.sha))
  const detached = [...new Set(worktrees.filter((w) => !w.branch && w.head && HEX.test(w.head) && !branchTips.has(w.head)).map((w) => w.head))]
  const { commits, days } = history(repo, detached, prefix, now)
  const originHead = attempt(() => git(repo, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']).trim())
  // Under a subfolder a branch is only the commits that reached it, so the window is all to go on.
  const shape = prefix ? null : attempt(() => parseLog(git(repo, ['log', '--no-show-signature', '--branches', '--remotes', `--max-count=${MAX_SHAPE}`, `--format=${LOG_FORMAT}`, '--end-of-options', ...detached])))
  const seenHistory = readHistory({ refs, worktrees, commits, shape, originHead, live, keep, days })
  // Only for the handful on cards: a walk of every worktree is what this must never do.
  for (const s of seenHistory.streams) {
    if (s.worktree) {
      const ov = filterOverrides(s.worktree) // skip the working-tree read entirely when a filter can't be safely disabled
      if (ov.ok) s.dirty = attempt(() => git(s.worktree, ['status', '--porcelain', '--ignore-submodules=all'], 5000, ov.env).split('\n').filter(Boolean).length)
    }
    if (!s.commits && s.head && HEX.test(s.head)) {
      const [ct, subject] = attempt(() => git(repo, ['log', '--no-show-signature', '-1', '--format=%ct%x00%s', '--end-of-options', s.head]).trim().split('\0'), [])
      if (subject !== undefined) s.last = { s: subject, at: Number(ct) * 1000 }
    }
  }
  return { git: true, print: seen, ignored, ...seenHistory }
}

if (parentPort) parentPort.postMessage(attempt(() => scan(workerData), { failed: true }))
