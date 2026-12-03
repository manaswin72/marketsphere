import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

try {
  const files = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) {
    const sql = await readFile(path.join(directory, file), "utf8");
    await pool.query(sql);
    console.log(JSON.stringify({ level: "info", message: "migration applied", file }));
  }
} catch (error) {
  console.error(JSON.stringify({ level: "error", message: "database migration failed", error: error.message }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
