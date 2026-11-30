"""Shared helpers for sending scraped questions to the backend's /api/ingest route.

The backend requires authentication on /api/ingest. Scrapers authenticate with the
shared INGEST_TOKEN (sent as the X-Ingest-Token header), which the backend accepts
for question ingestion only.
"""
from __future__ import annotations

import os
from typing import Dict


def ingest_headers() -> Dict[str, str]:
    """Headers for POST /api/ingest. Empty if INGEST_TOKEN is not configured."""
    token = os.getenv("INGEST_TOKEN", "").strip()
    return {"X-Ingest-Token": token} if token else {}

