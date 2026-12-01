// WebSocket realtime test: subscribe to todos, insert a row via REST, expect a change event.
// Usage (from backend/): NODE_PATH=$PWD/node_modules FB_APIKEY=<project api key> node test-ws.js <project-ref>
// Called automatically as step 29 of test-e2e.sh.
const WebSocket = require("ws");
const ref = process.argv[2];
if (!ref) { console.error("usage: node ws-test.js <ref>"); process.exit(1); }

const ws = new WebSocket("ws://localhost:3000/realtime/v1");
let gotSubscribed = false;
let gotChange = false;

const timer = setTimeout(() => {
  console.log("WS RESULT: TIMEOUT — subscribed=" + gotSubscribed + " change=" + gotChange);
  process.exit(1);
}, 10000);

ws.on("open", () => {
  ws.send(JSON.stringify({ type: "subscribe", project: ref, table: "todos" }));
});

ws.on("message", async (raw) => {
  const msg = JSON.parse(raw.toString());
  console.log("WS recv:", JSON.stringify(msg));
  if (msg.type === "subscribed") {
    gotSubscribed = true;
    // Insert a row via REST (needs the api key — read it from the DB via psql? no:
    // the shell test exports APIKEY; here we fetch it through the console API is not
    // possible without the token, so the parent script passes it via env.)
    const apiKey = process.env.FB_APIKEY;
    const res = await fetch(`http://localhost:3000/api/v1/${ref}/tables/todos`, {
      method: "POST",
      headers: { apikey: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "WS test row", done: false }),
    });
    console.log("WS insert HTTP", res.status);
  }
  if (msg.type === "change" && msg.event === "INSERT" && msg.table === "todos") {
    gotChange = true;
    console.log("WS RESULT: PASS — INSERT change event received for row:", JSON.stringify(msg.row));
    clearTimeout(timer);
    ws.close();
    process.exit(0);
  }
});

ws.on("error", (e) => { console.log("WS error:", e.message); clearTimeout(timer); process.exit(1); });
