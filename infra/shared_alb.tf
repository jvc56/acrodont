# The site on birdtest's load balancer, as a guest (birdtest's
# infra/shared_alb.tf), instead of a load balancer of its own: about $16.50 a
# month for the load balancer and $7.30 for its two public addresses.
#
# The two VPCs are peered by birdtest's stack (its alb_guests names this VPC);
# this one routes back over the peering (network.tf) and admits the shared
# load balancer's group (network.tf). The target group lives in birdtest's VPC,
# of type ip, and ECS registers this service's tasks' private addresses in it
# across the peering ("When using ip target type, cross-VPC connectivity is
# supported" -- the ECS guide).
#
# Moving to it, in order (docs/runbook.md, "Moving to the shared load
# balancer"): set shared_alb with own_alb still true -- the service registers
# with both target groups and the shared one serves the site by host -- check
# it over the shared load balancer, point DNS at it, wait out the old
# records' TTL, then own_alb = false removes this stack's.
#
# What the shared load balancer brings with it: idle_timeout 300 (Nginx's
# keepalive_timeout outlasts it, alb.tf), drop_invalid_header_fields off
# (Nginx's ignore_invalid_headers drops them), and its own 5xx count, which
# the api_5xx alarm reads, holding birdtest's 5xx answers as well as these.

locals {
  shared = var.shared_alb != null

  # The service's target groups: both while the site moves.
  target_group_arns = concat(aws_lb_target_group.web[*].arn, aws_lb_target_group.shared[*].arn)

  # The target group and load balancer the alarms and the deploy's health
  # wait watch: this stack's while it has one -- DNS sends the traffic there
  # until the move -- then the shared one's.
  watched_target_group = var.own_alb ? aws_lb_target_group.web[0] : aws_lb_target_group.shared[0]
  watched_lb_arn_suffix = var.own_alb ? aws_lb.main[0].arn_suffix : (
    # app/<name>/<id>, from the listener's ARN: ...:listener/app/<name>/<id>/<listener id>
    regex(":listener/(app/[^/]+/[^/]+)/", var.shared_alb.https_listener_arn)[0]
  )
}

# As this stack's own (alb.tf), in birdtest's VPC. Its name is its own: target
# group names are unique per account and region, and acrodont-web is taken
# while this stack keeps its load balancer.
resource "aws_lb_target_group" "shared" {
  count       = local.shared ? 1 : 0
  name        = "acrodont-shared"
  port        = 80
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = var.shared_alb.vpc_id
  health_check {
    path                = "/health"
    matcher             = "200"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 10
  }
  deregistration_delay = 15
}

# The listener's own certificate is birdtest's; the client's SNI picks this one
# for this site's names.
resource "aws_lb_listener_certificate" "shared" {
  count           = local.shared ? 1 : 0
  listener_arn    = var.shared_alb.https_listener_arn
  certificate_arn = aws_acm_certificate_validation.site.certificate_arn
}

# Priority 1000 and up: birdtest's rules are under 1000 and name its own host.
# The shared http listener already redirects every host to https, so plain
# http needs a rule only to send www straight to the bare domain.
locals {
  shared_rules = local.shared ? merge(
    var.redirect_www ? {
      www_https = { listener = var.shared_alb.https_listener_arn, priority = 1000, host = "www.${var.domain_name}", forward = false }
      www_http  = { listener = var.shared_alb.http_listener_arn, priority = 1000, host = "www.${var.domain_name}", forward = false }
    } : {},
    { site = { listener = var.shared_alb.https_listener_arn, priority = 1001, host = var.domain_name, forward = true } },
  ) : {}
}

resource "aws_lb_listener_rule" "shared" {
  for_each     = local.shared_rules
  listener_arn = each.value.listener
  priority     = each.value.priority

  dynamic "action" {
    for_each = each.value.forward ? [1] : []
    content {
      type             = "forward"
      target_group_arn = aws_lb_target_group.shared[0].arn
    }
  }

  dynamic "action" {
    for_each = each.value.forward ? [] : [1]
    content {
      type = "redirect"
      redirect {
        host        = var.domain_name
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }

  condition {
    host_header {
      values = [each.value.host]
    }
  }

  # The certificate must be on the listener before a rule sends this host's
  # requests there, or they meet birdtest's certificate.
  depends_on = [aws_lb_listener_certificate.shared]
}
