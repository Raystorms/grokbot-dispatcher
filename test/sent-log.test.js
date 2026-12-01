import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { forgetSentMessage, readSentLog, recordAnsweredRequest, recordSentMessage, sentByThread } from "../lib/state/sent-log.js";
import { classifyNewUserMessages } from "../lib/takeover.js";
import { buildLaunchPayload } from "../lib/backend/t3/launch.js";

describe("sent log", () => {
  it("records message ids and answered requests per bot and thread", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-sent-"));
    const corebot = { sentLogFile: path.join(dir, "CoreBot.sent.json") };
    const scribebot = { sentLogFile: path.join(dir, "ScribeBot.sent.json") };
    recordSentMessage("CoreBot", "t1", "m1", corebot);
    recordSentMessage("CoreBot", "t1", "m1", corebot); // no duplicates
    recordSentMessage("CoreBot", "t1", "m2", corebot);
    recordAnsweredRequest("CoreBot", "t1", "rq", "answer", corebot);
    recordSentMessage("ScribeBot", "t1", "m3", scribebot);
    recordSentMessage("ScribeBot", "t2", "m4", scribebot);
    assert.deepEqual(readSentLog("CoreBot", corebot).threads.t1, { messages: ["m1", "m2"], requests: { rq: "answer" } });

    const t1 = sentByThread("t1", { sentLogsDir: dir });
    assert.deepEqual([...t1.messages], [["m1", "CoreBot"], ["m2", "CoreBot"], ["m3", "ScribeBot"]]);
    assert.deepEqual([...t1.requests], [["rq", "CoreBot"]]);
    assert.equal(sentByThread("nope", { sentLogsDir: dir }).messages.size, 0);
  });

  it("keeps a watcher's nudge in the bot's sent list without triggering takeover", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-sent-"));
    const opts = { sentLogFile: path.join(dir, "CoreBot.sent.json") };
    const read = () => sentByThread("t1", { sentLogsDir: dir });
    recordSentMessage("CoreBot", "t1", "m1", { ...opts, kind: "nudge" });
    assert.deepEqual([...read().messageKinds], [["m1", "nudge"]]);
    const projection = { messages: [{ id: "m1", role: "user", createdBy: "user" }] };
    assert.equal(classifyNewUserMessages(projection, null, read()).steppedIn, null);
    forgetSentMessage("CoreBot", "t1", "m1", opts);
    assert.equal(read().messageKinds.has("m1"), false);
  });

  it("launch sends the client-chosen message id so the prompt can be recognised", () => {
    const payload = buildLaunchPayload({
      projectId: "p",
      title: "t",
      modelSelection: { instanceId: "i", model: "m" },
      runtimeMode: "auto",
      workspaceStrategy: { type: "root" },
      promptText: "hi",
      messageId: "msg-1",
    });
    assert.deepEqual(payload.initialMessage, { messageId: "msg-1", text: "hi", attachments: [] });
  });
});
