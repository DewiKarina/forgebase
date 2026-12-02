import * as crypto from "crypto";

/** Identifiers (table/column names, bucket names, slugs). */
export const IDENT_RE = /^[a-z0-9_]+$/;
export const IDENT_RE_LOOSE = /^[a-zA-Z0-9_]+$/;

/** Project refs are slugs: lowercase alphanumerics + hyphens, e.g. `my-app`. */
export const REF_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function isValidIdent(name: unknown): name is string {
  return typeof name === "string" && IDENT_RE.test(name) && name.length <= 63;
}

/** Loose identifiers (secret keys, e.g. SITE_X_URL): letters of either
 * case, digits, underscore. */
export function isValidIdentLoose(name: unknown): name is string {
  return typeof name === "string" && IDENT_RE_LOOSE.test(name) && name.length <= 63;
}

export function isValidRef(name: unknown): name is string {
  return typeof name === "string" && REF_RE.test(name) && name.length <= 63;
}

/** Quote a Postgres identifier safely (double quotes, escape embedded quotes). */
export function qi(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"';
}

export function randomKey(prefix: string, bytes = 24): string {
  return prefix + crypto.randomBytes(bytes).toString("hex");
}

export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug || "project";
}

/** Map a Postgres error to a client error instead of a 500.
 * Known constraint/input errors become 400 with the database message;
 * anything else is rethrown. */
export function dbError(err: unknown): unknown {
  const code = (err as { code?: string }).code;
  const message = (err as Error).message || "database error";
  if (code === "23502") return badRequest(`missing required value: ${message}`);
  if (code === "23503") return badRequest(`foreign key violation: ${message}`);
  if (code === "23505") return badRequest(`duplicate value: ${message}`);
  if (code === "2BP01")
    return badRequest(`cannot drop: other tables depend on it — drop the dependent tables first: ${message}`);
  // Duplicate table/index: the registry said the name was free but the
  // physical object already exists (e.g. after a manual cleanup).
  if (code === "42P07") return conflict(`already exists: ${message}`);
  if (code === "22P02" || code === "22P03" || code === "42883" || code === "42703") {
    return badRequest(`invalid value: ${message}`);
  }
  // Undefined object: e.g. type "vector" does not exist because the
  // vector extension is not enabled yet — a client error, not a 500.
  if (code === "42704") return badRequest(`undefined object: ${message}`);
  if (code === "42P01") return badRequest(`referenced table does not exist: ${message}`);
  return err;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function badRequest(msg: string): ApiError {
  return new ApiError(400, msg);
}
export function unauthorized(msg = "unauthorized"): ApiError {
  return new ApiError(401, msg);
}
export function notFound(msg = "not found"): ApiError {
  return new ApiError(404, msg);
}
export function conflict(msg: string): ApiError {
  return new ApiError(409, msg);
}

export const COLUMN_TYPES = [
  "text",
  "integer",
  "real",
  "boolean",
  "timestamp",
  "jsonb",
  "uuid",
  "vector",
  // Fase 3 item 18: numeric (desimal presisi), date (tanggal saja),
  // bigint (integer 64-bit, di atas Number aman JS — lihat validateValue).
  "numeric",
  "date",
  "bigint",
] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export interface ForeignKeyRef {
  table: string;
  column: string;
  onDelete: "cascade" | "set null" | "restrict";
}

export interface ColumnDef {
  name: string;
  type: ColumnType;
  nullable?: boolean;
  primary?: boolean;
  references?: ForeignKeyRef;
  /** Vector dimensions (only for type "vector"; 1..2000, default 3). */
  dimensions?: number;
  /** Numeric precision/scale (only for type "numeric"; both optional).
   * precision 1..1000, scale 0..precision. Tanpa keduanya -> numeric
   * tanpa batas (arbitrary precision). */
  precision?: number;
  scale?: number;
}

const FK_ON_DELETE = ["cascade", "set null", "restrict"] as const;

export function validateColumns(input: unknown): ColumnDef[] {
  if (!Array.isArray(input)) throw badRequest("columns must be an array");
  const seen = new Set<string>();
  const cols: ColumnDef[] = [];
  for (const c of input as Array<Record<string, unknown>>) {
    if (!c || typeof c !== "object") throw badRequest("invalid column definition");
    const name = c.name as string;
    const type = c.type as string;
    if (!isValidIdent(name)) throw badRequest(`invalid column name: ${String(name)}`);
    if (name === "id" || name === "created_at")
      throw badRequest(`column name reserved: ${name}`);
    if (!COLUMN_TYPES.includes(type as ColumnType))
      throw badRequest(`invalid column type: ${String(type)}`);
    if (seen.has(name)) throw badRequest(`duplicate column: ${name}`);
    seen.add(name);
    // Vector columns carry their dimension count (pgvector vector(n)).
    let dimensions: number | undefined;
    if (type === "vector") {
      const d = (c as Record<string, unknown>).dimensions;
      if (d === undefined || d === null) dimensions = 3;
      else if (typeof d !== "number" || !Number.isInteger(d) || d < 1 || d > 2000)
        throw badRequest(`column ${name}: dimensions must be an integer between 1 and 2000`);
      else dimensions = d;
    } else if ((c as Record<string, unknown>).dimensions !== undefined) {
      throw badRequest(`column ${name}: dimensions is only valid for vector columns`);
    }
    // Numeric columns may carry precision/scale (numeric(p,s) di
    // Postgres). Keduanya opsional; tanpa keduanya -> numeric bebas.
    let precision: number | undefined;
    let scale: number | undefined;
    if (type === "numeric") {
      const p = (c as Record<string, unknown>).precision;
      const s = (c as Record<string, unknown>).scale;
      if (p !== undefined && p !== null) {
        if (typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > 1000)
          throw badRequest(`column ${name}: precision must be an integer between 1 and 1000`);
        precision = p;
      }
      if (s !== undefined && s !== null) {
        if (typeof s !== "number" || !Number.isInteger(s) || s < 0 || s > (precision ?? 1000))
          throw badRequest(`column ${name}: scale must be an integer between 0 and precision`);
        scale = s;
      }
      if (s !== undefined && s !== null && precision === undefined)
        throw badRequest(`column ${name}: scale requires precision`);
    } else if (
      (c as Record<string, unknown>).precision !== undefined ||
      (c as Record<string, unknown>).scale !== undefined
    ) {
      throw badRequest(`column ${name}: precision/scale is only valid for numeric columns`);
    }
    let references: ForeignKeyRef | undefined;
    if (c.references !== undefined && c.references !== null) {
      const r = c.references as Record<string, unknown>;
      if (typeof r !== "object") throw badRequest(`invalid references for column ${name}`);
      if (!isValidIdent(r.table) || !isValidIdent(r.column))
        throw badRequest(`invalid references for column ${name}`);
      if (typeof r.onDelete !== "string" || !(FK_ON_DELETE as readonly string[]).includes(r.onDelete))
        throw badRequest(`references.onDelete must be cascade, set null or restrict`);
      if (r.onDelete === "set null" && c.nullable === false)
        throw badRequest(`column ${name} must be nullable for ON DELETE SET NULL`);
      references = {
        table: r.table as string,
        column: r.column as string,
        onDelete: r.onDelete as ForeignKeyRef["onDelete"],
      };
    }
    cols.push({
      name,
      type: type as ColumnType,
      nullable: c.nullable !== false,
      primary: c.primary === true,
      references,
      ...(dimensions !== undefined ? { dimensions } : {}),
      ...(precision !== undefined ? { precision } : {}),
      ...(scale !== undefined ? { scale } : {}),
    });
  }
  return cols;
}

/** Validate a value against a column type (for row writes). Throws 400. */
export function validateValue(col: ColumnDef, value: unknown): unknown {
  if (value === null || value === undefined) {
    if (col.nullable === false) throw badRequest(`column ${col.name} is required`);
    return null;
  }
  switch (col.type) {
    case "text":
      if (typeof value !== "string") throw badRequest(`column ${col.name} must be text`);
      return value;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value))
        throw badRequest(`column ${col.name} must be an integer`);
      return value;
    case "real":
      if (typeof value !== "number")
        throw badRequest(`column ${col.name} must be a number`);
      return value;
    case "numeric": {
      // Desimal presisi. Terima angka JS (finite) atau string numerik
      // ("12.34", "-0.5", "1e3"). String dipertahankan apa adanya supaya
      // presisi di luar jangkauan float JS tidak hilang; angka JS
      // dikirim apa adanya ke Postgres (yang membulatkan ke skala
      // kolom bila precision/scale diset). Nilai non-finite ditolak.
      if (typeof value === "number") {
        if (!Number.isFinite(value))
          throw badRequest(`column ${col.name} must be a finite number`);
        return value;
      }
      if (
        typeof value === "string" &&
        /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value.trim())
      )
        return value.trim();
      throw badRequest(`column ${col.name} must be a number or numeric string`);
    }
    case "date": {
      // Tanggal saja (tanpa jam): terima "YYYY-MM-DD" atau string ISO
      // datetime ("2026-12-02T10:00:00Z" -> diambil tanggalnya).
      // Disimpan sebagai YYYY-MM-DD; Postgres melempar tanggal kalender
      // yang tidak valid (mis. 2026-02-30) lewat validasi komponen di
      // bawah (400), bukan lewat error DB.
      if (typeof value !== "string")
        throw badRequest(`column ${col.name} must be a date like "2026-12-02"`);
      const m = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/);
      if (!m) throw badRequest(`column ${col.name} must be a date like "2026-12-02"`);
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (
        dt.getUTCFullYear() !== y ||
        dt.getUTCMonth() !== mo - 1 ||
        dt.getUTCDate() !== d
      )
        throw badRequest(`column ${col.name} must be a valid calendar date`);
      return `${m[1]}-${m[2]}-${m[3]}`;
    }
    case "bigint": {
      // Integer 64-bit. Nilai di atas Number.MAX_SAFE_INTEGER TIDAK
      // boleh dikirim sebagai angka JSON (presisi hilang) — kirim
      // sebagai string digit ("9007199254740993"). Angka JS hanya
      // diterima bila safe integer. Disimpan & dikembalikan sebagai
      // string (node-postgres memang mem-parse int8 sebagai string).
      if (typeof value === "string") {
        if (!/^-?\d+$/.test(value.trim()))
          throw badRequest(`column ${col.name} must be an integer (digits only)`);
        return value.trim();
      }
      if (typeof value === "number" && Number.isSafeInteger(value))
        return String(value);
      throw badRequest(
        `column ${col.name} must be an integer; values above ${Number.MAX_SAFE_INTEGER} must be sent as a string`,
      );
    }
    case "boolean":
      if (typeof value !== "boolean")
        throw badRequest(`column ${col.name} must be a boolean`);
      return value;
    case "timestamp": {
      const d = new Date(value as string);
      if (Number.isNaN(d.getTime()))
        throw badRequest(`column ${col.name} must be a timestamp`);
      return d.toISOString();
    }
    case "jsonb": {
      // Values are always serialised to JSON text before they reach
      // node-postgres: a JS object/array sent as a parameter would be
      // serialised by the driver as a Postgres array literal (and a bare
      // string sent unquoted), which Postgres rejects for jsonb. Sending
      // JSON text lets Postgres cast it to jsonb on assignment.
      if (typeof value === "string") {
        try {
          // A string must itself be valid JSON. A JSON-encoded string
          // scalar (e.g. '"TEST SITE"') is accepted and stored as that
          // JSON string — re-stringified, so the driver sends it quoted.
          return JSON.stringify(JSON.parse(value));
        } catch {
          throw badRequest(
            `column ${col.name} must be valid JSON — a plain string is not valid JSON; ` +
              `send an object, array, number, boolean or null, or a JSON-encoded string`,
          );
        }
      }
      return JSON.stringify(value); // object, array, number, boolean
    }
    case "uuid":
      if (
        typeof value !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
      )
        throw badRequest(`column ${col.name} must be a uuid`);
      return value;
    case "vector": {
      // Accepts a number array ([0.1, 0.2]) or its string form
      // ("[0.1, 0.2]"). Normalised to the canonical "[a,b,c]" string,
      // which Postgres casts to vector. Dimension mismatches are
      // rejected by Postgres (400 via dbError).
      let nums: unknown[];
      if (Array.isArray(value)) nums = value;
      else if (typeof value === "string") {
        const m = value.trim().match(/^\[([\s\S]*)\]$/);
        if (!m) throw badRequest(`column ${col.name} must be a vector like "[0.1, 0.2, 0.3]"`);
        nums = m[1].trim() === "" ? [] : m[1].split(",").map((s) => s.trim());
      } else {
        throw badRequest(`column ${col.name} must be a vector like "[0.1, 0.2, 0.3]"`);
      }
      const parsed = nums.map((n) => (typeof n === "number" ? n : Number(n)));
      if (parsed.length === 0 || parsed.some((n) => !Number.isFinite(n)))
        throw badRequest(`column ${col.name} must be a vector of numbers like "[0.1, 0.2, 0.3]"`);
      return `[${parsed.join(",")}]`;
    }
    default:
      throw badRequest(`unknown column type ${col.type}`);
  }
}

/** Parse a query filter value `eq.<val>` (also ne/gt/gte/lt/lte/like/
 * ilike/in/is). `in` takes a comma list (`in.(a,b)` is also accepted by
 * the logic parser — the parens are stripped there); `is` takes one of
 * null/not_null/true/false. A `not.` prefix negates the whole filter
 * (PostgREST style: `?col=not.eq.<val>` means `NOT (col = <val>)`),
 * for every operator including `in` and `is` (`not.is.null` is
 * `IS NOT NULL`); `not.not.<op>` is rejected. */
export function parseFilter(raw: string): { op: string; value: string; negated: boolean } {
  const m = raw.match(/^(not\.)?(eq|ne|gt|gte|lt|lte|like|ilike|in|is)\.(.*)$/s);
  if (!m) throw badRequest(`invalid filter value: ${raw}`);
  return { op: m[2], value: m[3], negated: m[1] === "not." };
}

export const OP_SQL: Record<string, string> = {
  eq: "=",
  ne: "<>",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
  like: "LIKE",
  ilike: "ILIKE",
};

/** All filter operators accepted in `?col=<op>.<val>` and in logic
 * expressions (`?or=(...)`). `in`/`is` have no binary SQL operator —
 * columnFilterSql builds their SQL specially. */
export const FILTER_OPS = [
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "like",
  "ilike",
  "in",
  "is",
] as const;

/** Split an `in` filter value into elements, accepting both `a,b` and
 * the PostgREST form `(a,b)`. Text values containing a comma cannot be
 * expressed with `in` — use repeated `or` terms instead. */
export function splitInValues(value: string): string[] {
  let v = value;
  if (v.startsWith("(") && v.endsWith(")") && v.length >= 2) v = v.slice(1, -1);
  return v === "" ? [] : v.split(",");
}

/**
 * Build the SQL fragment for one `<col>=<op>.<val>` filter, appending
 * bound parameters to `params`. Every user value travels as a bound
 * parameter — never interpolated into the SQL string — so a value like
 * `x' OR '1'='1` is just a string literal Postgres compares against.
 * `in` expands to one placeholder per element (1..100); `is` needs no
 * parameter at all (`IS NULL` / `IS NOT NULL` / `IS TRUE` / `IS FALSE`).
 */
export function columnFilterSql(
  col: ColumnDef,
  op: string,
  value: string,
  params: unknown[],
): string {
  validateFilterValue(col, op, value);
  const q = qi(col.name);
  if (op === "is") {
    switch (value) {
      case "null":
        return `${q} IS NULL`;
      case "not_null":
        return `${q} IS NOT NULL`;
      case "true":
        return `${q} IS TRUE`;
      case "false":
        return `${q} IS FALSE`;
      default:
        throw badRequest(`invalid is value: ${value}`);
    }
  }
  if (op === "in") {
    const placeholders = splitInValues(value).map((p) => {
      params.push(p);
      return `$${params.length}`;
    });
    return `${q} IN (${placeholders.join(", ")})`;
  }
  params.push(value);
  return `${q} ${OP_SQL[op]} $${params.length}`;
}

/** Split a comma list at paren depth 0 (commas inside `(...)` stay put,
 * so `in.(a,b)` survives as one term). */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur !== "") out.push(cur);
  return out.map((t) => t.trim()).filter(Boolean);
}

/**
 * Parse a PostgREST-style logic expression into a parameterized SQL
 * fragment: `or(a.eq.1,b.eq.2)`, `and(a.gt.1,a.lt.9)`, `not(a.eq.1)`,
 * nested arbitrarily (`or(and(...),not(...))`). Leaf terms are
 * `<col>.<op>.<val>` with any operator from FILTER_OPS, optionally
 * prefixed with `not.` (`or(a.not.eq.1,b.eq.2)` — the same negation
 * as the plain `?col=not.<op>.<val>` form). Column names are checked
 * against `filterDefs`, values are validated and bound as parameters
 * — the expression grammar admits no raw SQL.
 */
export function logicFilterSql(
  expr: string,
  filterDefs: Map<string, ColumnDef>,
  params: unknown[],
): string {
  const trimmed = expr.trim();
  const m = trimmed.match(/^(or|and|not)\((.*)\)$/s);
  if (m) {
    const terms = splitTopLevel(m[2]);
    if (terms.length === 0) throw badRequest(`empty ${m[1]} filter`);
    if (m[1] === "not") {
      if (terms.length !== 1)
        throw badRequest("not(...) takes exactly one expression");
      return `NOT (${logicFilterSql(terms[0], filterDefs, params)})`;
    }
    const joiner = m[1] === "or" ? " OR " : " AND ";
    return `(${terms.map((t) => logicFilterSql(t, filterDefs, params)).join(joiner)})`;
  }
  const leaf = trimmed.match(
    /^([a-z0-9_]+)\.(not\.)?(eq|ne|gt|gte|lt|lte|like|ilike|in|is)\.(.*)$/s,
  );
  if (!leaf) throw badRequest(`invalid filter expression: ${trimmed}`);
  const col = filterDefs.get(leaf[1]);
  if (!col) throw badRequest(`unknown filter column: ${leaf[1]}`);
  const sql = columnFilterSql(col, leaf[3], leaf[4], params);
  return leaf[2] === "not." ? `NOT (${sql})` : sql;
}

/** Query-param keys that are never column filters. */
export const NON_FILTER_KEYS = ["limit", "offset", "order", "select", "search"];

/**
 * Turn every filter-bearing query param into SQL fragments, appending
 * bound parameters to `params`. Handles both plain `<col>=<op>.<val>`
 * params (including the negated `?col=not.<op>.<val>` form) and the
 * logic params `or`/`and`/`not` (see logicFilterSql).
 * `skipKeys` adds caller-specific non-filter params (e.g. `embed`).
 */
export function appendQueryFilters(
  q: Record<string, string | string[] | undefined>,
  filterDefs: Map<string, ColumnDef>,
  params: unknown[],
  skipKeys: string[] = [],
): string[] {
  const where: string[] = [];
  const skip = new Set([...NON_FILTER_KEYS, ...skipKeys]);
  for (const [key, raw] of Object.entries(q)) {
    if (skip.has(key)) continue;
    if (typeof raw !== "string") throw badRequest(`invalid filter for ${key}`);
    if (key === "or" || key === "and" || key === "not") {
      // The query value is the parenthesised list, e.g.
      // ?or=(a.eq.1,b.eq.2) -> raw "(a.eq.1,b.eq.2)"; prefix the
      // keyword to get a full expression. A bare list without parens
      // is also accepted (?or=a.eq.1,b.eq.2).
      const expr = raw.startsWith("(")
        ? `${key}${raw}`
        : /^(or|and|not)\(/s.test(raw)
          ? raw
          : `${key}(${raw})`;
      where.push(logicFilterSql(expr, filterDefs, params));
      continue;
    }
    if (!filterDefs.has(key)) throw badRequest(`unknown filter column: ${key}`);
    const { op, value, negated } = parseFilter(raw);
    const sql = columnFilterSql(filterDefs.get(key)!, op, value, params);
    // `?col=not.<op>.<val>` (PostgREST prefix): negate the whole
    // comparison, including `in`/`is` — `not.is.null` is IS NOT NULL.
    // Validation inside columnFilterSql still runs first, so an
    // invalid value under `not.` is a 400 like any other bad filter.
    where.push(negated ? `NOT (${sql})` : sql);
  }
  return where;
}

/** UUID format (also used for the implicit `id` column in filters). */
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validate a REST filter value (`?col=eq.<val>`) against the column type
 * BEFORE it reaches Postgres. Without this, an invalid literal (e.g.
 * `id=eq.not-a-uuid` or an empty `id=eq.`) makes Postgres throw a
 * 22P02 error that surfaced as a 500; it is a client error (400).
 * `like`/`ilike` values are patterns, so only the non-pattern ops are
 * checked strictly for uuid/integer/real/boolean/timestamp. `in`
 * validates every element; `is` only accepts its four keywords.
 */
export function validateFilterValue(col: ColumnDef, op: string, value: string): void {
  // `in.(a,b,c)`: every element must be valid for the column type.
  // Both `in.a,b` and the PostgREST form `in.(a,b)` are accepted.
  if (op === "in") {
    const parts = splitInValues(value);
    if (parts.length === 0 || parts.length > 100)
      throw badRequest(`invalid filter value for ${col.name}: in needs 1..100 values`);
    for (const p of parts) validateFilterValue(col, "eq", p);
    return;
  }
  if (op === "is") {
    if (!["null", "not_null", "true", "false"].includes(value))
      throw badRequest(
        `invalid filter value for ${col.name}: is only accepts null, not_null, true, false`,
      );
    if ((value === "true" || value === "false") && col.type !== "boolean")
      throw badRequest(`invalid filter value for ${col.name}: is.true/is.false needs a boolean column`);
    return;
  }
  // An empty value is a valid filter for text columns (match empty
  // string) but never valid for the typed columns below — each case
  // rejects it.
  switch (col.type) {
    case "uuid":
      if (!UUID_RE.test(value))
        throw badRequest(`invalid filter value for ${col.name}: ${value} is not a uuid`);
      break;
    case "integer":
      if (!/^-?\d+$/.test(value))
        throw badRequest(`invalid filter value for ${col.name}: ${value} is not an integer`);
      break;
    case "real":
      if (value.trim() === "" || Number.isNaN(Number(value)))
        throw badRequest(`invalid filter value for ${col.name}: ${value} is not a number`);
      break;
    case "boolean":
      if (value !== "true" && value !== "false")
        throw badRequest(`invalid filter value for ${col.name}: ${value} is not a boolean`);
      break;
    case "timestamp":
      if (Number.isNaN(new Date(value).getTime()))
        throw badRequest(`invalid filter value for ${col.name}: ${value} is not a timestamp`);
      break;
    case "numeric":
      if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value.trim()))
        throw badRequest(`invalid filter value for ${col.name}: ${value} is not a number`);
      break;
    case "date": {
      const m = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/);
      if (!m) throw badRequest(`invalid filter value for ${col.name}: ${value} is not a date`);
      const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      if (
        dt.getUTCFullYear() !== Number(m[1]) ||
        dt.getUTCMonth() !== Number(m[2]) - 1 ||
        dt.getUTCDate() !== Number(m[3])
      )
        throw badRequest(`invalid filter value for ${col.name}: ${value} is not a valid date`);
      break;
    }
    case "bigint":
      if (!/^-?\d+$/.test(value))
        throw badRequest(`invalid filter value for ${col.name}: ${value} is not an integer`);
      break;
    case "jsonb":
      if (op !== "like") {
        try {
          JSON.parse(value);
        } catch {
          throw badRequest(`invalid filter value for ${col.name}: not valid JSON`);
        }
      }
      break;
    default:
      break;
  }
}
