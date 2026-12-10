// A local webhook sink for the tests that watch a bot being woken: every delivered JSON body lands in `posts`.
import { createServer } from "node:http";

/** Starts the sink on a free local port: `{ posts, server, url }` (a test closes `server` when it is done). */
export async function webhook() {
  const posts = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      // A delivery cut short (the machine slow, the test over) is no wake.
      try {
        posts.push(JSON.parse(body));
      } catch {
        res.statusCode = 400;
      }
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { posts, server, url: `http://127.0.0.1:${server.address().port}/wake` };
}
