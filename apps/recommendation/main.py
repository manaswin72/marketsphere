from decimal import Decimal, ROUND_HALF_UP
from time import perf_counter
from typing import Dict, List, Optional

from fastapi import FastAPI, Query
from pydantic import BaseModel, Field, ValidationError, conint, confloat

app = FastAPI(
    title="MarketSphere Processing Service",
    description="Deterministic recommendations, marketplace pricing, and bulk catalog-feed normalization.",
    version="1.0.0",
)

PRODUCTS = [
    {"id": "sku-aura", "name": "Aura Wireless Headphones", "category": "Audio", "score": 98},
    {"id": "sku-watch", "name": "Pulse Smart Watch", "category": "Wearables", "score": 95},
    {"id": "sku-lamp", "name": "Arc Desk Lamp", "category": "Home", "score": 93},
    {"id": "sku-travel", "name": "Form Carry-On 38L", "category": "Travel", "score": 91},
    {"id": "sku-keys", "name": "Studio Mechanical Keys", "category": "Workspace", "score": 89},
]


class RecommendationRequest(BaseModel):
    customer_id: str = Field(..., min_length=1, max_length=120)
    purchase_ids: List[str] = Field(default_factory=list, max_items=100)
    browse_category: Optional[str] = Field(default=None, max_length=60)
    limit: conint(ge=1, le=20) = 3


class PricingRequest(BaseModel):
    list_price_cents: conint(ge=0, le=100_000_000)
    promotion_percent: confloat(ge=0, le=100) = 0
    commission_percent: confloat(ge=0, le=100) = 0


class FeedBatch(BaseModel):
    rows: List[Dict] = Field(..., min_items=1, max_items=5000)


class FeedRow(BaseModel):
    vendor_sku: str = Field(..., min_length=1, max_length=80)
    name: str = Field(..., min_length=2, max_length=160)
    category: str = Field(..., min_length=2, max_length=60)
    price_cents: conint(ge=0, le=100_000_000)
    quantity: conint(ge=0, le=1_000_000)


@app.get("/health")
def health():
    return {"status": "ok", "service": "recommendation"}


def build_recommendations(customer_id, purchase_ids, browse_category, limit):
    purchased = set(purchase_ids)
    history = bool(purchase_ids or browse_category)
    category = (browse_category or "").strip().lower()
    candidates = [item for item in PRODUCTS if item["id"] not in purchased]
    matches = [
        item for item in candidates
        if category and item["category"].lower() == category
    ]
    if matches:
        selected = matches
        source = "category_match"
        reason = "Matches the supplied browsing category."
    elif history and purchased:
        purchased_categories = {
            item["category"] for item in PRODUCTS if item["id"] in purchased
        }
        selected = [
            item for item in candidates
            if item["category"] in purchased_categories
        ] or candidates
        selected.sort(key=lambda item: (-item["score"], item["id"]))
        source = "purchase_history"
        reason = "Ranked from categories represented in purchase history."
    else:
        selected = candidates
        source = "popular_fallback"
        reason = "No useful browsing or purchase history; ranked by synthetic popularity."
    return {
        "customerId": customer_id,
        "source": source,
        "explanation": reason,
        "data": selected[:limit],
    }


@app.get("/recommendations")
def get_recommendations(
    customer_id: str = Query(..., min_length=1, max_length=120),
    limit: int = Query(3, ge=1, le=20),
):
    return build_recommendations(customer_id, [], None, limit)


@app.post("/recommendations")
def recommend(request: RecommendationRequest):
    return build_recommendations(
        request.customer_id,
        request.purchase_ids,
        request.browse_category,
        request.limit,
    )


@app.post("/pricing/calculate")
def calculate_pricing(request: PricingRequest):
    list_price = Decimal(request.list_price_cents)
    discount = (list_price * Decimal(str(request.promotion_percent)) / 100).quantize(
        Decimal("1"), rounding=ROUND_HALF_UP
    )
    final_price = max(Decimal(0), list_price - discount)
    commission = (
        final_price * Decimal(str(request.commission_percent)) / 100
    ).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
    return {
        "listPriceCents": int(list_price),
        "discountCents": int(discount),
        "finalPriceCents": int(final_price),
        "commissionCents": int(commission),
        "sellerPayoutCents": int(final_price - commission),
    }


def normalize_feed_row(raw):
    row = FeedRow.parse_obj(raw)
    return {
        "vendorSku": row.vendor_sku.strip().upper(),
        "name": " ".join(row.name.split()),
        "category": row.category.strip().title(),
        "priceCents": row.price_cents,
        "quantity": row.quantity,
    }


@app.post("/feeds/normalize")
def normalize_feed(batch: FeedBatch):
    accepted = []
    rejected = []
    seen = set()
    for index, raw in enumerate(batch.rows):
        try:
            row = normalize_feed_row(raw)
            if row["vendorSku"] in seen:
                raise ValueError("Duplicate vendor_sku in this feed")
            seen.add(row["vendorSku"])
            accepted.append(row)
        except (ValidationError, ValueError) as error:
            if isinstance(error, ValidationError):
                message = error.errors()[0]["msg"]
            else:
                message = str(error)
            rejected.append({"index": index, "error": message})
    return {"accepted": accepted, "rejected": rejected, "total": len(batch.rows)}


@app.post("/feeds/process")
def process_feed(batch: FeedBatch):
    normalized = normalize_feed(batch)
    priced = []
    for row in normalized["accepted"]:
        priced.append({
            **row,
            "commissionCents": int(
                (Decimal(row["priceCents"]) * Decimal("0.10")).quantize(
                    Decimal("1"), rounding=ROUND_HALF_UP
                )
            ),
        })
    return {
        "items": priced,
        "rejected": normalized["rejected"],
        "total": normalized["total"],
        "processed": len(priced),
    }


@app.get("/benchmark")
def benchmark(records: int = Query(1000, ge=1, le=10000)):
    sample = {
        "vendor_sku": "BENCH-1",
        "name": "Benchmark Product",
        "category": "General",
        "price_cents": 1000,
        "quantity": 1,
    }
    start = perf_counter()
    for index in range(records):
        row = dict(sample, vendor_sku="BENCH-{}".format(index))
        normalize_feed_row(row)
    elapsed_ms = (perf_counter() - start) * 1000
    return {
        "records": records,
        "elapsedMilliseconds": round(elapsed_ms, 3),
        "recordsPerSecond": round(records * 1000 / max(elapsed_ms, 0.001), 2),
    }
