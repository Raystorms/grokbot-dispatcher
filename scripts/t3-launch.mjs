// Reference launcher (from T3 skill). grokbot-dispatcher uses lib/backend/t3/launch.js instead.
// Usage: node scripts/t3-launch.mjs <tokenFile> <launch.json>
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

const [tokenFile, payloadFile] = process.argv.slice(2);
const token = readFileSync(tokenFile, "utf8").trim();
const { port } = JSON.parse(readFileSync(`${homedir()}/.t3/userdata/server-runtime.json`, "utf8"));
const base = `http://127.0.0.1:${port ?? 3773}`;
const payload = { commandId: randomUUID(), ...JSON.parse(readFileSync(payloadFile, "utf8")) };
const r = await fetch(`${base}/api/auth/websocket-ticket`, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}` },
});
if (!r.ok) throw new Error(`ticket ${r.status}`);
const { ticket } = await r.json();
const ws = new WebSocket(
  `${base.replace("http", "ws")}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`,
);
ws.onopen = () =>
  ws.send(
    JSON.stringify({
      _tag: "Request",
      id: "1",
      tag: "orchestration.launchThread",
      payload,
      headers: [],
    }),
  );
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m._tag === "Exit" && String(m.requestId) === "1") {
    if (m.exit._tag === "Success")
      console.log(JSON.stringify({ threadId: m.exit.value.threadId, resumed: m.exit.value.resumed }));
    else console.error(JSON.stringify(m.exit.cause));
    ws.close();
  }
};
ws.onerror = () => {
  console.error("ws error");
  process.exit(1);
};
