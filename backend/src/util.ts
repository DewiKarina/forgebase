import * as crypto from "crypto";

/** Identifiers (table/column names, bucket names, slugs). */
export const IDENT_RE = /^[a-z0-9_]+$/;
export const IDENT_RE_LOOSE = /^[a-zA-Z0-9_]+$/;

/** Project refs are slugs: lowercase alphanumerics + hyphens, e.g. `my-app`. */
export const REF_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function isValidIdent(name: unknown): name is string {
  return typeof name === "string" && IDENT_RE.test(name) && name.length <= 63;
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
    .slice(0, 40);
  return slug || "project";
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
] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export interface ColumnDef {
  name: string;
  type: ColumnType;
  nullable?: boolean;
  primary?: boolean;
}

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
    cols.push({
      name,
      type: type as ColumnType,
      nullable: c.nullable !== false,
      primary: c.primary === true,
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
    case "jsonb":
      return value; // any JSON value
    case "uuid":
      if (
        typeof value !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
      )
        throw badRequest(`column ${col.name} must be a uuid`);
      return value;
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
