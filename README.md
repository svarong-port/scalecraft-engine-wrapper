# ScaleCraft generator service

A small HTTP job API around the [AIGENIE](https://github.com/laralee/AIGENIE) R package (AGPL-3.0-or-later).
The ScaleCraft web app calls it; it runs AIGENIE (`items.only = TRUE`) and reports results by signed webhook.
**This directory is the source of the service and is published to satisfy the AGPL.** The web app is a separate program.

- `plumber.R`: the service (OpenAI and Anthropic, one forked R process per job, cancel = kill, queue above `MAX_CONCURRENT`)
- `stub/server.mjs`: Node stub with the same contract and canned items, for development and web-app tests
- `test/contract.test.mjs`: contract tests, runnable against the stub or a real service
- `Dockerfile`: image for a private Hugging Face Docker Space (not built in CI)

## Licence
AGPL-3.0-or-later (see `LICENSE` and `NOTICE`), the same licence as AIGENIE, which this service runs.

## Contract
`POST /jobs` -> `202 {jobId}` · `GET /jobs/:id` -> `{status}` · `DELETE /jobs/:id` cancels, no webhook · `GET /health`.
Every request needs `x-service-secret: $GENERATOR_SECRET` (plus `Authorization: Bearer <HF token>` if the Space is private).
Completion webhook: `x-sc-timestamp`, `x-sc-signature = HMAC-SHA256($WEBHOOK_SECRET, "<ts>.<body>")`,
body `{runId, jobId, status: completed|failed, items:[{aspect,text}], error}`.

## Run locally
```bash
cp .Renviron.example .Renviron           # set the two secrets
Rscript run.R                            # needs R + AIGENIE (see Dockerfile for the package list)
node stub/server.mjs                     # or the stub, no R needed
npm test                                 # contract tests against the stub; SERVICE_URL=... to test a real service
```
API keys are never stored: they arrive in the job body, live in memory for the job, and are dropped when it ends.
Notes: AIGENIE needs at least two aspects; it lowercases aspect names (the web app matches case-insensitively).

## Settings (environment variables)
| Name | Meaning | Default |
|---|---|---|
| `GENERATOR_SECRET` | shared secret every request must carry | required |
| `WEBHOOK_SECRET` | signs the result webhook | required |
| `WEBHOOK_ALLOWED_HOSTS` | comma-separated hosts results may be sent to; the service refuses to start without it | required |
| `MAX_CONCURRENT` | runs written at the same time | 2 |
| `MAX_QUEUE` | jobs allowed to wait; beyond this new jobs get 429 | 20 |
| `MAX_BODY_BYTES` | largest accepted job request; beyond this 413 | 200000 |
| `JOB_TIMEOUT_SECONDS` | a job running longer is stopped | 900 |

Memory (measured with real OpenAI runs): about 140 MB idle, about 710 MB at peak with two 30-item runs at once.
