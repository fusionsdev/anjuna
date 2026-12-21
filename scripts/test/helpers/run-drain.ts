import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The shipped fork, `scripts/drain/drain.mjs`. */
export const DRAIN_SCRIPT = fileURLToPath(new URL("../../drain/drain.mjs", import.meta.url));

export interface AckResult { lead_id: string; status: string; error?: string }

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Run `scripts/drain/drain.mjs` against a local stand-in for core. The stand-in serves
 * `{conversions: pending}` on /api/conversions/pending and records each ack body.
 *
 * PATH holds one temp directory with a fake `adkit` (/bin/sh). It hands its argv to a logger
 * run by absolute node path, which appends one JSON array line per call and prints
 * `adkitStdout`. No real AdKit, Google or Microsoft call is possible.
 */
export async function runDrain(opts: {
  routing?: Record<string, unknown>;
  pending: Record<string, unknown>[];
  env?: Record<string, string>;
  adkitStdout?: string;
}): Promise<{ acks: AckResult[]; adkitCalls: string[][]; stdout: string; stderr: string; code: number }> {
  const acks: AckResult[] = [];
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const path = (req.url ?? "").split("?")[0];
    let out: string | null = null;
    if (req.method === "GET" && path === "/api/conversions/pending") {
      out = JSON.stringify({ conversions: opts.pending });
    } else if (req.method === "POST" && path === "/api/conversions/ack") {
      const results = (JSON.parse(body) as { results: AckResult[] }).results;
      acks.push(...results);
      out = JSON.stringify({ status: "accepted", acked: results.length });
    }
    res.writeHead(out === null ? 404 : 200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(out ?? '{"status":"invalid","message":"Not found"}');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;

  const bin = mkdtempSync(join(tmpdir(), "fake-adkit-"));
  const log = join(bin, "calls.jsonl");
  const stdoutFile = join(bin, "stdout.txt");
  const logger = join(bin, "logger.cjs");
  writeFileSync(stdoutFile, opts.adkitStdout ?? "");
  writeFileSync(logger, [
    'const fs = require("node:fs");',
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    `process.stdout.write(fs.readFileSync(${JSON.stringify(stdoutFile)}, "utf8"));`,
  ].join("\n"));
  const adkit = join(bin, "adkit");
  writeFileSync(adkit, `#!/bin/sh\nexec "${process.execPath}" "${logger}" "$@"\n`);
  chmodSync(adkit, 0o755);

  const env: Record<string, string> = {
    PATH: bin,
    FORM_BASE_URL: `http://127.0.0.1:${port}`,
    DRAIN_TOKEN: "test-drain-token",
    ...(opts.routing ? { BRAND_ROUTING_JSON: JSON.stringify(opts.routing) } : {}),
    ...opts.env,
  };
  try {
    const run = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
      execFile(process.execPath, [DRAIN_SCRIPT], { env, timeout: 20_000 }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ stdout, stderr, code });
      });
    });
    const adkitCalls = existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[])
      : [];
    return { acks, adkitCalls, ...run };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(bin, { recursive: true, force: true });
  }
}

/** Value that follows `flag` in an argv, or undefined. */
export function argAfter(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}
