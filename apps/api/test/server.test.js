import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, test } from "node:test";
import { app, closeDatabase, initializeDatabase } from "../src/server.js";

const demoPassword = "MarketSphere-demo!";
let server;
let baseUrl;

before(async () => {
  await initializeDatabase();
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await closeDatabase();
});

test("publishes API docs and returns a request ID for malformed JSON", async () => {
  const rootUrl = baseUrl.slice(0, -"/api/v1".length);
  const docs = await fetch(`${rootUrl}/openapi.json`);
  assert.equal(docs.status, 200);
  assert.equal((await docs.json()).openapi, "3.1.0");

  const invalid = await fetch(`${baseUrl}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, "INVALID_JSON");
  assert.ok(invalid.headers.get("x-request-id"));
});

async function call(path, { token, method = "GET", body, headers = {} } = {}) {
  const requestHeaders = new Headers(headers);
  if (body !== undefined && !(body instanceof FormData)) requestHeaders.set("content-type", "application/json");
  if (token) requestHeaders.set("authorization", `Bearer ${token}`);
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  const result = response.status === 204 ? null : await response.json();
  return { status: response.status, body: result, headers: response.headers };
}

async function login(email) {
  const result = await call("/auth/login", {
    method: "POST",
    body: { email, password: demoPassword },
  });
  assert.equal(result.status, 200);
  return result.body;
}

async function register(email, displayName) {
  const result = await call("/auth/register", {
    method: "POST",
    body: { email, displayName, password: demoPassword },
  });
  assert.equal(result.status, 201);
  return result.body;
}

function signature(body, secret) {
  return crypto.createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex");
}

test("supports authenticated shopping, fulfillment, returns, support, seller and admin operations", async () => {
  const customer = await register(`buyer-${crypto.randomUUID()}@example.test`, "Test Buyer");
  const customerToken = customer.accessToken;
  const sellerApplicant = await register(`seller-applicant-${crypto.randomUUID()}@example.test`, "Test Seller");
  const admin = await login("demo.admin@marketsphere.test");
  const seller = await login("demo.seller@marketsphere.test");
  const warehouse = await login("demo.warehouse@marketsphere.test");
  const support = await login("demo.support@marketsphere.test");

  const products = await call("/products?limit=1");
  assert.equal(products.status, 200);
  assert.equal(products.body.data.length, 1);
  assert.equal(products.body.pagination.total >= 6, true);
  assert.ok(products.body.data[0].skuId);

  const sellerProducts = await call("/seller/products", { token: seller.accessToken });
  assert.equal(sellerProducts.status, 200);
  const existingSku = sellerProducts.body.data[0].skus[0];
  assert.ok(existingSku.id);

  const application = await call("/seller/applications", {
    token: sellerApplicant.accessToken,
    method: "POST",
    body: { storeName: "Test Store" },
  });
  assert.equal(application.status, 201);
  const approved = await call(`/admin/sellers/${application.body.id}/status`, {
    token: admin.accessToken,
    method: "POST",
    body: { status: "active" },
  });
  assert.equal(approved.status, 200);

  const approvedSeller = await login(sellerApplicant.user.email);
  assert.equal(approvedSeller.user.role, "seller");
  const createdProduct = await call("/seller/products", {
    token: approvedSeller.accessToken,
    method: "POST",
    body: {
      name: "Test Store Product",
      category: "Testing",
      skus: [{ skuCode: `test-${crypto.randomUUID()}`, priceCents: 1250, quantity: 5 }],
    },
  });
  assert.equal(createdProduct.status, 201, JSON.stringify(createdProduct.body));
  const createdInventory = await call("/seller/inventory", { token: approvedSeller.accessToken });
  assert.equal(createdInventory.status, 200);
  const createdSku = createdInventory.body.data.find((item) => item.productId === createdProduct.body.id);
  assert.ok(createdSku);

  const reserved = await call("/reservations", {
    token: customerToken,
    method: "POST",
    headers: { "idempotency-key": `reserve-${crypto.randomUUID()}` },
    body: { skuId: createdSku.skuId, quantity: 1 },
  });
  assert.equal(reserved.status, 201);
  const released = await call(`/reservations/${reserved.body.id}/release`, { token: customerToken, method: "POST" });
  assert.equal(released.body.status, "released");

  await call("/cart/items", {
    token: customerToken,
    method: "PUT",
    body: { skuId: createdSku.skuId, quantity: 2 },
  }).then((result) => assert.equal(result.status, 200));
  const cart = await call("/cart", { token: customerToken });
  assert.equal(cart.body.items.length, 1);
  assert.equal(cart.body.subtotalCents, 2500);
  const checkoutKey = `checkout-${crypto.randomUUID()}`;
  const checkout = await call("/checkout", {
    token: customerToken,
    method: "POST",
    headers: { "idempotency-key": checkoutKey },
    body: { promotionCode: "WELCOME10" },
  });
  assert.equal(checkout.status, 201);
  assert.equal(checkout.body.totalCents, 2250);
  const retry = await call("/checkout", {
    token: customerToken,
    method: "POST",
    headers: { "idempotency-key": checkoutKey },
    body: {},
  });
  assert.equal(retry.body.id, checkout.body.id);
  assert.equal((await call("/cart", { token: customerToken })).body.items.length, 0);

  const order = await call(`/orders/${checkout.body.id}`, { token: customerToken });
  assert.equal(order.status, 200);
  assert.equal(order.body.paymentStatus, "paid");
  const outsider = await register(`outsider-${crypto.randomUUID()}@example.test`, "Outsider");
  const privateOrder = await call(`/orders/${checkout.body.id}`, { token: outsider.accessToken });
  assert.equal(privateOrder.status, 404);

  const shipped = await call(`/warehouse/orders/${checkout.body.id}/status`, {
    token: warehouse.accessToken,
    method: "PATCH",
    body: { status: "shipped" },
  });
  assert.equal(shipped.status, 200);
  const shippingEvent = { id: crypto.randomUUID(), trackingNumber: checkout.body.trackingNumber, status: "delivered" };
  const shippingSignature = signature(shippingEvent, "dev-shipping-webhook-secret");
  const delivered = await call("/integrations/shipping/webhook", {
    method: "POST",
    headers: { "x-provider-signature": shippingSignature },
    body: shippingEvent,
  });
  assert.equal(delivered.status, 202);
  const duplicateShipping = await call("/integrations/shipping/webhook", {
    method: "POST",
    headers: { "x-provider-signature": shippingSignature },
    body: shippingEvent,
  });
  assert.equal(duplicateShipping.body.duplicate, true);

  const returnRequest = await call("/returns", {
    token: customerToken,
    method: "POST",
    body: { orderId: checkout.body.id, reason: "Item is not what I expected." },
  });
  assert.equal(returnRequest.status, 201);
  const processedReturn = await call(`/returns/${returnRequest.body.id}`, {
    token: support.accessToken,
    method: "PATCH",
    body: { status: "approved" },
  });
  assert.equal(processedReturn.body.status, "refunded");
  const refundedOrder = await call(`/orders/${checkout.body.id}`, { token: customerToken });
  assert.equal(refundedOrder.body.paymentStatus, "refunded");

  const ticket = await call("/support/tickets", {
    token: customerToken,
    method: "POST",
    body: { orderId: checkout.body.id, subject: "Refund question", body: "Please confirm the refund details." },
  });
  assert.equal(ticket.status, 201);
  const supportList = await call("/support/tickets", { token: support.accessToken });
  assert.ok(supportList.body.data.some((item) => item.id === ticket.body.id));
  const resolvedTicket = await call(`/support/tickets/${ticket.body.id}`, {
    token: support.accessToken,
    method: "PATCH",
    body: { status: "resolved" },
  });
  assert.equal(resolvedTicket.body.status, "resolved");

  const report = await call("/admin/reports/summary", { token: admin.accessToken });
  assert.equal(report.status, 200);
  assert.equal(typeof report.body.revenueCents, "number");
  const settlement = await call("/admin/settlements/generate", {
    token: admin.accessToken,
    method: "POST",
    body: { periodStart: "2000-01-01", periodEnd: "2099-12-31" },
  });
  assert.equal(settlement.status, 201);
  const sellerSettlements = await call("/seller/settlements", { token: seller.accessToken });
  assert.equal(sellerSettlements.status, 200);
});

test("enforces role boundaries, webhook signatures, and atomic concurrent checkout", async () => {
  const customer = await register(`race-a-${crypto.randomUUID()}@example.test`, "Race Buyer A");
  const other = await register(`race-b-${crypto.randomUUID()}@example.test`, "Race Buyer B");
  const admin = await login("demo.admin@marketsphere.test");
  const seller = await login("demo.seller@marketsphere.test");
  const forbidden = await call("/admin/reports/summary", { token: customer.accessToken });
  assert.equal(forbidden.status, 403);

  const product = await call("/seller/products", {
    token: seller.accessToken,
    method: "POST",
    body: {
      name: "Last Unit Race Product",
      category: "Testing",
      skus: [{ skuCode: `race-${crypto.randomUUID()}`, priceCents: 900, quantity: 1 }],
    },
  });
  assert.equal(product.status, 201);
  const inventory = await call("/seller/inventory", { token: seller.accessToken });
  const sku = inventory.body.data.find((item) => item.productId === product.body.id);
  for (const user of [customer, other]) {
    const add = await call("/cart/items", {
      token: user.accessToken,
      method: "PUT",
      body: { skuId: sku.skuId, quantity: 1 },
    });
    assert.equal(add.status, 200);
  }
  const attempts = await Promise.all([customer, other].map((user) => call("/checkout", {
    token: user.accessToken,
    method: "POST",
    headers: { "idempotency-key": `race-${crypto.randomUUID()}` },
    body: {},
  })));
  assert.deepEqual(attempts.map((result) => result.status).sort(), [201, 409]);

  const orderId = attempts.find((result) => result.status === 201).body.id;
  const event = { id: crypto.randomUUID(), type: "payment.succeeded", orderId };
  const badSignature = await call("/integrations/payments/webhook", {
    method: "POST",
    headers: { "x-provider-signature": "invalid" },
    body: event,
  });
  assert.equal(badSignature.status, 401);
  const validSignature = signature(event, "dev-payment-webhook-secret");
  const accepted = await call("/integrations/payments/webhook", {
    method: "POST",
    headers: { "x-provider-signature": validSignature },
    body: event,
  });
  assert.equal(accepted.status, 202);
  const duplicate = await call("/integrations/payments/webhook", {
    method: "POST",
    headers: { "x-provider-signature": validSignature },
    body: event,
  });
  assert.equal(duplicate.body.duplicate, true);

  const invalidImage = new FormData();
  invalidImage.append("image", new Blob(["not an image"], { type: "image/png" }), "fake.png");
  const imageResult = await call("/uploads", {
    token: admin.accessToken,
    method: "POST",
    body: invalidImage,
  });
  assert.equal(imageResult.status, 400);
});
