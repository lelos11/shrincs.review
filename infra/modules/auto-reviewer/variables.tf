variable "name_prefix" {
  type = string
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "task_api_base" {
  description = "https://<canonical hostname>; results go to <base>/internal/events (HMAC)."
  type        = string
}

variable "internal_hmac_secret_arn" {
  description = "The shared internal HMAC secret (modules/github-app-broker) for /internal/* calls to the API."
  type        = string
}

variable "session_secret_arn" {
  description = "Optional full ARN of the automatic reviewer's session server credential. Null keeps direct model calls."
  type        = string
  default     = null
}

variable "lambda_dist_dir" {
  type = string
}

variable "api_host_role_name" {
  description = "API host instance role (modules/web-host); gets lambda:InvokeFunction on this function only."
  type        = string
}

variable "api_log_group_name" {
  description = "API host log group (modules/web-host log_group_name); the ALERT metric filters read it."
  type        = string
}

variable "alerts_topic_arn" {
  description = "SNS alerts topic (modules/observability)."
  type        = string
}

variable "enabled" {
  description = "Sets AUTO_REVIEW in the function (false = the function skips every job). The API has its own AUTO_REVIEW switch."
  type        = bool
  default     = true
}

variable "bedrock_model_ids" {
  description = "Review panel in call order, cheapest first (owner decision 2026-12-14: Ergo 1.0 + Grok 4.7, Kimi K3.1 tie-breaker)."
  type        = list(string)
  default     = ["global.amazon.ergo-1.0", "global.xai.grok-4.7", "global.moonshotai.kimi-k3.1"]
}

variable "bedrock_foundation_model_arns" {
  description = "Foundation-model ARNs the panel uses or its inference profiles route to (IAM needs both any profile ARN and these)."
  type        = list(string)
  # Verified 2026-12-14 with `aws bedrock get-inference-profile` (global profiles route to :::foundation-model/<id> and
  # destination regional foundation-model ARNs).
  default = [
    "arn:aws:bedrock:::foundation-model/amazon.ergo-1.0",
    "arn:aws:bedrock:*::foundation-model/amazon.ergo-1.0",
    "arn:aws:bedrock:::foundation-model/xai.grok-4.7",
    "arn:aws:bedrock:*::foundation-model/xai.grok-4.7",
    "arn:aws:bedrock:::foundation-model/moonshotai.kimi-k3.1",
    "arn:aws:bedrock:*::foundation-model/moonshotai.kimi-k3.1",
  ]
}

variable "reserved_concurrency" {
  description = "Upper bound on parallel reviews (the API's budget reservation and AUTO_REVIEW_MAX_IN_FLIGHT guard spend and backpressure)."
  type        = number
  default     = 20
}

variable "lambda_log_retention_days" {
  type    = number
  default = 30
}
