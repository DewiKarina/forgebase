// Minimal in-memory S3-compatible stub for driver tests.
// Listens on 127.0.0.1:9199. Stores objects in memory, answers
// PutObject / GetObject / HeadObject / DeleteObject / ListObjectsV2
// with S3-style XML. It does NOT verify SigV4 signatures — it records
// the Authorization header it received so the driver test can assert
// the client actually signed the request. Never point this at real
// credentials or a real bucket: it is test-only.
import * as http from "http";
import * as fs from "fs";

const PORT = 9199;
const objects = new Map();
const seenPathStyle = [];
let lastAuth = "";

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  lastAuth = String(req.headers.authorization || "");
  seenPathStyle.push(`${req.method} ${url.pathname}${url.search}`);
  fs.writeFileSync(
    "/tmp/forgebase-s3-stub-seen.json",
    JSON.stringify({ lastAuth, requests: seenPathStyle }, null, 2),
  );
  const parts = url.pathname.split("/").filter(Boolean);
  const bucket = parts[0] || "";
  const key = parts.slice(1).map(decodeURIComponent).join("/");
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (req.method === "PUT" && key) {
      objects.set(`${bucket}/${key}`, body);
      res.writeHead(200, { ETag: `"stub-etag-${body.length}"` });
      res.end("");
      return;
    }
    if (req.method === "GET" && key) {
      const obj = objects.get(`${bucket}/${key}`);
      if (!obj) {
        res.writeHead(404, { "Content-Type": "application/xml" });
        res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code></Error>`);
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": obj.length,
        ETag: `"stub-etag-${obj.length}"`,
      });
      res.end(obj);
      return;
    }
    if (req.method === "HEAD" && key) {
      const obj = objects.get(`${bucket}/${key}`);
      res.writeHead(obj ? 200 : 404, obj ? { "Content-Length": obj.length } : {});
      res.end();
      return;
    }
    if (req.method === "DELETE" && key) {
      objects.delete(`${bucket}/${key}`);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") || "";
      const contents = [];
      for (const [k, v] of [...objects.entries()].sort()) {
        if (k.startsWith(`${bucket}/${prefix}`)) {
          const short = k.slice(bucket.length + 1);
          contents.push(
            `<Contents><Key>${short}</Key><Size>${v.length}</Size><LastModified>2026-12-02T00:00:00.000Z</LastModified></Contents>`,
          );
        }
      }
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><Prefix>${prefix}</Prefix><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated><KeyCount>${contents.length}</KeyCount>${contents.join("")}</ListBucketResult>`,
      );
      return;
    }
    res.writeHead(400, { "Content-Type": "application/xml" });
    res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>BadRequest</Code></Error>`);
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[s3-stub] listening on http://127.0.0.1:${PORT}`);
});
