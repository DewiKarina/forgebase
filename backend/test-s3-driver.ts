// Driver-level test for the S3 storage driver (Fase 1 item 4).
// Run via test-storage-s3-stub.sh, which starts the local stub first.
// Env (set by the .sh): STORAGE_DRIVER=s3, S3_ENDPOINT=http://127.0.0.1:9199,
// S3_BUCKET=test-bucket, S3_ACCESS_KEY/S3_SECRET_KEY=test values,
// FORGE_JWT_SECRET (required by env.ts at import time).
import * as fs from "fs";
import { storage } from "./src/routes/storage";

let pass = 0;
let fail = 0;
function check(desc: string, expected: string, actual: string): void {
  if (expected === actual) {
    pass++;
    console.log(`PASS: ${desc}`);
  } else {
    fail++;
    console.log(`FAIL: ${desc} (expected [${expected}], got [${actual}])`);
  }
}

async function main(): Promise<void> {
  const ref = "testref";
  const bucket = "files";

  const size = await storage.put(ref, bucket, "hello.txt", Buffer.from("s3 hello v1"), "text/plain");
  check("put returns size", "11", String(size));

  check("exists after put", "true", String(await storage.exists(ref, bucket, "hello.txt")));
  const buf = await storage.getBuffer(ref, bucket, "hello.txt");
  check("getBuffer content", "s3 hello v1", buf ? buf.toString("utf8") : "null");

  const obj = await storage.get(ref, bucket, "hello.txt");
  if (!obj) {
    check("get returns object", "object", "null");
  } else {
    const chunks: Buffer[] = [];
    for await (const c of obj.stream as AsyncIterable<Buffer>) chunks.push(c);
    check("get stream content", "s3 hello v1", Buffer.concat(chunks).toString("utf8"));
    check("get size", "11", String(obj.size));
    check("get etag from stub", '"stub-etag-11"', obj.etag || "");
  }

  // Overwrite the same key (S3 PutObject semantics).
  await storage.put(ref, bucket, "hello.txt", Buffer.from("s3 hello v2!!"), "text/plain");
  check(
    "overwrite same key",
    "s3 hello v2!!",
    (await storage.getBuffer(ref, bucket, "hello.txt"))?.toString("utf8") || "null",
  );

  await storage.put(ref, bucket, "sub/nested.txt", Buffer.from("nested"), "text/plain");
  const listed = await storage.list(ref, bucket, "");
  check(
    "list returns both keys",
    "hello.txt,sub/nested.txt",
    listed.map((e) => e.key).join(","),
  );
  const listedPrefix = await storage.list(ref, bucket, "sub/");
  check("list with prefix", "sub/nested.txt", listedPrefix.map((e) => e.key).join(","));

  check("exists missing key", "false", String(await storage.exists(ref, bucket, "nope.txt")));
  check("get missing key", "null", String(await storage.get(ref, bucket, "nope.txt")));
  check("getBuffer missing key", "null", String(await storage.getBuffer(ref, bucket, "nope.txt")));

  await storage.remove(ref, bucket, "hello.txt");
  check("exists after remove", "false", String(await storage.exists(ref, bucket, "hello.txt")));

  // The stub recorded the Authorization header of the last request:
  // the driver must have signed it with SigV4 as testkey.
  const seen = JSON.parse(fs.readFileSync("/tmp/forgebase-s3-stub-seen.json", "utf8")) as {
    lastAuth: string;
    requests: string[];
  };
  check(
    "requests are SigV4-signed as testkey",
    "yes",
    seen.lastAuth.startsWith("AWS4-HMAC-SHA256 Credential=testkey/") ? "yes" : `no: ${seen.lastAuth}`,
  );
  check(
    "requests use path-style /test-bucket/...",
    "yes",
    seen.requests.some((r) => r.includes("/test-bucket/")) ? "yes" : "no",
  );

  console.log(`=== s3 driver test: PASS=${pass} FAIL=${fail} ===`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error("s3 driver test crashed:", err);
  process.exit(1);
});
