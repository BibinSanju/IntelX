"""Authenticated, idempotent submission shared by every scraper."""
import hashlib
import json
import os
from pathlib import Path
from urllib.parse import urlparse

import requests
from dotenv import load_dotenv
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / '.env')
load_dotenv(ROOT / 'backend' / '.env')


def submit_payload(api_base: str, payload: dict) -> requests.Response:
    scraper_token = os.getenv('SCRAPER_API_TOKEN', '').strip()
    ingest_token = os.getenv('INGEST_TOKEN', '').strip()
    token = scraper_token or ingest_token
    if len(token) < 32:
        raise ValueError('Set SCRAPER_API_TOKEN or INGEST_TOKEN (at least 32 characters) to match the backend ingestion token.')
    token_header = 'X-Scraper-Token' if scraper_token else 'X-Ingest-Token'
    parsed = urlparse(api_base)
    if parsed.scheme not in {'http', 'https'} or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('FEEDER_API_URL must be a valid HTTP(S) backend URL without credentials.')
    if parsed.scheme != 'https' and parsed.hostname not in {'localhost', '127.0.0.1', '::1'}:
        raise ValueError('Use HTTPS for remote scraper authentication.')
    data = dict(payload)
    if not data.get('external_id'):
        fingerprint = json.dumps(data, sort_keys=True, separators=(',', ':'), ensure_ascii=False)
        data['external_id'] = 'scraper:' + hashlib.sha256(fingerprint.encode()).hexdigest()
    retries = Retry(total=3, backoff_factor=1, allowed_methods={'POST'},
                    status_forcelist=[502, 503, 504], respect_retry_after_header=False)
    with requests.Session() as session:
        session.mount('http://', HTTPAdapter(max_retries=retries))
        session.mount('https://', HTTPAdapter(max_retries=retries))
        # Never forward the machine credential to a redirect target.
        return session.post(api_base.rstrip('/') + '/api/ingest', json=data,
                            headers={token_header: token}, timeout=(5, 30), allow_redirects=False)
