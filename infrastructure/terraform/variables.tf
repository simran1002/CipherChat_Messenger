variable "region" {
  type    = string
  default = "us-east-1"
}

variable "environment" {
  type        = string
  description = "dev | staging | prod — drives Multi-AZ, retention, deletion protection"
  validation {
    condition     = contains(["dev", "staging", "prod"], var.environment)
    error_message = "environment must be dev, staging or prod"
  }
}

variable "vpc_cidr" {
  type    = string
  default = "10.40.0.0/16"
}

variable "az_count" {
  type        = number
  description = "How many availability zones to use (subnets, MSK brokers, spread). Names come from data.aws_availability_zones, so this works in any region"
  default     = 3
}

variable "cluster_endpoint_public_access_cidrs" {
  type        = list(string)
  description = "CIDRs allowed to reach the public EKS API endpoint. The default keeps the previous behaviour (open to the internet, protected by IAM alone); narrow it to office/VPN/CI egress ranges for anything beyond a throwaway dev cluster"
  default     = ["0.0.0.0/0"]
}

variable "eks_version" {
  type    = string
  default = "1.30"
}

variable "node_instance_types" {
  type    = list(string)
  default = ["m6i.large"]
}

variable "node_min" {
  type    = number
  default = 2
}

variable "node_max" {
  type    = number
  default = 8
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}

variable "redis_node_type" {
  type    = string
  default = "cache.t4g.small"
}

variable "kafka_instance_type" {
  type    = string
  default = "kafka.t3.small"
}

variable "frontend_origins" {
  type        = list(string)
  description = "Browser origins allowed to PUT presigned uploads"
  default     = ["https://chat.example.com"]
}
