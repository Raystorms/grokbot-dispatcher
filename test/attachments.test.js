import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { uploadAttachments } from "../lib/backend/t3/attachments.js";
import { MAX_ATTACHMENTS, inspectAttachmentPaths, mimeTypeForFile } from "../lib/attachment-files.js";
import { launchThreadWithAttachments } from "../lib/backend/t3/launch.js";
import { buildMessageDispatchCommand, sendThreadFollowUp } from "../lib/backend/t3/thread-control.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { commandHelp } from "../lib/cli/help.js";

let dir;
const file = (name, bytes) => {
  const p = path.join(dir, name);
  writeFileSync(p, bytes);
  return p;
};
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), "gd-attach-"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe("parseArgv --attach", () => {
  it("collects a repeated --attach (and --attach=path) in order", () => {
    const r = parseArgv(["send", "--bot", "b", "--attach", "a.png", "--attach=b.txt", "--attach", "C:\\x y\\c.zip"]);
    assert.deepEqual(r.lists.attach, ["a.png", "b.txt", "C:\\x y\\c.zip"]);
    assert.equal(r.values.attach, undefined);
    assert.equal(r.values.bot, "b");
  });

  it("has no attach list when the option is absent, and --attach needs a value", () => {
    assert.equal(parseArgv(["send", "--bot", "b"]).lists.attach, undefined);
    assert.throws(() => parseArgv(["send", "--attach"]), /Missing value for --attach/);
  });

  it("documents --attach for launch and send in --help", () => {
    const help = commandHelp();
    assert.match(help, /launch[\s\S]*--attach <path\|https-url>\]\.\.\./);
    assert.match(help, /send[\s\S]*--attach <path\|https-url>\]\.\.\./);
  });
});

describe("inspectAttachmentPaths", () => {
  it("types images and files by extension, with name, mime and size", () => {
    const png = file("shot.PNG", Buffer.alloc(10));
    const txt = file("notes.txt", "hello");
    const zip = file("a.zip", Buffer.alloc(3));
    const odd = file("data.weird", Buffer.alloc(2));
    const specs = inspectAttachmentPaths([png, txt, zip, odd]);
    assert.deepEqual(
      specs.map(({ name, type, mimeType, sizeBytes }) => [name, type, mimeType, sizeBytes]),
      [
        ["shot.PNG", "image", "image/png", 10],
        ["notes.txt", "file", "text/plain", 5],
        ["a.zip", "file", "application/zip", 3],
        ["data.weird", "file", "application/octet-stream", 2],
      ],
    );
    assert.equal(specs[0].path, png);
  });

  it("an svg or bmp is a file attachment (T3 only sends gif/jpeg/png/webp as images)", () => {
    assert.equal(mimeTypeForFile("x.svg"), "image/svg+xml");
    const [svg] = inspectAttachmentPaths([file("x.svg", "<svg/>")]);
    assert.equal(svg.type, "file");
  });

  it("fails readably for a missing path, a folder and an empty file", () => {
    assert.throws(() => inspectAttachmentPaths([path.join(dir, "nope.png")]), /Attachment not found: .*nope\.png/);
    assert.throws(() => inspectAttachmentPaths([dir]), /not a file/);
    assert.throws(() => inspectAttachmentPaths([file("empty.txt", "")]), /empty/);
  });

  it("applies T3's size and count limits", () => {
    const fake = (size) => ({ statSync: () => ({ isFile: () => true, size }) });
    assert.throws(() => inspectAttachmentPaths(["/a.png"], fake(10 * 1024 * 1024 + 1)), /too big.*images up to 10 MiB/);
    assert.equal(inspectAttachmentPaths(["/a.png"], fake(10 * 1024 * 1024))[0].type, "image");
    assert.throws(() => inspectAttachmentPaths(["/a.zip"], fake(50 * 1024 * 1024 + 1)), /too big.*files up to 50 MiB/);
    assert.equal(inspectAttachmentPaths(["/a.zip"], fake(50 * 1024 * 1024))[0].type, "file");
    const nine = Array.from({ length: 9 }, (_, i) => `/i${i}.png`);
    assert.throws(() => inspectAttachmentPaths(nine, fake(9 * 1024 * 1024)), /Images total .*80 MiB/);
    assert.equal(inspectAttachmentPaths(nine.slice(0, 8), fake(10 * 1024 * 1024)).length, 8);
    const many = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => `/f${i}.txt`);
    assert.throws(() => inspectAttachmentPaths(many, fake(1)), /Too many attachments.*100/);
  });
});

/**
 * Fake T3: WS RPC (projection, createUploadUrl, delete, dispatch, launch) and HTTP (ticket + signed
 * upload POST). `rejectUpload(name)` makes the upload POST for that file fail; `rejectCreate(name)` the RPC.
 */
function fakeT3({ rejectUpload, rejectCreate, dispatchError, projection } = {}) {
  const log = { rpc: [], uploads: [], dispatched: [], launched: [], deleted: [] };
  let n = 0;
  const names = new Map();
  class FakeWs {
    constructor() {
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      log.rpc.push(msg.tag);
      let exit = { _tag: "Success", value: undefined };
      switch (msg.tag) {
        case "orchestration.getThreadProjection":
          exit.value = Array.isArray(projection) ? (projection.length > 1 ? projection.shift() : projection[0]) : (projection ?? { runs: [] });
          break;
        case "attachments.createUploadUrl": {
          if (rejectCreate?.(msg.payload.name)) {
            exit = { _tag: "Failure", cause: { message: "unsupported file type" } };
            break;
          }
          const id = `pending-${++n}`;
          names.set(id, msg.payload.name);
          log.created = [...(log.created ?? []), msg.payload];
          exit.value = { attachmentId: id, relativeUrl: `/api/attachments/upload/${id}.sig`, expiresAt: 1 };
          break;
        }
        case "attachments.delete":
          log.deleted.push(msg.payload.attachmentId);
          break;
        case "orchestration.dispatchCommand":
          if (dispatchError) exit = { _tag: "Failure", cause: { message: dispatchError } };
          else {
            log.dispatched.push(msg.payload);
            exit.value = { sequence: 7 };
          }
          break;
        case "orchestration.launchThread":
          if (dispatchError) exit = { _tag: "Failure", cause: { message: dispatchError } };
          else {
            log.launched.push(msg.payload);
            exit.value = { threadId: msg.payload.threadId ?? "generated", resumed: false };
          }
          break;
        default:
          throw new Error(`unexpected rpc ${msg.tag}`);
      }
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: msg.id, exit }) }), 0);
    }
    close() {}
  }
  const deps = {
    WebSocket: FakeWs,
    serverRuntime: { baseUrl: "http://127.0.0.1:3773" },
    fetch: async (url, init) => {
      if (String(url).endsWith("/api/auth/websocket-ticket")) return { ok: true, json: async () => ({ ticket: "t" }) };
      const id = new URL(url).pathname.split("/").pop().replace(/\.sig$/, "");
      const name = names.get(id);
      log.uploads.push({ url: String(url), name, contentType: init.headers["Content-Type"], method: init.method, bytes: init.body.byteLength });
      if (rejectUpload?.(name)) return { ok: false, status: 400, text: async () => "Body was 1 bytes, expected 2." };
      return { ok: true, status: 204, text: async () => "" };
    },
  };
  return { log, deps };
}

describe("uploadAttachments", () => {
  it("mints a URL per file (type only for non-images) and POSTs the bytes with the mime type", async () => {
    const { log, deps } = fakeT3();
    const specs = inspectAttachmentPaths([file("a.png", Buffer.alloc(4)), file("b.txt", "hello")]);
    const uploaded = await uploadAttachments("tok", specs, deps);
    assert.deepEqual(log.created, [
      { name: "a.png", mimeType: "image/png", sizeBytes: 4 },
      { type: "file", name: "b.txt", mimeType: "text/plain", sizeBytes: 5 },
    ]);
    assert.deepEqual(
      log.uploads.map(({ url, method, contentType, bytes }) => [url, method, contentType, bytes]),
      [
        ["http://127.0.0.1:3773/api/attachments/upload/pending-1.sig", "POST", "image/png", 4],
        ["http://127.0.0.1:3773/api/attachments/upload/pending-2.sig", "POST", "text/plain", 5],
      ],
    );
    assert.deepEqual(uploaded.map((u) => u.id), ["pending-1", "pending-2"]);
  });

  it("when T3 refuses a file's upload: throws a readable error and discards what was uploaded", async () => {
    const { log, deps } = fakeT3({ rejectUpload: (name) => name === "b.txt" });
    const specs = inspectAttachmentPaths([file("a1.png", Buffer.alloc(4)), file("b.txt", "hello")]);
    await assert.rejects(
      uploadAttachments("tok", specs, deps),
      /Attachment b\.txt was rejected by T3: upload rejected \(400: Body was 1 bytes, expected 2\.\)/,
    );
    assert.deepEqual(log.deleted.sort(), ["pending-1", "pending-2"]);
  });

  it("when T3 refuses to mint the URL: readable error, earlier uploads discarded", async () => {
    const { log, deps } = fakeT3({ rejectCreate: (name) => name === "c.bin" });
    const specs = inspectAttachmentPaths([file("a2.png", Buffer.alloc(4)), file("c.bin", "x")]);
    await assert.rejects(uploadAttachments("tok", specs, deps), /Attachment c\.bin was rejected by T3: .*unsupported file type/);
    assert.deepEqual(log.deleted, ["pending-1"]);
  });

  it("refuses a file that changed size since it was checked", async () => {
    const { log, deps } = fakeT3();
    const p = file("grow.txt", "ab");
    const specs = inspectAttachmentPaths([p]);
    writeFileSync(p, "abcdef");
    await assert.rejects(uploadAttachments("tok", specs, deps), /grow\.txt could not be attached: the file changed size/);
    assert.equal(log.uploads.length, 0);
    assert.deepEqual(log.deleted, ["pending-1"]);
  });
});

describe("send with attachments", () => {
  const idle = { runs: [{ id: "r1", status: "completed" }] };

  it("message.dispatch carries the claimed fields only, after all uploads", async () => {
    const { log, deps } = fakeT3({ projection: idle });
    const specs = inspectAttachmentPaths([file("s1.png", Buffer.alloc(4)), file("s2.md", "# hi")]);
    const out = await sendThreadFollowUp("tok", "th", "look at these", { ...deps, attachments: specs });
    assert.deepEqual(log.dispatched[0].attachments, [
      { type: "image", id: "pending-1", name: "s1.png", mimeType: "image/png", sizeBytes: 4 },
      { type: "file", id: "pending-2", name: "s2.md", mimeType: "text/markdown", sizeBytes: 4 },
    ]);
    assert.equal(log.dispatched[0].type, "message.dispatch");
    assert.deepEqual(out.attachments, [
      { name: "s1.png", type: "image", mimeType: "image/png", sizeBytes: 4 },
      { name: "s2.md", type: "file", mimeType: "text/markdown", sizeBytes: 4 },
    ]);
    assert.equal(log.rpc.lastIndexOf("attachments.createUploadUrl") < log.rpc.indexOf("orchestration.dispatchCommand"), true);
  });

  it("re-reads the thread after the uploads: a run that ended meanwhile is not steered", async () => {
    const steering = {
      runs: [{ id: "r1", status: "running", providerThreadId: "pt" }],
      providerThreads: [{ id: "pt", providerSessionId: "ps" }],
      providerSessions: [{ id: "ps", capabilities: { turns: { supportsActiveSteering: true } } }],
    };
    const { log, deps } = fakeT3({ projection: [steering, idle] });
    const specs = inspectAttachmentPaths([file("slow.zip", Buffer.alloc(4))]);
    const out = await sendThreadFollowUp("tok", "th", "x", { ...deps, attachments: specs });
    assert.equal(log.dispatched[0].dispatchMode.type, "start_immediately");
    assert.equal(out.followUpMode, "start");
    assert.equal(out.queued, false);
  });

  it("a refused file means no message is dispatched (and beforeDispatch never runs)", async () => {
    const { log, deps } = fakeT3({ projection: idle, rejectUpload: (name) => name === "bad.md" });
    const specs = inspectAttachmentPaths([file("ok.png", Buffer.alloc(4)), file("bad.md", "# hi")]);
    let before = 0;
    await assert.rejects(
      sendThreadFollowUp("tok", "th", "x", { ...deps, attachments: specs, beforeDispatch: () => before++ }),
      /Attachment bad\.md was rejected by T3/,
    );
    assert.equal(log.dispatched.length, 0);
    assert.equal(before, 0);
  });

  it("a thread that cannot take a follow-up fails before anything is uploaded", async () => {
    const busy = { runs: [{ id: "r", status: "running", providerThreadId: "p" }] };
    const { log, deps } = fakeT3({ projection: busy });
    const specs = inspectAttachmentPaths([file("early.txt", "x")]);
    await assert.rejects(sendThreadFollowUp("tok", "th", "x", { ...deps, attachments: specs }), /cannot accept a follow-up/);
    assert.equal(log.created, undefined);
  });

  it("T3 rejecting the dispatch (e.g. a claim failure) discards the pending uploads", async () => {
    const { log, deps } = fakeT3({ projection: idle, dispatchError: "Attachment 'a.md' cannot be sent: stored size does not match." });
    const specs = inspectAttachmentPaths([file("a.md", "# hi")]);
    await assert.rejects(sendThreadFollowUp("tok", "th", "x", { ...deps, attachments: specs }), /stored size does not match/);
    assert.deepEqual(log.deleted, ["pending-1"]);
  });

  it("without attachments nothing is uploaded and attachments stays empty", async () => {
    const { log, deps } = fakeT3({ projection: idle });
    const out = await sendThreadFollowUp("tok", "th", "plain", deps);
    assert.deepEqual(log.dispatched[0].attachments, []);
    assert.equal(out.attachments, undefined);
    assert.equal(log.created, undefined);
    assert.deepEqual(buildMessageDispatchCommand({ threadId: "t", promptText: "p", projection: idle }).attachments, []);
  });
});

describe("launch with attachments", () => {
  const payload = {
    projectId: "p",
    title: "t",
    modelSelection: { instanceId: "i", model: "m" },
    runtimeMode: "auto",
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
    initialMessage: { messageId: "m1", text: "go", attachments: [] },
  };

  it("sends a chosen threadId and the claimed attachments on the first message", async () => {
    const { log, deps } = fakeT3();
    const specs = inspectAttachmentPaths([file("l1.png", Buffer.alloc(4))]);
    const out = await launchThreadWithAttachments("tok", payload, specs, deps);
    const sent = log.launched[0];
    assert.match(sent.threadId, /^[0-9a-f-]{36}$/i);
    assert.equal(out.threadId, sent.threadId);
    assert.deepEqual(sent.initialMessage.attachments, [
      { type: "image", id: "pending-1", name: "l1.png", mimeType: "image/png", sizeBytes: 4 },
    ]);
    assert.equal(sent.initialMessage.messageId, "m1");
    assert.equal(out.attachments.length, 1);
  });

  it("a refused file means no thread is launched", async () => {
    const { log, deps } = fakeT3({ rejectUpload: () => true });
    const specs = inspectAttachmentPaths([file("l2.txt", "x")]);
    await assert.rejects(launchThreadWithAttachments("tok", payload, specs, deps), /Attachment l2\.txt was rejected by T3/);
    assert.equal(log.launched.length, 0);
  });

  it("T3 rejecting the launch discards the pending uploads", async () => {
    const { log, deps } = fakeT3({ dispatchError: "Attachment 'l3.txt' cannot be sent: attachment not found." });
    const specs = inspectAttachmentPaths([file("l3.txt", "x")]);
    await assert.rejects(launchThreadWithAttachments("tok", payload, specs, deps), /attachment not found/);
    assert.deepEqual(log.deleted, ["pending-1"]);
  });

  it("no attachments: the payload goes out unchanged, with no threadId of ours", async () => {
    const { log, deps } = fakeT3();
    const out = await launchThreadWithAttachments("tok", payload, [], deps);
    assert.equal("threadId" in log.launched[0] && log.launched[0].threadId !== undefined, false);
    assert.deepEqual(log.launched[0].initialMessage.attachments, []);
    assert.deepEqual(out.attachments, []);
  });
});
