/**
 * metrics.ts — Prometheus metrics collection and export
 *
 * Exposes:
 *   - Counters: http_requests_total, rpc_calls_total, cache_hits_total
 *   - Histograms: http_request_duration_seconds, rpc_call_duration_seconds
 *   - Gauges: db_pool_active, db_pool_idle
 *
 * Format: Prometheus text format (Content-Type: text/plain)
 * Security: Secured with METRICS_TOKEN environment variable
 */

import { Request, Response, NextFunction } from "express";
import logger from "./logger.js";

// ─── Metric Registries ────────────────────────────────────────────────────────

interface Histogram {
  buckets: number[];
  sum: number;
  count: number;
}

interface MetricRegistry {
  counters: Record<string, number>;
  histograms: Record<string, Histogram>;
  gauges: Record<string, number>;
}

const registry: MetricRegistry = {
  counters: {
    http_requests_total: 0,
    rpc_calls_total: 0,
    cache_hits_total: 0,
  },
  histograms: {
    http_request_duration_seconds: {
      buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
      sum: 0,
      count: 0,
    },
    rpc_call_duration_seconds: {
      buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
      sum: 0,
      count: 0,
    },
  },
  gauges: {
    db_pool_active: 0,
    db_pool_idle: 0,
  },
};

// ─── Histogram bucket tracking ────────────────────────────────────────────────

const bucketCounts: Record<string, Record<number, number>> = {
  http_request_duration_seconds: {},
  rpc_call_duration_seconds: {},
};

// Initialize buckets
for (const bucketValue of registry.histograms.http_request_duration_seconds.buckets) {
  bucketCounts.http_request_duration_seconds[bucketValue] = 0;
  bucketCounts.http_request_duration_seconds[Infinity] = 0;
}
for (const bucketValue of registry.histograms.rpc_call_duration_seconds.buckets) {
  bucketCounts.rpc_call_duration_seconds[bucketValue] = 0;
  bucketCounts.rpc_call_duration_seconds[Infinity] = 0;
}

// ─── Counter operations ───────────────────────────────────────────────────────

export function incrementCounter(
  counterName: keyof typeof registry.counters,
  value: number = 1,
): void {
  if (counterName in registry.counters) {
    registry.counters[counterName] += value;
  }
}

// ─── Histogram operations ─────────────────────────────────────────────────────

export function recordHistogram(
  histogramName: keyof typeof registry.histograms,
  value: number,
): void {
  if (!(histogramName in registry.histograms)) {
    return;
  }

  const histogram = registry.histograms[histogramName]!;
  histogram.sum += value;
  histogram.count += 1;

  // Update bucket counts
  const buckets = bucketCounts[histogramName]!;
  for (const bucket of histogram.buckets) {
    if (value <= bucket) {
      buckets[bucket]!++;
    }
  }
  buckets[Infinity]!++;
}

// ─── Gauge operations ────────────────────────────────────────────────────────

export function setGauge(
  gaugeName: keyof typeof registry.gauges,
  value: number,
): void {
  if (gaugeName in registry.gauges) {
    registry.gauges[gaugeName] = value;
  }
}

export function getGauge(gaugeName: keyof typeof registry.gauges): number {
  return registry.gauges[gaugeName] ?? 0;
}

// ─── Prometheus text format export ────────────────────────────────────────────

function formatMetrics(): string {
  const lines: string[] = [];

  // Counters
  for (const [name, value] of Object.entries(registry.counters)) {
    lines.push(`# HELP ${name} Total number of ${name.split("_").join(" ")}`);
    lines.push(`# TYPE ${name} counter`);
    lines.push(`${name} ${value}`);
    lines.push("");
  }

  // Histograms
  for (const [name, histogram] of Object.entries(registry.histograms)) {
    const buckets = bucketCounts[name] || {};
    lines.push(`# HELP ${name} Duration of ${name.split("_").join(" ")} in seconds`);
    lines.push(`# TYPE ${name} histogram`);

    // Buckets
    for (const bucket of [...histogram.buckets, Infinity]) {
      const bucketLabel = bucket === Infinity ? "+Inf" : bucket.toString();
      const count = buckets[bucket] || 0;
      lines.push(`${name}_bucket{le="${bucketLabel}"} ${count}`);
    }

    // Sum and count
    lines.push(`${name}_sum ${histogram.sum}`);
    lines.push(`${name}_count ${histogram.count}`);
    lines.push("");
  }

  // Gauges
  for (const [name, value] of Object.entries(registry.gauges)) {
    lines.push(`# HELP ${name} Current ${name.split("_").join(" ")}`);
    lines.push(`# TYPE ${name} gauge`);
    lines.push(`${name} ${value}`);
    lines.push("");
  }

  return lines.join("\n");
}

// ─── Metrics endpoint ─────────────────────────────────────────────────────────

/**
 * Middleware to verify METRICS_TOKEN.
 * If METRICS_TOKEN is not set, metrics are exposed without authentication.
 * If set, requests must include the token in the Authorization header.
 */
export function metricsAuthMiddleware(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  const metricsToken = process.env.METRICS_TOKEN;

  if (!metricsToken) {
    // No token configured, allow all access
    next();
    return;
  }

  const authHeader = _req.get("Authorization") || "";
  const [scheme, token] = authHeader.split(" ");

  if (scheme === "Bearer" && token === metricsToken) {
    next();
    return;
  }

  // Sanitize token display in logs
  logger.warn("Metrics endpoint: unauthorized access attempt");
  res.status(401).json({ error: "Unauthorized" });
}

/**
 * Handler for GET /metrics — returns metrics in Prometheus text format.
 */
export function metricsHandler(_req: Request, res: Response): void {
  const metricsText = formatMetrics();
  res
    .set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
    .send(metricsText);
}

// ─── Exports ─────────────────────────────────────────────────────────────────

export const metrics = {
  incrementCounter,
  recordHistogram,
  setGauge,
  getGauge,
  formatMetrics,
  metricsAuthMiddleware,
  metricsHandler,
};

export default metrics;
