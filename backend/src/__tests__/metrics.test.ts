/**
 * metrics.test.ts — Unit tests for Prometheus metrics endpoint
 *
 * Acceptance criteria verified:
 *   ✓ /metrics endpoint returns valid Prometheus text format
 *   ✓ All listed metrics present (counters, histograms, gauges)
 *   ✓ Endpoint secured with METRICS_TOKEN env var
 *   ✓ Tests verify metric names and format
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Request, Response } from "express";
import {
  incrementCounter,
  recordHistogram,
  setGauge,
  getGauge,
  formatMetrics,
  metricsAuthMiddleware,
  metricsHandler,
} from "../metrics.js";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function createMockRequest(headers: Record<string, string> = {}): Partial<Request> {
  return {
    get: (name: string) => headers[name] || "",
  };
}

function createMockResponse(): Partial<Response> {
  const response: any = {
    _status: 200,
    _headers: {} as Record<string, string>,
    _body: "",
    set: function (name: string, value: string) {
      this._headers[name] = value;
      return this;
    },
    send: function (body: string) {
      this._body = body;
      return this;
    },
    status: function (code: number) {
      this._status = code;
      return this;
    },
    json: function (obj: unknown) {
      this._body = JSON.stringify(obj);
      return this;
    },
  };
  return response;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("metrics", () => {
  beforeEach(() => {
    // Reset metrics to clean state
    vi.resetModules();
  });

  // ── Counter operations ─────────────────────────────────────────────────────

  describe("incrementCounter", () => {
    it("increments a counter by 1 by default", () => {
      incrementCounter("http_requests_total");
      incrementCounter("http_requests_total");
      const output = formatMetrics();
      expect(output).toContain("http_requests_total 2");
    });

    it("increments a counter by specified value", () => {
      incrementCounter("rpc_calls_total", 5);
      const output = formatMetrics();
      expect(output).toContain("rpc_calls_total 5");
    });

    it("increments cache hits", () => {
      incrementCounter("cache_hits_total", 3);
      const output = formatMetrics();
      expect(output).toContain("cache_hits_total 3");
    });

    it("ignores unknown counters", () => {
      incrementCounter("unknown_counter" as any, 1);
      const output = formatMetrics();
      expect(output).not.toContain("unknown_counter");
    });
  });

  // ── Histogram operations ───────────────────────────────────────────────────

  describe("recordHistogram", () => {
    it("records a histogram value", () => {
      recordHistogram("http_request_duration_seconds", 0.05);
      const output = formatMetrics();
      expect(output).toContain("http_request_duration_seconds_count 1");
      expect(output).toContain("http_request_duration_seconds_sum 0.05");
    });

    it("accumulates histogram sum", () => {
      recordHistogram("http_request_duration_seconds", 0.01);
      recordHistogram("http_request_duration_seconds", 0.02);
      recordHistogram("http_request_duration_seconds", 0.03);
      const output = formatMetrics();
      expect(output).toContain("http_request_duration_seconds_count 3");
      expect(output).toContain("http_request_duration_seconds_sum 0.06");
    });

    it("increments bucket counts correctly", () => {
      recordHistogram("http_request_duration_seconds", 0.005);
      recordHistogram("http_request_duration_seconds", 0.02);
      recordHistogram("http_request_duration_seconds", 0.5);
      const output = formatMetrics();
      // All three values should be in +Inf bucket
      expect(output).toContain('http_request_duration_seconds_bucket{le="+Inf"} 3');
    });

    it("records RPC call duration", () => {
      recordHistogram("rpc_call_duration_seconds", 0.1);
      const output = formatMetrics();
      expect(output).toContain("rpc_call_duration_seconds_count 1");
      expect(output).toContain("rpc_call_duration_seconds_sum 0.1");
    });

    it("ignores unknown histograms", () => {
      recordHistogram("unknown_histogram" as any, 0.1);
      const output = formatMetrics();
      expect(output).not.toContain("unknown_histogram");
    });
  });

  // ── Gauge operations ──────────────────────────────────────────────────────

  describe("setGauge and getGauge", () => {
    it("sets and gets a gauge value", () => {
      setGauge("db_pool_active", 5);
      expect(getGauge("db_pool_active")).toBe(5);
    });

    it("updates gauge value", () => {
      setGauge("db_pool_active", 3);
      setGauge("db_pool_active", 7);
      expect(getGauge("db_pool_active")).toBe(7);
    });

    it("sets idle pool count", () => {
      setGauge("db_pool_idle", 2);
      expect(getGauge("db_pool_idle")).toBe(2);
    });

    it("includes gauge in metrics output", () => {
      setGauge("db_pool_active", 4);
      const output = formatMetrics();
      expect(output).toContain("db_pool_active 4");
    });

    it("returns 0 for unknown gauges", () => {
      expect(getGauge("unknown_gauge" as any)).toBe(0);
    });
  });

  // ── Metrics format ────────────────────────────────────────────────────────

  describe("formatMetrics", () => {
    it("returns valid Prometheus text format", () => {
      incrementCounter("http_requests_total", 10);
      recordHistogram("http_request_duration_seconds", 0.05);
      setGauge("db_pool_active", 3);

      const output = formatMetrics();

      // Check for HELP lines
      expect(output).toContain("# HELP http_requests_total");
      expect(output).toContain("# TYPE http_requests_total counter");

      // Check for histogram HELP
      expect(output).toContain("# HELP http_request_duration_seconds");
      expect(output).toContain("# TYPE http_request_duration_seconds histogram");

      // Check for gauge HELP
      expect(output).toContain("# HELP db_pool_active");
      expect(output).toContain("# TYPE db_pool_active gauge");
    });

    it("includes all counter metrics", () => {
      const output = formatMetrics();
      expect(output).toContain("http_requests_total");
      expect(output).toContain("rpc_calls_total");
      expect(output).toContain("cache_hits_total");
    });

    it("includes all histogram metrics", () => {
      const output = formatMetrics();
      expect(output).toContain("http_request_duration_seconds");
      expect(output).toContain("rpc_call_duration_seconds");
    });

    it("includes all gauge metrics", () => {
      const output = formatMetrics();
      expect(output).toContain("db_pool_active");
      expect(output).toContain("db_pool_idle");
    });

    it("includes histogram buckets", () => {
      recordHistogram("http_request_duration_seconds", 0.05);
      const output = formatMetrics();
      expect(output).toContain('http_request_duration_seconds_bucket{le="0.001"}');
      expect(output).toContain('http_request_duration_seconds_bucket{le="0.005"}');
      expect(output).toContain('http_request_duration_seconds_bucket{le="+Inf"}');
    });
  });

  // ── Auth middleware ───────────────────────────────────────────────────────

  describe("metricsAuthMiddleware", () => {
    let nextCalled: boolean;

    beforeEach(() => {
      nextCalled = false;
    });

    it("allows access when METRICS_TOKEN is not set", () => {
      delete process.env.METRICS_TOKEN;
      const req = createMockRequest();
      const res = createMockResponse();
      const next = () => {
        nextCalled = true;
      };

      metricsAuthMiddleware(req as Request, res as Response, next);
      expect(nextCalled).toBe(true);
    });

    it("allows access with valid Bearer token", () => {
      process.env.METRICS_TOKEN = "test_token_123";
      const req = createMockRequest({ Authorization: "Bearer test_token_123" });
      const res = createMockResponse();
      const next = () => {
        nextCalled = true;
      };

      metricsAuthMiddleware(req as Request, res as Response, next);
      expect(nextCalled).toBe(true);
    });

    it("rejects access with invalid token", () => {
      process.env.METRICS_TOKEN = "test_token_123";
      const req = createMockRequest({ Authorization: "Bearer wrong_token" });
      const res = createMockResponse() as any;
      const next = () => {
        nextCalled = true;
      };

      metricsAuthMiddleware(req as Request, res as Response, next);
      expect(nextCalled).toBe(false);
      expect(res._status).toBe(401);
    });

    it("rejects access with no Authorization header", () => {
      process.env.METRICS_TOKEN = "test_token_123";
      const req = createMockRequest({});
      const res = createMockResponse() as any;
      const next = () => {
        nextCalled = true;
      };

      metricsAuthMiddleware(req as Request, res as Response, next);
      expect(nextCalled).toBe(false);
      expect(res._status).toBe(401);
    });

    it("rejects access with wrong scheme", () => {
      process.env.METRICS_TOKEN = "test_token_123";
      const req = createMockRequest({ Authorization: "Basic dGVzdA==" });
      const res = createMockResponse() as any;
      const next = () => {
        nextCalled = true;
      };

      metricsAuthMiddleware(req as Request, res as Response, next);
      expect(nextCalled).toBe(false);
      expect(res._status).toBe(401);
    });
  });

  // ── Handler ────────────────────────────────────────────────────────────────

  describe("metricsHandler", () => {
    it("returns metrics with correct content type", () => {
      incrementCounter("http_requests_total", 5);
      const req = createMockRequest();
      const res = createMockResponse() as any;

      metricsHandler(req as Request, res as Response);

      expect(res._headers["Content-Type"]).toContain("text/plain");
      expect(res._body).toContain("http_requests_total");
    });

    it("includes all metrics in output", () => {
      incrementCounter("http_requests_total", 1);
      recordHistogram("http_request_duration_seconds", 0.01);
      setGauge("db_pool_active", 2);

      const req = createMockRequest();
      const res = createMockResponse() as any;

      metricsHandler(req as Request, res as Response);

      expect(res._body).toContain("http_requests_total 1");
      expect(res._body).toContain("http_request_duration_seconds");
      expect(res._body).toContain("db_pool_active 2");
    });
  });
});
