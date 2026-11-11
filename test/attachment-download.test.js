// `--attach <https:// URL>`: downloaded to a folder under the data dir, checked (https only, public hosts, size, type),
// attached like a local file, and removed afterwards. A stand-in `fetch` and DNS; the commands run with a stand-in backend.
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAX_FILE_BYTES, MAX_IMAGE_BYTES, summarizeAttachments } from "../lib/attachment-files.js";
import { MAX_REDIRECTS, displayUrl, downloadAttachment, isAttachmentUrl, isPrivateAddress, mimeOf, resolveAttachments, sweepStaleDownloads } from "../lib/attachment-download.js";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { run as send } from "../lib/cli/commands/send.js";
import { commandHelp } from "../lib/cli/help.js";
import { attachmentTempDir } from "../lib/paths.js";
import { attachmentsDigest } from "../lib/state/command-keys.js";
import { setBotName } from "../lib/state/bots.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { BOT_ID } from "./fixtures.js";
import { withHome } from "./cli-env.js";

let root;
before(() => {
  root = mkdtempSync(path.join(tmpdir(), "gd-attach-url-"));
});
after(() => rmSync(root, { recursive: true, force: true }));

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const publicDns = async () => [{ address: "203.0.113.9", family: 4 }];

/** A `fetch` answering by address: a Response (or a function of the request), with the requests it saw. */
function fakeFetch(routes) {
  const seen = [];
  const fetch = async (href, init) => {
    seen.push({ href, init });
    const r = routes[href] ?? routes["*"];
    if (!r) throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) });
    // One Response answers one request (its body is read once): a route asked twice is a function.
    return typeof r === "function" ? r(href, init) : r;
  };
  return { fetch, seen };
}
const ok = (body, type, extra = {}) => new Response(body, { status: 200, headers: { ...(type ? { "content-type": type } : {}), ...extra } });
const deps = (routes, more = {}) => ({ ...fakeFetch(routes), lookup: publicDns, dir: path.join(root, "dl"), ...more });
const folders = () => (existsSync(path.join(root, "dl")) ? readdirSync(path.join(root, "dl")) : []);
afterEach(() => rmSync(path.join(root, "dl"), { recursive: true, force: true }));

describe("what is an address", () => {
  it("any scheme://; a Windows path or a relative one is a path", () => {
    assert.equal(isAttachmentUrl("https://example.com/a.png"), true);
    assert.equal(isAttachmentUrl("HTTP://example.com/a.png"), true);
    assert.equal(isAttachmentUrl("file:///etc/passwd"), true);
    for (const p of ["C:\\temp\\a.png", "C:/temp/a.png", "/tmp/a.png", "./a.png", "~/a.png", "a.png"]) assert.equal(isAttachmentUrl(p), false, p);
  });

  it("is shown without its user name, query and fragment (a signed link carries a token there)", () => {
    assert.equal(displayUrl("https://me:pw@files.example.com/a/b.png?X-Sig=abc123#frag"), "https://files.example.com/a/b.png");
  });
});

describe("downloadAttachment", () => {
  it("saves the file in its own folder under the dir, named after the address, and sends no credentials", async () => {
    const d = deps({ "https://files.example.com/shots/before%20fix.png?sig=s3cr3t": ok(PNG, "image/png") });
    const got = await downloadAttachment("https://files.example.com/shots/before%20fix.png?sig=s3cr3t", d);
    assert.equal(path.basename(got.path), "before fix.png");
    assert.equal(path.dirname(got.path), got.dir);
    assert.ok(got.dir.startsWith(path.join(root, "dl")));
    assert.deepEqual(readdirSync(got.dir), ["before fix.png"]);
    assert.equal(got.source, "https://files.example.com/shots/before%20fix.png");
    const { init } = d.seen[0];
    assert.equal(init.redirect, "manual");
    assert.deepEqual(Object.keys(init.headers).sort(), ["accept", "user-agent"]);
  });

  it("follows redirects (each hop checked), up to the limit", async () => {
    const hop = (to) => new Response(null, { status: 302, headers: { location: to } });
    const d = deps({
      "https://a.example.com/x.png": hop("/y.png"),
      "https://a.example.com/y.png": hop("https://cdn.example.com/z.png"),
      "https://cdn.example.com/z.png": ok(PNG, "image/png"),
    });
    const got = await downloadAttachment("https://a.example.com/x.png", d);
    assert.equal(path.basename(got.path), "z.png");
    rmSync(got.dir, { recursive: true });
    const loop = deps({ "*": (href) => hop(`${href}x`) });
    await assert.rejects(downloadAttachment("https://a.example.com/r", loop), new RegExp(`redirects more than ${MAX_REDIRECTS} times`));
    assert.equal(loop.seen.length, MAX_REDIRECTS + 1);
    assert.deepEqual(folders(), [], "nothing left behind");
  });

  it("refuses anything but https, and an address with credentials", async () => {
    await assert.rejects(downloadAttachment("http://example.com/a.png", deps({})), /Cannot attach http:\/\/example\.com\/a\.png: only https:\/\/ addresses can be attached/);
    await assert.rejects(downloadAttachment("file:///etc/passwd", deps({})), /only https/);
    await assert.rejects(downloadAttachment("https://me:pw@example.com/a.png", deps({})), (e) => /user name or password/.test(e.message) && !/pw/.test(e.message));
    await assert.rejects(downloadAttachment("https://", deps({})), /not a valid address/);
  });

  it("refuses this machine and its network: names, addresses, a name that resolves to one, and a redirect to one", async () => {
    const png = { "*": ok(PNG, "image/png") };
    for (const host of ["localhost", "app.localhost", "printer.local", "db.internal", "127.0.0.1", "10.0.0.5", "172.16.4.1", "192.168.1.9", "169.254.169.254", "100.64.0.1", "[::1]", "[fe80::1]", "[fd00::5]", "[::ffff:127.0.0.1]", "0.0.0.0"]) {
      const d = deps(png);
      await assert.rejects(downloadAttachment(`https://${host}/a.png`, d), /Cannot attach .*(on this machine or its network)/, host);
      assert.equal(d.seen.length, 0, `${host}: nothing was requested`);
    }
    const sneaky = deps(png, { lookup: async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.1.2.3", family: 4 }] });
    await assert.rejects(downloadAttachment("https://files.example.com/a.png", sneaky), /its host is an address on this machine or its network/);
    const redirect = deps({ "https://files.example.com/a.png": new Response(null, { status: 301, headers: { location: "https://169.254.169.254/latest/meta-data" } }) });
    await assert.rejects(downloadAttachment("https://files.example.com/a.png", redirect), /Cannot attach https:\/\/169\.254\.169\.254\/latest\/meta-data: it is an address on this machine or its network/);
    const downgrade = deps({ "https://files.example.com/a.png": new Response(null, { status: 301, headers: { location: "http://files.example.com/a.png" } }) });
    await assert.rejects(downloadAttachment("https://files.example.com/a.png", downgrade), /redirects to an address that is not accepted.*only https/);
    const nodns = deps(png, { lookup: async () => { throw Object.assign(new Error("x"), { code: "ENOTFOUND" }); } });
    await assert.rejects(downloadAttachment("https://nope.example.com/a.png", nodns), /host could not be found \(ENOTFOUND\)/);
  });

  it("knows the private ranges, and not the public ones", () => {
    for (const a of ["127.0.0.1", "10.255.0.1", "172.31.255.255", "192.168.0.1", "169.254.1.1", "100.127.0.1", "0.1.2.3", "224.0.0.1", "198.19.0.1", "::1", "::", "fc00::1", "fd12::1", "fe80::1", "::ffff:10.0.0.1"]) assert.equal(isPrivateAddress(a), true, a);
    for (const a of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "172.15.0.1", "100.63.0.1", "203.0.113.9", "2606:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPrivateAddress(a), false, a);
  });

  it("reports a failed request, with the address and why, and never the query", async () => {
    await assert.rejects(downloadAttachment("https://files.example.com/missing.png?token=abc", deps({ "*": new Response("no", { status: 404, statusText: "Not Found" }) })), (e) => e.message === "Cannot attach https://files.example.com/missing.png: the server answered 404 Not Found");
    await assert.rejects(downloadAttachment("https://files.example.com/a.png?token=abc", deps({})), (e) => /the download failed \(ENOTFOUND\)/.test(e.message) && !/abc/.test(e.message));
    await assert.rejects(downloadAttachment("https://files.example.com/a.png", deps({ "*": ok("", "image/png") })), /the file is empty/);
    assert.deepEqual(folders(), []);
  });

  it("times out a download that never finishes", async () => {
    // (A real request's socket keeps the process alive; the timeout's own timer doesn't, so this one holds it.)
    const hang = (_href, init) =>
      new Promise((_, reject) => {
        const hold = setTimeout(() => {}, 5000);
        init.signal.addEventListener("abort", () => (clearTimeout(hold), reject(init.signal.reason)));
      });
    await assert.rejects(downloadAttachment("https://files.example.com/slow.png", deps({ "*": hang }, { timeoutMs: 30 })), /Cannot attach https:\/\/files\.example\.com\/slow\.png: the download took longer than/);
  });

  it("stops a download over T3's limit: by Content-Length at once, and by counting when none is given", async () => {
    let read = 0;
    const endless = (chunk) => new Response(new ReadableStream({ pull(c) { read += chunk.length; c.enqueue(chunk); } }), { status: 200, headers: { "content-type": "image/png" } });
    const big = Buffer.alloc(1024 * 1024, 1);
    await assert.rejects(downloadAttachment("https://files.example.com/huge.png", deps({ "*": endless(big) })), /it is over 10 MiB, the most T3 accepts for an image/);
    assert.ok(read < MAX_IMAGE_BYTES + 4 * big.length, `stopped near the limit, not after ${read} bytes`);
    await assert.rejects(downloadAttachment("https://files.example.com/a.png", deps({ "*": ok(PNG, "image/png", { "content-length": String(MAX_IMAGE_BYTES + 1) }) })), /over 10 MiB/);
    // A file's limit is T3's 50 MiB, so a 12 MiB zip is fine.
    const zip = await downloadAttachment("https://files.example.com/a.zip", deps({ "*": ok(Buffer.alloc(12 * 1024 * 1024, 2), "application/zip") }));
    assert.equal(path.basename(zip.path), "a.zip");
    await assert.rejects(downloadAttachment("https://files.example.com/a.zip", deps({ "*": ok(PNG, "application/zip", { "content-length": String(MAX_FILE_BYTES + 1) }) })), /over 50 MiB, the most T3 accepts for a file/);
  });
});

describe("the content type", () => {
  it("accepts images and common files, and names the file after its type", () => {
    assert.deepEqual(mimeOf("image/png", "a.png"), { mime: "image/png" });
    assert.deepEqual(mimeOf("image/jpg; charset=binary", "photo"), { mime: "image/jpeg" });
    assert.deepEqual(mimeOf("application/pdf", "r.pdf"), { mime: "application/pdf" });
    assert.deepEqual(mimeOf("application/x-zip-compressed", "a.zip"), { mime: "application/zip" });
    assert.deepEqual(mimeOf("text/csv", "d.csv"), { mime: "text/csv" });
    assert.deepEqual(mimeOf("text/x-python", "a.py"), { mime: "text/plain" });
  });

  it("takes a generic type from the extension (raw hosts serve .md and .js as text/plain; storage serves octet-stream)", () => {
    assert.deepEqual(mimeOf("text/plain; charset=utf-8", "README.md"), { mime: "text/markdown" });
    assert.deepEqual(mimeOf("text/plain", "run.js"), { mime: "text/javascript" });
    assert.deepEqual(mimeOf("application/octet-stream", "a.zip"), { mime: "application/zip" });
    assert.deepEqual(mimeOf(null, "log.txt"), { mime: "text/plain" });
    assert.deepEqual(mimeOf("text/plain", "shot.png"), { mime: "text/plain" }, "text labelled as a png stays text");
    assert.match(mimeOf("application/octet-stream", "blob").error, /did not say what kind of file/);
    assert.match(mimeOf("", "blob").error, /no content type/);
  });

  it("refuses a web page unless the address is a .html file, and types that are not files people attach", () => {
    assert.match(mimeOf("text/html; charset=utf-8", "login").error, /web page \(text\/html\), not a file: link to the file itself/);
    assert.deepEqual(mimeOf("text/html", "page.html"), { mime: "text/html" });
    assert.match(mimeOf("application/x-msdownload", "a.exe").error, /content type application\/x-msdownload is not an image or a common file type/);
    assert.match(mimeOf("application/x-sh", "a.sh").error, /not an image or a common file type/);
  });

  it("is checked on the download: a sign-in page behind an image address is refused", async () => {
    await assert.rejects(downloadAttachment("https://files.example.com/shot.png", deps({ "*": ok("<html>sign in</html>", "text/html; charset=utf-8") })), /Cannot attach https:\/\/files\.example\.com\/shot\.png: it is a web page/);
    const jpg = await downloadAttachment("https://files.example.com/download?id=7", deps({ "*": ok(PNG, "image/jpeg") }));
    assert.equal(path.basename(jpg.path), "download.jpg", "named so its extension says its type, as T3 types it from that");
    const md = await downloadAttachment("https://raw.example.com/o/r/main/README.md", deps({ "*": ok("# hi", "text/plain") }));
    assert.equal(path.basename(md.path), "README.md");
  });
});

describe("resolveAttachments", () => {
  const png = (name) => {
    const p = path.join(root, name);
    writeFileSync(p, PNG);
    return p;
  };

  it("keeps local paths as they are: nothing downloaded, nothing to clean up", async () => {
    const local = png("local.png");
    const { specs, cleanup } = await resolveAttachments([local], deps({}));
    assert.deepEqual(specs.map((s) => [s.path, s.type, s.source]), [[local, "image", undefined]]);
    cleanup();
    assert.ok(existsSync(local), "a local file is never removed");
    assert.deepEqual((await resolveAttachments(undefined)).specs, []);
  });

  it("mixes paths and addresses in the order given; typed like a local file; cleanup removes only the downloads", async () => {
    const local = png("mixed.png");
    const d = deps({ "https://files.example.com/log.txt?sig=zz": ok("boom", "text/plain"), "https://files.example.com/shot.png": ok(PNG, "image/png") });
    const { specs, cleanup } = await resolveAttachments(["https://files.example.com/shot.png", local, "https://files.example.com/log.txt?sig=zz"], d);
    assert.deepEqual(specs.map((s) => [s.name, s.type, s.mimeType, s.source ?? null]), [
      ["shot.png", "image", "image/png", "https://files.example.com/shot.png"],
      ["mixed.png", "image", "image/png", null],
      ["log.txt", "file", "text/plain", "https://files.example.com/log.txt"],
    ]);
    assert.deepEqual(summarizeAttachments(specs).map((s) => s.source), ["https://files.example.com/shot.png", undefined, "https://files.example.com/log.txt"]);
    assert.equal(folders().length, 2);
    cleanup();
    assert.deepEqual(folders(), []);
    assert.ok(existsSync(local));
    cleanup();
  });

  it("a bad local path fails before anything is downloaded; a bad download removes the ones already made", async () => {
    const d = deps({ "https://files.example.com/a.png": ok(PNG, "image/png"), "https://files.example.com/b.png": new Response("no", { status: 500 }) });
    await assert.rejects(resolveAttachments(["https://files.example.com/a.png", path.join(root, "nope.png")], d), /Attachment not found/);
    assert.equal(d.seen.length, 0);
    await assert.rejects(resolveAttachments(["https://files.example.com/a.png", "https://files.example.com/b.png"], d), /the server answered 500/);
    assert.deepEqual(folders(), [], "the first download was removed when the second failed");
    await assert.rejects(resolveAttachments(["http://files.example.com/a.png", "https://files.example.com/a.png"], d), /only https/);
    assert.equal(d.seen.length, 2, "an address that can't be used fails before any is downloaded");
  });

  it("applies T3's limits to the whole: the images' total", async () => {
    const d = deps({ "*": () => ok(Buffer.alloc(9 * 1024 * 1024, 3), "image/png") });
    const list = Array.from({ length: 9 }, (_, i) => `https://files.example.com/i${i}.png`);
    await assert.rejects(resolveAttachments(list, d), /Images total .* up to 80 MiB/);
    assert.deepEqual(folders(), []);
  });

  it("sweeps a folder an earlier command left (an hour old), and only the download folders", () => {
    const dir = path.join(root, "dl");
    mkdirSync(path.join(dir, "dl-old"), { recursive: true });
    mkdirSync(path.join(dir, "dl-new"), { recursive: true });
    mkdirSync(path.join(dir, "keep"), { recursive: true });
    const hourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(path.join(dir, "dl-old"), hourAgo, hourAgo);
    utimesSync(path.join(dir, "keep"), hourAgo, hourAgo);
    sweepStaleDownloads(dir);
    assert.deepEqual(readdirSync(dir).sort(), ["dl-new", "keep"]);
    sweepStaleDownloads(path.join(root, "no-such-dir"));
  });

  it("a retry's key digest uses the address and the content, not the temp path that differs every run", async () => {
    const run = async () => {
      const d = deps({ "*": ok(PNG, "image/png") });
      const { specs, cleanup } = await resolveAttachments(["https://files.example.com/shot.png?sig=1"], d);
      const digest = attachmentsDigest(specs);
      cleanup();
      return { digest, tmp: specs[0].path };
    };
    const [a, b] = [await run(), await run()];
    assert.notEqual(a.tmp, b.tmp);
    assert.deepEqual(a.digest, b.digest);
  });
});

/** A backend whose send and launch look at the attached files while they are being sent. */
function attachBackend() {
  const seen = [];
  const look = (spec) => spec.attachments.map((a) => ({ name: a.name, exists: existsSync(a.path), source: a.source, bytes: a.sizeBytes, dir: path.dirname(a.path) }));
  let failWith = null;
  const backend = {
    name: "attachable",
    connect: async () => ({}),
    threads: { list: async () => [], get: async () => ({}), snapshot: async () => ({}), resolveId: async (_s, id) => id, owns: (_s, id) => String(id).startsWith("th_") },
    turns: {
      launchOptions: () => ({ required: [] }),
      launch: async (_s, spec) => {
        seen.push(["launch", look(spec)]);
        if (failWith) throw failWith;
        return { threadId: "th_new", resumed: false, attachments: spec.attachments, projectId: null, workspaceStrategy: null, branch: null, messageId: "m_l" };
      },
      send: async (_s, _id, _text, opts) => {
        seen.push(["send", look(opts)]);
        opts.beforeDispatch?.("m_1");
        if (failWith) throw failWith;
        return { messageId: "m_1", attachments: opts.attachments };
      },
      landing: async () => ({ landed: "started" }),
      wait: async () => ({}),
    },
    models: { validate: (_s, args) => ({ modelSelection: { model: args.model }, warnings: [] }), instanceOf: async () => null, set: async () => ({}) },
  };
  return { backend, seen, failWith: (e) => (failWith = e) };
}

describe("send and launch with an address", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => (globalThis.fetch = realFetch));

  async function inHome(fn) {
    const home = mkdtempSync(path.join(tmpdir(), "gd-attach-cmd-"));
    const fake = attachBackend();
    const unregister = registerBackend(fake.backend);
    try {
      return await withHome(home, async () => {
        process.env[BACKEND_ENV] = "attachable";
        setBotName(BOT_ID, "CoreBot");
        upsertThread({ bot: BOT_ID, threadId: "th_1", backend: "attachable", title: "CoreBot · Fix", createdAt: new Date().toISOString() });
        return await fn(fake, home);
      });
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
    }
  }
  /** Public address, so no DNS is needed. */
  const URL1 = "https://203.0.113.7/shots/after.png?sig=tok3n";
  const stubFetch = (make) => (globalThis.fetch = async () => make());
  const sendArgs = (attach) => ({ values: { bot: BOT_ID, thread: "th_1", prompt: "Look" }, flags: {}, lists: { attach } });

  it("send attaches the downloaded file, reports its source without the query, and removes the file once sent", () =>
    inHome(async (fake, home) => {
      stubFetch(() => ok(PNG, "image/png"));
      const out = await send(sendArgs([URL1]));
      assert.equal(out.ok, true);
      assert.deepEqual(fake.seen[0][1].map(({ name, exists, source, bytes }) => ({ name, exists, source, bytes })), [{ name: "after.png", exists: true, source: "https://203.0.113.7/shots/after.png", bytes: PNG.length }]);
      assert.equal(out.attachments[0].source, "https://203.0.113.7/shots/after.png");
      assert.ok(fake.seen[0][1][0].dir.startsWith(path.join(home, ".grokbot-dispatcher", "tmp", "attachments")), "under the data dir");
      assert.ok(!existsSync(fake.seen[0][1][0].dir), "removed afterwards");
      assert.deepEqual(readdirSync(attachmentTempDir()), []);
      assert.equal(JSON.stringify(out).includes("tok3n"), false);
    }));

  it("send removes the file when the send fails too, and a failed download sends nothing", () =>
    inHome(async (fake) => {
      stubFetch(() => ok(PNG, "image/png"));
      fake.failWith(new Error("T3 could not be reached"));
      await assert.rejects(send(sendArgs([URL1])), /could not be reached/);
      assert.ok(!existsSync(fake.seen[0][1][0].dir));
      fake.failWith(null);
      fake.seen.length = 0;
      stubFetch(() => new Response("gone", { status: 404, statusText: "Not Found" }));
      await assert.rejects(send(sendArgs([URL1])), (e) => e.message === "Cannot attach https://203.0.113.7/shots/after.png: the server answered 404 Not Found");
      assert.deepEqual(fake.seen, [], "nothing was sent");
      assert.deepEqual(readdirSync(attachmentTempDir()), []);
    }));

  it("launch attaches it the same way, and a path still works beside it", () =>
    inHome(async (fake, home) => {
      stubFetch(() => ok(PNG, "image/png"));
      const local = path.join(home, "notes.txt");
      writeFileSync(local, "notes");
      const out = await launch({ values: { bot: BOT_ID, model: "m1", title: "Fix", prompt: "Go" }, flags: {}, lists: { attach: [local, URL1] } });
      assert.equal(out.ok, true);
      assert.deepEqual(fake.seen[0][1].map((a) => [a.name, a.exists, a.source ?? null]), [["notes.txt", true, null], ["after.png", true, "https://203.0.113.7/shots/after.png"]]);
      assert.deepEqual(out.attachments.map((a) => [a.name, a.source ?? null]), [["notes.txt", null], ["after.png", "https://203.0.113.7/shots/after.png"]]);
      assert.ok(!existsSync(fake.seen[0][1][1].dir));
      assert.ok(existsSync(local), "the local file stays");
    }));

  it("a --key retry of a send with an address gets the first send's output, not a second send", () =>
    inHome(async (fake) => {
      stubFetch(() => ok(PNG, "image/png"));
      const first = await send({ ...sendArgs([URL1]), values: { bot: BOT_ID, thread: "th_1", prompt: "Look", key: "look-1" } });
      const again = await send({ ...sendArgs([URL1]), values: { bot: BOT_ID, thread: "th_1", prompt: "Look", key: "look-1" } });
      assert.equal(again.replayed, true);
      assert.equal(again.messageId, first.messageId);
      assert.equal(fake.seen.length, 1);
      assert.deepEqual(readdirSync(attachmentTempDir()), []);
    }));

  it("send checks the thread before downloading anything", () =>
    inHome(async (fake) => {
      let fetched = 0;
      globalThis.fetch = async () => (fetched++, ok(PNG, "image/png"));
      await assert.rejects(send({ values: { bot: BOT_ID, thread: "th_other", prompt: "Look" }, flags: {}, lists: { attach: [URL1] } }));
      assert.equal(fetched, 0);
      assert.deepEqual(fake.seen, []);
    }));

  it("--help says it", () => {
    const help = commandHelp();
    assert.match(help, /launch[\s\S]*--attach <path\|https-url>\]\.\.\./);
    assert.match(help, /send[\s\S]*--attach <path\|https-url>\]\.\.\./);
    assert.match(help, /--attach takes a file on this computer or an https:\/\/ address/);
  });
});
