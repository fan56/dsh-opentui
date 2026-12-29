# ci-runner-retry fixtures

GitHub Actions REST API shapes (run.json, jobs.json, annotations/<job_id>.json).

Real captures from historical CI runs (as returned by the API, trimmed to the fields the script reads):

- `starved` — run 52407877370 (only the macOS job starved)
- `real-mac-failure` — run 52342376534 (real macOS test failure)
- `fail-fast` — run 51262693398 (real ubuntu failure + matrix fail-fast cancellation)
- `starved-plus-pack-failure` — run 51954441246 (starved macOS + real Pack/drift failures)
- `max-attempts-reached` — run 50765378339 (attempt 3, starved macOS only)

Synthetic variants built on top of the real starved capture (these runs never existed):

- `starved-non-macos` — starved job relabelled `ubuntu-24.04`
- `in-progress` — run status `in_progress`, macOS job still running
