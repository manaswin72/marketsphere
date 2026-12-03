import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import cors from "cors";
import express from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import jwt from "jsonwebtoken";
import multer from "multer";
import swaggerUi from "swagger-ui-express";
import { z } from "zod";
import { closeDatabase, initializeDatabase, pool } from "./db.js";

const appDirectory = path.dirname(fileURLToPath(import.meta.url));
const uploadDirectory = path.resolve(appDirectory, "../uploads");
const openApiDocument = JSON.parse(await fs.readFile(path.join(appDirectory, "../openapi.json"), "utf8"));
const roles = ["customer", "seller", "warehouse", "support", "admin"];
const demoMode = process.env.NODE_ENV !== "production";
const jwtSecret = process.env.JWT_SECRET || (demoMode ? "development-only-marketsphere-secret-change-before-deploy" : "");
const paymentSecret = process.env.PAYMENT_WEBHOOK_SECRET || (demoMode ? "dev-payment-webhook-secret" : "");
const shippingSecret = process.env.SHIPPING_WEBHOOK_SECRET || (demoMode ? "dev-shipping-webhook-secret" : "");

if (!jwtSecret) throw new Error("JWT_SECRET must be configured outside development.");

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const respondError = (status, code, message) => { throw new HttpError(status, code, message); };
const parse = (schema, input) => {
  const result = schema.safeParse(input);
  if (!result.success) respondError(400, "VALIDATION_ERROR", result.error.issues[0]?.message || "Invalid input");
  return result.data;
};
const safeUser = (row) => ({ id: row.id, email: row.email, displayName: row.display_name, role: row.role });
const tokenHash = (token) => crypto.createHash("sha256").update(token).digest("hex");

async function issueTokens(user) {
  const accessToken = jwt.sign({ sub: user.id }, jwtSecret, { expiresIn: "15m", issuer: "marketsphere" });
  const refreshToken = crypto.randomBytes(48).toString("base64url");
  await pool.query(
    "INSERT INTO refresh_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '7 days')",
    [user.id, tokenHash(refreshToken)],
  );
  return { accessToken, refreshToken, user: safeUser(user) };
}

function requireAuth(req, _res, next) {
  const header = req.get("authorization") || "";
  const match = header.match(/^Bearer (.+)$/i);
  if (!match) return next(new HttpError(401, "UNAUTHENTICATED", "Sign in to continue"));
  try {
    const claims = jwt.verify(match[1], jwtSecret, { issuer: "marketsphere" });
    req.authUserId = claims.sub;
    return next();
  } catch {
    return next(new HttpError(401, "INVALID_TOKEN", "Your session has expired; sign in again"));
  }
}

const loadUser = asyncRoute(async (req, _res, next) => {
  const result = await pool.query(
    "SELECT id, email, display_name, role FROM users WHERE id = $1 AND status = 'active'",
    [req.authUserId],
  );
  if (!result.rowCount) return next(new HttpError(401, "ACCOUNT_UNAVAILABLE", "This account is unavailable"));
  req.user = result.rows[0];
  next();
});

const requireRole = (...allowed) => (req, _res, next) => {
  if (!allowed.includes(req.user.role)) return next(new HttpError(403, "FORBIDDEN", "You do not have permission to perform this action"));
  next();
};

async function sellerForUser(userId, client = pool) {
  const result = await client.query("SELECT * FROM sellers WHERE user_id = $1", [userId]);
  return result.rows[0] || null;
}

const requireActiveSeller = asyncRoute(async (req, _res, next) => {
  const seller = await sellerForUser(req.user.id);
  if (!seller || seller.status !== "active") return next(new HttpError(403, "SELLER_NOT_ACTIVE", "An approved seller account is required"));
  req.seller = seller;
  next();
});

function verifySignature(rawBody, signature, secret) {
  if (!signature || !secret) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody || Buffer.alloc(0)).digest("hex");
  const provided = signature.replace(/^sha256=/i, "");
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  return expectedBuffer.length === providedBuffer.length && crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

async function withTransaction(handler) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await handler(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function audit(client, actorId, action, entityType, entityId, details = {}) {
  await client.query(
    "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, details) VALUES ($1, $2, $3, $4, $5)",
    [actorId || null, action, entityType, String(entityId), JSON.stringify(details)],
  );
}

await fs.mkdir(uploadDirectory, { recursive: true });
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", Number(process.env.TRUST_PROXY) || 0);
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(cors({
  origin: process.env.WEB_ORIGIN || (demoMode ? ["http://localhost:3000", "http://localhost:3001"] : false),
  credentials: true,
}));
app.use((req, res, next) => {
  req.id = req.get("x-request-id") || crypto.randomUUID();
  res.set("x-request-id", req.id);
  res.set("cache-control", "no-store");
  next();
});
app.use(express.json({
  limit: "1mb",
  verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); },
}));
app.use("/uploads", express.static(uploadDirectory, { maxAge: "1d", immutable: false }));
app.get("/openapi.json", (_req, res) => res.json(openApiDocument));
app.use("/docs", swaggerUi.serve, swaggerUi.setup(openApiDocument));

const api = express.Router();
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
const checkoutLimiter = rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
const passwordSchema = z.string().min(10).max(128);

api.get("/health", (_req, res) => res.json({ status: "ok", service: "marketsphere-api" }));
app.get("/health", (_req, res) => res.json({ status: "ok", service: "marketsphere-api" }));
api.get("/ready", asyncRoute(async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ status: "ready", database: "connected" });
}));

api.post("/auth/register", loginLimiter, asyncRoute(async (req, res) => {
  const input = parse(z.object({
    email: z.string().email().max(254).transform((value) => value.toLowerCase()),
    password: passwordSchema,
    displayName: z.string().trim().min(2).max(80),
  }), req.body);
  const passwordHash = await bcrypt.hash(input.password, 12);
  let user;
  try {
    const result = await pool.query(
      "INSERT INTO users (email, password_hash, display_name, role) VALUES ($1, $2, $3, 'customer') RETURNING id, email, display_name, role",
      [input.email, passwordHash, input.displayName],
    );
    user = result.rows[0];
  } catch (error) {
    if (error.code === "23505") return respondError(409, "EMAIL_IN_USE", "An account with this email already exists");
    throw error;
  }
  res.status(201).json(await issueTokens(user));
}));

api.post("/auth/login", loginLimiter, asyncRoute(async (req, res) => {
  const input = parse(z.object({ email: z.string().email().transform((value) => value.toLowerCase()), password: z.string().min(1).max(128) }), req.body);
  const result = await pool.query("SELECT * FROM users WHERE email = $1 AND status = 'active'", [input.email]);
  if (!result.rowCount || !(await bcrypt.compare(input.password, result.rows[0].password_hash))) {
    return respondError(401, "INVALID_CREDENTIALS", "Email or password is incorrect");
  }
  res.json(await issueTokens(result.rows[0]));
}));

api.post("/auth/refresh", asyncRoute(async (req, res) => {
  const input = parse(z.object({ refreshToken: z.string().min(32) }), req.body);
  const oldHash = tokenHash(input.refreshToken);
  const sessionResult = await pool.query(
    `UPDATE refresh_sessions SET revoked_at = now()
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
     RETURNING user_id`,
    [oldHash],
  );
  if (!sessionResult.rowCount) return respondError(401, "INVALID_REFRESH_TOKEN", "Refresh token is invalid or expired");
  const userResult = await pool.query("SELECT id, email, display_name, role FROM users WHERE id = $1 AND status = 'active'", [sessionResult.rows[0].user_id]);
  if (!userResult.rowCount) return respondError(401, "ACCOUNT_UNAVAILABLE", "This account is unavailable");
  res.json(await issueTokens(userResult.rows[0]));
}));

api.post("/auth/logout", asyncRoute(async (req, res) => {
  const input = parse(z.object({ refreshToken: z.string().min(32) }), req.body);
  await pool.query("UPDATE refresh_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL", [tokenHash(input.refreshToken)]);
  res.status(204).end();
}));

api.get("/auth/me", requireAuth, loadUser, (req, res) => res.json({ user: safeUser(req.user) }));

api.get("/products", asyncRoute(async (req, res) => {
  const query = parse(z.object({
    q: z.string().trim().max(100).default(""),
    category: z.string().trim().max(60).default(""),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }), req.query);
  const values = [query.q ? `%${query.q}%` : "%", query.category || "%"];
  const where = "p.status = 'active' AND p.name ILIKE $1 AND p.category ILIKE $2";
  const count = await pool.query(`SELECT count(DISTINCT p.id)::int AS total FROM products p WHERE ${where}`, values);
  const result = await pool.query(
    `SELECT p.id, p.name, p.description, p.category, p.image_url AS "imageUrl",
            s.id AS "sellerId", s.display_name AS seller, k.primary_sku AS "skuId",
            k.sku_code AS "skuCode", COALESCE(k.price_cents, 0)::int AS "priceCents",
            COALESCE(k.stock, 0)::int AS stock, COALESCE(r.rating, 0)::float AS rating
     FROM products p JOIN sellers s ON s.id = p.seller_id
     LEFT JOIN (
       SELECT product_id, (array_agg(id ORDER BY price_cents, id))[1] AS primary_sku,
              (array_agg(sku_code ORDER BY price_cents, id))[1] AS sku_code,
              min(price_cents) AS price_cents, sum(available_quantity) AS stock
       FROM skus GROUP BY product_id
     ) k ON k.product_id = p.id
     LEFT JOIN (
       SELECT product_id, avg(rating) AS rating FROM reviews GROUP BY product_id
     ) r ON r.product_id = p.id
     WHERE ${where}
     ORDER BY p.created_at DESC
     LIMIT $3 OFFSET $4`,
    [...values, query.limit, (query.page - 1) * query.limit],
  );
  res.json({ data: result.rows, pagination: { page: query.page, limit: query.limit, total: count.rows[0].total } });
}));

api.get("/products/:productId", asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT p.id, p.name, p.description, p.category, p.image_url AS "imageUrl", s.display_name AS seller,
            COALESCE(json_agg(json_build_object(
              'id', k.id, 'skuCode', k.sku_code, 'variant', k.variant, 'priceCents', k.price_cents,
              'stock', k.available_quantity
            )) FILTER (WHERE k.id IS NOT NULL), '[]'::json) AS skus
     FROM products p JOIN sellers s ON s.id = p.seller_id
     LEFT JOIN skus k ON k.product_id = p.id
     WHERE p.id = $1 AND p.status = 'active'
     GROUP BY p.id, s.display_name`,
    [req.params.productId],
  );
  if (!result.rowCount) return respondError(404, "NOT_FOUND", "Product not found");
  const reviews = await pool.query(
    `SELECT r.rating, r.body, r.created_at AS "createdAt", u.display_name AS customer
     FROM reviews r JOIN users u ON u.id = r.customer_id
     WHERE r.product_id = $1 ORDER BY r.created_at DESC LIMIT 50`,
    [req.params.productId],
  );
  res.json({ ...result.rows[0], reviews: reviews.rows });
}));

api.post("/seller/applications", requireAuth, loadUser, asyncRoute(async (req, res) => {
  const input = parse(z.object({ storeName: z.string().trim().min(2).max(100) }), req.body);
  const result = await pool.query(
    `INSERT INTO sellers (user_id, display_name, status)
     VALUES ($1, $2, 'pending')
     ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
     RETURNING id, display_name AS "displayName", status`,
    [req.user.id, input.storeName],
  );
  res.status(201).json(result.rows[0]);
}));

api.get("/seller/dashboard", requireAuth, loadUser, requireRole("seller", "admin"), requireActiveSeller, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT (SELECT count(*)::int FROM products WHERE seller_id = $1) AS products,
            (SELECT COALESCE(sum(k.available_quantity), 0)::int FROM skus k
             JOIN products p ON p.id = k.product_id WHERE p.seller_id = $1) AS "unitsInStock",
            (SELECT count(DISTINCT oi.order_id)::int FROM order_items oi WHERE oi.seller_id = $1) AS orders,
            (SELECT COALESCE(sum(oi.quantity * oi.unit_price_cents), 0)::int
             FROM order_items oi JOIN orders o ON o.id = oi.order_id
             WHERE oi.seller_id = $1 AND o.payment_status = 'paid') AS "grossSalesCents"`,
    [req.seller.id],
  );
  res.json({ ...result.rows[0], commissionRate: Number(req.seller.commission_rate) });
}));

api.get("/seller/products", requireAuth, loadUser, requireRole("seller", "admin"), requireActiveSeller, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT p.id, p.name, p.description, p.category, p.status,
            json_agg(json_build_object('id', k.id, 'skuCode', k.sku_code, 'priceCents', k.price_cents,
              'stock', k.available_quantity, 'variant', k.variant)) AS skus
     FROM products p LEFT JOIN skus k ON k.product_id = p.id
     WHERE p.seller_id = $1 GROUP BY p.id ORDER BY p.created_at DESC`,
    [req.seller.id],
  );
  res.json({ data: result.rows });
}));

api.post("/seller/products", requireAuth, loadUser, requireRole("seller", "admin"), requireActiveSeller, asyncRoute(async (req, res) => {
  const input = parse(z.object({
    name: z.string().trim().min(2).max(160),
    description: z.string().max(3000).default(""),
    category: z.string().trim().min(2).max(60),
    imageUrl: z.string().url().max(500).optional(),
    skus: z.array(z.object({
      skuCode: z.string().trim().min(2).max(80),
      priceCents: z.number().int().min(0).max(100000000),
      quantity: z.number().int().min(0).max(100000),
      variant: z.record(z.string().max(80)).default({}),
    })).min(1).max(30),
  }), req.body);
  const product = await withTransaction(async (client) => {
    const result = await client.query(
      `INSERT INTO products (seller_id, name, description, category, image_url)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [req.seller.id, input.name, input.description, input.category, input.imageUrl || null],
    );
    for (const sku of input.skus) {
      await client.query(
        `INSERT INTO skus (product_id, sku_code, price_cents, available_quantity, variant)
         VALUES ($1, $2, $3, $4, $5)`,
        [result.rows[0].id, sku.skuCode, sku.priceCents, sku.quantity, JSON.stringify(sku.variant)],
      );
    }
    await audit(client, req.user.id, "product.created", "product", result.rows[0].id);
    return result.rows[0];
  });
  res.status(201).json({ id: product.id });
}));

api.patch("/seller/products/:productId", requireAuth, loadUser, requireRole("seller", "admin"), requireActiveSeller, asyncRoute(async (req, res) => {
  const input = parse(z.object({
    name: z.string().trim().min(2).max(160).optional(),
    description: z.string().max(3000).optional(),
    category: z.string().trim().min(2).max(60).optional(),
    status: z.enum(["active", "draft", "archived"]).optional(),
  }).refine((value) => Object.keys(value).length > 0), req.body);
  const result = await pool.query(
    `UPDATE products SET
      name = COALESCE($3, name), description = COALESCE($4, description),
      category = COALESCE($5, category), status = COALESCE($6, status)
     WHERE id = $1 AND seller_id = $2 RETURNING id, name, category, status`,
    [req.params.productId, req.seller.id, input.name || null, input.description ?? null, input.category || null, input.status || null],
  );
  if (!result.rowCount) return respondError(404, "NOT_FOUND", "Product not found");
  res.json(result.rows[0]);
}));

api.get("/seller/inventory", requireAuth, loadUser, requireRole("seller", "admin"), requireActiveSeller, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT k.id AS "skuId", k.sku_code AS "skuCode", k.variant, k.price_cents AS "priceCents",
            k.available_quantity AS available, k.reserved_quantity AS reserved, p.id AS "productId", p.name AS product
     FROM skus k JOIN products p ON p.id = k.product_id
     WHERE p.seller_id = $1 ORDER BY p.name, k.sku_code`,
    [req.seller.id],
  );
  res.json({ data: result.rows });
}));

api.post("/seller/inventory/:skuId/adjust", requireAuth, loadUser, requireRole("seller", "warehouse", "admin"), asyncRoute(async (req, res) => {
  const input = parse(z.object({ delta: z.number().int().min(-100000).max(100000).refine((value) => value !== 0), reason: z.string().trim().min(3).max(120) }), req.body);
  const key = req.get("idempotency-key");
  if (!key || key.length > 200) return respondError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide a valid Idempotency-Key header");
  const seller = req.user.role === "seller" ? await sellerForUser(req.user.id) : null;
  if (req.user.role === "seller" && (!seller || seller.status !== "active")) return respondError(403, "SELLER_NOT_ACTIVE", "An approved seller account is required");
  const outcome = await withTransaction(async (client) => {
    const previous = await client.query("SELECT id FROM inventory_movements WHERE idempotency_key = $1", [key]);
    if (previous.rowCount) return { duplicate: true };
    const updated = await client.query(
      `UPDATE skus k SET available_quantity = available_quantity + $2, updated_at = now()
       WHERE k.id = $1 AND available_quantity + $2 >= 0
         AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM products p WHERE p.id = k.product_id AND p.seller_id = $3))
       RETURNING id, available_quantity`,
      [req.params.skuId, input.delta, seller?.id || null],
    );
    if (!updated.rowCount) return respondError(409, "STOCK_ADJUSTMENT_REJECTED", "SKU is unavailable or the adjustment would make stock negative");
    await client.query(
      "INSERT INTO inventory_movements (sku_id, actor_id, delta, reason, idempotency_key) VALUES ($1, $2, $3, $4, $5)",
      [req.params.skuId, req.user.id, input.delta, input.reason, key],
    );
    await audit(client, req.user.id, "inventory.adjusted", "sku", req.params.skuId, input);
    return { duplicate: false, available: updated.rows[0].available_quantity };
  });
  res.json(outcome);
}));

api.get("/cart", requireAuth, loadUser, requireRole("customer"), asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT k.id AS "skuId", k.sku_code AS "skuCode", k.price_cents AS "priceCents",
            k.available_quantity AS stock, ci.quantity, p.id AS "productId", p.name, p.category,
            p.image_url AS "imageUrl", s.display_name AS seller
     FROM carts c JOIN cart_items ci ON ci.cart_id = c.id
     JOIN skus k ON k.id = ci.sku_id JOIN products p ON p.id = k.product_id
     JOIN sellers s ON s.id = p.seller_id
     WHERE c.customer_id = $1 ORDER BY p.name`,
    [req.user.id],
  );
  const subtotalCents = result.rows.reduce((sum, item) => sum + item.priceCents * item.quantity, 0);
  res.json({ items: result.rows, subtotalCents });
}));

api.put("/cart/items", requireAuth, loadUser, requireRole("customer"), asyncRoute(async (req, res) => {
  const input = parse(z.object({ skuId: z.string().uuid(), quantity: z.number().int().min(1).max(50) }), req.body);
  const available = await pool.query("SELECT available_quantity FROM skus WHERE id = $1", [input.skuId]);
  if (!available.rowCount) return respondError(404, "NOT_FOUND", "SKU not found");
  if (input.quantity > available.rows[0].available_quantity) return respondError(409, "INSUFFICIENT_STOCK", "Requested quantity exceeds available stock");
  const result = await pool.query(
    `INSERT INTO carts (customer_id) VALUES ($1)
     ON CONFLICT (customer_id) DO UPDATE SET updated_at = now() RETURNING id`,
    [req.user.id],
  );
  await pool.query(
    `INSERT INTO cart_items (cart_id, sku_id, quantity) VALUES ($1, $2, $3)
     ON CONFLICT (cart_id, sku_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
    [result.rows[0].id, input.skuId, input.quantity],
  );
  res.status(200).json({ skuId: input.skuId, quantity: input.quantity });
}));

api.delete("/cart/items/:skuId", requireAuth, loadUser, requireRole("customer"), asyncRoute(async (req, res) => {
  await pool.query(
    `DELETE FROM cart_items ci USING carts c
     WHERE ci.cart_id = c.id AND c.customer_id = $1 AND ci.sku_id = $2`,
    [req.user.id, req.params.skuId],
  );
  res.status(204).end();
}));

api.post("/reservations", requireAuth, loadUser, requireRole("customer"), asyncRoute(async (req, res) => {
  const input = parse(z.object({ skuId: z.string().uuid(), quantity: z.number().int().min(1).max(50) }), req.body);
  const key = req.get("idempotency-key");
  if (!key || key.length > 200) return respondError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide a valid Idempotency-Key header");
  const reservation = await withTransaction(async (client) => {
    const existing = await client.query("SELECT * FROM stock_reservations WHERE idempotency_key = $1", [key]);
    if (existing.rowCount) {
      if (existing.rows[0].customer_id !== req.user.id) return respondError(409, "IDEMPOTENCY_CONFLICT", "This key was used by another customer");
      return existing.rows[0];
    }
    const stock = await client.query(
      "UPDATE skus SET available_quantity = available_quantity - $2, reserved_quantity = reserved_quantity + $2 WHERE id = $1 AND available_quantity >= $2 RETURNING id",
      [input.skuId, input.quantity],
    );
    if (!stock.rowCount) return respondError(409, "INSUFFICIENT_STOCK", "SKU is unavailable or stock is insufficient");
    const result = await client.query(
      `INSERT INTO stock_reservations (sku_id, customer_id, quantity, status, idempotency_key, expires_at)
       VALUES ($1, $2, $3, 'reserved', $4, now() + interval '15 minutes') RETURNING *`,
      [input.skuId, req.user.id, input.quantity, key],
    );
    await client.query(
      "INSERT INTO inventory_movements (sku_id, actor_id, delta, reason, idempotency_key) VALUES ($1, $2, $3, 'checkout reservation', $4)",
      [input.skuId, req.user.id, -input.quantity, `reserve:${key}`],
    );
    return result.rows[0];
  });
  res.status(201).json({
    id: reservation.id, skuId: reservation.sku_id, quantity: reservation.quantity,
    status: reservation.status, expiresAt: reservation.expires_at,
  });
}));

api.post("/reservations/:reservationId/release", requireAuth, loadUser, asyncRoute(async (req, res) => {
  const result = await withTransaction(async (client) => {
    const reservationResult = await client.query("SELECT * FROM stock_reservations WHERE id = $1 FOR UPDATE", [req.params.reservationId]);
    if (!reservationResult.rowCount) return respondError(404, "NOT_FOUND", "Reservation not found");
    const reservation = reservationResult.rows[0];
    if (reservation.customer_id !== req.user.id && !["admin", "warehouse"].includes(req.user.role)) {
      return respondError(403, "FORBIDDEN", "You cannot release this reservation");
    }
    if (reservation.status !== "reserved") return { status: reservation.status };
    await client.query("UPDATE stock_reservations SET status = 'released' WHERE id = $1", [reservation.id]);
    await client.query(
      "UPDATE skus SET available_quantity = available_quantity + $2, reserved_quantity = reserved_quantity - $2 WHERE id = $1",
      [reservation.sku_id, reservation.quantity],
    );
    await client.query(
      "INSERT INTO inventory_movements (sku_id, actor_id, delta, reason) VALUES ($1, $2, $3, 'reservation released')",
      [reservation.sku_id, req.user.id, reservation.quantity],
    );
    return { status: "released" };
  });
  res.json(result);
}));

api.post("/promotions/validate", requireAuth, loadUser, asyncRoute(async (req, res) => {
  const input = parse(z.object({ code: z.string().trim().min(2).max(40).transform((value) => value.toUpperCase()) }), req.body);
  const result = await pool.query(
    `SELECT code, discount_percent AS "discountPercent", ends_at AS "endsAt"
     FROM promotions WHERE code = $1 AND active AND starts_at <= now()
       AND (ends_at IS NULL OR ends_at > now())
       AND (max_redemptions IS NULL OR redemption_count < max_redemptions)`,
    [input.code],
  );
  if (!result.rowCount) return respondError(404, "PROMOTION_INVALID", "Promotion code is invalid or expired");
  res.json(result.rows[0]);
}));

api.post("/checkout", requireAuth, loadUser, requireRole("customer"), checkoutLimiter, asyncRoute(async (req, res) => {
  const input = parse(z.object({ promotionCode: z.string().trim().max(40).optional() }).default({}), req.body || {});
  const idempotencyKey = req.get("idempotency-key");
  if (!idempotencyKey || idempotencyKey.length > 200) return respondError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide a valid Idempotency-Key header");
  const order = await withTransaction(async (client) => {
    const cached = await client.query(
      "SELECT response FROM idempotency_keys WHERE user_id = $1 AND key = $2",
      [req.user.id, idempotencyKey],
    );
    if (cached.rowCount) return cached.rows[0].response;
    const cart = await client.query(
      `SELECT ci.quantity, k.id AS sku_id, k.sku_code, k.price_cents, k.available_quantity,
              p.id AS product_id, p.name AS product_name, p.seller_id
       FROM carts c JOIN cart_items ci ON ci.cart_id = c.id
       JOIN skus k ON k.id = ci.sku_id JOIN products p ON p.id = k.product_id
       WHERE c.customer_id = $1 AND p.status = 'active'
       ORDER BY k.id FOR UPDATE OF k, ci`,
      [req.user.id],
    );
    if (!cart.rowCount) return respondError(400, "CART_EMPTY", "Add products to your cart before checkout");
    let subtotal = 0;
    for (const item of cart.rows) {
      if (item.available_quantity < item.quantity) return respondError(409, "INSUFFICIENT_STOCK", `${item.product_name} no longer has enough stock`);
      subtotal += item.price_cents * item.quantity;
    }
    let discount = 0;
    let promotionCode = null;
    if (input.promotionCode) {
      const promo = await client.query(
        `SELECT * FROM promotions WHERE code = $1 AND active AND starts_at <= now()
          AND (ends_at IS NULL OR ends_at > now())
          AND (max_redemptions IS NULL OR redemption_count < max_redemptions) FOR UPDATE`,
        [input.promotionCode.toUpperCase()],
      );
      if (!promo.rowCount) return respondError(400, "PROMOTION_INVALID", "Promotion code is invalid or expired");
      promotionCode = promo.rows[0].code;
      discount = Math.floor(subtotal * Number(promo.rows[0].discount_percent) / 100);
      await client.query("UPDATE promotions SET redemption_count = redemption_count + 1 WHERE id = $1", [promo.rows[0].id]);
    }
    const total = subtotal - discount;
    const orderResult = await client.query(
      `INSERT INTO orders (customer_id, status, subtotal_cents, discount_cents, total_cents, promotion_code, payment_status)
       VALUES ($1, 'processing', $2, $3, $4, $5, 'paid') RETURNING id, status, subtotal_cents, discount_cents, total_cents, created_at`,
      [req.user.id, subtotal, discount, total, promotionCode],
    );
    const orderRow = orderResult.rows[0];
    for (const item of cart.rows) {
      await client.query(
        `UPDATE skus SET available_quantity = available_quantity - $2, updated_at = now()
         WHERE id = $1 AND available_quantity >= $2`,
        [item.sku_id, item.quantity],
      );
      await client.query(
        `INSERT INTO order_items (order_id, sku_id, seller_id, product_name, sku_code, quantity, unit_price_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [orderRow.id, item.sku_id, item.seller_id, item.product_name, item.sku_code, item.quantity, item.price_cents],
      );
      await client.query(
        "INSERT INTO inventory_movements (sku_id, actor_id, delta, reason, idempotency_key) VALUES ($1, $2, $3, 'sandbox checkout', $4)",
        [item.sku_id, req.user.id, -item.quantity, `checkout:${orderRow.id}:${item.sku_id}`],
      );
    }
    const trackingNumber = `MS-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
    await client.query(
      "INSERT INTO shipments (order_id, tracking_number) VALUES ($1, $2)",
      [orderRow.id, trackingNumber],
    );
    await client.query(
      "INSERT INTO payment_events (provider_event_id, provider, order_id, event_type) VALUES ($1, 'sandbox', $2, 'payment.succeeded')",
      [`sandbox:${orderRow.id}`, orderRow.id],
    );
    await client.query(
      "INSERT INTO email_outbox (recipient, subject, body) VALUES ($1, $2, $3)",
      [req.user.email, "MarketSphere order confirmed", `Order ${orderRow.id} was paid in the local sandbox. Tracking: ${trackingNumber}`],
    );
    await client.query("DELETE FROM cart_items WHERE cart_id IN (SELECT id FROM carts WHERE customer_id = $1)", [req.user.id]);
    await audit(client, req.user.id, "order.created", "order", orderRow.id, { totalCents: total });
    const response = {
      id: orderRow.id, status: orderRow.status, subtotalCents: subtotal,
      discountCents: discount, totalCents: total, promotionCode, trackingNumber,
      paymentProvider: "sandbox", createdAt: orderRow.created_at,
    };
    await client.query(
      "INSERT INTO idempotency_keys (user_id, key, response) VALUES ($1, $2, $3)",
      [req.user.id, idempotencyKey, JSON.stringify(response)],
    );
    return response;
  });
  res.status(201).json(order);
}));

api.get("/orders", requireAuth, loadUser, asyncRoute(async (req, res) => {
  let result;
  if (["admin", "support"].includes(req.user.role)) {
    result = await pool.query(
      `SELECT o.id, o.status, o.total_cents AS "totalCents", o.created_at AS "createdAt",
              sh.tracking_number AS "trackingNumber", u.display_name AS customer
       FROM orders o JOIN users u ON u.id = o.customer_id
       LEFT JOIN shipments sh ON sh.order_id = o.id ORDER BY o.created_at DESC LIMIT 100`,
    );
  } else if (req.user.role === "seller") {
    const seller = await sellerForUser(req.user.id);
    result = await pool.query(
      `SELECT DISTINCT o.id, o.status, o.total_cents AS "totalCents", o.created_at AS "createdAt",
              sh.tracking_number AS "trackingNumber"
       FROM orders o JOIN order_items oi ON oi.order_id = o.id
       LEFT JOIN shipments sh ON sh.order_id = o.id WHERE oi.seller_id = $1 ORDER BY o.created_at DESC LIMIT 100`,
      [seller?.id],
    );
  } else {
    result = await pool.query(
      `SELECT o.id, o.status, o.total_cents AS "totalCents", o.created_at AS "createdAt",
              sh.tracking_number AS "trackingNumber"
       FROM orders o LEFT JOIN shipments sh ON sh.order_id = o.id
       WHERE o.customer_id = $1 ORDER BY o.created_at DESC LIMIT 100`,
      [req.user.id],
    );
  }
  res.json({ data: result.rows });
}));

api.get("/orders/:orderId", requireAuth, loadUser, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT o.id, o.customer_id, o.status, o.subtotal_cents AS "subtotalCents",
            o.discount_cents AS "discountCents", o.total_cents AS "totalCents",
            o.payment_status AS "paymentStatus", o.created_at AS "createdAt",
            sh.tracking_number AS "trackingNumber", sh.status AS "shippingStatus",
            json_agg(json_build_object('product', oi.product_name, 'skuCode', oi.sku_code,
              'quantity', oi.quantity, 'unitPriceCents', oi.unit_price_cents, 'sellerId', oi.seller_id))
              FILTER (WHERE oi.id IS NOT NULL) AS items
     FROM orders o LEFT JOIN shipments sh ON sh.order_id = o.id
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE o.id = $1 GROUP BY o.id, sh.tracking_number, sh.status`,
    [req.params.orderId],
  );
  if (!result.rowCount) return respondError(404, "NOT_FOUND", "Order not found");
  const order = result.rows[0];
  const isOwner = order.customer_id === req.user.id;
  const seller = req.user.role === "seller" ? await sellerForUser(req.user.id) : null;
  const isSeller = seller && order.items.some((item) => item.sellerId === seller.id);
  if (!isOwner && !isSeller && !["admin", "support", "warehouse"].includes(req.user.role)) {
    return respondError(404, "NOT_FOUND", "Order not found");
  }
  delete order.customer_id;
  res.json(order);
}));

api.post("/returns", requireAuth, loadUser, requireRole("customer"), asyncRoute(async (req, res) => {
  const input = parse(z.object({ orderId: z.string().uuid(), reason: z.string().trim().min(5).max(500) }), req.body);
  const result = await pool.query(
    `INSERT INTO returns (order_id, customer_id, reason)
     SELECT id, customer_id, $3 FROM orders
     WHERE id = $1 AND customer_id = $2 AND status IN ('processing','shipped','delivered')
     RETURNING id, order_id AS "orderId", status, reason, created_at AS "createdAt"`,
    [input.orderId, req.user.id, input.reason],
  );
  if (!result.rowCount) return respondError(409, "RETURN_NOT_ALLOWED", "Order is unavailable or cannot be returned");
  res.status(201).json(result.rows[0]);
}));

api.get("/returns", requireAuth, loadUser, requireRole("support", "admin"), asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT r.id, r.order_id AS "orderId", r.reason, r.status, r.refund_cents AS "refundCents",
            r.created_at AS "createdAt", u.email AS customer
     FROM returns r JOIN users u ON u.id = r.customer_id ORDER BY r.created_at DESC LIMIT 100`,
  );
  res.json({ data: result.rows });
}));

api.patch("/returns/:returnId", requireAuth, loadUser, requireRole("support", "admin"), asyncRoute(async (req, res) => {
  const input = parse(z.object({ status: z.enum(["approved", "rejected"]) }), req.body);
  const result = await withTransaction(async (client) => {
    const row = await client.query(
      `SELECT r.*, o.total_cents FROM returns r JOIN orders o ON o.id = r.order_id
       WHERE r.id = $1 FOR UPDATE OF r, o`,
      [req.params.returnId],
    );
    if (!row.rowCount) return respondError(404, "NOT_FOUND", "Return request not found");
    if (row.rows[0].status !== "requested") return respondError(409, "INVALID_STATE", "Return request has already been processed");
    const approved = input.status === "approved";
    if (approved) {
      const orderItems = await client.query("SELECT sku_id, quantity FROM order_items WHERE order_id = $1", [row.rows[0].order_id]);
      for (const item of orderItems.rows) {
        await client.query(
          "UPDATE skus SET available_quantity = available_quantity + $2 WHERE id = $1",
          [item.sku_id, item.quantity],
        );
        await client.query(
          "INSERT INTO inventory_movements (sku_id, actor_id, delta, reason) VALUES ($1, $2, $3, 'approved return restock')",
          [item.sku_id, req.user.id, item.quantity],
        );
      }
      await client.query(
        `INSERT INTO payment_events (provider_event_id, provider, order_id, event_type)
         VALUES ($1, 'sandbox', $2, 'refund.succeeded') ON CONFLICT DO NOTHING`,
        [`refund:${row.rows[0].id}`, row.rows[0].order_id],
      );
      await client.query(
        "UPDATE orders SET status = 'refunded', payment_status = 'refunded', updated_at = now() WHERE id = $1",
        [row.rows[0].order_id],
      );
    }
    const updated = await client.query(
      `UPDATE returns SET status = $2, refund_cents = $3, updated_at = now()
       WHERE id = $1 RETURNING id, status, refund_cents AS "refundCents"`,
      [req.params.returnId, approved ? "refunded" : "rejected", approved ? row.rows[0].total_cents : 0],
    );
    await audit(client, req.user.id, `return.${input.status}`, "return", req.params.returnId);
    return updated.rows[0];
  });
  res.json(result);
}));

api.post("/reviews", requireAuth, loadUser, requireRole("customer"), asyncRoute(async (req, res) => {
  const input = parse(z.object({
    productId: z.string().uuid(),
    orderId: z.string().uuid(),
    rating: z.number().int().min(1).max(5),
    body: z.string().max(1000).default(""),
  }), req.body);
  const eligible = await pool.query(
    `SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id
     WHERE o.id = $1 AND o.customer_id = $2 AND o.status = 'delivered' AND oi.sku_id IN
       (SELECT id FROM skus WHERE product_id = $3)`,
    [input.orderId, req.user.id, input.productId],
  );
  if (!eligible.rowCount) return respondError(403, "PURCHASE_REQUIRED", "A delivered purchase is required to review this product");
  const result = await pool.query(
    `INSERT INTO reviews (customer_id, product_id, order_id, rating, body)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, rating, body`,
    [req.user.id, input.productId, input.orderId, input.rating, input.body],
  );
  res.status(201).json(result.rows[0]);
}));

api.get("/warehouse/orders", requireAuth, loadUser, requireRole("warehouse", "admin"), asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT o.id, o.status, o.total_cents AS "totalCents", o.created_at AS "createdAt",
            s.tracking_number AS "trackingNumber", s.status AS "shippingStatus",
            json_agg(json_build_object('product', oi.product_name, 'quantity', oi.quantity)) AS items
     FROM orders o JOIN order_items oi ON oi.order_id = o.id
     LEFT JOIN shipments s ON s.order_id = o.id
     WHERE o.status IN ('processing','shipped')
     GROUP BY o.id, s.tracking_number, s.status ORDER BY o.created_at`,
  );
  res.json({ data: result.rows });
}));

api.get("/warehouse/inventory", requireAuth, loadUser, requireRole("warehouse", "admin"), asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT k.id AS "skuId", k.sku_code AS "skuCode", k.available_quantity AS available,
            k.reserved_quantity AS reserved, p.name AS product, s.display_name AS seller
     FROM skus k JOIN products p ON p.id = k.product_id JOIN sellers s ON s.id = p.seller_id
     ORDER BY p.name, k.sku_code LIMIT 500`,
  );
  res.json({ data: result.rows });
}));

api.patch("/warehouse/orders/:orderId/status", requireAuth, loadUser, requireRole("warehouse", "admin"), asyncRoute(async (req, res) => {
  const input = parse(z.object({ status: z.enum(["shipped", "delivered"]) }), req.body);
  const result = await withTransaction(async (client) => {
    const updated = await client.query(
      `UPDATE orders SET status = $2, updated_at = now()
       WHERE id = $1 AND status = $3 RETURNING id, status`,
      [req.params.orderId, input.status, input.status === "shipped" ? "processing" : "shipped"],
    );
    if (!updated.rowCount) return respondError(409, "INVALID_STATE", "Order is missing or cannot transition to this state");
    await client.query(
      "UPDATE shipments SET status = $2, updated_at = now() WHERE order_id = $1",
      [req.params.orderId, input.status === "delivered" ? "delivered" : "in_transit"],
    );
    await audit(client, req.user.id, `order.${input.status}`, "order", req.params.orderId);
    return updated.rows[0];
  });
  res.json(result);
}));

api.post("/support/tickets", requireAuth, loadUser, requireRole("customer"), asyncRoute(async (req, res) => {
  const input = parse(z.object({
    orderId: z.string().uuid().optional(),
    subject: z.string().trim().min(4).max(120),
    body: z.string().trim().min(10).max(3000),
  }), req.body);
  if (input.orderId) {
    const owned = await pool.query("SELECT 1 FROM orders WHERE id = $1 AND customer_id = $2", [input.orderId, req.user.id]);
    if (!owned.rowCount) return respondError(404, "NOT_FOUND", "Order not found");
  }
  const result = await pool.query(
    `INSERT INTO support_tickets (customer_id, order_id, subject, body)
     VALUES ($1, $2, $3, $4) RETURNING id, status, created_at AS "createdAt"`,
    [req.user.id, input.orderId || null, input.subject, input.body],
  );
  res.status(201).json(result.rows[0]);
}));

api.get("/support/tickets", requireAuth, loadUser, requireRole("support", "admin"), asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT t.id, t.order_id AS "orderId", t.subject, t.body, t.status, t.created_at AS "createdAt",
            u.email AS customer
     FROM support_tickets t JOIN users u ON u.id = t.customer_id
     ORDER BY t.created_at DESC LIMIT 100`,
  );
  res.json({ data: result.rows });
}));

api.patch("/support/tickets/:ticketId", requireAuth, loadUser, requireRole("support", "admin"), asyncRoute(async (req, res) => {
  const input = parse(z.object({ status: z.enum(["in_progress", "resolved"]) }), req.body);
  const result = await pool.query(
    `UPDATE support_tickets SET status = $2, assigned_to = $3
     WHERE id = $1 AND status <> 'resolved' RETURNING id, status`,
    [req.params.ticketId, input.status, req.user.id],
  );
  if (!result.rowCount) return respondError(404, "NOT_FOUND", "Open support ticket not found");
  res.json(result.rows[0]);
}));

api.get("/seller/settlements", requireAuth, loadUser, requireRole("seller", "admin"), requireActiveSeller, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, amount_cents AS "amountCents", status, period_start AS "periodStart", period_end AS "periodEnd"
     FROM settlements WHERE seller_id = $1 ORDER BY created_at DESC LIMIT 100`,
    [req.seller.id],
  );
  res.json({ data: result.rows });
}));

api.post("/admin/sellers/:sellerId/status", requireAuth, loadUser, requireRole("admin"), asyncRoute(async (req, res) => {
  const input = parse(z.object({ status: z.enum(["active", "rejected", "suspended"]) }), req.body);
  const result = await withTransaction(async (client) => {
    const seller = await client.query(
      "UPDATE sellers SET status = $2 WHERE id = $1 RETURNING id, user_id, display_name, status",
      [req.params.sellerId, input.status],
    );
    if (!seller.rowCount) return respondError(404, "NOT_FOUND", "Seller application not found");
    await client.query(
      "UPDATE users SET role = CASE WHEN $2 = 'active' THEN 'seller' ELSE role END WHERE id = $1",
      [seller.rows[0].user_id, input.status],
    );
    await audit(client, req.user.id, `seller.${input.status}`, "seller", req.params.sellerId);
    return seller.rows[0];
  });
  res.json(result);
}));

api.get("/admin/sellers", requireAuth, loadUser, requireRole("admin"), asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT s.id, s.display_name AS "displayName", s.status, s.commission_rate AS "commissionRate",
            s.created_at AS "createdAt", u.email
     FROM sellers s LEFT JOIN users u ON u.id = s.user_id ORDER BY s.created_at DESC`,
  );
  res.json({ data: result.rows });
}));

api.post("/admin/promotions", requireAuth, loadUser, requireRole("admin"), asyncRoute(async (req, res) => {
  const input = parse(z.object({
    code: z.string().trim().min(2).max(40).transform((value) => value.toUpperCase()),
    discountPercent: z.number().min(1).max(90),
    maxRedemptions: z.number().int().min(1).max(100000).optional(),
    endsAt: z.string().datetime().optional(),
  }), req.body);
  const result = await pool.query(
    `INSERT INTO promotions (code, discount_percent, max_redemptions, ends_at)
     VALUES ($1, $2, $3, $4) RETURNING code, discount_percent AS "discountPercent", ends_at AS "endsAt"`,
    [input.code, input.discountPercent, input.maxRedemptions || null, input.endsAt || null],
  );
  res.status(201).json(result.rows[0]);
}));

api.get("/admin/reports/summary", requireAuth, loadUser, requireRole("admin"), asyncRoute(async (_req, res) => {
  const [orders, sellers, users, returns, gross] = await Promise.all([
    pool.query("SELECT count(*)::int AS count, COALESCE(sum(total_cents), 0)::int AS revenue_cents FROM orders WHERE payment_status = 'paid'"),
    pool.query("SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'pending')::int AS pending FROM sellers"),
    pool.query("SELECT count(*)::int AS count FROM users"),
    pool.query("SELECT count(*)::int AS pending FROM returns WHERE status = 'requested'"),
    pool.query("SELECT count(*)::int AS open FROM support_tickets WHERE status <> 'resolved'"),
  ]);
  res.json({
    orders: orders.rows[0].count, revenueCents: orders.rows[0].revenue_cents,
    sellers: sellers.rows[0].total, pendingSellerApplications: sellers.rows[0].pending,
    users: users.rows[0].count, pendingReturns: returns.rows[0].pending, openSupportTickets: gross.rows[0].open,
  });
}));

api.get("/admin/metrics", requireAuth, loadUser, requireRole("admin"), asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT
      (SELECT count(*)::int FROM orders WHERE created_at > now() - interval '24 hours') AS orders_last_24h,
      (SELECT count(*)::int FROM stock_reservations WHERE status = 'reserved') AS open_reservations,
      (SELECT count(*)::int FROM email_outbox WHERE status = 'pending') AS pending_emails,
      (SELECT count(*)::int FROM support_tickets WHERE status = 'open') AS open_tickets`,
  );
  res.json(result.rows[0]);
}));

api.post("/admin/settlements/generate", requireAuth, loadUser, requireRole("admin"), asyncRoute(async (req, res) => {
  const input = parse(z.object({ periodStart: z.string().date(), periodEnd: z.string().date() }), req.body);
  if (input.periodStart > input.periodEnd) return respondError(400, "INVALID_PERIOD", "Period start must not be after period end");
  const result = await withTransaction(async (client) => {
    const sellers = await client.query(
      `SELECT s.id AS seller_id, s.commission_rate,
              COALESCE(sum(oi.quantity * oi.unit_price_cents) FILTER (WHERE o.id IS NOT NULL), 0)::int AS gross
       FROM sellers s LEFT JOIN order_items oi ON oi.seller_id = s.id
       LEFT JOIN orders o ON o.id = oi.order_id AND o.payment_status = 'paid'
         AND o.created_at::date BETWEEN $1::date AND $2::date
       WHERE s.status = 'active' GROUP BY s.id`,
      [input.periodStart, input.periodEnd],
    );
    const inserted = [];
    for (const seller of sellers.rows) {
      const amount = Math.floor(seller.gross * (100 - Number(seller.commission_rate)) / 100);
      const settlement = await client.query(
        `INSERT INTO settlements (seller_id, amount_cents, period_start, period_end)
         VALUES ($1, $2, $3, $4) RETURNING id, seller_id AS "sellerId", amount_cents AS "amountCents", status`,
        [seller.seller_id, amount, input.periodStart, input.periodEnd],
      );
      inserted.push(settlement.rows[0]);
    }
    await audit(client, req.user.id, "settlements.generated", "settlement_batch", `${input.periodStart}:${input.periodEnd}`);
    return inserted;
  });
  res.status(201).json({ data: result });
}));

api.post("/integrations/payments/webhook", asyncRoute(async (req, res) => {
  if (!verifySignature(req.rawBody, req.get("x-provider-signature"), paymentSecret)) {
    return respondError(401, "INVALID_SIGNATURE", "Payment webhook signature is invalid");
  }
  const event = parse(z.object({
    id: z.string().min(1).max(200),
    type: z.enum(["payment.succeeded", "payment.failed", "refund.succeeded"]),
    orderId: z.string().uuid(),
  }), req.body);
  const result = await withTransaction(async (client) => {
    const inserted = await client.query(
      `INSERT INTO payment_events (provider_event_id, provider, order_id, event_type)
       VALUES ($1, 'sandbox', $2, $3) ON CONFLICT DO NOTHING RETURNING provider_event_id`,
      [event.id, event.orderId, event.type],
    );
    if (!inserted.rowCount) return { duplicate: true };
    const status = event.type === "payment.succeeded" ? "paid" : event.type === "refund.succeeded" ? "refunded" : "failed";
    await client.query(
      `UPDATE orders SET payment_status = $2,
       status = CASE WHEN $2 = 'refunded' THEN 'refunded' WHEN $2 = 'failed' THEN 'cancelled' ELSE 'paid' END,
       updated_at = now() WHERE id = $1`,
      [event.orderId, status],
    );
    return { duplicate: false };
  });
  res.status(result.duplicate ? 200 : 202).json({ received: true, ...result });
}));

api.post("/integrations/shipping/webhook", asyncRoute(async (req, res) => {
  if (!verifySignature(req.rawBody, req.get("x-provider-signature"), shippingSecret)) {
    return respondError(401, "INVALID_SIGNATURE", "Shipping webhook signature is invalid");
  }
  const event = parse(z.object({
    id: z.string().min(1).max(200),
    trackingNumber: z.string().min(1).max(100),
    status: z.enum(["in_transit", "delivered", "exception"]),
  }), req.body);
  const result = await withTransaction(async (client) => {
    const inserted = await client.query(
      `INSERT INTO webhook_events (provider, provider_event_id, event_type)
       VALUES ('sandbox-shipping', $1, $2) ON CONFLICT DO NOTHING RETURNING provider_event_id`,
      [event.id, event.status],
    );
    if (!inserted.rowCount) return { duplicate: true };
    const shipment = await client.query(
      `UPDATE shipments SET status = $2, updated_at = now()
       WHERE tracking_number = $1 RETURNING order_id`,
      [event.trackingNumber, event.status],
    );
    if (!shipment.rowCount) return respondError(404, "NOT_FOUND", "Shipment tracking number not found");
    if (event.status === "delivered") {
      await client.query("UPDATE orders SET status = 'delivered', updated_at = now() WHERE id = $1", [shipment.rows[0].order_id]);
    } else if (event.status === "in_transit") {
      await client.query("UPDATE orders SET status = 'shipped', updated_at = now() WHERE id = $1 AND status = 'processing'", [shipment.rows[0].order_id]);
    }
    return { duplicate: false };
  });
  res.status(result.duplicate ? 200 : 202).json({ received: true, ...result });
}));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) {
      callback(new HttpError(400, "UNSUPPORTED_FILE", "Only JPEG, PNG, and WebP images are allowed"));
      return;
    }
    callback(null, true);
  },
});

api.post("/uploads", requireAuth, loadUser, requireRole("seller", "admin"), upload.single("image"), asyncRoute(async (req, res) => {
  if (!req.file) return respondError(400, "FILE_REQUIRED", "Provide an image file");
  const buffer = req.file.buffer;
  let extension;
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) extension = "jpg";
  else if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) extension = "png";
  else if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") extension = "webp";
  else return respondError(400, "INVALID_FILE_CONTENT", "File content does not match an allowed image format");
  const filename = `${crypto.randomUUID()}.${extension}`;
  await fs.writeFile(path.join(uploadDirectory, filename), buffer, { flag: "wx" });
  res.status(201).json({ url: `/uploads/${filename}` });
}));

api.use((req, _res, next) => next(new HttpError(404, "NOT_FOUND", "API route not found")));
app.use("/api/v1", api);

app.use((error, req, res, _next) => {
  const malformedJson = error.type === "entity.parse.failed";
  const oversized = error.type === "entity.too.large";
  const status = error instanceof HttpError ? error.status : error instanceof multer.MulterError || malformedJson ? 400 : oversized ? 413 : 500;
  const code = error instanceof HttpError ? error.code : error instanceof multer.MulterError ? "UPLOAD_ERROR" : malformedJson ? "INVALID_JSON" : oversized ? "PAYLOAD_TOO_LARGE" : "INTERNAL_ERROR";
  const message = status === 500 ? "An unexpected error occurred" : error.message;
  if (status === 500) console.error(JSON.stringify({ level: "error", requestId: req.id, message: error.message }));
  res.status(status).json({ error: { code, message, requestId: req.id } });
});

export { app, initializeDatabase, closeDatabase, pool };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 4000;
  await initializeDatabase();
  const server = app.listen(port, () => console.log(JSON.stringify({ level: "info", message: `MarketSphere API listening on ${port}` })));
  const shutdown = async () => {
    server.close(async () => {
      await closeDatabase();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
