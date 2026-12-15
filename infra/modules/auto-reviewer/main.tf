# auto-reviewer: automatic AI review of findings and graph objects (ADR 0035). One Lambda OUTSIDE the VPC (Bedrock,
# GitHub raw and the API's public origin are reached directly; it holds no GitHub credential and never writes to
# GitHub). The API host invokes it asynchronously with one job; the result comes back on the HMAC /internal/events
# path. Everything here is additive: the API host grant is a separate role policy, so enabling the module changes
# no existing resource. 03 §2.3 C (model calls), §3.2. ADR 0035.

terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}

data "aws_caller_identity" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  fn_name    = "${var.name_prefix}-auto-reviewer"
  zip        = "${var.lambda_dist_dir}/auto-reviewer.zip"

  # Inference profiles in the panel (global./us./eu./apac. IDs) and the foundation-model ARNs the panel routes to; nothing else.
  inference_profile_arns = [
    for id in var.bedrock_model_ids :
    "arn:aws:bedrock:${var.region}:${local.account_id}:inference-profile/${id}"
    if can(regex("^(global|us|eu|apac)\\.", id))
  ]
  bedrock_resources = distinct(concat(
    local.inference_profile_arns,
    var.bedrock_foundation_model_arns,
  ))

  # ALERT markers (api/src/autoreview.ts, infra/lambdas/auto-reviewer/handler.ts) -> metric -> alarm.
  alerts = {
    # sustained: one failed job is logged and stays queued for backfill, so alarm only when failures persist (6 of
    # the last 12 five-minute periods). It flapped 42 times in 48 hours at 1 of 1. Budget exhaustion alarms at once.
    "auto-review-failed"           = { metric = "AutoReviewFailed", lambda = true, sustained = true }
    "auto-review-budget-exhausted" = { metric = "AutoReviewBudgetExhausted", lambda = false, sustained = false }
  }
}

# ---------------------------------------------------------------- role

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "auto_reviewer" {
  name               = local.fn_name
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
  tags               = { "shrincs:role" = "auto-reviewer" }
}

resource "aws_cloudwatch_log_group" "auto_reviewer" {
  name              = "/aws/lambda/${local.fn_name}"
  retention_in_days = var.lambda_log_retention_days
  tags              = { "shrincs:role" = "auto-reviewer" }
}

data "aws_iam_policy_document" "auto_reviewer" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.auto_reviewer.arn}:*"]
  }
  statement {
    sid       = "InternalHmac"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [var.internal_hmac_secret_arn]
  }
  dynamic "statement" {
    for_each = var.session_secret_arn == null ? [] : [var.session_secret_arn]
    content {
      sid       = "SessionCredential"
      actions   = ["secretsmanager:GetSecretValue"]
      resources = [statement.value]
    }
  }
  # Keep the same priced model IDs with either transport. Only direct calls require model access.
  dynamic "statement" {
    for_each = var.session_secret_arn == null ? [1] : []
    content {
      sid       = "BedrockReviewPanelOnly"
      actions   = ["bedrock:InvokeModel"]
      resources = local.bedrock_resources
    }
  }
}

resource "aws_iam_role_policy" "auto_reviewer" {
  name   = "auto-reviewer"
  role   = aws_iam_role.auto_reviewer.id
  policy = data.aws_iam_policy_document.auto_reviewer.json

  lifecycle {
    precondition {
      condition = var.session_secret_arn == null || (
        can(regex("^arn:aws:secretsmanager:${var.region}:${local.account_id}:secret:[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$", var.session_secret_arn)) &&
        var.session_secret_arn != var.internal_hmac_secret_arn
      )
      error_message = "Use a dedicated full session secret ARN in the worker's account and region."
    }
  }
}

# ---------------------------------------------------------------- function

resource "aws_lambda_function" "auto_reviewer" {
  function_name                  = local.fn_name
  role                           = aws_iam_role.auto_reviewer.arn
  filename                       = local.zip
  source_code_hash               = fileexists(local.zip) ? filebase64sha256(local.zip) : null
  handler                        = "index.handler"
  runtime                        = "nodejs22.x"
  architectures                  = ["arm64"]
  memory_size                    = 512
  timeout                        = 600
  reserved_concurrent_executions = var.reserved_concurrency
  # No vpc_config: outside the VPC by design (ADR 0035).

  environment {
    # REQUIRED_ENV of infra/lambdas/auto-reviewer/main.ts (AWS_REGION is set by Lambda), plus the review panel.
    variables = merge({
      TASK_API_BASE            = var.task_api_base
      INTERNAL_HMAC_SECRET_ARN = var.internal_hmac_secret_arn
      AUTO_REVIEW_MODELS       = join(",", var.bedrock_model_ids)
      AUTO_REVIEW              = var.enabled ? "1" : "0"
    }, var.session_secret_arn == null ? {} : { SESSION_SECRET_ARN = var.session_secret_arn })
  }

  depends_on = [aws_cloudwatch_log_group.auto_reviewer, aws_iam_role_policy.auto_reviewer]
  tags       = { "shrincs:role" = "auto-reviewer" }
}

# Async invoke only; the API retries nothing either (a failed job is an ALERT and stays queued for backfill).
resource "aws_lambda_function_event_invoke_config" "auto_reviewer" {
  function_name                = aws_lambda_function.auto_reviewer.function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 3600
}

# ---------------------------------------------------------------- API host: invoke this function only

data "aws_iam_policy_document" "api_invoke" {
  statement {
    sid       = "AutoReviewerInvoke"
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.auto_reviewer.arn]
  }
}

# A separate policy on the API host role, so enabling this module adds a resource instead of changing api-host's.
resource "aws_iam_role_policy" "api_invoke" {
  name   = "auto-reviewer-invoke"
  role   = var.api_host_role_name
  policy = data.aws_iam_policy_document.api_invoke.json
}

# ---------------------------------------------------------------- alerts

resource "aws_cloudwatch_log_metric_filter" "api" {
  for_each       = local.alerts
  name           = "${var.name_prefix}-api-${each.key}"
  log_group_name = var.api_log_group_name
  pattern        = "\"ALERT ${each.key}\""
  metric_transformation {
    name      = each.value.metric
    namespace = "Shrincs/AutoReview"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "lambda" {
  for_each       = { for k, v in local.alerts : k => v if v.lambda }
  name           = "${var.name_prefix}-auto-reviewer-${each.key}"
  log_group_name = aws_cloudwatch_log_group.auto_reviewer.name
  pattern        = "\"ALERT ${each.key}\""
  metric_transformation {
    name      = each.value.metric
    namespace = "Shrincs/AutoReview"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "alert" {
  for_each            = local.alerts
  alarm_name          = "${var.name_prefix}-${each.key}"
  alarm_description   = "ALERT ${each.key} logged by the API host or the auto-reviewer Lambda (ADR 0035)."
  namespace           = "Shrincs/AutoReview"
  metric_name         = each.value.metric
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = each.value.sustained ? 12 : 1
  datapoints_to_alarm = each.value.sustained ? 6 : 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alerts_topic_arn]
}

# Same sustained window as the other Lambda error alarms (modules/observability): 6 of the last 12 five-minute periods.
resource "aws_cloudwatch_metric_alarm" "errors" {
  alarm_name          = "${local.fn_name}-errors"
  alarm_description   = "auto-reviewer invocation errors (ADR 0035)."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.auto_reviewer.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 12
  datapoints_to_alarm = 6
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alerts_topic_arn]
}
