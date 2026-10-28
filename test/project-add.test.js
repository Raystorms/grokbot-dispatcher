import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  addProject,
  buildProjectCreateMutation,
  findProjectByWorkspaceRoot,
  resolveProjectTitle,
  resolveWorkspaceRoot,
  workspaceRootKey,
} from "../lib/backend/t3/project-add.js";

const dirStat = () => ({ isDirectory: () => true });
const winDeps = { path: path.win32, statSync: dirStat };

describe("project add", () => {
  it("normalizes workspace roots for comparison", () => {
    assert.equal(workspaceRootKey("D:\\Projects\\ExampleApp\\"), "d:/projects/exampleapp");
    assert.equal(workspaceRootKey("d:/projects/EXAMPLEAPP"), "d:/projects/exampleapp");
    assert.equal(workspaceRootKey("D:\\"), "d:/");
  });

  it("finds an active project by workspace root, ignoring deleted ones", () => {
    const projects = [
      { id: "old", workspaceRoot: "D:\\Projects\\ExampleApp", deletedAt: "2026-01-01T00:00:00Z" },
      { id: "p1", workspaceRoot: "D:\\Projects\\ExampleApp", deletedAt: null },
    ];
    assert.equal(findProjectByWorkspaceRoot(projects, "d:/projects/exampleapp/")?.id, "p1");
    assert.equal(findProjectByWorkspaceRoot(projects, "D:\\Projects\\Other"), undefined);
  });

  it("defaults title to the folder name and rejects an empty title", () => {
    assert.equal(resolveProjectTitle("D:\\Projects\\ExampleApp"), "ExampleApp");
    assert.equal(resolveProjectTitle("/home/x/repo/"), "repo");
    assert.equal(resolveProjectTitle("D:\\X", "  Audit  "), "Audit");
    assert.throws(() => resolveProjectTitle("D:\\X", " "), /must not be empty/);
  });

  it("refuses relative, missing and non-directory paths", () => {
    assert.throws(() => resolveWorkspaceRoot("Projects\\x", winDeps), /absolute/);
    const missing = () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
    assert.throws(
      () => resolveWorkspaceRoot("D:\\nope", { path: path.win32, statSync: missing }),
      /does not exist/,
    );
    const file = () => ({ isDirectory: () => false });
    assert.throws(
      () => resolveWorkspaceRoot("D:\\a.txt", { path: path.win32, statSync: file }),
      /not a directory/,
    );
    assert.equal(resolveWorkspaceRoot("D:\\Projects\\ExampleApp\\", winDeps), "D:\\Projects\\ExampleApp");
  });

  it("builds the t3code project.create mutation", () => {
    const m = buildProjectCreateMutation({ workspaceRoot: "D:\\R", title: "R" });
    assert.equal(m.type, "project.create");
    assert.equal(m.workspaceRoot, "D:\\R");
    assert.equal(m.title, "R");
    assert.match(m.commandId, /^[0-9a-f-]{36}$/);
    assert.match(m.projectId, /^[0-9a-f-]{36}$/);
    assert.notEqual(m.commandId, m.projectId);
  });

  it("returns the existing project without dispatching", async () => {
    let called = false;
    const out = await addProject("tok", { path: "d:/projects/exampleapp" }, {
      ...winDeps,
      getShellSnapshot: async () => ({
        projects: [{ id: "p1", title: "ExampleApp", workspaceRoot: "D:\\Projects\\ExampleApp" }],
      }),
      orchestrationRpc: async () => {
        called = true;
      },
    });
    assert.equal(called, false);
    assert.deepEqual(out, {
      ok: true,
      existing: true,
      project: { id: "p1", title: "ExampleApp", workspaceRoot: "D:\\Projects\\ExampleApp" },
    });
  });

  it("dispatches projects.mutate and returns the created project", async () => {
    let sent;
    const out = await addProject("tok", { path: "D:\\Projects\\ExampleApp" }, {
      ...winDeps,
      getShellSnapshot: async () => ({ projects: [] }),
      orchestrationRpc: async (token, tag, payload) => {
        sent = { token, tag, payload };
        return { id: payload.projectId, title: payload.title, workspaceRoot: payload.workspaceRoot, scripts: [] };
      },
    });
    assert.equal(sent.tag, "projects.mutate");
    assert.equal(sent.payload.type, "project.create");
    assert.equal(sent.payload.title, "ExampleApp");
    assert.equal(out.existing, false);
    assert.deepEqual(out.project, {
      id: sent.payload.projectId,
      title: "ExampleApp",
      workspaceRoot: "D:\\Projects\\ExampleApp",
    });
  });
});
