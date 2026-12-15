// ADR 0035: the auto-reviewer module is off by default, outside the VPC, Bedrock-scoped, and purely additive
// (enabling it adds resources; it changes none of the API host's).
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INFRA, read, resources, stripComments } from "./hcl.ts";

const MOD = stripComments(read(join(INFRA, "modules/auto-reviewer/main.tf")));
const ROOT = stripComments(read(join(INFRA, "envs/prod/main.tf")));
const VARS = stripComments(read(join(INFRA, "envs/prod/variables.tf")));
const fn = resources(MOD, "aws_lambda_function").find((r) => r.name === "auto_reviewer")?.body ?? "";

describe("modules/auto-reviewer (ADR 0035)", () => {
  it("is behind enable_auto_reviewer, default false", () => {
    expect(VARS).toMatch(/variable "enable_auto_reviewer" \{[^}]*default\s+= false/);
    expect(ROOT).toMatch(/module "auto_reviewer" \{\s*count\s+= var\.enable_auto_reviewer \? 1 : 0/);
  });
  it("runs outside the VPC with a 600 s timeout", () => {
    expect(fn).not.toMatch(/vpc_config/);
    expect(fn).toMatch(/timeout\s+= 600\b/);
    expect(fn).toMatch(/function_name\s+= local\.fn_name/);
    expect(MOD).toMatch(/fn_name\s+= "\$\{var\.name_prefix\}-auto-reviewer"/);
  });
  it("grants bedrock:InvokeModel only, on the review panel's inference profiles and foundation models", () => {
    const bedrock = [...MOD.matchAll(/"bedrock:[A-Za-z]+"/g)].map((m) => m[0]);
    expect(new Set(bedrock)).toEqual(new Set(['"bedrock:InvokeModel"']));
    expect(MOD).toMatch(/inference-profile\/\$\{id\}/);
    expect(fn).toMatch(/AUTO_REVIEW_MODELS\s+= join\(","/);
    const vars = read(join(INFRA, "modules/auto-reviewer/variables.tf"));
    expect(vars).toMatch(/default\s+= \["global\.amazon\.ergo-1\.0", "global\.xai\.grok-4\.7", "global\.moonshotai\.kimi-k3\.1"\]/);
    expect(MOD).not.toMatch(/"\*"/);
  });
  it("reads only the internal HMAC by default, plus one credential when sessions replace model access", () => {
    const secrets = /sid\s+= "InternalHmac"[\s\S]*?resources\s+= \[([^\]]*)\]/.exec(MOD)?.[1];
    expect(secrets?.trim()).toBe("var.internal_hmac_secret_arn");
    expect(MOD.match(/"secretsmanager:[A-Za-z]+"/g)).toEqual(['"secretsmanager:GetSecretValue"', '"secretsmanager:GetSecretValue"']);
    expect(MOD).toMatch(/var\.session_secret_arn == null \? \[1\] : \[\]\s+content \{\s+sid\s+= "BedrockReviewPanelOnly"/);
  });
  it("alarms on both ALERT markers", () => {
    expect(MOD).toMatch(/"auto-review-failed"\s+= \{/);
    expect(MOD).toMatch(/"auto-review-budget-exhausted"\s+= \{/);
    expect(MOD).toMatch(/pattern\s+= "\\"ALERT \$\{each\.key\}\\""/);
    expect(resources(MOD, "aws_cloudwatch_metric_alarm").length).toBeGreaterThanOrEqual(2);
  });
  it("is additive: the API host invoke grant is a separate role policy, nothing in web-host changes", () => {
    expect(MOD).toMatch(/resource "aws_iam_role_policy" "api_invoke" \{[\s\S]*?role\s+= var\.api_host_role_name/);
    const web = stripComments(read(join(INFRA, "modules/web-host/main.tf")));
    expect(web).not.toMatch(/auto.review/i);
    const webModule = /module "web_host" \{[\s\S]*?\n\}/.exec(ROOT)?.[0] ?? "";
    expect(webModule).not.toMatch(/auto_review/);
  });
});

describe("Opt-in server sessions", () => {
  const orchestrator = stripComments(read(join(INFRA, "modules/orchestrator/main.tf")));
  for (const [name, worker] of [["orchestrator", orchestrator], ["auto-reviewer", MOD]] as const) {
    it(`${name} receives only an explicitly configured ARN for its own account and region`, () => {
      const vars = stripComments(read(join(INFRA, `modules/${name}/variables.tf`)));
      const key = `${name.replace("-", "_")}_session_secret_arn`;
      expect(vars).toMatch(/variable "session_secret_arn" \{[^}]*default\s+= null/);
      expect(VARS).toMatch(new RegExp(`variable "${key}" \\{[^}]*default\\s+= null`));
      expect(ROOT).toMatch(new RegExp(`session_secret_arn\\s+= var\\.${key}\\b`));
      expect(worker).toMatch(/var\.session_secret_arn == null \? \[\] : \[var\.session_secret_arn\]\s+content \{\s+sid\s+= "SessionCredential"\s+actions\s+= \["secretsmanager:GetSecretValue"\]\s+resources\s+= \[statement.value\]/);
      expect(worker).toContain('^arn:aws:secretsmanager:${var.region}:${local.account_id}:secret:[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$');
      expect(worker).toContain("var.session_secret_arn != var.internal_hmac_secret_arn");
      expect(worker).toContain("var.session_secret_arn == null ? {} : { SESSION_SECRET_ARN = var.session_secret_arn }");
    });
  }
  it("requires a session credential for advisory review and limits conditional proxy egress to the orchestrator", () => {
    expect(VARS).toMatch(/variable "research_council_enabled" \{[^}]*default\s+= false/);
    expect(orchestrator).toContain("!var.research_council_enabled || var.session_secret_arn != null");
    expect(orchestrator).toContain('var.research_council_enabled ? { RESEARCH_COUNCIL_ENABLED = "true" } : {}');
    expect(orchestrator).toContain("var.session_secret_arn == null && local.use_bedrock");
    expect(orchestrator).toContain("var.session_secret_arn == null && length(local.key_providers)");
    expect(MOD).not.toContain("RESEARCH_COUNCIL_ENABLED");
    expect(ROOT).toMatch(/orchestrator_sessions\s+= var\.enable_orchestrator && var\.orchestrator_session_secret_arn != null/);
    const proxy = stripComments(read(join(INFRA, "modules/egress-proxy/main.tf")));
    expect(proxy).toContain('concat(local.lines.orchestrator, var.orchestrator_sessions ? ["sessions.shrincs.review"] : [])');
    expect(proxy.match(/sessions\.shrincs\.review/g)).toHaveLength(1);
  });
});
