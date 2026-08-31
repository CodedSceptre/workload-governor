/**
 * scripts/backfill-events.ts
 *
 * CLI command to backfill historical contract events from Horizon.
 *
 * Usage:
 *   npm run backfill -- --from-ledger=100 --to-ledger=1000
 *   npm run backfill -- --resume
 *
 * Options:
 *   --from-ledger=N    Start ledger sequence (default: 1 or resumed)
 *   --to-ledger=M      End ledger sequence (default: latest)
 *   --resume           Resume from last processed ledger (read from DB)
 *   --batch-size=N     Events per batch (default: 200)
 *
 * Features:
 *   - Paginates through Horizon event history in batches
 *   - Upserts events to prevent duplicates
 *   - Shows progress bar with ETA
 *   - Saves resume point after each batch
 *   - Idempotent: safe to re-run
 */

import { SorobanRpc, xdr as stellarXdr, scValToNative } from "@stellar/stellar-sdk";
import { pool } from "../src/db";
import { logger } from "../src/logger";
import * as fs from "fs";
import * as path from "path";

// ─── Configuration ────────────────────────────────────────────────────────────

const CONTRACT_ID =
  process.env["CONTRACT_ID"] ??
  "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

const RPC_URL =
  process.env["SOROBAN_RPC_URL"] ?? "https://soroban-testnet.stellar.org";

const BATCH_SIZE = 200;
const RESUME_FILE = path.join(process.cwd(), ".backfill-resume.json");

// ─── Types ────────────────────────────────────────────────────────────────────

interface BackfillOptions {
  fromLedger: number | null;
  toLedger: number | null;
  resume: boolean;
  batchSize: number;
}

interface ResumeState {
  lastLedger: number;
  lastEventIndex: number;
  totalProcessed: number;
  startTime: number;
}

// ─── Parse CLI arguments ──────────────────────────────────────────────────────

function parseArgs(): BackfillOptions {
  const args = process.argv.slice(2);
  const options: BackfillOptions = {
    fromLedger: null,
    toLedger: null,
    resume: false,
    batchSize: BATCH_SIZE,
  };

  for (const arg of args) {
    if (arg === "--resume") {
      options.resume = true;
    } else if (arg.startsWith("--from-ledger=")) {
      options.fromLedger = parseInt(arg.split("=")[1], 10);
    } else if (arg.startsWith("--to-ledger=")) {
      options.toLedger = parseInt(arg.split("=")[1], 10);
    } else if (arg.startsWith("--batch-size=")) {
      options.batchSize = parseInt(arg.split("=")[1], 10);
    }
  }

  return options;
}

// ─── Resume state management ──────────────────────────────────────────────────

function saveResumeState(state: ResumeState): void {
  fs.writeFileSync(RESUME_FILE, JSON.stringify(state, null, 2));
}

function loadResumeState(): ResumeState | null {
  if (!fs.existsSync(RESUME_FILE)) return null;
  try {
    const data = fs.readFileSync(RESUME_FILE, "utf-8");
    return JSON.parse(data);
  } catch {
    return null;
  }
}

async function getLastProcessedLedgerFromDb(): Promise<number | null> {
  try {
    const { rows } = await pool.query<{ max_ledger: string | null }>(
      "SELECT MAX(ledger_seq) AS max_ledger FROM contract_events"
    );
    const maxLedger =
      rows[0]?.max_ledger != null ? parseInt(rows[0].max_ledger, 10) : null;
    return maxLedger;
  } catch {
    return null;
  }
}

async function getLatestLedger(): Promise<number> {
  const server = new SorobanRpc.Server(RPC_URL, { allowHttp: true });
  const latest = await server.getLatestLedger();
  return Number(latest.sequence);
}

// ─── Event parsing (same as eventIndexer.ts) ──────────────────────────────────

function decodeScVal(xdrBase64: string): unknown {
  try {
    const scVal = stellarXdr.ScVal.fromXDR(xdrBase64, "base64");
    return scValToNative(scVal);
  } catch {
    return null;
  }
}

function extractEventType(topics: string[]): string | null {
  if (topics.length === 0) return null;
  const val = decodeScVal(topics[0]);
  if (typeof val !== "string") return null;
  const known = [
    "applied",
    "withdrew",
    "assigned",
    "completed",
    "revoked",
    "maintainer_registered",
  ];
  return known.includes(val) ? val : null;
}

function extractContributorFromTopic(topics: string[]): string | null {
  if (topics.length < 2) return null;
  const val = decodeScVal(topics[1]);
  if (typeof val === "string") return val;
  return null;
}

function parseEventData(
  dataXdr: string,
  eventType: string
): { org_id: string | null; issue_id: number | null } {
  const raw = decodeScVal(dataXdr);

  if (eventType === "maintainer_registered") {
    return {
      org_id: typeof raw === "string" ? raw : null,
      issue_id: null,
    };
  }

  if (!Array.isArray(raw)) {
    return { org_id: null, issue_id: null };
  }

  if (eventType === "applied" || eventType === "withdrew") {
    const [orgId, issueId] = raw as [unknown, unknown];
    return {
      org_id: typeof orgId === "string" ? orgId : null,
      issue_id: typeof issueId === "number" ? issueId : null,
    };
  }

  const [, orgId, issueId] = raw as [unknown, unknown, unknown];
  return {
    org_id: typeof orgId === "string" ? orgId : null,
    issue_id: typeof issueId === "number" ? issueId : null,
  };
}

// ─── Progress reporting ───────────────────────────────────────────────────────

function getProgressBar(current: number, total: number, width: number = 40): string {
  const percent = Math.min((current / total) * 100, 100);
  const filled = Math.floor((percent / 100) * width);
  const empty = width - filled;
  return `[${"=".repeat(filled)}${" ".repeat(empty)}] ${percent.toFixed(1)}%`;
}

function formatTime(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60000).toFixed(1)}m`;
}

// ─── Main backfill logic ───────────────────────────────────────────────────────

async function backfill(options: BackfillOptions): Promise<void> {
  const server = new SorobanRpc.Server(RPC_URL, { allowHttp: true });
  const startTime = Date.now();

  logger.info(
    {
      contract: CONTRACT_ID,
      rpc: RPC_URL,
      resume: options.resume,
    },
    "Starting backfill"
  );

  // Determine start ledger
  let fromLedger = options.fromLedger ?? 1;

  if (options.resume) {
    const resumedState = loadResumeState();
    const lastDbLedger = await getLastProcessedLedgerFromDb();

    if (resumedState) {
      fromLedger = resumedState.lastLedger;
      logger.info(
        { resumedLedger: fromLedger, totalProcessed: resumedState.totalProcessed },
        "Resumed from saved state"
      );
    } else if (lastDbLedger !== null) {
      fromLedger = lastDbLedger;
      logger.info({ resumedLedger: fromLedger }, "Resumed from database");
    }
  }

  // Determine end ledger
  const latestLedger = await getLatestLedger();
  const toLedger = options.toLedger ?? latestLedger;

  logger.info(
    { fromLedger, toLedger, range: toLedger - fromLedger + 1 },
    "Backfill range"
  );

  const totalRange = toLedger - fromLedger + 1;
  let processedCount = 0;
  let insertedCount = 0;
  let skippedCount = 0;

  let cursor: string | undefined;
  let currentLedger = fromLedger;

  // Process in batches
  while (currentLedger <= toLedger) {
    const batchStart = Date.now();

    try {
      const response = await server.getEvents({
        filters: [
          {
            type: "contract",
            contractIds: [CONTRACT_ID],
          },
        ],
        cursor,
        limit: options.batchSize,
      });

      const events = response.events as unknown as Array<{
        type: string;
        id: string;
        pagingToken?: string;
        ledger: string;
        createdAt: string;
        txHash?: string;
        topic?: Array<{ type: string; xdr: string }>;
        value?: { type: string; xdr: string };
      }>;

      if (events.length === 0) {
        logger.info("No more events found");
        break;
      }

      // Filter events to our range
      const rangeEvents = events.filter((e) => {
        const ledger = parseInt(e.ledger, 10);
        return ledger >= fromLedger && ledger <= toLedger;
      });

      if (rangeEvents.length === 0) {
        break;
      }

      // Insert events
      let batchInserted = 0;
      for (const raw of rangeEvents) {
        const topics = raw.topic?.map((t) => t.xdr) ?? [];
        const dataXdr = raw.value?.xdr ?? "";

        const eventType = extractEventType(topics);
        if (!eventType) {
          skippedCount++;
          continue;
        }

        const contributor =
          eventType === "maintainer_registered"
            ? null
            : extractContributorFromTopic(topics);

        const { org_id, issue_id } = parseEventData(dataXdr, eventType);

        const idParts = raw.id.split("-");
        const eventIndex = idParts.length >= 3 ? parseInt(idParts[2], 10) : 0;

        const txHash = raw.txHash ?? raw.id;
        const ledger = parseInt(raw.ledger, 10);
        const timestamp = new Date(raw.createdAt);

        const result = await pool.query(
          `INSERT INTO contract_events
             (event_type, contributor, org_id, issue_id, tx_hash, event_index, ledger_seq, timestamp)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (ledger_seq, tx_hash, event_index) DO NOTHING`,
          [
            eventType,
            contributor,
            org_id,
            issue_id,
            txHash,
            eventIndex,
            ledger,
            timestamp,
          ]
        );

        if ((result as { rowCount?: number }).rowCount === 1) {
          batchInserted++;
          insertedCount++;
        } else {
          skippedCount++;
        }

        processedCount++;
        currentLedger = Math.max(currentLedger, ledger);
      }

      // Update cursor
      const last = rangeEvents[rangeEvents.length - 1];
      cursor = last.pagingToken ?? last.id;

      const batchElapsed = Date.now() - batchStart;
      const progressPercent = Math.min(
        ((currentLedger - fromLedger + 1) / totalRange) * 100,
        100
      );
      const eta =
        progressPercent > 0
          ? ((100 - progressPercent) / progressPercent) *
            (Date.now() - startTime)
          : 0;

      const progressBar = getProgressBar(
        currentLedger - fromLedger + 1,
        totalRange
      );

      logger.info(
        {
          progress: progressBar,
          ledger: currentLedger,
          processed: processedCount,
          inserted: batchInserted,
          eta: formatTime(eta),
          elapsed: formatTime(Date.now() - startTime),
        },
        "Backfill progress"
      );

      // Save resume state
      saveResumeState({
        lastLedger: currentLedger,
        lastEventIndex: eventIndex,
        totalProcessed: processedCount,
        startTime,
      });
    } catch (err) {
      logger.error(
        {
          error: err instanceof Error ? err.message : String(err),
          ledger: currentLedger,
        },
        "Backfill error"
      );
      throw err;
    }
  }

  const totalElapsed = Date.now() - startTime;

  logger.info(
    {
      totalProcessed: processedCount,
      inserted: insertedCount,
      skipped: skippedCount,
      elapsed: formatTime(totalElapsed),
    },
    "Backfill complete"
  );

  // Clean up resume file on success
  if (fs.existsSync(RESUME_FILE)) {
    fs.unlinkSync(RESUME_FILE);
  }

  process.exit(0);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  try {
    const options = parseArgs();
    await backfill(options);
  } catch (err) {
    logger.error(
      { error: err instanceof Error ? err.message : String(err) },
      "Backfill failed"
    );
    process.exit(1);
  }
}

main();
