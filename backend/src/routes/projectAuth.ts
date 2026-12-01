import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import {
  hashPassword,
  checkPassword,
  signUserToken,
  getProjectByRef,
  requireEndUser,
  requireAdmin,
} from "../auth";
import { badRequest, ApiError } from "../util";

function isEmail(s: unknown): s is string {
  return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

export function registerProjectAuthRoutes(app: FastifyInstance): void {
  // POST /auth/:ref/signup {email,password} -> {user, token} (end-user JWT)
  app.post("/auth/:ref/signup", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const project = await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isEmail(body.email)) throw badRequest("valid email required");
    if (typeof body.password !== "string" || body.password.length < 8)
      throw badRequest("password must be at least 8 characters");
    const existing = await pool.query(
      "SELECT id FROM forge.users WHERE project_ref = $1 AND email = $2",
      [ref, body.email],
    );
    if (existing.rows.length > 0) throw new ApiError(409, "user already exists");
    const hash = await hashPassword(body.password);
    const { rows } = await pool.query(
      "INSERT INTO forge.users (project_ref, email, password_hash) VALUES ($1,$2,$3) RETURNING id, email, created_at",
      [ref, body.email, hash],
    );
    const user = rows[0];
    const token = signUserToken(project, user.id, user.email);
    return reply.code(201).send({
      user: { id: user.id, email: user.email, created_at: user.created_at },
      token,
    });
  });

  // POST /auth/:ref/login {email,password} -> {user, token}
  app.post("/auth/:ref/login", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const project = await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isEmail(body.email) || typeof body.password !== "string")
      throw badRequest("email and password required");
    const { rows } = await pool.query(
      "SELECT id, email, password_hash FROM forge.users WHERE project_ref = $1 AND email = $2",
      [ref, body.email],
    );
    if (rows.length === 0) throw new ApiError(401, "invalid credentials");
    const user = rows[0];
    if (!(await checkPassword(body.password, user.password_hash)))
      throw new ApiError(401, "invalid credentials");
    const token = signUserToken(project, user.id, user.email);
    return reply.send({ user: { id: user.id, email: user.email }, token });
  });

  // GET /auth/:ref/me (end-user JWT) -> {user}
  app.get("/auth/:ref/me", async (req) => {
    const { ref } = req.params as { ref: string };
    const identity = await requireEndUser(req, ref);
    const { rows } = await pool.query(
      "SELECT id, email, created_at FROM forge.users WHERE id = $1 AND project_ref = $2",
      [identity.userId, ref],
    );
    if (rows.length === 0) throw new ApiError(404, "user not found");
    return { user: rows[0] };
  });

  // GET /auth/:ref/users (admin) -> end-user list for the dashboard
  app.get("/auth/:ref/users", async (req) => {
    const { ref } = req.params as { ref: string };
    requireAdmin(req);
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      "SELECT id, email, created_at FROM forge.users WHERE project_ref = $1 ORDER BY created_at DESC",
      [ref],
    );
    return rows;
  });
}
