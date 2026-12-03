"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";
const DEMO_PASSWORD = "MarketSphere-demo!";
const DEMO_USERS = [
  ["Customer", "demo.customer@marketsphere.test"],
  ["Seller", "demo.seller@marketsphere.test"],
  ["Warehouse", "demo.warehouse@marketsphere.test"],
  ["Support", "demo.support@marketsphere.test"],
  ["Admin", "demo.admin@marketsphere.test"],
] as const;

type Role = "customer" | "seller" | "warehouse" | "support" | "admin";
type User = { id: string; email: string; displayName: string; role: Role };
type Product = {
  [key: string]: unknown;
  id: string;
  skuId: string;
  skuCode: string;
  name: string;
  category: string;
  seller: string;
  priceCents: number;
  stock: number;
  rating: number;
  imageUrl?: string | null;
};
type Page<T> = { data: T[]; pagination?: { page: number; limit: number; total: number } };
type CartItem = Product & { quantity: number };
type Cart = { items: CartItem[]; subtotalCents: number };
type Session = { accessToken: string; refreshToken: string; user: User };
type ApiOptions = RequestInit & { retry?: boolean };
type Row = Record<string, unknown>;

const menus: Record<Role, string[]> = {
  customer: ["Shop", "Cart", "Orders", "Returns", "Support", "Sell with us"],
  seller: ["Dashboard", "Catalog", "Inventory", "Orders", "Settlements"],
  warehouse: ["Warehouse", "Inventory"],
  support: ["Support", "Returns", "Orders"],
  admin: ["Overview", "Sellers", "Catalog", "Orders", "Returns", "Support", "Promotions", "Settlements"],
};

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export default function Home() {
  const [session, setSession] = useState<Session | null>(null);
  const [view, setView] = useState("Shop");
  const [email, setEmail] = useState<string>(DEMO_USERS[0][1]);
  const [password, setPassword] = useState(DEMO_PASSWORD);
  const [displayName, setDisplayName] = useState("");
  const [registering, setRegistering] = useState(false);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("All");
  const [products, setProducts] = useState<Product[]>([]);
  const [rows, setRows] = useState<Row[]>([]);
  const [cart, setCart] = useState<Cart>({ items: [], subtotalCents: 0 });
  const [summary, setSummary] = useState<Row>({});
  const [promotion, setPromotion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [profileOpen, setProfileOpen] = useState(false);
  const [tracking, setTracking] = useState("");
  const [selectedOrder, setSelectedOrder] = useState("");
  const accessToken = session?.accessToken;
  const refreshToken = session?.refreshToken;

  const request = useCallback(async <T,>(path: string, options: ApiOptions = {}): Promise<T> => {
    const { retry, ...fetchOptions } = options;
    const headers = new Headers(options.headers);
    if (options.body && !(options.body instanceof FormData)) headers.set("content-type", "application/json");
    if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);
    const perform = (token?: string) => {
      if (token) headers.set("authorization", `Bearer ${token}`);
      return fetch(`${API}/api/v1${path}`, { ...fetchOptions, headers, credentials: "include" });
    };
    let response = await perform();
    if (response.status === 401 && refreshToken && retry !== false && path !== "/auth/refresh") {
      const refreshed = await fetch(`${API}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      });
      if (refreshed.ok) {
        const next = await refreshed.json() as Session;
        localStorage.setItem("marketsphere-session", JSON.stringify(next));
        setSession(next);
        response = await perform(next.accessToken);
      }
    }
    const body = response.status === 204 ? null : await response.json();
    if (!response.ok) {
      throw new Error(body?.error?.message || `Request failed (${response.status})`);
    }
    return body as T;
  }, [accessToken, refreshToken]);

  const defaultView = useCallback((role: Role) => {
    if (role === "admin") return "Overview";
    if (role === "seller") return "Dashboard";
    if (role === "warehouse") return "Warehouse";
    if (role === "support") return "Support";
    return "Shop";
  }, []);

  useEffect(() => {
    const saved = localStorage.getItem("marketsphere-session");
    if (!saved) return;
    try {
      const parsed = JSON.parse(saved) as Session;
      setSession(parsed);
      setView(defaultView(parsed.user.role));
    } catch {
      localStorage.removeItem("marketsphere-session");
    }
  }, [defaultView]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    request<{ user: User }>("/auth/me")
      .then(({ user }) => {
        if (active) setSession((current) => current ? { ...current, user } : current);
      })
      .catch(() => {
        if (!active) return;
        localStorage.removeItem("marketsphere-session");
        setSession(null);
      });
    return () => { active = false; };
  }, [session?.accessToken, request]);

  const loadView = useCallback(async () => {
    if (!session) return;
    setBusy(true);
    setError("");
    try {
      if (view === "Shop" || view === "Catalog" && session.user.role === "admin") {
        const params = new URLSearchParams({ page: "1", limit: "50" });
        if (query.trim()) params.set("q", query.trim());
        if (category !== "All") params.set("category", category);
        const result = await request<Page<Product>>(`/products?${params}`);
        setProducts(result.data);
      } else if (view === "Catalog") {
        const result = await request<Page<Row>>("/seller/products");
        setRows(result.data);
      } else if (view === "Cart") {
        setCart(await request<Cart>("/cart"));
      } else if (view === "Orders") {
        const result = await request<Page<Row>>("/orders");
        setRows(result.data);
      } else if (view === "Inventory") {
        const endpoint = session.user.role === "warehouse" || session.user.role === "admin"
          ? "/warehouse/inventory" : "/seller/inventory";
        const result = await request<Page<Row>>(endpoint);
        setRows(result.data);
      } else if (view === "Warehouse") {
        const result = await request<Page<Row>>("/warehouse/orders");
        setRows(result.data);
      } else if (view === "Dashboard") {
        setSummary(await request<Row>("/seller/dashboard"));
      } else if (view === "Overview") {
        setSummary(await request<Row>("/admin/reports/summary"));
      } else if (view === "Sellers") {
        const result = await request<Page<Row>>("/admin/sellers");
        setRows(result.data);
      } else if (view === "Returns") {
        if (session.user.role === "support" || session.user.role === "admin") {
          const result = await request<Page<Row>>("/returns");
          setRows(result.data);
        } else {
          const result = await request<Page<Row>>("/orders");
          setRows(result.data);
        }
      } else if (view === "Support") {
        if (session.user.role === "support" || session.user.role === "admin") {
          const result = await request<Page<Row>>("/support/tickets");
          setRows(result.data);
        } else {
          setRows([]);
        }
      } else if (view === "Settlements") {
        if (session.user.role === "seller") {
          const result = await request<Page<Row>>("/seller/settlements");
          setRows(result.data);
        }
      } else if (view === "Promotions") {
        setRows([]);
      }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load this section");
    } finally {
      setBusy(false);
    }
  }, [session, view, query, category, request]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadView(); }, view === "Shop" ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [loadView, view]);

  const cartCount = useMemo(() => cart.items.reduce((sum, item) => sum + item.quantity, 0), [cart.items]);

  async function submitAuth(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const path = registering ? "/auth/register" : "/auth/login";
      const result = await request<Session>(path, {
        method: "POST",
        retry: false,
        body: JSON.stringify(registering ? { email, password, displayName } : { email, password }),
      });
      localStorage.setItem("marketsphere-session", JSON.stringify(result));
      setSession(result);
      setView(defaultView(result.user.role));
      setNotice(registering ? "Your customer account is ready." : `Welcome, ${result.user.displayName}.`);
    } catch (authError) {
      setError(authError instanceof Error ? authError.message : "Sign-in failed");
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    if (session) {
      try {
        await request("/auth/logout", { method: "POST", body: JSON.stringify({ refreshToken: session.refreshToken }) });
      } catch {
        // Local sign-out still clears the browser session if the API is unavailable.
      }
    }
    localStorage.removeItem("marketsphere-session");
    setSession(null);
    setProfileOpen(false);
    setView("Shop");
  }

  async function action(run: () => Promise<void>, success?: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await run();
      if (success) setNotice(success);
      await loadView();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "The action failed");
    } finally {
      setBusy(false);
    }
  }

  async function addToCart(product: Product) {
    await action(async () => {
      const previous = cart.items.find((item) => item.skuId === product.skuId)?.quantity || 0;
      await request("/cart/items", {
        method: "PUT",
        body: JSON.stringify({ skuId: product.skuId, quantity: previous + 1 }),
      });
      setCart(await request<Cart>("/cart"));
      if (view !== "Shop") setView("Shop");
    }, `${product.name} added to cart`);
  }

  async function checkout() {
    await action(async () => {
      const result = await request<{ id: string; trackingNumber: string }>("/checkout", {
        method: "POST",
        headers: { "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({ promotionCode: promotion || undefined }),
      });
      setTracking(result.trackingNumber);
      setPromotion("");
      setView("Orders");
    }, "Order placed using the payment sandbox.");
  }

  async function applyDemoAccount(accountEmail: string) {
    setEmail(accountEmail);
    setPassword(DEMO_PASSWORD);
    setRegistering(false);
  }

  async function submitProduct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await action(async () => {
      await request("/seller/products", {
        method: "POST",
        body: JSON.stringify({
          name: form.get("name"),
          category: form.get("category"),
          description: form.get("description"),
          skus: [{
            skuCode: form.get("skuCode"),
            priceCents: Number(form.get("priceCents")),
            quantity: Number(form.get("quantity")),
          }],
        }),
      });
      event.currentTarget.reset();
    }, "Product created.");
  }

  async function createTicket(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await action(async () => {
      await request("/support/tickets", {
        method: "POST",
        body: JSON.stringify({ subject: form.get("subject"), body: form.get("body") }),
      });
      event.currentTarget.reset();
    }, "Support request submitted.");
  }

  async function applyForSeller(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await action(async () => {
      const result = await request<{ status: string }>("/seller/applications", {
        method: "POST",
        body: JSON.stringify({ storeName: form.get("storeName") }),
      });
      setNotice(`Seller application status: ${result.status}.`);
      event.currentTarget.reset();
    });
  }

  async function adjustInventory(event: FormEvent<HTMLFormElement>, skuId: string) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await action(async () => {
      await request(`/seller/inventory/${skuId}/adjust`, {
        method: "POST",
        headers: { "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({ delta: Number(form.get("delta")), reason: form.get("reason") }),
      });
      event.currentTarget.reset();
    }, "Inventory adjustment saved.");
  }

  async function createPromotion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await action(async () => {
      await request("/admin/promotions", {
        method: "POST",
        body: JSON.stringify({
          code: form.get("code"),
          discountPercent: Number(form.get("discountPercent")),
          maxRedemptions: Number(form.get("maxRedemptions")),
        }),
      });
      event.currentTarget.reset();
    }, "Promotion created.");
  }

  async function generateSettlements(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await action(async () => {
      const result = await request<Page<Row>>("/admin/settlements/generate", {
        method: "POST",
        body: JSON.stringify({ periodStart: form.get("periodStart"), periodEnd: form.get("periodEnd") }),
      });
      setRows(result.data);
    }, "Seller settlements generated.");
  }

  function chooseView(next: string) {
    setView(next);
    setError("");
    setNotice("");
    if (next === "Shop") {
      setQuery("");
      setCategory("All");
    }
  }

  if (!session) {
    return (
      <main className="auth-page">
        <section className="auth-card">
          <a className="brand" href="#"><span className="brand-mark">M</span><span>MarketSphere</span></a>
          <p className="eyebrow">THE INDEPENDENT MARKETPLACE</p>
          <h1>{registering ? "Create your account" : "Find your next favorite."}</h1>
          <p className="muted">{registering ? "New accounts start with customer access. Apply to sell after signing in." : "Shop independent brands or sign into a role-based demo workspace."}</p>
          <form onSubmit={submitAuth} className="form-stack">
            {registering && <label>Your name<input value={displayName} onChange={(event) => setDisplayName(event.target.value)} required minLength={2} maxLength={80} /></label>}
            <label>Email<input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required /></label>
            <label>Password<input type="password" autoComplete={registering ? "new-password" : "current-password"} value={password} onChange={(event) => setPassword(event.target.value)} required minLength={registering ? 10 : 1} /></label>
            {error && <p className="error" role="alert">{error}</p>}
            <button className="primary full" disabled={busy}>{busy ? "Please wait…" : registering ? "Create account" : "Sign in"}</button>
          </form>
          <button className="text-button" onClick={() => { setRegistering(!registering); setError(""); }}>
            {registering ? "Already have an account? Sign in" : "Create a customer account"}
          </button>
          {!registering && <div className="demo-login">
            <p className="eyebrow">LOCAL DEMO ACCOUNTS · PASSWORD: MarketSphere-demo!</p>
            <div className="demo-buttons">{DEMO_USERS.map(([label, accountEmail]) => (
              <button key={accountEmail} className="chip" onClick={() => void applyDemoAccount(accountEmail)}>{label}</button>
            ))}</div>
          </div>}
        </section>
      </main>
    );
  }

  return (
    <main>
      <header className="topbar">
        <a className="brand" href="#" onClick={(event) => { event.preventDefault(); chooseView(defaultView(session.user.role)); }}>
          <span className="brand-mark">M</span><span>MarketSphere</span>
        </a>
        <nav aria-label="Main navigation">
          {menus[session.user.role].map((item) => (
            <button key={item} className={view === item ? "nav-link active" : "nav-link"} onClick={() => chooseView(item)}>{item}</button>
          ))}
        </nav>
        <div className="actions">
          {session.user.role === "customer" && <button className="cart-button" onClick={() => chooseView("Cart")} aria-label={`${cartCount} items in cart`}>
            Bag <span>{cartCount}</span>
          </button>}
          <button className="account-button" onClick={() => setProfileOpen(!profileOpen)} aria-label="Account menu">{session.user.displayName.slice(0, 1).toUpperCase()}</button>
        </div>
      </header>

      {profileOpen && <aside className="profile-menu">
        <strong>{session.user.displayName}</strong><span>{session.user.role}</span><small>{session.user.email}</small>
        <button className="secondary" onClick={() => void logout()}>Sign out</button>
      </aside>}

      {view === "Shop" && session.user.role === "customer" && <section className="hero">
        <div>
          <p className="eyebrow">CURATED FOR EVERYDAY</p>
          <h1>Objects with<br />lasting purpose.</h1>
          <p className="hero-copy">Thoughtful essentials from independent makers and trusted brands.</p>
          <button className="primary" onClick={() => document.getElementById("catalog")?.scrollIntoView({ behavior: "smooth" })}>Explore collection</button>
        </div>
        <div className="hero-art" aria-label="Featured headphones"><div className="sun" /><div className="headphone"><div className="band" /><div className="ear left" /><div className="ear right" /></div></div>
      </section>}

      <section className="workspace">
        <div className="workspace-heading">
          <div><p className="eyebrow">{session.user.role.toUpperCase()} WORKSPACE</p><h1>{view}</h1></div>
          {busy && <span className="muted">Loading…</span>}
        </div>
        {error && <p className="error notice" role="alert">{error}</p>}
        {notice && <p className="success notice" role="status">{notice}</p>}

        {view === "Shop" && <section id="catalog">
          <div className="catalog-heading">
            <div><h2>Popular right now</h2><p className="muted">Independent finds, selected for you.</p></div>
            <div className="filters">
              <label className="search"><span aria-hidden="true">⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search products" /></label>
              <select value={category} onChange={(event) => setCategory(event.target.value)} aria-label="Filter by category">
                <option>All</option>{["Audio", "Travel", "Home", "Wearables", "Workspace", "Testing"].map((item) => <option key={item}>{item}</option>)}
              </select>
            </div>
          </div>
          <div className="grid">
            {products.map((product) => <article className="card" key={product.id}>
              <div className="product-art"><span className="product-letter">{product.name[0]}</span>{product.stock <= 5 && <span className="stock">Low stock</span>}
                <button className="quick-add" onClick={() => void addToCart(product)} aria-label={`Add ${product.name} to cart`}>+</button>
              </div>
              <div className="product-info"><p className="seller">{product.seller} · {product.category}</p><h3>{product.name}</h3>
                <div className="meta"><span><b>★</b> {Number(product.rating || 0).toFixed(1)}</span><strong>{money(product.priceCents)}</strong></div>
              </div>
            </article>)}
          </div>
          {!products.length && !busy && <p className="empty">No products match those filters.</p>}
        </section>}

        {view === "Cart" && <section className="panel">
          {!cart.items.length ? <div className="empty">Your bag is empty. <button className="text-button" onClick={() => chooseView("Shop")}>Continue shopping</button></div> :
            <><div className="table-wrap"><table><thead><tr><th>Item</th><th>Seller</th><th>Price</th><th>Quantity</th><th /></tr></thead><tbody>
              {cart.items.map((item) => <tr key={item.skuId}><td><strong>{item.name}</strong><small>{item.skuCode}</small></td><td>{item.seller}</td><td>{money(item.priceCents)}</td><td>{item.quantity}</td>
                <td><button className="text-button danger-text" onClick={() => void action(async () => { await request(`/cart/items/${item.skuId}`, { method: "DELETE" }); }, "Removed from bag.")}>Remove</button></td></tr>)}
            </tbody></table></div>
              <div className="checkout-row"><label>Promotion code<input value={promotion} onChange={(event) => setPromotion(event.target.value.toUpperCase())} placeholder="WELCOME10" /></label>
                <div><span>Subtotal</span><strong>{money(cart.subtotalCents)}</strong><button className="primary" disabled={busy} onClick={() => void checkout()}>Pay securely · sandbox</button></div>
              </div>
            </>}
        </section>}

        {view === "Orders" && <section className="panel">
          {tracking && <p className="success notice">Order placed. Tracking number: <strong>{tracking}</strong></p>}
          <DataTable rows={rows} columns={["id", "status", "totalCents", "trackingNumber", "createdAt"]} />
          {session.user.role === "customer" && rows.length > 0 && <p className="muted">Select an order ID in Returns to request a return.</p>}
        </section>}

        {view === "Sell with us" && <section className="panel narrow">
          <h2>Open your marketplace shop</h2><p className="muted">Applications are reviewed by the marketplace team before catalog access is enabled.</p>
          <form className="form-stack" onSubmit={(event) => void applyForSeller(event)}><label>Store name<input name="storeName" minLength={2} maxLength={100} required /></label><button className="primary" disabled={busy}>Submit seller application</button></form>
        </section>}

        {view === "Dashboard" && <section className="metric-grid">
          <Metric label="Active products" value={summary.products} /><Metric label="Units available" value={summary.unitsInStock} /><Metric label="Orders" value={summary.orders} /><Metric label="Gross sales" value={money(Number(summary.grossSalesCents || 0))} />
          <p className="muted">Commission rate: {String(summary.commissionRate ?? 10)}% · Net payout is calculated in seller settlements.</p>
        </section>}

        {view === "Catalog" && session.user.role === "seller" && <section className="panel">
          <details className="create-form"><summary className="primary">Add a product</summary><form className="form-grid" onSubmit={(event) => void submitProduct(event)}>
            <label>Product name<input name="name" required minLength={2} maxLength={160} /></label>
            <label>Category<input name="category" required minLength={2} maxLength={60} /></label>
            <label>SKU code<input name="skuCode" required minLength={2} maxLength={80} /></label>
            <label>Price (cents)<input name="priceCents" type="number" min="0" required /></label>
            <label>Opening stock<input name="quantity" type="number" min="0" required /></label>
            <label className="wide">Description<textarea name="description" maxLength={3000} /></label>
            <button className="primary" disabled={busy}>Save product</button>
          </form></details>
          <DataTable rows={rows} columns={["name", "category", "status", "skus"]} />
        </section>}

        {view === "Catalog" && session.user.role === "admin" && <section className="panel"><DataTable rows={products} columns={["name", "category", "seller", "priceCents", "stock"]} /></section>}

        {view === "Inventory" && <section className="panel">
          <DataTable rows={rows} columns={["product", "seller", "skuCode", "available", "reserved"]} />
          {session.user.role === "seller" && <div className="inventory-actions">{rows.map((row) => <form key={String(row.skuId)} onSubmit={(event) => void adjustInventory(event, String(row.skuId))}>
            <strong>{String(row.product)} · {String(row.skuCode)}</strong><input name="delta" type="number" required aria-label="Stock adjustment" placeholder="+/- units" />
            <input name="reason" required minLength={3} maxLength={120} placeholder="Reason" /><button className="secondary">Adjust</button>
          </form>)}</div>}
        </section>}

        {view === "Warehouse" && <section className="panel">
          <DataTable rows={rows} columns={["id", "status", "trackingNumber", "totalCents", "items"]} />
          <div className="inventory-actions">{rows.map((row) => <div key={String(row.id)} className="inline-action">
            <strong>Order {String(row.id).slice(0, 8)} · {String(row.status)}</strong>
            {row.status === "processing" && <button className="secondary" onClick={() => void action(async () => {
              await request(`/warehouse/orders/${row.id}/status`, { method: "PATCH", body: JSON.stringify({ status: "shipped" }) });
            }, "Order marked shipped.")}>Mark shipped</button>}
            {row.status === "shipped" && <button className="secondary" onClick={() => void action(async () => {
              await request(`/warehouse/orders/${row.id}/status`, { method: "PATCH", body: JSON.stringify({ status: "delivered" }) });
            }, "Order marked delivered.")}>Mark delivered</button>}
          </div>)}</div>
        </section>}

        {view === "Sellers" && <section className="panel">
          <DataTable rows={rows} columns={["displayName", "email", "status", "commissionRate", "createdAt"]} />
          <div className="inventory-actions">{rows.filter((row) => row.status === "pending").map((row) => <button key={String(row.id)} className="secondary" onClick={() => void action(async () => {
            await request(`/admin/sellers/${row.id}/status`, { method: "POST", body: JSON.stringify({ status: "active" }) });
          }, "Seller application approved.")}>Approve {String(row.displayName)}</button>)}</div>
        </section>}

        {view === "Returns" && (session.user.role === "support" || session.user.role === "admin") && <section className="panel">
          <DataTable rows={rows} columns={["orderId", "customer", "reason", "status", "refundCents"]} />
          <div className="inventory-actions">{rows.filter((row) => row.status === "requested").map((row) => <button key={String(row.id)} className="secondary" onClick={() => void action(async () => {
            await request(`/returns/${row.id}`, { method: "PATCH", body: JSON.stringify({ status: "approved" }) });
          }, "Return approved and sandbox refund recorded.")}>Approve return {String(row.id).slice(0, 8)}</button>)}</div>
        </section>}

        {view === "Returns" && session.user.role === "customer" && <section className="panel narrow">
          <h2>Request a return</h2><p className="muted">Enter an order ID from your order history. Refund approval is handled by support.</p>
          <form className="form-stack" onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            void action(async () => {
              await request("/returns", { method: "POST", body: JSON.stringify({ orderId: form.get("orderId"), reason: form.get("reason") }) });
              event.currentTarget.reset();
            }, "Return request sent.");
          }}><label>Order ID<input name="orderId" value={selectedOrder} onChange={(event) => setSelectedOrder(event.target.value)} required /></label>
            <label>Reason<textarea name="reason" required minLength={5} maxLength={500} /></label><button className="primary">Request return</button></form>
        </section>}

        {view === "Support" && (session.user.role === "support" || session.user.role === "admin") && <section className="panel">
          <DataTable rows={rows} columns={["subject", "customer", "status", "createdAt"]} />
          <div className="inventory-actions">{rows.filter((row) => row.status !== "resolved").map((row) => <button key={String(row.id)} className="secondary" onClick={() => void action(async () => {
            await request(`/support/tickets/${row.id}`, { method: "PATCH", body: JSON.stringify({ status: "resolved" }) });
          }, "Ticket resolved.")}>Resolve {String(row.subject)}</button>)}</div>
        </section>}

        {view === "Support" && session.user.role === "customer" && <section className="panel narrow">
          <h2>How can we help?</h2><form className="form-stack" onSubmit={(event) => void createTicket(event)}>
            <label>Subject<input name="subject" required minLength={4} maxLength={120} /></label>
            <label>Details<textarea name="body" required minLength={10} maxLength={3000} /></label>
            <button className="primary">Submit support request</button>
          </form>
        </section>}

        {view === "Settlements" && session.user.role === "seller" && <section className="panel"><DataTable rows={rows} columns={["amountCents", "status", "periodStart", "periodEnd"]} /></section>}

        {view === "Promotions" && <section className="panel narrow">
          <h2>Create a discount</h2><form className="form-stack" onSubmit={(event) => void createPromotion(event)}>
            <label>Code<input name="code" required minLength={2} maxLength={40} /></label>
            <label>Discount (%)<input name="discountPercent" type="number" min="1" max="90" required /></label>
            <label>Maximum redemptions<input name="maxRedemptions" type="number" min="1" required /></label>
            <button className="primary">Create promotion</button>
          </form>
        </section>}

        {view === "Settlements" && session.user.role === "admin" && <section className="panel narrow">
          <h2>Generate seller payouts</h2><form className="form-stack" onSubmit={(event) => void generateSettlements(event)}>
            <label>Period start<input type="date" name="periodStart" required /></label>
            <label>Period end<input type="date" name="periodEnd" required /></label>
            <button className="primary">Calculate settlements</button>
          </form><DataTable rows={rows} columns={["sellerId", "amountCents", "status"]} />
        </section>}

        {view === "Overview" && <section className="metric-grid">
          <Metric label="Paid orders" value={summary.orders} /><Metric label="Marketplace revenue" value={money(Number(summary.revenueCents || 0))} />
          <Metric label="Sellers" value={summary.sellers} /><Metric label="Pending applications" value={summary.pendingSellerApplications} />
          <Metric label="Accounts" value={summary.users} /><Metric label="Pending returns" value={summary.pendingReturns} /><Metric label="Open support tickets" value={summary.openSupportTickets} />
        </section>}
      </section>
    </main>
  );
}

function Metric({ label, value }: { label: string; value: unknown }) {
  return <article className="metric"><span>{label}</span><strong>{value === null || value === undefined ? "—" : String(value)}</strong></article>;
}

function DataTable({ rows, columns }: { rows: Row[]; columns: string[] }) {
  if (!rows.length) return <p className="empty">Nothing to show yet.</p>;
  const label = (key: string) => key.replace(/([A-Z])/g, " $1").replace(/^./, (letter) => letter.toUpperCase());
  const format = (key: string, value: Row[string]) => {
    if (value === null || value === undefined) return "—";
    if (key.toLowerCase().includes("cents") && typeof value === "number") return money(value);
    if (Array.isArray(value)) return value.map((item) => typeof item === "object" ? JSON.stringify(item) : String(item)).join(", ");
    return String(value);
  };
  return <div className="table-wrap"><table><thead><tr>{columns.map((column) => <th key={column}>{label(column)}</th>)}</tr></thead>
    <tbody>{rows.map((row, index) => <tr key={String(row.id || row.skuId || index)}>{columns.map((column) => <td key={column}>{format(column, row[column])}</td>)}</tr>)}</tbody></table></div>;
}
