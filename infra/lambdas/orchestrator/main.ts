// Lambda entrypoint for `orchestrator` (Node 22, ESM). Wires the ledger (DynamoDB), the model provider (Bedrock
// Converse), the GitHub client (broker-orchestrator TokenSource) and the Task API client from infra/lambdas/lib.
// The Lambda sits in a VPC subnet without an internet route: every AWS SDK client and every fetch goes through the
// egress proxy from HTTPS_PROXY (lib/proxy.ts), except hosts listed in NO_PROXY.
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { DynamoDBClient, GetItemCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { BrokerTokenSource } from "../lib/broker-client.ts";
import { makeLogger } from "../lib/env.ts";
import { GitHubClient } from "../lib/github.ts";
import type { FetchLike, FunctionInvoker, SecretStore } from "../lib/ports.ts";
import { awsHost, proxiedFetch, proxyConfig, sdkRequestHandler, type ProxyConfig } from "../lib/proxy.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import { GithubAdapter, TaskApiAdapter } from "./adapters.ts";
import { loadConfig, REQUIRED_ENV as REQUIRED, type OrchestratorConfig } from "./config.ts";
import { DynamoLedgerStore, type DynamoClient } from "./dynamo.ts";
import { runPass, type OrchestratorDeps } from "./handler.ts";
import { makeProviders, type ConverseClient, type ConverseOutput } from "./providers.ts";
import { SessionProvider, sessionSecretArn } from "./session.ts";

export const REQUIRED_ENV: string[] = [...REQUIRED];
export const OPTIONAL_ENV = ["HTTPS_PROXY", "NO_PROXY", "GITHUB_API_BASE", "GITHUB_CALL_BUDGET", "SESSION_SECRET_ARN", "RESEARCH_COUNCIL_ENABLED"] as const;

type Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

/** SDK clients for the orchestrator, each with the proxy-aware request handler for its endpoint. */
export function awsClients(region: string, proxy: ProxyConfig | null, credentials?: Credentials) {
  const opts = (prefix: string) => ({ region, requestHandler: sdkRequestHandler(proxy, awsHost(prefix, region)), ...(credentials ? { credentials } : {}) });
  return {
    bedrock: new BedrockRuntimeClient(opts("bedrock-runtime")),
    dynamodb: new DynamoDBClient(opts("dynamodb")),
    lambda: new LambdaClient(opts("lambda")),
    secrets: new SecretsManagerClient(opts("secretsmanager")),
  };
}

export function converseClient(c: BedrockRuntimeClient): ConverseClient {
  return { converse: async (input) => (await c.send(new ConverseCommand(input))) as ConverseOutput };
}

export function dynamoClient(c: DynamoDBClient): DynamoClient {
  return {
    transactWriteItems: async (input) => c.send(new TransactWriteItemsCommand(input)),
    getItem: async (input) => (await c.send(new GetItemCommand(input))) as Awaited<ReturnType<DynamoClient["getItem"]>>,
  };
}

export interface OrchestratorPorts {
  converse: ConverseClient;
  dynamo: DynamoClient;
  secrets: SecretStore;
  invoker: FunctionInvoker;
  fetch: FetchLike;
  env?: Record<string, string | undefined>;
}

/** Pure factory: tests pass fakes, the exported handler passes the real adapters. */
export function makeOrchestrator(config: OrchestratorConfig, ports: OrchestratorPorts) {
  const env = ports.env ?? {};
  const tokens = new BrokerTokenSource(ports.invoker, config.brokerFunction);
  const api = new TaskApiClient({ base: config.taskApiBase, secret: () => ports.secrets.getString(config.hmacSecretArn), fetch: ports.fetch });
  const budget = Number(env.GITHUB_CALL_BUDGET ?? "") || 150;
  const log = makeLogger({ fn: "orchestrator" });
  const sessionArn = sessionSecretArn(env.SESSION_SECRET_ARN, config.hmacSecretArn);
  const council = env.RESEARCH_COUNCIL_ENABLED === "true";
  if (council && !sessionArn) throw new Error("research council needs the session server");
  const base: Omit<OrchestratorDeps, "taskApi" | "github"> = {
    config,
    ledger: new DynamoLedgerStore(ports.dynamo, config.budgetTable),
    council: council && sessionArn ? new SessionProvider(config.bedrockModelId, () => ports.secrets.getString(sessionArn), ports.fetch, "council") : undefined,
    providers: sessionArn ? [new SessionProvider(config.bedrockModelId, () => ports.secrets.getString(sessionArn), ports.fetch, "operations")] : makeProviders(config.providers, config.bedrockModelId, { bedrock: () => ports.converse }),
    log: (line) => log.info("pass", line),
    warn: (msg, fields) => log.warn(msg, fields),
  };
  return async (event: unknown) => {
    let gh: GitHubClient | undefined; // one client (and call budget) per invocation
    const github = () => (gh ??= new GitHubClient({ tokens, repo: config.contentRepo, fetch: ports.fetch, budget, baseUrl: env.GITHUB_API_BASE || undefined }));
    return runPass({
      ...base,
      taskApi: new TaskApiAdapter({ api, github, base: config.taskApiBase, fetch: ports.fetch }),
      github: new GithubAdapter({ github, model: config.bedrockModelId }),
    }, event);
  };
}

let h: ReturnType<typeof makeOrchestrator> | undefined;

export async function handler(event: unknown): Promise<unknown> {
  const config = loadConfig(process.env);
  // Kill switch first: when disabled, nothing is constructed and nothing is called.
  if (!config.enabled) return { status: "disabled", reason: "ORCHESTRATOR_ENABLED is not true" };
  if (!h) {
    const proxy = proxyConfig(process.env);
    const c = awsClients(config.region, proxy);
    h = makeOrchestrator(config, {
      converse: converseClient(c.bedrock),
      dynamo: dynamoClient(c.dynamodb),
      secrets: new CachedSecretStore(c.secrets),
      invoker: new LambdaInvoker(c.lambda),
      fetch: proxiedFetch(proxy),
      env: process.env,
    });
  }
  const result = await h(event);
  // The run report already went to the Task API; the Lambda result carries only the summary.
  return result.status === "completed"
    ? { status: result.status, run: result.report.id, dry_run: result.report.dry_run, actions: result.report.actions.length, dropped: result.report.dropped.length, spend_usd: result.report.spend_usd }
    : result;
}
