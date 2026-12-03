import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import pg from "pg";

const { Pool } = pg;
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.DB_POOL_SIZE) || 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

const migrationsDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

export async function initializeDatabase({ seedDemo = process.env.NODE_ENV !== "production" } = {}) {
  const migrations = (await readdir(migrationsDirectory)).filter((file) => file.endsWith(".sql")).sort();
  for (const migration of migrations) {
    await pool.query(await readFile(path.join(migrationsDirectory, migration), "utf8"));
  }
  if (seedDemo) await seedDevelopmentData();
}

async function seedDevelopmentData() {
  const passwordHash = await bcrypt.hash("MarketSphere-demo!", 10);
  const accounts = [
    ["demo.customer@marketsphere.test", "Demo Customer", "customer"],
    ["demo.seller@marketsphere.test", "North & Co.", "seller"],
    ["demo.warehouse@marketsphere.test", "Warehouse Operator", "warehouse"],
    ["demo.support@marketsphere.test", "Support Agent", "support"],
    ["demo.admin@marketsphere.test", "Marketplace Admin", "admin"],
  ];

  const users = new Map();
  for (const [email, name, role] of accounts) {
    const result = await pool.query(
      `INSERT INTO users (email, password_hash, display_name, role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id, email, role`,
      [email, passwordHash, name, role],
    );
    users.set(role, result.rows[0]);
  }

  const sellerResult = await pool.query(
    `INSERT INTO sellers (user_id, display_name, status, commission_rate)
     VALUES ($1, 'North & Co.', 'active', 10)
     ON CONFLICT (user_id) DO UPDATE SET status = 'active'
     RETURNING id`,
    [users.get("seller").id],
  );
  const sellerId = sellerResult.rows[0].id;
  const products = [
    ["Aura Wireless Headphones", "Audio", 12900, 12, "sku-aura"],
    ["Form Carry-On 38L", "Travel", 8900, 8, "sku-travel"],
    ["Arc Desk Lamp", "Home", 6400, 21, "sku-lamp"],
    ["Pulse Smart Watch", "Wearables", 15900, 5, "sku-watch"],
    ["Field Day Backpack", "Travel", 7400, 14, "sku-backpack"],
    ["Studio Mechanical Keys", "Workspace", 11800, 9, "sku-keys"],
  ];
  for (const [name, category, price, quantity, code] of products) {
    const existing = await pool.query("SELECT id FROM products WHERE name = $1 AND seller_id = $2 LIMIT 1", [name, sellerId]);
    const productId = existing.rows[0]?.id || (await pool.query(
      `INSERT INTO products (seller_id, name, category, status)
       VALUES ($1, $2, $3, 'active') RETURNING id`,
      [sellerId, name, category],
    )).rows[0].id;
    await pool.query(
      `INSERT INTO skus (product_id, sku_code, price_cents, available_quantity)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (sku_code) DO NOTHING`,
      [productId, code, price, quantity],
    );
  }
  await pool.query(
    `INSERT INTO promotions (code, discount_percent, max_redemptions)
     VALUES ('WELCOME10', 10, 1000)
     ON CONFLICT (code) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO promotions (code, discount_percent, max_redemptions)
     VALUES ('MARKET5', 5, 1000)
     ON CONFLICT (code) DO NOTHING`,
  );
}

export async function closeDatabase() {
  await pool.end();
}
