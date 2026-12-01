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
    url, headers = _authenticated_endpoint(api_base)
    data = dict(payload)
    if not data.get('external_id'):
        fingerprint = json.dumps(data, sort_keys=True, separators=(',', ':'), ensure_ascii=False)
        data['external_id'] = 'scraper:' + hashlib.sha256(fingerprint.encode()).hexdigest()
    return _request_session().post(url, json=data, headers=headers,
                                   timeout=(5, 30), allow_redirects=False)


def validate_feeder(api_base: str) -> None:
    """Check backend health and scraper credentials without enqueueing a question.

    The authenticated probe intentionally sends an empty payload. The ingest
    route authenticates before validating the body, so 400 confirms the token
    was accepted and the payload was rejected as expected.
    """
    _validate_api_base(api_base)
    health_url = f'{api_base.rstrip("/")}/health'
    with _request_session() as session:
        health = session.get(health_url, timeout=(5, 15), allow_redirects=False)
        if health.status_code != 200:
            raise RuntimeError(f'Feeder health check failed with HTTP {health.status_code}.')
        try:
            health_data = health.json()
        except ValueError as exc:
            raise RuntimeError('Feeder health check returned invalid JSON.') from exc
        if health_data.get('status') != 'healthy':
            raise RuntimeError(f'Feeder health status is {health_data.get("status", "unknown")}.')

        ingest_url, headers = _authenticated_endpoint(api_base)
        probe = session.post(ingest_url, json={}, headers=headers,
                             timeout=(5, 15), allow_redirects=False)
    if probe.status_code in {401, 403}:
        raise RuntimeError(f'Feeder rejected the scraper credential with HTTP {probe.status_code}.')
    if probe.status_code != 400:
        raise RuntimeError(
            f'Feeder auth probe expected HTTP 400 for an empty payload, got HTTP {probe.status_code}.'
        )


def _validate_api_base(api_base: str):
    parsed = urlparse(api_base)
    if parsed.scheme not in {'http', 'https'} or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('FEEDER_API_URL must be a valid HTTP(S) backend URL without credentials.')
    if parsed.scheme != 'https' and parsed.hostname not in {'localhost', '127.0.0.1', '::1'}:
        raise ValueError('Use HTTPS for remote scraper authentication.')
    return parsed


def _authenticated_endpoint(api_base: str):
    scraper_token = os.getenv('SCRAPER_API_TOKEN', '').strip()
    ingest_token = os.getenv('INGEST_TOKEN', '').strip()
    token = scraper_token or ingest_token
    if len(token) < 32:
        raise ValueError('Set SCRAPER_API_TOKEN or INGEST_TOKEN (at least 32 characters) to match the backend ingestion token.')
    token_header = 'X-Scraper-Token' if scraper_token else 'X-Ingest-Token'
    _validate_api_base(api_base)
    return api_base.rstrip('/') + '/api/ingest', {token_header: token}


def _request_session():
    retries = Retry(total=3, backoff_factor=1, allowed_methods={'POST'},
                    status_forcelist=[502, 503, 504], respect_retry_after_header=False)
    session = requests.Session()
    session.mount('http://', HTTPAdapter(max_retries=retries))
    session.mount('https://', HTTPAdapter(max_retries=retries))
    return session
