/**
 * middleware.ts — Express middleware for cross-cutting concerns
 *
 * Features:
 *   - Request ID generation and tracking
 *   - Request ID attachment to all log entries
 *   - Request ID in response headers (X-Request-ID)
 *   - Client-supplied request IDs are respected (sanitized)
 */

import { Request, Response, NextFunction } from "express";
import { v4 as uuidv4 } from "uuid";
import logger from "./logger.js";

// ─── Request ID middleware ───────────────────────────────────────────────────

/**
 * Generate or extract request ID.
 *
 * Priority:
 *   1. X-Request-ID header from client (if valid UUID)
 *   2. x-request-id header from client (if valid UUID)
 *   3. Generate a new UUID
 *
 * This allows distributed tracing systems to propagate IDs through the system.
 */
function getOrGenerateRequestId(req: Request): string {
  const clientId = req.get("X-Request-ID") || req.get("x-request-id");

  // Validate UUID format (basic check)
  if (clientId && isValidUuid(clientId)) {
    return clientId;
  }

  // Generate new request ID
  return uuidv4();
}

/**
 * Basic UUID validation (v4 format).
 * Checks for valid UUID format: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
 */
function isValidUuid(str: string): boolean {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  return uuidRegex.test(str);
}

/**
 * Request ID middleware.
 *
 * Attaches a unique request ID to each request and includes it in:
 *   - Request object (req.id)
 *   - All log entries (via child logger)
 *   - Response headers (X-Request-ID)
 *
 * Usage:
 *   app.use(requestIdMiddleware());
 */
export function requestIdMiddleware(): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction) => {
    // Get or generate request ID
    const requestId = getOrGenerateRequestId(req);

    // Attach to request object for downstream handlers
    (req as any).id = requestId;

    // Create a child logger with request ID included in all logs
    const childLogger = logger.child({ requestId });

    // Replace global logger with child logger for this request
    // (This is a simplification; in production, use async_hooks or similar)
    (req as any).logger = childLogger;

    // Log incoming request
    childLogger.debug({ method: req.method, path: req.path }, "Incoming request");

    // Add request ID to response header
    res.setHeader("X-Request-ID", requestId);

    // Log response
    const originalSend = res.send;
    res.send = function (data: unknown) {
      childLogger.debug(
        { method: req.method, path: req.path, statusCode: res.statusCode },
        "Outgoing response"
      );
      return originalSend.call(this, data);
    };

    next();
  };
}

/**
 * Get request ID from request object.
 *
 * Usage in route handlers:
 *   const requestId = getRequestId(req);
 */
export function getRequestId(req: Request): string {
  return (req as any).id || "unknown";
}

/**
 * Get child logger for request.
 *
 * Usage in route handlers:
 *   const childLogger = getRequestLogger(req);
 *   childLogger.info("Operation completed");
 */
export function getRequestLogger(req: Request) {
  return (req as any).logger || logger;
}

// ─── Exports ─────────────────────────────────────────────────────────────────

export default {
  requestIdMiddleware,
  getRequestId,
  getRequestLogger,
};
