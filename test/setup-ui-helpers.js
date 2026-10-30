// Shared helpers for the setup page tests (server, processes, status mode).
import { request } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { PAGE_JS } from "../lib/setup-ui/page-client.js";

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

/**
 * Just enough DOM to run the page's whole script: elements by id that keep their text, attributes, classes and
 * listeners; fetch answered by `answer(url)`; timers that run on `tick()`.
 */
export function fakePage({ mode = "status", answer }) {
  const elements = new Map();
  const timers = [];
  const intervals = [];
  const fetched = [];
  const written = [];
  const doc = {
    cookie: "gd_csrf_1=tok",
    hidden: false,
    activeElement: null,
    title: "",
    listeners: {},
    documentElement: { getAttribute: (k) => ({ "data-mode": mode, "data-csrf": "gd_csrf_1" })[k] ?? null },
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, element(id));
      return elements.get(id);
    },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    createElement: () => element("tmp"),
    body: { appendChild() {}, removeChild() {} },
    execCommand: () => false,
  };
  function element(id) {
    const attrs = {};
    const classes = new Set();
    const handlers = {};
    const el = {
      id,
      hidden: false,
      textContent: "",
      innerHTML: "",
      value: "",
      checked: false,
      disabled: false,
      tabIndex: 0,
      className: "",
      attrs,
      classes,
      handlers,
      classList: { add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)) },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      addEventListener: (type, fn) => { (handlers[type] ??= []).push(fn); },
      fire: (type, ev = {}) => { for (const fn of handlers[type] ?? []) fn({ preventDefault() {}, target: el, ...ev }); },
      focus: () => { doc.activeElement = el; },
      contains: (x) => x === el,
      querySelector: () => null,
      closest: () => null,
    };
    return el;
  }
  for (const tab of ["active", "settled", "config"]) doc.getElementById(`tab-${tab}`).setAttribute("data-tab", tab);
  const win = {
    location: { hash: "" },
    history: { replaceState: (_s, _t, url) => { win.location.hash = url; } },
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
  };
  const env = {
    window: win,
    document: doc,
    navigator: { clipboard: { writeText: async (t) => { written.push(t); } } },
    fetch: async (url, opts) => {
      fetched.push(url);
      const body = answer(url, opts);
      if (body instanceof Error) throw body;
      return { status: 200, json: async () => body };
    },
    setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeout: (h) => { if (timers[h - 1]) timers[h - 1].fn = null; },
    setInterval: (fn) => (intervals.push(fn), intervals.length),
    now: () => Date.parse("2026-10-30T09:00:00Z"),
  };
  const flush = () => new Promise((r) => setImmediate(r));
  return {
    env,
    el: (id) => doc.getElementById(id),
    fetched,
    written,
    timers,
    poll() { for (const fn of intervals) fn(); },
    async settle() { for (let i = 0; i < 5; i++) await flush(); },
    tick() { for (const t of timers.splice(0)) t.fn?.(); },
  };
}

/** The page's script run as the browser runs it, in its own context with the fake page's globals. */
export function runPage(page) {
  const { env } = page;
  vm.runInNewContext(PAGE_JS, {
    window: { ...env.window, fetch: env.fetch, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout, setInterval: env.setInterval, addEventListener: env.window.addEventListener.bind(env.window) },
    document: env.document,
    navigator: env.navigator,
    Date: { now: env.now, parse: Date.parse },
    AbortController,
    JSON,
    Promise,
  });
}
