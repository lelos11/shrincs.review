# Server sessions for review operations

The two workers support the v2 session API. The scheduled worker owns admission, cost reservations and
execution policy. The automatic reviewer owns its existing panel, item budget and result callback. Both can
send all their model work to project-managed servers. No credentials or service discovery originate in task
text. A contributor needs no server configuration.

## Prepare the service

1. Provision the authenticated TLS origin `https://sessions.shrincs.review` in the project's infrastructure.
   This change supplies the clients and profiles. It does not provision machines, certificates, DNS, provider
   credentials or secrets. Route a session's requests to the same worker or shared session store. Keep its
   working directory empty, isolate it from all project checkouts, and disable repository discovery, external
   instructions, tool servers, plugins, file watchers, sharing and automatic updates. Permit only the priced
   model routes. Never give this service a repository token, signing key, operator session or Task API credential.
2. Apply [profiles.json](profiles.json) in the server's managed configuration. Merge the variants in
   [model-settings.json](model-settings.json) into each enabled model's configuration on the existing Converse
   route. Preserve the project's priced model IDs. Check the actual outbound request to the model at staging.
   The provider must enforce the output caps below, including reasoning. A step limit alone does not impose
   a token cap. Limit extra input from server context and message framing to 2,048 tokens. Disable automatic
   paid retries and extra generations at the provider boundary. Enforce a request deadline and automatic expiry
   for abandoned sessions, including a lost create response.
3. Use dedicated secrets for the two functions. A secret value is the server's fixed user name, a colon and
   its password in printable non-space ASCII. The client constructs the Basic authorization header at runtime.
   Give each worker access only to its own credential. Configure no fallback identity. Rotate through the
   existing secret cache and allow up to five minutes for cached reads to expire.

| Worker role | Model variant | Maximum output tokens | Generation deadline |
|---|---|---:|---:|
| Reader and planner | `operations` | 1,024 | 45 seconds |
| Scope, evidence and coverage | `council` | 256 | 45 seconds |
| Automatic reviewer | `review` | 16,000 | 120 seconds |

For each inference the client creates a fresh session with `POST /api/session`, explicit agent, model and
variant and one deny-all permission rule. It checks the returned identity and rules before sending any task
data. The sole inference is `POST /api/session/{id}/generate` with a text prompt. This transient response
includes text, usage and cost in dollars. The worker checks the result schema independently. It attempts
`POST /api/session/{id}/interrupt` on an uncertain turn and requires HTTP 204 from `DELETE /api/session/{id}`.
There are no redirects, user-chosen URLs, shared conversations or client retries of a session turn.

## Stage and verify

- Set the optional root variables `orchestrator_session_secret_arn` and `auto_reviewer_session_secret_arn`
  to the respective secret references. Each sets `SESSION_SECRET_ARN` on one function and removes that function's
  direct inference grant. Changing the orchestrator setting also changes the exact-host proxy allowlist.
  **Review the proxy replacement in the infrastructure plan before applying.**
- Keep `research_council_enabled` false initially. Confirm each profile with a synthetic question and a mock
  model. Inspect server-side limits and check that a missing profile, unsupported variant, wrong model,
  permission change, timeout or malformed response results in a failed call without a direct fallback.
- Inspect `/whiteboard/` against the task catalog. This read-only preview performs no inference. A scheduled
  dry run can spend money and write its run report. It cannot apply planned actions. Verify that
  `/orchestrator/` distinguishes plans, failures, deferrals and opened pull requests.
- Enable `research_council_enabled` only after the orchestrator has a session credential. This sets
  `RESEARCH_COUNCIL_ENABLED=true`. The existing hourly pass uses the remaining graph budget. Check that
  a repeated pass skips successful perspectives, a changed question resets them and the site still renders
  with no suggestions. No extra scheduler, service account in the review or voting identity is needed.

The gateway reserves a worst case before calling the server. A known charge settles at the higher of the
server bill and the token calculation, including cache and reasoning. Missing usage, an ambiguous failure
or failed disposal retains the reservation. Check for provider errors, overruns and stale snapshots before
increasing load. Run reports contain role names, selections and accounting. They contain no raw generations,
authorization headers or contributor questions from the council.

## Stop or roll back

Pause the scheduled worker and stop new automatic review jobs with their existing switches. Disable the council
independently if only its recommendations need to stop. Drain or expire in-flight sessions. Remove the secret
references to restore the previous direct transport and its scoped IAM grants, review the proxy plan, then
resume the workers. Old snapshots omit the research section safely. Existing assignments and audit entries
survive a service outage.
