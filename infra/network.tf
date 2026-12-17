# VPC: public subnets carry the ALB and the Fargate tasks; private subnets hold
# RDS, which is never reachable from outside the VPC. The tasks have public
# addresses instead of a NAT gateway (~$37/month) or VPC endpoints (more): their
# security group admits only the ALB (BIRDTEST_LESSONS_PLAN.md COST-2).

data "aws_availability_zones" "available" {
  filter {
    name   = "zone-type"
    values = ["availability-zone"]
  }
  filter {
    name   = "opt-in-status"
    values = ["opt-in-not-required"]
  }
}

locals {
  azs = var.azs != null ? var.azs : slice(sort(data.aws_availability_zones.available.names), 0, 2)
}

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true
  tags                 = { Name = "acrodont" }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
}

resource "aws_subnet" "public" {
  count                   = length(local.azs)
  vpc_id                  = aws_vpc.main.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, count.index)
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = true
  tags                    = { Name = "acrodont-public-${count.index}" }
}

# No route out: only the database lives here.
resource "aws_subnet" "private" {
  count             = length(local.azs)
  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, 10 + count.index)
  availability_zone = local.azs[count.index]
  tags              = { Name = "acrodont-private-${count.index}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
  # Back to the shared load balancer, across the peering (shared_alb.tf):
  # its health checks and requests come from its addresses in birdtest's VPC.
  # Inline, not an aws_route: a table with inline routes treats any route it
  # does not declare as drift, and the next apply would delete it.
  dynamic "route" {
    for_each = var.shared_alb == null ? [] : [var.shared_alb]
    content {
      cidr_block                = route.value.vpc_cidr
      vpc_peering_connection_id = route.value.peering_connection_id
    }
  }
}

resource "aws_route_table_association" "public" {
  count          = length(aws_subnet.public)
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# EC2 refuses an apostrophe in a security group description (birdtest cc3c863).
moved {
  from = aws_security_group.alb
  to   = aws_security_group.alb[0]
}

resource "aws_security_group" "alb" {
  count       = var.own_alb ? 1 : 0
  name        = "acrodont-alb"
  description = "Public HTTP and HTTPS to the load balancer"
  vpc_id      = aws_vpc.main.id
  ingress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# The app, backup, drill and ops tasks. Only the ALB may reach them, so a
# public address admits nothing.
locals {
  # The load balancers' groups the tasks admit (below): a list, so that its
  # length is known at plan even while a group's id is not.
  task_ingress_groups = concat(aws_security_group.alb[*].id, var.shared_alb == null ? [] : [var.shared_alb.security_group_id])
}

resource "aws_security_group" "tasks" {
  name        = "acrodont-tasks"
  description = "ECS tasks, reachable only from the load balancer"
  vpc_id      = aws_vpc.main.id
  # From this stack's load balancer, while there is one, and from the shared
  # one (shared_alb.tf): a group across a peering in the same region can be
  # named. Inline, like the egress, so neither is drift to the other.
  dynamic "ingress" {
    for_each = local.task_ingress_groups
    content {
      from_port       = 80
      to_port         = 80
      protocol        = "tcp"
      security_groups = [ingress.value]
    }
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "db" {
  name        = "acrodont-db"
  description = "Postgres, reachable only from the ECS tasks"
  vpc_id      = aws_vpc.main.id
  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.tasks.id]
  }
}
