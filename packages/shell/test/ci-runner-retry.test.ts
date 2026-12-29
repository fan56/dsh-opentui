/**
 * CI runner starvation retry — decision logic tests.
 *
 * The fixtures under test/fixtures/ci-runner-retry/ are GitHub Actions API
 * shapes (runs + jobs + check-run annotations). Five scenarios are real
 * captures from historical CI runs (starved, real-mac-failure, fail-fast,
 * starved-plus-pack-failure, max-attempts-reached); two are synthetic variants
 * shaped like the real API (starved-non-macos, in-progress — no such historical
 * run exists). Tests exercise the pure evaluate()/classifyJob() functions plus
 * the CLI's fixture dry-run path; no network, no GitHub writes.
 */
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classifyJob, collectAnnotations, evaluate, NOT_ACQUIRED, STRATEGY_CANCEL } from '../../../scripts/ci-runner-retry.mjs'

const SCRIPT = fileURLToPath(new URL('../../../scripts/ci-runner-retry.mjs', import.meta.url))
const FIXTURES = fileURLToPath(new URL('./fixtures/ci-runner-retry', import.meta.url))

function loadFixture(name: string) {
  const dir = join(FIXTURES, name)
  const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
  const jobsBody = JSON.parse(readFileSync(join(dir, 'jobs.json'), 'utf8'))
  const jobs = jobsBody.jobs as Array<Record<string, unknown>>
  const annotationsByJobId = new Map<string, Array<Record<string, unknown>>>()
  for (const job of jobs) {
    const p = join(dir, 'annotations', `${job.id}.json`)
    annotationsByJobId.set(String(job.id), existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : [])
  }
  return { run, jobs, annotationsByJobId }
}

function evaluateFixture(name: string, maxAttempts = 3) {
  const { run, jobs, annotationsByJobId } = loadFixture(name)
  return evaluate(jobs, annotationsByJobId, { run, maxAttempts })
}

describe('ci-runner-retry decision', () => {
  test('starved hosted macOS job only -> rerun', () => {
    const verdict = evaluateFixture('starved')
    expect(verdict.action).toBe('rerun')
    expect(verdict.reason).toContain('test (macos-latest)')
    expect(verdict.jobs.find((r) => r.name === 'test (macos-latest)')?.kind).toBe('starved')
    expect(verdict.jobs.find((r) => r.name === 'test (ubuntu-latest)')?.kind).toBe('ok')
  })

  test('real macOS failure -> stop and stays red', () => {
    const verdict = evaluateFixture('real-mac-failure')
    expect(verdict.action).toBe('stop')
    expect(verdict.reason).toContain('real failure(s)')
    const mac = verdict.jobs.find((r) => r.name === 'test (macos-latest)')
    expect(mac?.kind).toBe('real-failure')
    expect(mac?.steps).toBe(18)
  })

  test('fail-fast cancellation after a real ubuntu failure -> stop', () => {
    const verdict = evaluateFixture('fail-fast')
    expect(verdict.action).toBe('stop')
    expect(verdict.reason).toContain('real failure(s)')
    const mac = verdict.jobs.find((r) => r.name === 'test (macos-latest)')
    expect(mac?.kind).toBe('real-failure')
  })

  test('starved macOS job plus Pack failure -> stop', () => {
    const verdict = evaluateFixture('starved-plus-pack-failure')
    expect(verdict.action).toBe('stop')
    expect(verdict.reason).toContain('Pack / cold start / bridge handshake')
    expect(verdict.reason).toContain('Companion dist-tag drift check')
    const mac = verdict.jobs.find((r) => r.name === 'test (macos-latest)')
    expect(mac?.kind).toBe('starved')
  })

  test('attempt cap reached -> stop', () => {
    const verdict = evaluateFixture('max-attempts-reached')
    expect(verdict.action).toBe('stop')
    expect(verdict.reason).toContain('attempt 3 reached max 3')
  })

  test('max attempts override via opts -> rerun when under the raised cap', () => {
    const verdict = evaluateFixture('max-attempts-reached', 4)
    expect(verdict.action).toBe('rerun')
  })

  test('starved job whose labels are not macos-* -> stop', () => {
    const verdict = evaluateFixture('starved-non-macos')
    expect(verdict.action).toBe('stop')
    expect(verdict.reason).toContain('not on hosted macOS labels')
    expect(verdict.reason).toContain('test (ubuntu-24.04)')
  })

  test('run not completed -> skip', () => {
    const verdict = evaluateFixture('in-progress')
    expect(verdict.action).toBe('skip')
    expect(verdict.reason).toContain('run status is in_progress')
  })

  test('run with no non-success job -> skip', () => {
    const run = { id: 1, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', run_attempt: 1 }
    const jobs = [
      { id: 10, name: 'a', conclusion: 'success', labels: ['ubuntu-latest'], runner_name: 'r', runner_id: 1, steps: [{}] },
      { id: 11, name: 'b', conclusion: 'skipped', labels: ['ubuntu-latest'], runner_name: null, runner_id: null, steps: [] },
    ]
    const verdict = evaluate(jobs, new Map(), { run, maxAttempts: 3 })
    expect(verdict.action).toBe('skip')
    expect(verdict.reason).toContain('nothing failed')
  })

  test('run of another workflow (path != ci.yml) -> stop', () => {
    const { run, jobs, annotationsByJobId } = loadFixture('starved')
    const foreignRun = { ...run, path: '.github/workflows/release.yml' }
    const verdict = evaluate(jobs, annotationsByJobId, { run: foreignRun, maxAttempts: 3 })
    expect(verdict.action).toBe('stop')
    expect(verdict.reason).toContain('is not .github/workflows/ci.yml')
  })

  test('classifyJob: cancelled-with-annotation-but-not-not-acquired is real-failure', () => {
    const starvedJob = { conclusion: 'cancelled', runner_name: '', runner_id: 0, steps: [] }
    expect(classifyJob(starvedJob, [{ message: 'The job was cancelled by user' }])).toBe('real-failure')
  })

  test('annotations endpoint 404 degrades to empty list and classifies as real-failure', async () => {
    const { run, jobs } = loadFixture('starved')
    const notFound = async () => {
      const err = new Error('GET check-runs failed: HTTP 404')
      err.status = 404
      throw err
    }
    const annotationsByJobId = await collectAnnotations(jobs, notFound)
    const mac = jobs.find((j) => j.name === 'test (macos-latest)')!
    expect(annotationsByJobId.get(String(mac.id))).toEqual([])
    const verdict = evaluate(jobs, annotationsByJobId, { run, maxAttempts: 3 })
    expect(verdict.action).toBe('stop')
    expect(verdict.reason).toContain('real failure(s) present: test (macos-latest)')
  })

  test('classifyJob requires every starvation signal', () => {
    const starvedJob = { conclusion: 'cancelled', runner_name: '', runner_id: 0, steps: [] }
    const notAcquired = [{ message: `The job ${NOT_ACQUIRED} even after multiple attempts` }]
    expect(classifyJob(starvedJob, notAcquired)).toBe('starved')
    // fail-fast annotation vetoes starvation even with the not-acquired notice present
    expect(classifyJob(starvedJob, [...notAcquired, { message: `The strategy configuration was canceled because "x" failed` }])).toBe('real-failure')
    // any runner / any step / missing annotation is a real failure
    expect(classifyJob({ ...starvedJob, runner_id: 42 }, notAcquired)).toBe('real-failure')
    expect(classifyJob({ ...starvedJob, steps: [{ name: 'x' }] }, notAcquired)).toBe('real-failure')
    expect(classifyJob(starvedJob, [{ message: STRATEGY_CANCEL }])).toBe('real-failure')
    expect(classifyJob(starvedJob, [])).toBe('real-failure')
  })
})

describe('ci-runner-retry CLI (fixture dry-run)', () => {
  test('prints ci-retry-decision log and notice, writes no re-run', () => {
    const res = spawnSync(
      'node',
      [SCRIPT, '--run-id', '52407877370', '--fixture-dir', join(FIXTURES, 'starved')],
      { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '', GITHUB_ACTIONS: '' } },
    )
    expect(res.status).toBe(0)
    const line = res.stdout.split('\n').find((l) => l.startsWith('ci-retry-decision '))
    expect(line).toBeDefined()
    const record = JSON.parse(line!.slice('ci-retry-decision '.length))
    expect(record.action).toBe('rerun')
    expect(record.applied).toBe(false)
    expect(res.stdout).toContain('::notice::')
  })

  test('refuses --apply outside GitHub Actions', () => {
    const res = spawnSync(
      'node',
      [SCRIPT, '--run-id', '52407877370', '--fixture-dir', join(FIXTURES, 'starved'), '--apply'],
      { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '' } },
    )
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('only allowed inside GitHub Actions')
  })
})
