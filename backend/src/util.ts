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

/** Parse a query filter value `eq.<val>` (also supports ne/gt/gte/lt/lte/like). */
export function parseFilter(raw: string): { op: string; value: string } {
  const m = raw.match(/^(eq|ne|gt|gte|lt|lte|like)\.(.*)$/s);
  if (!m) throw badRequest(`invalid filter value: ${raw}`);
  return { op: m[1], value: m[2] };
}

export const OP_SQL: Record<string, string> = {
  eq: "=",
  ne: "<>",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
  like: "LIKE",
};

/** UUID format (also used for the implicit `id` column in filters). */
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validate a REST filter value (`?col=eq.<val>`) against the column type
 * BEFORE it reaches Postgres. Without this, an invalid literal (e.g.
 * `id=eq.not-a-uuid` or an empty `id=eq.`) makes Postgres throw a
 * 22P02 error that surfaced as a 500; it is a client error (400).
 * `like` values are patterns, so only the non-pattern ops are checked
 * strictly for uuid/integer/real/boolean/timestamp.
 */
export function validateFilterValue(col: ColumnDef, op: string, value: string): void {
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
