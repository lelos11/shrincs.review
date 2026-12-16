// HTTP smoke checks against a deployed site + Task API (CloudFront in front of S3 and the API host), and the
// HTTP-observable parts of the 03 §5 phase 1 / phase 2 exit criteria. Pure over the SmokeRuntime `fetch`.
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { SmokeRuntime } from "./runtime.ts";

/** 03 §2.3 A, exact (matching infra/modules/web-host/main.tf `site_csp`). */
export const EXPECTED_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
/** 01 §6.3 error categories. */
export const ERROR_CATEGORIES = ["unauthenticated", "not-eligible", "no-work", "slot-taken", "task-not-open", "limit-reached", "attention-required", "paused", "invalid-input", "idempotency-conflict", "rate-limited", "unavailable"];
export const KEY_PAGES = ["/join", "/findings", "/board", "/status", "/protocol.txt", "/swarm/protocol.txt", "/llms.txt"];
/** MCP endpoint (ADR 0029) and the headers a Streamable HTTP client sends. */
export const MCP_PATH = "/api/v1/mcp";
const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", "user-agent": "shrincs-smoke/1" };

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SmokeOptions {
  base: string;
  artifacts?: string;
  logPath?: string;
  timeoutMs?: number;
}

type Get = (path: string, init?: RequestInit & { origin?: string }) => Promise<{ res: Response; body: string } | { error: string }>;

type Probe = (...args: Parameters<Get>) => Effect.Effect<Awaited<ReturnType<Get>>>;

// A throwing accessor in tryPromise's error mapper would turn a probe failure into a defect.
function transportField(value: unknown, key: "message" | "cause" | "code"): unknown {
  try {
    return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
  } catch {
    return undefined;
  }
}

function smokeTransportFailure(reason: unknown): { error: string } {
  const message = transportField(reason, "message");
  const error = typeof message === "string" ? message : "smoke transport failed";
  const cause = transportField(reason, "cause");
  const detail = transportField(cause, "code") ?? transportField(cause, "message");
  return { error: typeof detail === "string" || typeof detail === "number" ? `${error} (${detail})` : error };
}

/** The transport failure a probe reports when its deadline passes (the message Bun's fetch gave on timeout). */
const TIMEOUT_FAILURE = { error: "The operation timed out." };

const getter = Effect.fnUntraced(function* (o: SmokeOptions, get?: Get) {
  if (get) return ((...args) => Effect.promise(() => get(...args))) satisfies Probe;
  const { fetch } = yield* SmokeRuntime.Service;
  const deadline = Duration.millis(o.timeoutMs ?? 15_000);
  const probe: Probe = (path, init = {}) => Effect.suspend(() => {
    const url = new URL(path, init.origin ?? o.base).toString();
    // One deadline covering both headers and body; interruption aborts the request through tryPromise's signal.
    return Effect.tryPromise({
      try: async (signal) => {
        const res = await fetch(url, { redirect: "follow", signal, headers: { "user-agent": "shrincs-smoke/1" }, ...init });
        return { res, body: await res.text() };
      },
      catch: smokeTransportFailure,
    }).pipe(
      Effect.timeoutOrElse({ duration: deadline, orElse: () => Effect.fail(TIMEOUT_FAILURE) }),
      Effect.catch((failure) => Effect.succeed(failure)),
    );
  });
  return probe;
});

export function hstsOk(v: string | null): boolean {
  const m = /max-age=(\d+)/i.exec(v ?? "");
  return !!m && Number(m[1]) > 0;
}

/** Validate an 01 §6.3 / ADR 4001 error body: {error, reason?, retry_after?}. */
export function errorShapeProblem(body: string): string | null {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return "body is not JSON";
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return "body is not an object";
  const o = v as Record<string, unknown>;
  if (typeof o.error !== "string" || !ERROR_CATEGORIES.includes(o.error)) return `error is not an 01 §6.3 category: ${JSON.stringify(o.error)}`;
  if (o.reason !== undefined && typeof o.reason !== "string") return "reason is not a string";
  if (o.retry_after !== undefined && typeof o.retry_after !== "number") return "retry_after is not a number";
  const extra = Object.keys(o).filter((k) => !["error", "reason", "retry_after"].includes(k));
  return extra.length ? `unexpected keys ${extra.join(", ")}` : null;
}

const pass = (name: string, detail: string): CheckResult => ({ name, ok: true, detail });
const fail = (name: string, detail: string): CheckResult => ({ name, ok: false, detail });

export const staticChecks = (o: SmokeOptions, get?: Get) => Effect.flatMap(getter(o, get), (probe) => staticProbes(o, probe));

const staticProbes = Effect.fn("Smoke.staticProbes")(function* (o: SmokeOptions, get: Probe) {
  const https = new URL(o.base).protocol === "https:";
  const pages = yield* Effect.forEach(["/", ...KEY_PAGES], (path) => Effect.map(get(path), (r) => {
    if ("error" in r) return [fail(`GET ${path}`, r.error)];
    const out: CheckResult[] = [];
    const { res } = r;
    out.push(res.status === 200 ? pass(`GET ${path}`, `200${https && path === "/" ? " over verified TLS" : ""}`) : fail(`GET ${path}`, `status ${res.status}`));
    const csp = res.headers.get("content-security-policy");
    out.push(csp === EXPECTED_CSP ? pass(`CSP ${path}`, "exact 03 §2.3 A policy") : fail(`CSP ${path}`, `got ${JSON.stringify(csp)}`));
    const nosniff = res.headers.get("x-content-type-options");
    out.push(nosniff?.toLowerCase() === "nosniff" ? pass(`nosniff ${path}`, "present") : fail(`nosniff ${path}`, `got ${JSON.stringify(nosniff)}`));
    const hsts = res.headers.get("strict-transport-security");
    out.push(hstsOk(hsts) ? pass(`HSTS ${path}`, hsts as string) : fail(`HSTS ${path}`, `got ${JSON.stringify(hsts)}`));
    const cookie = res.headers.get("set-cookie");
    out.push(cookie ? fail(`no cookies ${path}`, "static page sets a cookie") : pass(`no cookies ${path}`, "none"));
    return out;
  }), { concurrency: 1 });
  return [...pages.flat(), yield* notFoundCheck(get)];
});

/** An unknown site path. Must be the site's HTML 404 page, never S3's 403 AccessDenied XML (ADR 5072). */
export const UNKNOWN_SITE_PATH = "/nope-404";

/** Problem with an unknown-path response, or null when it is the site's 404 page with status 404. */
export function notFoundProblem(status: number, contentType: string, body: string): string | null {
  if (/<Error>\s*<Code>/.test(body) || /AccessDenied|NoSuchKey/.test(body)) return `status ${status} with the S3 error XML (no site 404 page)`;
  if (status !== 404) return `status ${status} (want 404)`;
  if (!contentType.toLowerCase().includes("text/html")) return `content-type ${JSON.stringify(contentType)} (want text/html)`;
  if (!/<html|<!doctype html/i.test(body)) return "body is not an HTML page";
  return null;
}

const notFoundCheck = Effect.fn("Smoke.notFoundCheck")(function* (get: Probe) {
  const name = `GET ${UNKNOWN_SITE_PATH}`;
  const r = yield* get(UNKNOWN_SITE_PATH);
  if ("error" in r) return fail(name, r.error);
  const problem = notFoundProblem(r.res.status, r.res.headers.get("content-type") ?? "", r.body);
  return problem ? fail(name, problem) : pass(name, "404 with the site's HTML 404 page");
});

export const apiChecks = (o: SmokeOptions, get?: Get) => Effect.flatMap(getter(o, get), apiProbes);

const apiProbes = Effect.fn("Smoke.apiProbes")(function* (get: Probe) {
  const out: CheckResult[] = [];
  const h = yield* get("/healthz");
  out.push("error" in h ? fail("GET /healthz", h.error) : h.res.status === 200 ? pass("GET /healthz", "200") : fail("GET /healthz", `status ${h.res.status}`));

  const q = yield* get("/api/v1/queue");
  if ("error" in q) out.push(fail("GET /api/v1/queue", q.error));
  else {
    let json = true;
    try {
      JSON.parse(q.body);
    } catch {
      json = false;
    }
    const ct = q.res.headers.get("content-type") ?? "";
    out.push(q.res.status === 200 && json && ct.includes("json") ? pass("GET /api/v1/queue", "200 JSON") : fail("GET /api/v1/queue", `status ${q.res.status}, content-type ${ct}, json=${json}`));
  }

  const ev = yield* get("/internal/events", { method: "POST", body: "{}", headers: { "content-type": "application/json", "user-agent": "shrincs-smoke/1" } });
  if ("error" in ev) out.push(fail("POST /internal/events unsigned", ev.error));
  else {
    const shape = errorShapeProblem(ev.body);
    out.push(ev.res.status === 401 && !shape ? pass("POST /internal/events unsigned", "401 with error shape") : fail("POST /internal/events unsigned", `status ${ev.res.status}${shape ? `; ${shape}` : ""}`));
  }

  const unknown = `/api/v1/smoke-unknown-route-${(yield* Clock.currentTimeMillis).toString(36)}`;
  const u = yield* get(unknown);
  if ("error" in u) out.push(fail("unknown API route", u.error));
  else {
    const shape = errorShapeProblem(u.body);
    out.push(u.res.status >= 400 && u.res.status < 500 && !shape ? pass("unknown API route", `${u.res.status} ${u.body.trim()}`) : fail("unknown API route", `status ${u.res.status}${shape ? `; ${shape}` : ""}`));
  }
  return out;
});

/** ADR 0029: the read-only MCP server answers initialize and one tools/call, and refuses GET (stateless, no SSE). */
export const mcpChecks = (o: SmokeOptions, get?: Get) => Effect.flatMap(getter(o, get), mcpProbes);

const mcpProbes = Effect.fn("Smoke.mcpProbes")(function* (get: Probe) {
  const out: CheckResult[] = [];
  const rpc = (id: number, method: string, params: unknown) => get(MCP_PATH, { method: "POST", headers: MCP_HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const parse = (body: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(body) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const init = yield* rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "shrincs-smoke", version: "1" } });
  if ("error" in init) out.push(fail("MCP initialize", init.error));
  else {
    const r = parse(init.body)?.result as { serverInfo?: { name?: string }; protocolVersion?: string } | undefined;
    out.push(init.res.status === 200 && r?.serverInfo?.name === "shrincs-review" && typeof r.protocolVersion === "string"
      ? pass("MCP initialize", `200 ${r.serverInfo.name} protocol ${r.protocolVersion}`)
      : fail("MCP initialize", `status ${init.res.status}: ${init.body.slice(0, 200)}`));
  }
  const call = yield* rpc(2, "tools/call", { name: "status", arguments: {} });
  if ("error" in call) out.push(fail("MCP tools/call status", call.error));
  else {
    const content = (parse(call.body)?.result as { content?: { text?: string }[] } | undefined)?.content;
    const status = content?.[0]?.text ? parse(content[0].text) : null;
    const version = (status?.protocol as { version?: string } | undefined)?.version;
    out.push(call.res.status === 200 && typeof version === "string" ? pass("MCP tools/call status", `protocol ${version}`) : fail("MCP tools/call status", `status ${call.res.status}: ${call.body.slice(0, 200)}`));
  }
  const g = yield* get(MCP_PATH);
  out.push("error" in g ? fail("GET /api/v1/mcp", g.error) : g.res.status === 405 ? pass("GET /api/v1/mcp", "405 (POST only)") : fail("GET /api/v1/mcp", `status ${g.res.status}`));
  return out;
});

export const artifactChecks = (o: SmokeOptions, get?: Get) => Effect.flatMap(getter(o, get), (probe) => artifactProbes(o, probe));

const artifactProbes = Effect.fn("Smoke.artifactProbes")(function* (o: SmokeOptions, get: Probe) {
  if (!o.artifacts || !o.logPath) return [];
  const r = yield* get(o.logPath, { origin: o.artifacts });
  const name = `artifacts ${o.logPath}`;
  if ("error" in r) return [fail(name, r.error)];
  const csp = r.res.headers.get("content-security-policy") ?? "";
  return [
    r.res.status === 200 ? pass(`${name} status`, "200") : fail(`${name} status`, `status ${r.res.status}`),
    csp.split(";").map((s) => s.trim()).includes("sandbox") ? pass(`${name} CSP`, csp) : fail(`${name} CSP`, `got ${JSON.stringify(csp)} (want sandbox)`),
    r.res.headers.get("x-content-type-options")?.toLowerCase() === "nosniff" ? pass(`${name} nosniff`, "present") : fail(`${name} nosniff`, "missing"),
    r.res.headers.get("set-cookie") ? fail(`${name} no cookies`, "sets a cookie") : pass(`${name} no cookies`, "none"),
  ];
});

export const smoke = Effect.fn("Smoke.smoke")(function* (o: SmokeOptions) {
  const get = yield* getter(o);
  const groups = yield* Effect.all([
    staticProbes(o, get), apiProbes(get), mcpProbes(get), artifactProbes(o, get),
  ], { concurrency: 1 });
  return groups.flat();
});

// ---- phase exit (03 §5) -------------------------------------------------------------------------------

export interface ManualItem {
  criterion: string;
  evidence: string;
}

export const PHASE_MANUAL: Record<1 | 2, ManualItem[]> = {
  1: [
    { criterion: "Staging certificate is from ACM", evidence: "openssl s_client -connect staging.shrincs.review:443 -servername staging.shrincs.review </dev/null | openssl x509 -noout -issuer -dates   # issuer must be Amazon" },
    { criterion: "CAA allows only amazon.com on the staging name (the apex stays unmanaged until launch)", evidence: "dig +short CAA staging.shrincs.review   # expect only: 0 issue \"amazon.com\" (plus iodef if set)" },
    { criterion: "API host has no public IP and no port 22; reached only via the CloudFront VPC origin", evidence: "aws ec2 describe-instances --filters Name=tag:shrincs:role,Values=web --query 'Reservations[].Instances[].[InstanceId,PublicIpAddress,SecurityGroups]'  &&  aws ec2 describe-security-group-rules --filters Name=group-id,Values=<web sg>" },
    { criterion: "No sshd listening on the API host or the egress proxy (ssh.socket + ssh.service masked)", evidence: "aws ssm send-command --document-name AWS-RunShellScript --targets Key=tag:shrincs:role,Values=web,proxy --parameters 'commands=[\"sudo /usr/local/sbin/shrincs-check-no-ssh\",\"ss -ltn\"]'   # then aws ssm list-command-invocations --details: every host PASS, no :22 in ss -ltn" },
    { criterion: "SSM works", evidence: "aws ssm start-session --target <api host instance id>   # then: systemctl status shrincs-api litestream shrincs-snapshot.timer shrincs-export.timer" },
    { criterion: "Host role denied ec2:*, sqs:*, kms:*", evidence: "aws iam simulate-principal-policy --policy-source-arn <web role arn> --action-names ec2:RunInstances ec2:DescribeInstances sqs:SendMessage kms:Decrypt kms:CreateGrant --query 'EvaluationResults[].[EvalActionName,EvalDecision]'   # all implicitDeny/explicitDeny" },
    { criterion: "Litestream restore tested", evidence: "(on host via SSM) sudo -u shrincs /opt/shrincs/current/bin/litestream restore -config /etc/shrincs/litestream.yml -o /tmp/restore.sqlite /var/lib/shrincs/api.sqlite && sqlite3 /tmp/restore.sqlite 'PRAGMA integrity_check; SELECT COUNT(*) FROM audit;'" },
    { criterion: "15-min VACUUM INTO snapshot restore tested (and Object Lock present)", evidence: "aws s3 ls s3://<backup bucket>/backups/web-snapshots/ --recursive | tail -3; aws s3api get-object-retention --bucket <backup bucket> --key <key>; aws s3 cp s3://<backup bucket>/<key> - | zstd -d > /tmp/snap.sqlite && sqlite3 /tmp/snap.sqlite 'PRAGMA integrity_check'" },
    { criterion: "API-host proxy denies non-allow-listed hosts", evidence: "(on host) curl -sS -o /dev/null -w '%{http_code}\\n' -x \"$HTTPS_PROXY\" https://example.com/   # must fail (403 or CONNECT refused)" },
    { criterion: "API-host proxy allows github.com (OAuth), api.github.com and Secrets Manager", evidence: "(on host) for h in github.com api.github.com secretsmanager.us-east-1.amazonaws.com; do curl -sS -o /dev/null -w \"$h %{http_code}\\n\" -x \"$HTTPS_PROXY\" https://$h/; done   # each must connect (any HTTP status)" },
    { criterion: "Data export lands every 15 minutes", evidence: "curl -s https://staging.shrincs.review/data/api-manifest.json | jq '.generated_at, .chain_ok'" },
  ],
  2: [
    { criterion: "Device flow + refresh tokens work", evidence: "POST /api/v1/auth/device/start, approve at the verification URI, POST /api/v1/auth/device/poll, then POST /api/v1/auth/refresh with the refresh_token; capture the JSON (redact tokens)" },
    { criterion: "Rulesets, Merge Queue enabled on shrincsnet/shrincs.review", evidence: "gh api repos/shrincsnet/shrincs.review/rulesets --jq '.[].name'; gh api repos/shrincsnet/shrincs.review/rulesets/<id> --jq '.rules[].type'" },
    { criterion: "site-current Artifact Attestations verify", evidence: "gh release download site-current -R shrincsnet/shrincs.review -p site.tgz -D /dev/shm --clobber && gh attestation verify /dev/shm/site.tgz --repo shrincsnet/shrincs.review --signer-workflow shrincsnet/shrincs.review/.github/workflows/site.yml --source-ref refs/heads/main" },
    { criterion: "T0 / no-lease PRs create no intake page", evidence: "open a test PR from a T0 account; after 5 min: curl -s -o /dev/null -w '%{http_code}' https://staging.shrincs.review/findings/<FND-id>   # 404" },
    { criterion: "Valid T1+ leased PR renders at /findings/<FND-id> within 5 min", evidence: "time from PR open to 200 on https://staging.shrincs.review/findings/<FND-id> (noindex meta present, [UNVERIFIED CLAIM] title)" },
    { criterion: "Single-commit squash merge keeps Agent:, Task:, Signed-off-by: trailers", evidence: "git fetch origin main && bun scripts/audit-main-trailers.ts origin/main~1..origin/main   # ok (accepts GitHub's split Signed-off-by paragraph, ADR 5093)" },
  ],
};

/**
 * Phase-2 checks that need `main` (docs/runbooks/creating-main.md §B). `$REPO` is the platform repo; the operator
 * sets it in the shell. Each item names the expected output.
 */
export const POST_MAIN_MANUAL: ManualItem[] = [
  { criterion: "main is the default branch and has the squash-only settings", evidence: "gh api repos/$REPO --jq '{default_branch, allow_squash_merge, allow_merge_commit, allow_rebase_merge, squash_merge_commit_title, squash_merge_commit_message}'   # \"main\", true, false, false, \"PR_TITLE\", \"COMMIT_MESSAGES\"" },
  { criterion: "Ruleset M: bot-bound shrincs-gate and native ci-merge-group through validation, merge queue squash", evidence: "gh api repos/$REPO/rules/branches/main --jq '.[] | select(.type==\"required_status_checks\" or .type==\"merge_queue\") | .parameters'   # SQUASH, ALLGREEN; shrincs-gate (bot App ID) always; ci-merge-group (GitHub Actions 15368) until owner-approved ADR 0036 cutover with verification enabled. Restore and verify native enforcement before rollback." },
  { criterion: "The bot holds Merge queues: Read and receives merge_group; verification also needs Actions: Read and workflow_run", evidence: "gh api /orgs/shrincsnet/installations --jq '.installations[] | select(.app_slug==\"shrincs-review-bot\") | {merge_queues: .permissions.merge_queues, actions: .permissions.actions, events}'" },
  { criterion: "First site run on main published an attested site-current", evidence: "gh run list -R $REPO -w site.yml -b main -L 1 --json conclusion,headSha,event   # success; then gh release download site-current -R $REPO -p site-current.json -O - | jq .   # sha = that headSha" },
  { criterion: "site-deployer deployed it", evidence: "aws logs filter-log-events --log-group-name /aws/lambda/shrincs-review-site-deployer --filter-pattern '\"site-deployer.deployed\"' --start-time $(( ($(date +%s) - 3600) * 1000 )) --query 'events[].message'   # one line with the same sha" },
  { criterion: "T0 test PR fails shrincs-gate with no-lease and gets no intake page", evidence: "gh api repos/$REPO/commits/<T0 PR head sha>/check-runs --jq '.check_runs[] | select(.name==\"shrincs-gate\") | {conclusion, title: .output.title, summary: .output.summary}'   # conclusion failure; summary \"reasons:\" includes no-lease (a T0 author also gets tier-t0, and the PR is closed); then curl -s -o /dev/null -w '%{http_code}' $BASE/findings/<its FND-id>   # 404" },
  { criterion: "Leased test PR passes shrincs-gate on the PR and group, passes group CI and merges through the queue", evidence: "gh api repos/$REPO/commits/$SHA/check-runs --jq '.check_runs[] | select(.name==\"shrincs-gate\" or .name==\"ci-merge-group\") | [.name,.app.id,.conclusion]'   # Use PR head then synthetic group SHA: bot gate success on both, Actions job success on group. With verification enabled match the latest successful group workflow run and attempt. Confirm MERGED separately with gh pr view <n> -R $REPO --json state,mergedAt,mergeCommit" },
  { criterion: "The squash commit on main is '<title> (#n)' and keeps Agent:, Task:, Signed-off-by:", evidence: "git fetch origin main && bun scripts/audit-main-trailers.ts <mergeCommit oid>~1..<mergeCommit oid>   # ok: 1 commit(s), 0 without the trailers (Agent:/Task: may be the paragraph before GitHub's Signed-off-by:, ADR 5093); git log -1 --format=%s <oid>   # ends with (#n)" },
  { criterion: "hygiene no longer logs base-missing", evidence: "aws logs filter-log-events --log-group-name /aws/lambda/shrincs-review-hygiene --filter-pattern base-missing --start-time <time main was created, ms> --query 'length(events)'   # 0" },
];

/** With `--finding FND-…`: the leased test PR's intake page renders (03 §5 phase 2: within 5 minutes of the PR). */
export const postMainChecks = Effect.fn("Smoke.postMainChecks")(function* (o: SmokeOptions & { finding?: string }, get?: Get) {
  const probe = yield* getter(o, get);
  if (!o.finding) return [];
  const name = `intake page /findings/${o.finding}`;
  const r = yield* probe(`/findings/${o.finding}`);
  if ("error" in r) return [fail(name, r.error)];
  const noindex = /noindex/i.test(r.res.headers.get("x-robots-tag") ?? "") || /<meta name="robots" content="noindex/i.test(r.body);
  return [r.res.status === 200 && noindex ? pass(name, "200 noindex") : fail(name, `status ${r.res.status}, noindex=${noindex}`)];
});

type PhaseOptions = SmokeOptions & { allowHttp?: boolean; deviceFlow?: boolean };

/** Run only the selected phase's probes, including device start solely on explicit opt-in. */
export const phaseChecks = Effect.fn("Smoke.phaseChecks")(function* (phase: 1 | 2, o: PhaseOptions) {
  const get = yield* getter(o);
  const out: CheckResult[] = [];
  const https = new URL(o.base).protocol === "https:";
  out.push(https ? pass("base is https", o.base) : o.allowHttp ? pass("base is https", "skipped (--allow-http, test only)") : fail("base is https", `${o.base} is not https`));
  if (phase === 1) {
    out.push(...(yield* staticProbes(o, get)));
    const h = yield* get("/healthz");
    out.push("error" in h ? fail("GET /healthz", h.error) : h.res.status === 200 ? pass("GET /healthz", "200 via CloudFront") : fail("GET /healthz", `status ${h.res.status}`));
    out.push(...(yield* artifactProbes(o, get)));
    return out;
  }
  out.push(...(yield* apiProbes(get)));
  out.push(...(yield* mcpProbes(get)));
  const st = yield* get("/api/v1/status");
  if ("error" in st) out.push(fail("GET /api/v1/status", st.error));
  else {
    let ok = false;
    try {
      const v = JSON.parse(st.body) as { protocol?: { version?: string; sha256?: string } };
      ok = st.res.status === 200 && typeof v.protocol?.version === "string" && /^[0-9a-f]{64}$/.test(v.protocol?.sha256 ?? "");
    } catch {
      ok = false;
    }
    out.push(ok ? pass("GET /api/v1/status", "protocol version + sha256") : fail("GET /api/v1/status", `status ${st.res.status}`));
  }
  const pr = yield* get("/api/v1/protocol/latest");
  out.push("error" in pr ? fail("GET /api/v1/protocol/latest", pr.error) : pr.res.status === 200 ? pass("GET /api/v1/protocol/latest", "200") : fail("GET /api/v1/protocol/latest", `status ${pr.res.status}`));
  const fnd = yield* get("/findings/FND-999999");
  if ("error" in fnd) out.push(fail("unknown intake page", fnd.error));
  else {
    const noindex = /noindex/i.test(fnd.res.headers.get("x-robots-tag") ?? "") || /<meta name="robots" content="noindex/i.test(fnd.body);
    out.push(fnd.res.status === 404 && noindex ? pass("unknown intake page", "404 noindex") : fail("unknown intake page", `status ${fnd.res.status}, noindex=${noindex}`));
  }
  if (o.deviceFlow) {
    const d = yield* get("/api/v1/auth/device/start", { method: "POST", body: "{}", headers: { "content-type": "application/json", "user-agent": "shrincs-smoke/1" } });
    if ("error" in d) out.push(fail("device flow start", d.error));
    else {
      let ok = false;
      try {
        const v = JSON.parse(d.body) as { user_code?: string; verification_uri?: string };
        ok = d.res.status === 200 && !!v.user_code && !!v.verification_uri;
      } catch {
        ok = false;
      }
      out.push(ok ? pass("device flow start", "user_code + verification_uri") : fail("device flow start", `status ${d.res.status}`));
    }
  }
  return out;
});
