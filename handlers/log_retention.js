import { telemetry_fetch as fetch } from "@fracto/sdk/utils/TelemetryFetch.js";
import express from "express";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lstat, readdir, unlink } from "node:fs/promises";
import {
  configured_peers,
  normalize_peer,
  require_sync_peer,
} from "@fracto/sdk/utils/SyncPeers.js";
import {
  create_sync_authorizer,
  lab_sync_enabled,
} from "./sync_authorization.js";

const batch = 500;
const eligible = (name) =>
  /\.(log|tap)$/i.test(name) ||
  /^[\w-]+-log-\d{4}-\d{2}-\d{2}\.txt$/i.test(name) ||
  /(?:_verification|_benchmark)\.json$/i.test(name) ||
  /^(?:known-orbital-rays-latest\.json|instrument-(?:transfer-)?repair-[\w-]*tests\.txt)$/i.test(
    name,
  ) ||
  /^mesh\/mesh-perf-[\w-]+\/results\.json$/.test(name);

// Snapshot identity as well as age. Recheck every parent to avoid following
// a directory replaced by a link between review and confirmation.
async function inspect(root, name, cutoff) {
  let file = root;
  for (const part of name.split("/")) {
    const parent = await lstat(file);
    if (!parent.isDirectory()) return;
    file = path.join(file, part);
  }
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.mtimeMs >= cutoff) return;
  return {
    name,
    bytes: stat.size,
    modified: stat.mtimeMs,
    identity: [stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size].join(
      ":",
    ),
  };
}

export function create_log_retention_router({
  env = process.env,
  root = path.join(
    env.FRACTO_WORKSPACE_DIR || path.resolve(import.meta.dirname, "../../.."),
    "logs",
  ),
  now = Date.now,
  peers = () => configured_peers(env),
  authorize = create_sync_authorizer({ env }),
} = {}) {
  const days = Number(env.FRACTO_LOG_RETENTION_DAYS || 30);
  if (!Number.isFinite(days) || days <= 0)
    throw Error("Invalid log retention period");
  const router = express.Router();
  const scans = new Map();
  const parse = express.json({ limit: "4kb" });
  const cutoff = () => now() - days * 86400000;
  async function scan(owner) {
    const files = [];
    const before = cutoff();
    let count = 0,
      unreadable = 0;
    async function walk(prefix) {
      const directory = path.join(root, prefix);
      if (!(await lstat(directory)).isDirectory()) return;
      for (const item of await readdir(directory, { withFileTypes: true })) {
        const name = prefix + item.name;
        try {
          if (item.isDirectory() && !/^archive$/i.test(item.name))
            await walk(name + "/");
          else if (item.isFile() && eligible(name)) {
            const file = await inspect(root, name, before);
            if (file) {
              count++;
              if (count <= batch) files.push(file);
            }
          }
        } catch {
          unreadable++;
        }
      }
    }
    await walk("");
    files.sort((a, b) => a.modified - b.modified);
    for (const [key, review] of scans)
      if (review.expires <= now()) scans.delete(key);
    const id = files.length ? randomUUID() : null;
    if (id) {
      if (scans.size >= 32) scans.delete(scans.keys().next().value);
      scans.set(id, { owner, files, expires: now() + 600000 });
    }
    return {
      id,
      days,
      count,
      unreadable,
      files: files.map(({ name, modified, bytes }) => ({
        name,
        modified,
        bytes,
      })),
    };
  }
  async function remove(owner, id) {
    const entry = scans.get(id);
    if (!entry || entry.owner !== owner || entry.expires <= now()) return null;
    scans.delete(id);
    let removed = 0,
      skipped = 0,
      failed = 0,
      bytes = 0;
    for (const file of entry.files) {
      try {
        const current = await inspect(root, file.name, cutoff());
        if (current?.identity !== file.identity) {
          skipped++;
          continue;
        }
        await unlink(path.join(root, file.name));
        removed++;
        bytes += file.bytes;
      } catch (error) {
        if (error.code === "ENOENT") skipped++;
        else failed++;
      }
    }
    console.info("Log retention", { removed, skipped, failed, bytes });
    return { removed, skipped, failed, bytes };
  }
  for (const action of ["scan", "remove"]) {
    const handle = (remote) => async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const { server_url, id } = req.body || {};
        if (!remote && server_url !== null) {
          if (typeof server_url !== "string") return res.sendStatus(400);
          const peer = peers().get(normalize_peer(server_url));
          if (!peer)
            return res.status(400).json({ error: "sync_peer_not_configured" });
          const response = await fetch(
            peer.endpoint + "/log-retention/peer/" + action,
            {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(30000),
              headers: {
                "Content-Type": "application/json",
                "x-fracto-sync-token": peer.token,
              },
              body: JSON.stringify({ id }),
            },
          );
          if (response.status === 409)
            return res.status(409).json({ error: "scan_expired" });
          if (response.status === 403)
            return res.status(403).json({ error: "sync_peer_unauthorized" });
          if (!response.ok) return res.sendStatus(502);
          return res.json(await response.json());
        }
        const owner = remote ? req.sync_owner : "local";
        const result =
          action === "scan" ? await scan(owner) : await remove(owner, id);
        if (!result) return res.status(409).json({ error: "scan_expired" });
        res.json(result);
      } catch (error) {
        res
          .status(503)
          .json({
            error:
              error.code === "invalid_sync_peer_configuration"
                ? error.code
                : "log_retention_unavailable",
          });
      }
    };
    router.post("/" + action, authorize, parse, handle(false));
    router.post(
      "/peer/" + action,
      require_sync_peer(peers),
      (req, res, next) => {
        if (!lab_sync_enabled(env)) return res.sendStatus(403);
        next();
      },
      parse,
      handle(true),
    );
  }
  return router;
}
