variable "name_prefix" {
  type = string
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "vpc_id" {
  type = string
}

variable "subnet_id" {
  description = "Private orchestrator subnet (no internet route)."
  type        = string
}

variable "vpc_resolver_cidr" {
  type = string
}

variable "proxy_url" {
  description = "HTTPS proxy URL (egress-proxy output)."
  type        = string
}

variable "proxy_cidr" {
  description = "Egress proxy address as a /32."
  type        = string
}

variable "proxy_port" {
  type    = number
  default = 3128
}

variable "broker_function_name" {
  description = "broker-orchestrator; this function is its only caller."
  type        = string
}

variable "content_repo" {
  type = string
}

variable "platform_repo" {
  type = string
}

variable "task_api_base" {
  description = "https://<canonical hostname>"
  type        = string
}

variable "lambda_dist_dir" {
  type = string
}

variable "providers_enabled" {
  description = "Model providers. Today only AWS Bedrock (owner decision); openai/anthropic add an empty API-key secret container each."
  type        = list(string)
  default     = ["bedrock"]
  validation {
    condition     = alltrue([for p in var.providers_enabled : contains(["bedrock", "openai", "anthropic"], p)])
    error_message = "providers_enabled entries must be bedrock, openai or anthropic."
  }
}

variable "bedrock_inference_profile_id" {
  description = "Cross-region inference profile the orchestrator calls (owner decision: Claude Opus 5.5)."
  type        = string
  default     = "us.anthropic.claude-opus-5-5"
}

variable "bedrock_foundation_model_arns" {
  description = "Foundation-model ARNs the inference profile routes to (IAM needs both the profile and these)."
  type        = list(string)
  # UNVERIFIED: operator confirms the routed regions and the model ID suffix with
  # `aws bedrock get-inference-profile --inference-profile-identifier us.anthropic.claude-opus-5-5`.
  default = [
    "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-opus-5-5*",
    "arn:aws:bedrock:us-east-2::foundation-model/anthropic.claude-opus-5-5*",
    "arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-opus-5-5*",
  ]
}

variable "schedule_enabled" {
  description = "Kill switch (03 §2.3 C, REQ-816): false disables the hourly schedule and event passes."
  type        = bool
  default     = true
}

variable "schedule_expression" {
  description = "Hourly pass (C27, REQ-801)."
  type        = string
  default     = "rate(1 hour)"
}

variable "event_debounce_minutes" {
  description = "At most 1 event pass per 30 minutes (03 §2.3 C)."
  type        = number
  default     = 30
}

variable "max_event_passes_per_day" {
  type    = number
  default = 24
}

variable "max_total_passes_per_day" {
  type    = number
  default = 48
}

variable "executor_caps" {
  description = "Per-run action caps for the non-LLM policy executor (03 §2.3 C; 01 REQ-812)."
  type = object({
    label_ops                 = number
    reassignments             = number
    batched_prs               = number
    open_pr_pause_threshold   = number
    intake_discussion_labels  = number
    per_pass_soft_ceiling_usd = number
    daily_llm_allowance_usd   = number
    approval_rate_floor       = number
    approval_rate_min_sample  = number
    approval_rate_window_days = number
  })
  default = {
    label_ops                 = 50
    reassignments             = 20
    batched_prs               = 2
    open_pr_pause_threshold   = 10
    intake_discussion_labels  = 25
    per_pass_soft_ceiling_usd = 2.00
    daily_llm_allowance_usd   = 33
    approval_rate_floor       = 0.5
    approval_rate_min_sample  = 20
    approval_rate_window_days = 14
  }
}

variable "lambda_log_retention_days" {
  type    = number
  default = 30
}

variable "internal_hmac_secret_arn" {
  description = "The shared internal HMAC secret (modules/github-app-broker) for /internal/* calls to the API."
  type        = string
}

variable "session_secret_arn" {
  description = "Optional full ARN of the orchestrator's session server credential. Null keeps direct model calls."
  type        = string
  default     = null
}

variable "research_council_enabled" {
  description = "Run the advisory question review in isolated server sessions."
  type        = bool
  default     = false
}

variable "monthly_cap_usd" {
  description = "Monthly LLM cap enforced in code by the budget ledger (ORCHESTRATOR_MONTHLY_CAP_USD, ADR 5040). Root variable llm_monthly_cap_usd."
  type        = number
  default     = 1000
  validation {
    # The policy's daily allowance is $33 (policy/orchestrator.yaml); the function refuses a monthly cap below it.
    condition     = var.monthly_cap_usd >= 33
    error_message = "monthly_cap_usd must be at least the $33 daily allowance."
  }
}
