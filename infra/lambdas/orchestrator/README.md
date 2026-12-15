# orchestrator Lambda

The meta-orchestrator (01 §8; 03 §2.3 C). One invocation runs at most one pass:

1. kill switch (`ORCHESTRATOR_ENABLED`), then the trigger: `{"pass":"scheduled"}` from EventBridge Scheduler, or an
   SQS batch. SQS message bodies are never read.
2. The Task API pause flag (fails closed if the API can't be reached).
3. Pass admission in the ledger: one pass per scheduled hour, at most 1 event pass per 30 min, 24 event passes and
   48 passes per UTC day.
4. Sub-passes: lease steward (deterministic), intake triage, queue balance, task refiner, graph gardener
   (reader → planner → policy executor), and health reporter (the run report).
5. Admitted actions are executed. In dry-run mode (the default) they are only recorded.

The scheduled pass also reads a [research shortlist](../../../docs/adr/0049-research-whiteboard.md).
When enabled, three independent readers assess it using the remaining graph budget. Their selections
appear only in the run report. See the [v2 server guide](../../host/research/README.md) for the required
profiles, limits, network changes and rollback for both workers.

Files: `handler.ts` (ports + pass), `main.ts` (entrypoint, `handler` + `REQUIRED_ENV`), `budget.ts` (hard budget
guard + in-memory ledger), `dynamo.ts` (DynamoDB ledger), `providers.ts` (provider interface, Bedrock Converse,
pricing, guarded gateway), `reader.ts`, `planner.ts`, `executor.ts`, `passes.ts`, `policy.ts` (= `policy/orchestrator.yaml`),
`config.ts`. Tests: `infra/lambdas/test/orchestrator-*.test.ts`. ADRs 5040–5043.

## Environment

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `ORCHESTRATOR_ENABLED` | yes | — | Kill switch. Only the exact value `true` runs a pass. |
| `ORCHESTRATOR_DRY_RUN` | no | `true` | Only `false` executes actions. Otherwise they are planned and reported. |
| `SESSION_SECRET_ARN` | no | absent | Dedicated credential for v2 sessions. Replaces direct inference for every reader and planner. |
| `RESEARCH_COUNCIL_ENABLED` | no | `false` | Enable advisory assessments on scheduled passes. Requires server sessions. |
| `ORCHESTRATOR_MONTHLY_CAP_USD` | no | policy `budget.monthly_cap_usd` | Monthly LLM cap in USD. Set by OpenTofu from the root variable `llm_monthly_cap_usd`, the same value as the Bedrock budget (ADR 5080). |
| `ORCHESTRATOR_PROVIDERS` | no | `["bedrock"]` | JSON list, in order of use. Only `bedrock` is implemented. `openai` and `anthropic` fail with "not configured". |
| `BEDROCK_MODEL_ID` | no | `us.anthropic.claude-opus-5-5` | Inference profile ID for Converse. |
| `BUDGET_TABLE` | yes | — | DynamoDB table (string keys `pk`, `sk`) for the budget and pass ledger. |
| `ORCHESTRATOR_MONTHLY_CAP_USD` | no | `1000` | Monthly cap (REQ-803). |
| `ORCHESTRATOR_DAILY_ALLOWANCE_USD` | no | `33` | UTC-day allowance (REQ-803). |
| `ORCHESTRATOR_RUN_CEILING_USD` | no | monthly / 2,300 | Per-run ceiling (01 §17 row 12). Must not exceed the daily allowance. |
| `ORCHESTRATOR_PRICES` | no | policy | JSON `{"<provider>:<model>": {"input","output","cache_read","cache_write"}}` in USD per million tokens. Overrides the UNVERIFIED policy prices. A model with no price can't be called. |
| `CONTENT_REPO`, `PLATFORM_REPO` | yes | — | `shrincsnet/shrincs.review` (ADR 0001). |
| `TASK_API_BASE` | yes | — | HTTPS origin of the Task API (through CloudFront). |
| `INTERNAL_HMAC_SECRET_ARN` | yes | — | Signs `/internal/orchestrator/credential` and `/internal/events` (`checker/src/internal-hmac.ts`). |
| `BROKER_FUNCTION_NAME` | yes | — | `broker-orchestrator`, which issues installation tokens for the `shrincs-review-orchestrator` App. |
| `AWS_REGION` | yes | — | Set by Lambda. |
| `HTTPS_PROXY` | no | — | Egress proxy URL (`http://<proxy>:3128`). Every AWS SDK client and every fetch use it (`lib/proxy.ts`). |
| `NO_PROXY` | no | — | Comma list of hosts reached directly, e.g. `dynamodb.us-east-1.amazonaws.com` behind a gateway endpoint. |
| `GITHUB_API_BASE` | no | `https://api.github.com` | GitHub REST base. |
| `GITHUB_CALL_BUDGET` | no | `150` | GitHub HTTP attempts per invocation. |

Malformed values throw at start-up. The orchestrator never falls back to a wider limit.

## Budget guard

- **Before every model call**, the worst case is reserved in one conditional DynamoDB transaction against the run,
  the UTC day and the month together. The worst case is (UTF-8 bytes of the prompt + 512) × the highest input-side
  price + `max_tokens` × the output price. If any limit would be exceeded, the provider is not called.
- **After the call**, the actual cost from the `usage` tokens is settled. Settlement can be lower or higher than the
  reservation, and it is never refused.
- A crash or a provider error keeps the worst case booked.
- A retried invocation is caught twice over. Pass admission rejects the duplicate run ID, and reusing a call ID from
  another invocation is refused with `duplicate-call`.
- Each sub-pass may commit only its `spend_share` of the run ceiling.
- Items in the ledger:
  - `budget#month#YYYY-MM`, `budget#day#YYYY-MM-DD` and `budget#run#<run>` (sk `total`, field `committed`, µUSD)
  - `budget#run#<run>`/`call#<id>` (each reservation)
  - `pass#<run>`/`run`, `passes#day#<d>`/`total|event` and `passes#event`/`last`

## IAM needs (orchestrator role)

- `bedrock:Converse` is authorized as `bedrock:InvokeModel`. Grant `bedrock:InvokeModel` (plus
  `bedrock:InvokeModelWithResponseStream` only if streaming is ever added) on these resources:
  - the inference profile `arn:aws:bedrock:us-east-1:<account>:inference-profile/us.anthropic.claude-opus-5-5`;
  - the foundation-model ARNs it routes to in each US region it uses: `arn:aws:bedrock:<region>::foundation-model/anthropic.claude-opus-5-5*`.

  The exact profile and model ARNs are UNVERIFIED. Read them with `aws bedrock get-inference-profile`.
- DynamoDB on `BUDGET_TABLE` only: `GetItem`, `PutItem`, `UpdateItem`, `ConditionCheckItem`. `TransactWriteItems` is
  authorized through these per-item actions.
- `lambda:InvokeFunction` on `broker-orchestrator` only.
- `secretsmanager:GetSecretValue` on `INTERNAL_HMAC_SECRET_ARN`. This secret is used to sign the request to
  `POST /internal/orchestrator/credential`, which returns the per-run Task API credential. That credential is then
  used for `POST /api/v1/admin/leases/:id/reassign`.
- CloudWatch Logs for its own log group. The function also needs the VPC execution policy if it runs in the
  orchestrator subnet.
- Network: the function sits in the orchestrator subnet with no internet route. `lib/proxy.ts` wires the proxy
  explicitly, because neither Node's fetch nor the AWS SDK reads `HTTPS_PROXY`:
  - fetch (GitHub, Task API) uses undici `fetch` with a `ProxyAgent`;
  - the SDK clients (Bedrock, DynamoDB, Lambda, Secrets Manager) use a `NodeHttpHandler` with an `HttpsProxyAgent` (CONNECT).

  The proxy allow-list in 03 §2.3 C does not include `dynamodb.us-east-1.amazonaws.com`. Either add it to the list,
  or put it in `NO_PROXY` and rely on the DynamoDB gateway endpoint.

## Running Bedrock-only

Set `ORCHESTRATOR_PROVIDERS=["bedrock"]` (or leave it unset) and `BEDROCK_MODEL_ID=us.anthropic.claude-opus-5-5`.
Grant the IAM permissions above, and enable model access for the Opus 5.5 models in the Bedrock console.

Set `ORCHESTRATOR_PRICES` from the Bedrock price list. Keep `ORCHESTRATOR_DRY_RUN` unset for the first week
(03 §5 phase 5: "1-week dry-run clean"). Then set `ORCHESTRATOR_ENABLED=true`.

AWS Budgets on Bedrock stays the backstop if the configured prices are wrong.

## Wiring and data sources

`main.ts` builds the lib clients in a factory, `makeOrchestrator`:
- `BrokerTokenSource` (broker-orchestrator) → `GitHubClient`, one per invocation;
- `TaskApiClient`, signed with the internal HMAC.

Pinned dependencies: `@aws-sdk/client-bedrock-runtime@3.1188.0`, `@smithy/node-http-handler@4.14.2`,
`https-proxy-agent@9.1.0` and `undici@8.14.1`. undici 8 needs Node 22.19 or later; this is UNVERIFIED for the Lambda
`nodejs22.x` runtime.

Where the adapters (`adapters.ts`) get their data:
- Pause flag: `GET /api/v1/status` `pauses[].scope` in `global`, `orchestrator` or `kind:orchestrator`.
- Reassignable leases: `GET /internal/leases/reassignable` (HMAC, paged; ADR 5014). Already-reassigned leases are dropped.
- Intake: open PRs labelled `state:intake` on finding branches. The title and body are enveloped here.
- The queue read uses `GET /api/v1/queue` and counts open review slots. The task list uses
  `GET /api/v1/tasks?state=open` and excludes withheld tasks.
- Scheduled passes sign a `GET /internal/orchestrator/research` request. Repeated blockers are joined to
  open tasks by ID and kind. Only aggregate counts reach the planner. If this read fails the report
  records the missing input and the other work proceeds.
- Reassign: `POST /internal/orchestrator/credential` once per run, then `POST /api/v1/admin/leases/:id/reassign`
  with the Bearer token and `Idempotency-Key`.
- Run report: `POST /internal/events` `{type:"orchestrator.run"}`, delivery `orchestrator-run-<run>`.
- Graph: the first 30 `graph/concepts/CON-*.md` front-matter summaries, enveloped. Areas come from `graph/spec/SPC-*.md`.
- PRs: git tree → commit (trailers `Agent: shrincs-review-orchestrator/<model>`, `Task: none`, `Signed-off-by:`; the
  bot e-mail is UNVERIFIED) → ref → pull. Discussion labels and question intake are not wired yet: they need GraphQL.
