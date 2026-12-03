from fastapi.testclient import TestClient

from main import app

client = TestClient(app)


def test_health_and_explainable_recommendation_fallback():
    assert client.get("/health").json()["status"] == "ok"
    response = client.post("/recommendations", json={"customer_id": "customer-1"})
    assert response.status_code == 200
    assert response.json()["source"] == "popular_fallback"
    assert "No useful browsing" in response.json()["explanation"]


def test_recommendations_use_history_and_do_not_recommend_purchased_item():
    response = client.post(
        "/recommendations",
        json={"customer_id": "customer-1", "purchase_ids": ["sku-aura"], "limit": 5},
    )
    assert response.status_code == 200
    assert response.json()["source"] == "purchase_history"
    assert "sku-aura" not in [item["id"] for item in response.json()["data"]]


def test_pricing_calculates_discount_commission_and_payout_in_cents():
    response = client.post(
        "/pricing/calculate",
        json={
            "list_price_cents": 1001,
            "promotion_percent": 10,
            "commission_percent": 15,
        },
    )
    assert response.status_code == 200
    assert response.json() == {
        "listPriceCents": 1001,
        "discountCents": 100,
        "finalPriceCents": 901,
        "commissionCents": 135,
        "sellerPayoutCents": 766,
    }


def test_feed_normalization_is_deterministic_and_rejects_bad_or_duplicate_skus():
    response = client.post(
        "/feeds/normalize",
        json={
            "rows": [
                {
                    "vendor_sku": "  ab-1 ",
                    "name": "  Desk   Lamp ",
                    "category": " home decor ",
                    "price_cents": 1299,
                    "quantity": 3,
                },
                {
                    "vendor_sku": "AB-1",
                    "name": "Duplicate SKU",
                    "category": "Home",
                    "price_cents": 100,
                    "quantity": 1,
                },
                {"vendor_sku": "broken"},
            ]
        },
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["accepted"][0] == {
        "vendorSku": "AB-1",
        "name": "Desk Lamp",
        "category": "Home Decor",
        "priceCents": 1299,
        "quantity": 3,
    }
    assert len(payload["rejected"]) == 2


def test_bulk_feed_and_benchmark_run():
    feed = client.post(
        "/feeds/process",
        json={
            "rows": [
                {
                    "vendor_sku": "TEST-1",
                    "name": "Sample item",
                    "category": "Home",
                    "price_cents": 1000,
                    "quantity": 2,
                }
            ]
        },
    )
    assert feed.status_code == 200
    assert feed.json()["items"][0]["commissionCents"] == 100
    benchmark = client.get("/benchmark?records=100")
    assert benchmark.status_code == 200
    assert benchmark.json()["records"] == 100
