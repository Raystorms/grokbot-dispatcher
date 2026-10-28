// Shared helpers for the setup page tests (server, processes, status mode).
import { request } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "grokbot-dispatcher.mjs");
export const WEBHOOK_URL = "https://hooks.example.com/routine/abc?x=1";

/** Made at run time, so no key-shaped literal sits in the repo. */
export function makeKey() {
  return `Bearer gdtest${randomBytes(20).toString("hex")}`;
}

/** Timers that only fire on advance(); the server's listening socket keeps the test alive meanwhile. */
export function fakeClock(start = Date.parse("2026-10-01T09:00:00Z")) {
  let t = start;
  const pending = new Set();
  return {
    now: () => t,
    timers: {
      setTimeout(fn, ms) {
        const h = { at: t + ms, fn };
        pending.add(h);
        return h;
      },
      clearTimeout(h) {
        pending.delete(h);
      },
    },
    advance(ms) {
      t += ms;
      for (const h of [...pending].sort((a, b) => a.at - b.at)) {
        if (h.at <= t && pending.has(h)) {
          pending.delete(h);
          h.fn();
        }
      }
    },
  };
}

/** One raw HTTP request (fetch can't set Host); resolves { status, headers, body }. */
export function rawRequest(port, { method = "GET", path: p = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export function cookiesFrom(res) {
  return res.headers.getSetCookie().map((c) => c.split(";")[0]);
}

/** Read the child's first stdout line. */
export function firstLine(stream) {
  return new Promise((resolve, reject) => {
    let buf = "";
    stream.setEncoding("utf8");
    const onData = (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
    };
    stream.on("data", onData);
    stream.once("error", reject);
  });
}

export async function waitFor(fn, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

export function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
