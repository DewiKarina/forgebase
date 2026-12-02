/**
 * Run the ForgeBase migrations using the `pg` driver, so deploys do not
 * need a `psql` binary — e.g. Render's Node image.
 *
 * Fase 2 item 13 — migrasi berversi (versioned migrations):
 *  - Setiap file di `migrations/` dicatat di `forge.schema_migrations`
 *    (nama file, checksum SHA-256 isi file, waktu teraplikasi).
 *  - File yang sudah tercatat dengan checksum yang sama DILEWATI
 *    (tidak dijalankan ulang) — server boleh restart berkali-kali.
 *  - File yang sudah tercatat tapi checksum-nya BERUBAH = migrasi yang
 *    sudah teraplikasi diedit setelahnya. Itu DITOLAK: runMigrations()
 *    melempar error yang jelas dan server GAGAL START — mengedit
 *    migrasi lama diam-diam adalah cara paling pasti merusak DB yang
 *    migrasi barunya tidak sinkron. Perbaiki dengan migrasi BARU.
 *  - Backfill DB lama (dibuat sebelum tabel pelacak ada): DB yang
 *    sudah dimigrasi oleh migrate.ts lama tidak punya catatan apa pun.
 *    Saat tabel pelacak pertama kali dibuat DAN DB sudah terlihat
 *    legacy (tabel forge.projects sudah ada), tiap file diperiksa
 *    marker-nya — objek yang dibuat file itu (tabel / kolom / index /
 *    fungsi, diekstrak dari SQL-nya). Bila SEMUA marker sudah ada di
 *    DB, file itu dicatat sebagai sudah teraplikasi TANPA dijalankan
 *    ulang. Bila ada marker yang hilang (migrasi lama itu gagal di
 *    tengah jalan — persis kasus deploy live yang log-nya
 *    "migration failed, continuing to start"), file dijalankan ulang:
 *    semua migrasi 001–017 ditulis idempotent (IF NOT EXISTS /
 *    ON CONFLICT DO NOTHING), jadi aman. File tanpa marker yang bisa
 *    diekstrak (mis. 015 yang hanya seed INSERT, 012 yang no-op)
 *    selalu dijalankan (idempotent) lalu dicatat.
 *  - Migrasi TIDAK dibungkus dalam satu transaksi luar: beberapa file
 *    (004, 010) mengandung blok BEGIN/COMMIT sendiri. Satu file yang
 *    gagal tidak dicatat, jadi start berikutnya mencoba lagi.
 *  - Perilaku gagal (Tim ForgeBase Base Server, Item 6):
 *    (a) GAGAL CEPAT — satu migrasi yang gagal menghentikan startup
 *        dengan exit code non-zero dan TIDAK PERNAH melanjutkan ke
 *        listen(). Server tidak boleh jalan dengan skema setengah jadi.
 *        Dulu scripts/railway-start.sh menelan kegagalan ini
 *        ("WARNING: migration failed, continuing to start") — itu
 *        sudah dihapus; lihat railway-start.sh.
 *    (b) Error per file JELAS — error yang dilempar menyebut nama file
 *        migrasi, pesan + kode error dari database, dan apa yang harus
 *        dilakukan operator.
 *    (c) Retry HANYA untuk error koneksi transien (DB belum siap saat
 *        deploy, mis. Postgres baru nyala): fase koneksi awal dicoba
 *        ulang beberapa kali dengan jeda. Error SQL deterministik
 *        (syntax error, tabel sudah ada, dsb.) TIDAK di-retry — retry
 *        file migrasi yang gagal di tengah jalan bisa menjalankan ulang
 *        statement yang sudah teraplikasi sebagian, dan migrasi baru
 *        tidak dijamin idempotent seperti 001–027.
 *    Jumlah percobaan / jeda bisa diubah operator lewat env
 *    FORGEBASE_MIGRATION_CONNECT_RETRIES (default 5) dan
 *    FORGEBASE_MIGRATION_CONNECT_RETRY_DELAY_MS (default 2000).
 *
 * Usage:  npm run migrate   (dev, via tsx)
 *         node dist/migrate.js   (production, after `npm run build`)
 *         Otomatis saat server start (index.ts main() memanggil
 *         runMigrations() sebelum listen).
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { loadEnv } from "./env";
import { pool, closeDb } from "./db";

loadEnv();

export const MIGRATIONS_TABLE = "forge.schema_migrations";

/**
 * Error koneksi transien — DB belum siap / belum bisa dijangkau.
 * Hanya kode-kode ini yang boleh di-retry (lihat withConnectionRetry).
 * Kode error SQL deterministik (42xxx syntax, 42P07 sudah ada, 42501
 * izin, 23xxx constraint, ...) sengaja TIDAK ada di sini: retry tidak
 * akan memperbaikinya, dan mengulang file yang gagal di tengah jalan
 * berisiko menjalankan ulang statement yang sudah teraplikasi.
 *
 *  - ECONNREFUSED / ECONNRESET / ETIMEDOUT / EAI_AGAIN / ENOTFOUND:
 *    error jaringan Node saat pool belum bisa tersambung (DB belum
 *    nyala, DNS/servis belum siap).
 *  - 57P03 cannot_connect_now: Postgres sedang startup / recovery.
 *  - 53300 too_many_connections: kehabisan slot koneksi sesaat.
 *  - 08001 / 08006: gagal koneksi (sqlclient unable to establish /
 *    connection failure) versi server-side.
 */
const TRANSIENT_CONNECTION_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "57P03",
  "53300",
  "08001",
  "08006",
]);

function migrationConnectRetries(): number {
  const n = Number(process.env.FORGEBASE_MIGRATION_CONNECT_RETRIES || 5);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 5;
}

function migrationConnectRetryDelayMs(): number {
  const n = Number(process.env.FORGEBASE_MIGRATION_CONNECT_RETRY_DELAY_MS || 2000);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 2000;
}

function isTransientConnectionError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && TRANSIENT_CONNECTION_CODES.has(code);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Jalankan `fn` (fase koneksi awal migrasi) dengan retry HANYA bila
 * gagal karena DB belum bisa dijangkau. Setiap percobaan gagal dicatat
 * supaya log deploy menunjukkan DB sempat belum siap lalu pulih —
 * bukan diam-diam. Bila percobaan habis, error terakhir dilempar dengan
 * pesan yang menyebut jumlah percobaan, supaya operator tahu ini soal
 * konektivitas, bukan SQL yang salah.
 */
async function withConnectionRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const attempts = migrationConnectRetries();
  const delayMs = migrationConnectRetryDelayMs();
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientConnectionError(err) || attempt === attempts) break;
      // eslint-disable-next-line no-console
      console.log(
        `[forgebase] migration: ${label} — database not reachable yet ` +
          `(attempt ${attempt}/${attempts}): ${(err as Error).message} — ` +
          `retrying in ${delayMs}ms`,
      );
      await sleep(delayMs);
    }
  }
  const err = lastErr as Error;
  throw new Error(
    `Could not connect to the database during migration (${label}) after ` +
      `${attempts} attempt(s): ${err.message}. ` +
      `Check that Postgres is up and DATABASE_URL is correct, then redeploy. ` +
      `Refusing to start.`,
  );
}

export interface MigrationRecord {
  name: string;
  checksum: string;
  appliedAt: Date;
}

export function migrationChecksum(sql: string): string {
  return crypto.createHash("sha256").update(sql, "utf8").digest("hex");
}

function listMigrationFiles(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

/** Objek-objek yang dibuat sebuah file migrasi, untuk deteksi backfill. */
export interface MigrationMarker {
  kind: "table" | "column" | "index" | "function" | "schema";
  schema: string;
  name: string;
  column?: string;
}

/**
 * Ekstrak marker dari SQL migrasi. Hanya pola DDL yang dipakai
 * migrasi 001–017 (dan konvensi yang sama untuk migrasi baru):
 * CREATE TABLE / SCHEMA / INDEX ... IF NOT EXISTS, ALTER TABLE ...
 * ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE FUNCTION.
 */
export function extractMigrationMarkers(sql: string): MigrationMarker[] {
  const markers: MigrationMarker[] = [];
  const seen = new Set<string>();
  const push = (m: MigrationMarker): void => {
    const key = `${m.kind}:${m.schema}.${m.name}:${m.column || ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      markers.push(m);
    }
  };
  const tableRe = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z_][\w]*)\.([a-zA-Z_][\w]*)/gi;
  const schemaRe = /CREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z_][\w]*)/gi;
  const indexRe = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z_][\w]*)/gi;
  const columnRe =
    /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-zA-Z_][\w]*)\.([a-zA-Z_][\w]*)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z_][\w]*)/gi;
  const funcRe = /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+([a-zA-Z_][\w]*)\.([a-zA-Z_][\w]*)\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = tableRe.exec(sql))) push({ kind: "table", schema: m[1], name: m[2] });
  while ((m = schemaRe.exec(sql))) push({ kind: "schema", schema: m[1], name: m[1] });
  while ((m = indexRe.exec(sql))) push({ kind: "index", schema: "forge", name: m[1] });
  while ((m = columnRe.exec(sql)))
    push({ kind: "column", schema: m[1], name: m[2], column: m[3] });
  while ((m = funcRe.exec(sql))) push({ kind: "function", schema: m[1], name: m[2] });
  return markers;
}

/** True bila satu marker sudah ada di DB. */
async function markerExists(marker: MigrationMarker): Promise<boolean> {
  switch (marker.kind) {
    case "table": {
      const { rows } = await pool.query(
        "SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2",
        [marker.schema, marker.name],
      );
      return rows.length > 0;
    }
    case "schema": {
      const { rows } = await pool.query(
        "SELECT 1 FROM pg_namespace WHERE nspname = $1",
        [marker.schema],
      );
      return rows.length > 0;
    }
    case "index": {
      const { rows } = await pool.query(
        "SELECT 1 FROM pg_class WHERE relname = $1 AND relkind = 'i'",
        [marker.name],
      );
      return rows.length > 0;
    }
    case "column": {
      const { rows } = await pool.query(
        "SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3",
        [marker.schema, marker.name, marker.column],
      );
      return rows.length > 0;
    }
    case "function": {
      const { rows } = await pool.query(
        `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1 AND p.proname = $2`,
        [marker.schema, marker.name],
      );
      return rows.length > 0;
    }
  }
}

async function ensureMigrationsTable(): Promise<boolean> {
  // True bila tabel BARU dibuat pada panggilan ini (dipakai untuk
  // memutuskan apakah backfill legacy diizinkan — lihat runMigrations).
  const { rows } = await pool.query(
    "SELECT 1 FROM pg_tables WHERE schemaname = 'forge' AND tablename = 'schema_migrations'",
  );
  const existed = rows.length > 0;
  await pool.query("CREATE SCHEMA IF NOT EXISTS forge");
  await pool.query(
    `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
       name       text PRIMARY KEY,
       checksum   text NOT NULL,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
  return !existed;
}

export interface MigrationRunResult {
  applied: string[];
  skipped: string[];
  backfilled: string[];
}

/**
 * Jalankan semua migrasi yang belum tercatat. Melempar Error bila ada
 * migrasi yang checksum-nya berubah setelah teraplikasi, atau bila
 * satu file gagal — pemanggil (CLI / server start) harus gagal dengan
 * pesan itu, bukan melanjutkan dengan DB setengah jalan.
 */
export async function runMigrations(): Promise<MigrationRunResult> {
  const dir = path.join(__dirname, "..", "migrations");
  const files = listMigrationFiles(dir);
  // Fase koneksi awal (buat tabel pelacak + baca catatan) — satu-satunya
  // bagian yang di-retry, dan hanya untuk error koneksi transien.
  // DDL di sini idempotent (IF NOT EXISTS), jadi aman diulang. Retry
  // mengevaluasi ulang status tabel pelacak; itu tidak masalah karena
  // backfill legacy hanya relevan untuk DB yang belum pernah dicatat.
  const { trackerWasNew, recorded } = await withConnectionRetry(
    "initial connection",
    async () => {
      const trackerWasNew = await ensureMigrationsTable();
      const { rows } = await pool.query(
        `SELECT name, checksum FROM ${MIGRATIONS_TABLE}`,
      );
      const recorded = new Map<string, string>(
        rows.map((r: { name: string; checksum: string }) => [r.name, r.checksum]),
      );
      return { trackerWasNew, recorded };
    },
  );
  // DB legacy = tabel pelacak baru dibuat TAPI proyek sudah ada (DB ini
  // dimigrasi oleh migrate.ts lama yang tidak mencatat apa pun).
  let legacyDb = false;
  if (trackerWasNew) {
    const { rows } = await pool.query(
      "SELECT 1 FROM pg_tables WHERE schemaname = 'forge' AND tablename = 'projects'",
    );
    legacyDb = rows.length > 0;
    if (legacyDb) {
      // eslint-disable-next-line no-console
      console.log(
        "[forgebase] legacy database detected (no migration tracking yet) — " +
          "backfilling already-applied migrations without re-running them where provable",
      );
    }
  }
  const result: MigrationRunResult = { applied: [], skipped: [], backfilled: [] };

  for (const file of files) {
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    const checksum = migrationChecksum(sql);
    const previous = recorded.get(file);
    if (previous !== undefined) {
      if (previous !== checksum) {
        throw new Error(
          `Migration checksum mismatch: ${file} was already applied with checksum ` +
            `${previous}, but the file on disk now has checksum ${checksum}. ` +
            `A migration that has already been applied must never be edited. ` +
            `Revert ${file} to its applied version, or write the change as a NEW migration file. ` +
            `Refusing to start.`,
        );
      }
      // eslint-disable-next-line no-console
      console.log(`[forgebase] migration ${file} already applied, skipping`);
      result.skipped.push(file);
      continue;
    }
    if (legacyDb) {
      const markers = extractMigrationMarkers(sql);
      if (markers.length > 0) {
        const present = await Promise.all(markers.map((mk) => markerExists(mk)));
        if (present.every(Boolean)) {
          await pool.query(
            `INSERT INTO ${MIGRATIONS_TABLE} (name, checksum) VALUES ($1, $2)`,
            [file, checksum],
          );
          // eslint-disable-next-line no-console
          console.log(
            `[forgebase] migration ${file} backfilled (already applied on legacy DB, not re-run)`,
          );
          result.backfilled.push(file);
          continue;
        }
        // eslint-disable-next-line no-console
        console.log(
          `[forgebase] migration ${file} partially applied on legacy DB ` +
            `(some objects missing) — running it (idempotent) to complete it`,
        );
      }
    }
    // Satu file gagal = seluruh startup GAGAL (fail fast). Error
    // dibungkus dengan nama file + pesan database supaya log deploy
    // langsung menunjukkan file mana yang rusak dan kenapa — bukan
    // sekadar error pg tanpa konteks. File TIDAK dicatat, jadi start
    // berikutnya mencoba lagi setelah SQL-nya diperbaiki. TIDAK ada
    // retry di sini: error SQL itu deterministik, dan mengulang file
    // yang gagal di tengah jalan bisa menjalankan ulang statement
    // yang sudah teraplikasi sebagian.
    try {
      await pool.query(sql);
      await pool.query(
        `INSERT INTO ${MIGRATIONS_TABLE} (name, checksum) VALUES ($1, $2)`,
        [file, checksum],
      );
    } catch (err) {
      const pg = err as {
        code?: string;
        message: string;
        detail?: string;
        hint?: string;
      };
      throw new Error(
        `Migration ${file} FAILED: ${pg.message}` +
          (pg.code ? ` (code ${pg.code})` : "") +
          (pg.detail ? ` — ${pg.detail}` : "") +
          (pg.hint ? ` Hint: ${pg.hint}` : "") +
          ` The database may be left partially migrated; ${file} was NOT ` +
          `recorded as applied and will be retried on the next start. ` +
          `Fix the SQL in ${file} (never edit a migration that has already ` +
          `been applied — write a NEW migration instead) and redeploy. ` +
          `Refusing to start.`,
      );
    }
    // eslint-disable-next-line no-console
    console.log(`[forgebase] migration ${file} applied`);
    result.applied.push(file);
  }
  return result;
}

/** Daftar migrasi yang tercatat (untuk diagnosis / tes). */
export async function listAppliedMigrations(): Promise<MigrationRecord[]> {
  const { rows } = await pool.query(
    `SELECT name, checksum, applied_at FROM ${MIGRATIONS_TABLE} ORDER BY name`,
  );
  return rows.map((r: { name: string; checksum: string; applied_at: Date }) => ({
    name: r.name,
    checksum: r.checksum,
    appliedAt: r.applied_at,
  }));
}

async function main(): Promise<void> {
  await runMigrations();
  await closeDb();
}

if (require.main === module) {
  main().catch((err) => {
    // Fail fast dengan jejak yang jelas: baris FATAL + pesan error
    // lengkap (nama file migrasi, error database, tindakan operator).
    // Exit 1 supaya platform deploy (Railway/Render) menandai deploy
    // ini GAGAL dan deployment lama tetap hidup — jangan pernah lanjut
    // start server dengan skema setengah jadi.
    // eslint-disable-next-line no-console
    console.error(
      "[forgebase] FATAL: migration failed — refusing to start. " +
        "The server will NOT start with a partially-migrated database.",
    );
    // eslint-disable-next-line no-console
    console.error(`[forgebase] ${(err as Error).message}`);
    process.exit(1);
  });
}
