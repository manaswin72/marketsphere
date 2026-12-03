import { pool } from "./db.js";

async function expireReservations() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const reservations = await client.query(
      `SELECT id, sku_id, customer_id, quantity FROM stock_reservations
       WHERE status = 'reserved' AND expires_at <= now()
       ORDER BY expires_at FOR UPDATE SKIP LOCKED LIMIT 100`,
    );
    for (const reservation of reservations.rows) {
      await client.query("UPDATE stock_reservations SET status = 'expired' WHERE id = $1", [reservation.id]);
      await client.query(
        "UPDATE skus SET available_quantity = available_quantity + $2, reserved_quantity = GREATEST(0, reserved_quantity - $2) WHERE id = $1",
        [reservation.sku_id, reservation.quantity],
      );
      await client.query(
        `INSERT INTO inventory_movements (sku_id, actor_id, delta, reason, idempotency_key)
         VALUES ($1, $2, $3, 'reservation expired', $4) ON CONFLICT (idempotency_key) DO NOTHING`,
        [reservation.sku_id, reservation.customer_id, reservation.quantity, `expire:${reservation.id}`],
      );
    }
    await client.query("COMMIT");
    return reservations.rowCount;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function deliverOutbox() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const messages = await client.query(
      `SELECT id, recipient, subject FROM email_outbox
       WHERE status = 'pending' AND attempts < 5
       ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 25`,
    );
    for (const message of messages.rows) {
      if (process.env.NODE_ENV === "production" && !process.env.SMTP_URL) {
        await client.query(
          "UPDATE email_outbox SET attempts = attempts + 1, status = CASE WHEN attempts + 1 >= 5 THEN 'failed' ELSE 'pending' END WHERE id = $1",
          [message.id],
        );
        continue;
      }
      await client.query(
        "UPDATE email_outbox SET status = 'sent', attempts = attempts + 1, sent_at = now() WHERE id = $1",
        [message.id],
      );
      console.log(JSON.stringify({ level: "info", event: "sandbox.email.sent", outboxId: message.id }));
    }
    await client.query("COMMIT");
    return messages.rowCount;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function tick() {
  try {
    const expired = await expireReservations();
    const emails = await deliverOutbox();
    if (expired || emails) {
      console.log(JSON.stringify({ level: "info", event: "worker.tick", expiredReservations: expired, emailsProcessed: emails }));
    }
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "worker.tick.failed", message: error.message }));
  }
}

await tick();
const timer = setInterval(tick, 10_000);
const shutdown = async () => {
  clearInterval(timer);
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
