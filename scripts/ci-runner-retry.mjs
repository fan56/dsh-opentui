#!/usr/bin/env node
// ci-runner-retry.mjs — decide whether a COMPLETED workflow run failed only
// because GitHub-hosted macOS runners were never acquired ("The job was not
// acquired by Runner of type hosted even after multiple attempts") and, with
// --apply (GitHub Actions only), re-run its failed jobs on the SAME run id.
//
// Decision rules (all must hold for a job to be "starved"):
//   conclusion === "cancelled"
//   AND no runner (runner_name and runner_id empty/falsy)
//   AND zero steps
//   AND an annotation containing "was not acquired by Runner of type hosted"
//   AND no annotation containing "strategy configuration was canceled"
//     (that one is matrix fail-fast after a sibling failed for real).
// Anything else that is not success/skipped is a REAL failure. One real failure
// anywhere in the run => no re-run, the run stays red.
// Attempt cap uses GitHub's own run_attempt on the same run id (no extra state).
// Dry-run by default; --apply is refused outside GitHub Actions.
//
// Pure Node >= 18 (global fetch), no dependencies, no `gh` CLI. Authentication
// is the token passed in GITHUB_TOKEN (github.token in Actions; read-only local
// smoke runs may pass a token in the same env var — never logged or written).
//
// Usage:
//   node scripts/ci-runner-retry.mjs --run-id <id> [--repo owner/name]
//        [--max-attempts 3] [--apply] [--fixture-dir DIR]
// Exit codes: 0 = decision reached (rerun issued, skip or stop); 1 = script error.
// A "stop" is never an error of this script — CI is already red for its own reason.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const NOT_ACQUIRED = "was not acquired by Runner of type hosted";
export const STRATEGY_CANCEL = "strategy configuration was canceled";
// Only hosted macOS labels are eligible. A starved ubuntu job is left red on purpose
// (never observed; keep the re-run surface as narrow as possible).
export const HOSTED_MACOS_LABEL = /^macos-/;
// Only runs of the CI workflow are eligible. workflow_dispatch accepts any run id,
// so the path guard keeps a misdirected dispatch from re-running another workflow.
export const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";

function parseArgs(argv) {
  // Env fallbacks first (the workflow passes dispatch inputs via step env, never
  // interpolated into the shell script); explicit CLI flags still win.
  const envMax = process.env.CI_RETRY_MAX_ATTEMPTS;
  const out = {
    runId: process.env.CI_RUN_ID || undefined,
    repo: process.env.CI_REPO || undefined,
    maxAttempts: envMax ? Number(envMax) : 3,
    apply: process.env.CI_APPLY === "true",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--run-id") out.runId = next();
    else if (a === "--repo") out.repo = next();
    else if (a === "--max-attempts") out.maxAttempts = Number(next());
    else if (a === "--apply") out.apply = true;
    else if (a === "--fixture-dir") out.fixtureDir = next();
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!out.runId) throw new Error("--run-id is required (or CI_RUN_ID)");
  if (!out.repo && !out.fixtureDir) out.repo = process.env.GITHUB_REPOSITORY;
  if (!out.repo && !out.fixtureDir) throw new Error("--repo is required (or GITHUB_REPOSITORY)");
  if (!Number.isInteger(out.maxAttempts) || out.maxAttempts < 1) throw new Error("--max-attempts must be an integer >= 1");
  if (out.apply && process.env.GITHUB_ACTIONS !== "true") {
    throw new Error("--apply is only allowed inside GitHub Actions (GITHUB_ACTIONS=true); local runs are dry-run only");
  }
  return out;
}

async function api(token, method, endpoint) {
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  const res = await fetch(`https://api.github.com/${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "ci-runner-retry",
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`${method} ${endpoint} failed: HTTP ${res.status}${body ? ` ${body.slice(0, 300)}` : ""}`);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function makeClient(opts) {
  if (opts.fixtureDir) {
    const dir = opts.fixtureDir;
    return {
      mode: "fixture",
      run: async () => JSON.parse(readFileSync(join(dir, "run.json"), "utf8")),
      jobs: async () => JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8")),
      annotations: async (jobId) => {
        const p = join(dir, "annotations", `${jobId}.json`);
        return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : [];
      },
      rerunFailed: async () => {
        throw new Error("fixture mode must never reach a re-run");
      },
    };
  }
  const token = process.env.GITHUB_TOKEN || "";
  const base = `repos/${opts.repo}`;
  return {
    mode: "live",
    run: (id) => api(token, "GET", `${base}/actions/runs/${id}`),
    // filter=latest => only the current attempt's jobs; paginate to be safe.
    jobs: async (id) => {
      const all = [];
      let total = null;
      for (let page = 1; page <= 10; page++) {
        const body = await api(token, "GET", `${base}/actions/runs/${id}/jobs?filter=latest&per_page=100&page=${page}`);
        const batch = body?.jobs ?? [];
        total = body?.total_count ?? total;
        all.push(...batch);
        if (batch.length < 100 || (typeof total === "number" && all.length >= total)) break;
      }
      return { total_count: total ?? all.length, jobs: all };
    },
    // A job id doubles as its check-run id (job.check_run_url).
    annotations: (jobId) => api(token, "GET", `${base}/check-runs/${jobId}/annotations`),
    rerunFailed: (id) => api(token, "POST", `${base}/actions/runs/${id}/rerun-failed-jobs`),
  };
}

/**
 * Collect annotations for non-success jobs only (success/skipped jobs can never
 * be starved or real failures, so skip those API calls). A 404 from the
 * annotations endpoint degrades to an empty list — which makes the job a
 * real-failure, never starved. `fetchAnnotations` is an injected client call.
 */
export async function collectAnnotations(jobs, fetchAnnotations) {
  const map = new Map();
  for (const job of jobs ?? []) {
    if (job.conclusion === "success" || job.conclusion === "skipped") continue;
    let anns;
    try {
      anns = await fetchAnnotations(job.id);
    } catch (err) {
      if (err?.status === 404) anns = [];
      else throw err;
    }
    map.set(String(job.id), Array.isArray(anns) ? anns : []);
  }
  return map;
}

/** Pure: classify one job from its API shape + annotation list. */
export function classifyJob(job, annotations) {
  const msgs = (annotations ?? []).map((a) => a?.message ?? "");
  const structural =
    job.conclusion === "cancelled" && !job.runner_name && !job.runner_id && (job.steps ?? []).length === 0;
  const notAcquired = msgs.some((m) => m.includes(NOT_ACQUIRED));
  const strategyCancelled = msgs.some((m) => m.includes(STRATEGY_CANCEL));
  if (structural && notAcquired && !strategyCancelled) return "starved";
  if (job.conclusion === "success" || job.conclusion === "skipped") return "ok";
  return "real-failure";
}

/**
 * Pure decision function.
 * @param {Array} jobs GitHub Jobs API items (current attempt).
 * @param {Map<string, Array>|Record<string, Array>} annotationsByJobId annotations per job id.
 * @param {{ run: object, maxAttempts?: number }} opts run = Runs API item, maxAttempts default 3.
 * @returns {{ action: "rerun"|"stop"|"skip", reason: string, runId: number|string,
 *   attempt: number, maxAttempts: number, jobs: Array<object> }}
 */
export function evaluate(jobs, annotationsByJobId, opts = {}) {
  const { run, maxAttempts = 3 } = opts;
  const getAnns = (id) =>
    annotationsByJobId instanceof Map
      ? annotationsByJobId.get(String(id)) ?? annotationsByJobId.get(id) ?? []
      : annotationsByJobId?.[id] ?? annotationsByJobId?.[String(id)] ?? [];

  const rows = (jobs ?? []).map((job) => {
    const anns = getAnns(job.id);
    return {
      id: job.id,
      name: job.name,
      conclusion: job.conclusion,
      labels: job.labels ?? [],
      runner: job.runner_name || null,
      runner_id: job.runner_id || null,
      steps: (job.steps ?? []).length,
      kind: classifyJob(job, anns),
      annotations: anns.length,
    };
  });

  const base = {
    runId: run?.id ?? null,
    attempt: run?.run_attempt ?? 0,
    maxAttempts,
    jobs: rows,
  };
  const settle = (action, reason) => ({ ...base, action, reason });

  if (run && run.path !== CI_WORKFLOW_PATH) {
    return settle("stop", `run path ${run.path ?? "(missing)"} is not ${CI_WORKFLOW_PATH}`);
  }
  if (!run || run.status !== "completed") {
    return settle("skip", `run status is ${run?.status ?? "unknown"}`);
  }
  const nonOk = rows.filter((r) => r.kind !== "ok");
  const names = (xs) => xs.map((r) => r.name).join(", ");
  if (nonOk.length === 0) return settle("skip", `nothing failed in attempt ${run.run_attempt}`);
  const starved = nonOk.filter((r) => r.kind === "starved");
  const real = nonOk.filter((r) => r.kind === "real-failure");
  if (real.length > 0) return settle("stop", `real failure(s) present: ${names(real)}`);
  const offLabel = starved.filter((r) => r.labels.length === 0 || !r.labels.every((l) => HOSTED_MACOS_LABEL.test(l)));
  if (offLabel.length > 0) {
    return settle("stop", `starved job(s) not on hosted macOS labels: ${names(offLabel)}`);
  }
  if (run.run_attempt >= maxAttempts) {
    return settle("stop", `attempt ${run.run_attempt} reached max ${maxAttempts}: ${names(starved)}`);
  }
  return settle("rerun", `only starved hosted-macOS job(s): ${names(starved)}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const client = makeClient(opts);
  const run = await client.run(opts.runId);
  if (!run || String(run.id) !== String(opts.runId)) {
    throw new Error(`run id mismatch: asked ${opts.runId}, got ${run?.id}`);
  }
  const jobs = (await client.jobs(opts.runId))?.jobs ?? [];
  const annotationsByJobId = await collectAnnotations(jobs, (jobId) => client.annotations(jobId));

  const verdict = evaluate(jobs, annotationsByJobId, { run, maxAttempts: opts.maxAttempts });
  const applied = verdict.action === "rerun" && opts.apply;
  if (applied) await client.rerunFailed(opts.runId);

  const record = {
    run_id: run.id,
    attempt: run.run_attempt,
    max_attempts: opts.maxAttempts,
    event: run.event,
    head_sha: run.head_sha,
    mode: client.mode,
    apply: opts.apply,
    action: verdict.action,
    applied,
    reason: verdict.reason,
    jobs: verdict.jobs.map((r) => ({
      id: r.id,
      name: r.name,
      conclusion: r.conclusion,
      labels: r.labels,
      runner: r.runner,
      steps: r.steps,
      kind: r.kind,
    })),
  };
  process.stdout.write(`ci-retry-decision ${JSON.stringify(record)}\n`);

  if (verdict.action === "rerun") {
    process.stdout.write(
      `::notice::CI run ${run.id} attempt ${run.run_attempt}: ${verdict.reason}. ${applied ? "Re-run issued." : "Dry-run: no re-run issued."}\n`,
    );
  } else if (verdict.action === "stop") {
    process.stdout.write(`::warning::CI run ${run.id}: no re-run — ${verdict.reason}. Run stays red.\n`);
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const esc = (s) => String(s).replace(/\|/g, "\\|");
    const lines = [
      `## CI runner retry — run ${run.id} (attempt ${run.run_attempt}/${opts.maxAttempts})`,
      "",
      `**Decision: ${verdict.action}** ${applied ? "(re-run issued)" : opts.apply ? "" : "(dry-run)"} — ${verdict.reason}`,
      "",
      "| job | conclusion | runner | steps | kind |",
      "|---|---|---|---|---|",
      ...verdict.jobs.map((r) => `| ${esc(r.name)} | ${r.conclusion} | ${esc(r.runner || "none")} | ${r.steps} | ${r.kind} |`),
      "",
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
  }
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((err) => {
    console.error(`ci-runner-retry: ${err?.message ?? err}`);
    process.exitCode = 1;
  });
}
