import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildMessageDispatchCommand,
  buildRunInterruptCommand,
  buildProviderSessionDetachCommands,
  findActiveRun,
  resolveMessageDispatchMode,
} from "../lib/backend/t3/thread-control.js";

describe("thread control payloads", () => {
  const idleProjection = {
    runs: [{ id: "run-1", status: "completed", providerThreadId: "pt-1" }],
    providerThreads: [{ id: "pt-1", providerSessionId: "ps-1" }],
    providerSessions: [
      {
        id: "ps-1",
        capabilities: { turns: { supportsQueuedMessages: true } },
      },
    ],
  };

  const activeProjection = {
    runs: [{ id: "run-2", status: "running", providerThreadId: "pt-1" }],
    providerThreads: [{ id: "pt-1", providerSessionId: "ps-1" }],
    providerSessions: [
      {
        id: "ps-1",
        capabilities: { turns: { supportsQueuedMessages: true } },
      },
    ],
  };

  it("finds active run from tail", () => {
    assert.equal(findActiveRun(activeProjection)?.id, "run-2");
    assert.equal(findActiveRun(idleProjection), undefined);
  });

  it("queues follow-up when turn is active and provider supports queue", () => {
    const { dispatchMode, queued } = resolveMessageDispatchMode(activeProjection);
    assert.equal(queued, true);
    assert.equal(dispatchMode.type, "queue_after_active");
  });

  it("starts immediately when idle", () => {
    const { dispatchMode, queued } = resolveMessageDispatchMode(idleProjection);
    assert.equal(queued, false);
    assert.equal(dispatchMode.type, "start_immediately");
  });

  it("steers when active turn supports steering", () => {
    const steer = {
      ...activeProjection,
      providerSessions: [
        {
          id: "ps-1",
          capabilities: {
            turns: { supportsActiveSteering: true, supportsQueuedMessages: true },
          },
        },
      ],
    };
    const { dispatchMode, mode } = resolveMessageDispatchMode(steer);
    assert.equal(mode, "steer");
    assert.equal(dispatchMode.type, "steer_active");
  });

  it("errors when active turn cannot accept follow-up", () => {
    const noQueue = {
      ...activeProjection,
      providerSessions: [
        { id: "ps-1", capabilities: { turns: { supportsQueuedMessages: false } } },
      ],
    };
    assert.throws(() => resolveMessageDispatchMode(noQueue), /cannot accept a follow-up/);
  });

  it("builds message.dispatch command shape", () => {
    const cmd = buildMessageDispatchCommand({
      threadId: "th_1",
      promptText: "next step",
      projection: idleProjection,
    });
    assert.equal(cmd.type, "message.dispatch");
    assert.equal(cmd.createdBy, "user");
    assert.equal(cmd.creationSource, "mcp");
    assert.equal(cmd.threadId, "th_1");
    assert.equal(cmd.text, "next step");
    assert.deepEqual(cmd.attachments, []);
    assert.equal(cmd.dispatchMode.type, "start_immediately");
    assert.match(cmd.commandId, /^[0-9a-f-]{36}$/i);
    assert.match(cmd.messageId, /^[0-9a-f-]{36}$/i);
  });

  it("builds run.interrupt with holdQueue", () => {
    const cmd = buildRunInterruptCommand({ threadId: "th_1", runId: "run-2" });
    assert.deepEqual(cmd, {
      type: "run.interrupt",
      commandId: cmd.commandId,
      threadId: "th_1",
      runId: "run-2",
      holdQueue: true,
    });
  });

  it("builds provider-session.detach commands", () => {
    const cmds = buildProviderSessionDetachCommands({
      threadId: "th_1",
      projection: {
        providerSessions: [{ id: "ps-a" }, { id: "ps-b" }],
      },
      baseCommandId: "cmd-base",
    });
    assert.equal(cmds.length, 2);
    assert.equal(cmds[0].type, "provider-session.detach");
    assert.equal(cmds[0].providerSessionId, "ps-a");
    assert.equal(cmds[0].reason, "client-requested");
    assert.equal(cmds[0].commandId, "cmd-base:detach:ps-a");
  });
});
