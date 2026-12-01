import os
import unittest
from unittest.mock import patch

from feeder_client import submit_payload, validate_feeder


class FeederClientTests(unittest.TestCase):
    def test_requires_machine_token(self):
        with patch.dict(os.environ, {'SCRAPER_API_TOKEN': ''}):
            with self.assertRaisesRegex(ValueError, 'SCRAPER_API_TOKEN'):
                submit_payload('http://localhost:3000', {})

    def test_remote_http_is_rejected(self):
        with patch.dict(os.environ, {'SCRAPER_API_TOKEN': 'x' * 40}):
            with self.assertRaisesRegex(ValueError, 'HTTPS'):
                submit_payload('http://example.com', {})

    def test_does_not_send_credential_on_redirect(self):
        with patch.dict(os.environ, {'SCRAPER_API_TOKEN': 'x' * 40}):
            with patch('feeder_client.requests.Session.post') as post:
                response = post.return_value
                response.status_code = 202
                result = submit_payload('http://localhost:3000', {'raw_text': 'question'})
                self.assertEqual(result.status_code, 202)
                self.assertFalse(post.call_args.kwargs['allow_redirects'])
                self.assertEqual(post.call_args.kwargs['headers']['X-Scraper-Token'], 'x' * 40)
                self.assertTrue(post.call_args.kwargs['json']['external_id'].startswith('scraper:'))

    def test_accepts_ingest_token_alias(self):
        with patch.dict(os.environ, {'SCRAPER_API_TOKEN': '', 'INGEST_TOKEN': 'y' * 40}):
            with patch('feeder_client.requests.Session.post') as post:
                response = post.return_value
                response.status_code = 202
                submit_payload('http://localhost:3000', {'raw_text': 'question'})
                self.assertEqual(post.call_args.kwargs['headers']['X-Ingest-Token'], 'y' * 40)

    def test_preflight_accepts_healthy_backend_and_valid_token(self):
        with patch.dict(os.environ, {'SCRAPER_API_TOKEN': 'x' * 40}):
            with patch('feeder_client.requests.Session.get') as get, \
                    patch('feeder_client.requests.Session.post') as post:
                get.return_value.status_code = 200
                get.return_value.json.return_value = {'status': 'healthy'}
                post.return_value.status_code = 400  # Auth passed; intentionally empty body rejected.
                validate_feeder('http://localhost:3000')
                self.assertTrue(get.call_args.args[0].endswith('/health'))
                self.assertEqual(post.call_args.kwargs['json'], {})
                self.assertFalse(post.call_args.kwargs['allow_redirects'])

    def test_preflight_reports_rejected_token(self):
        with patch.dict(os.environ, {'SCRAPER_API_TOKEN': 'x' * 40}):
            with patch('feeder_client.requests.Session.get') as get, \
                    patch('feeder_client.requests.Session.post') as post:
                get.return_value.status_code = 200
                get.return_value.json.return_value = {'status': 'healthy'}
                post.return_value.status_code = 401
                with self.assertRaisesRegex(RuntimeError, 'rejected the scraper credential'):
                    validate_feeder('http://localhost:3000')

    def test_preflight_reports_unhealthy_backend(self):
        with patch.dict(os.environ, {'SCRAPER_API_TOKEN': 'x' * 40}):
            with patch('feeder_client.requests.Session.get') as get, \
                    patch('feeder_client.requests.Session.post') as post:
                get.return_value.status_code = 503
                with self.assertRaisesRegex(RuntimeError, 'health check failed with HTTP 503'):
                    validate_feeder('http://localhost:3000')
                post.assert_not_called()


if __name__ == '__main__':
    unittest.main()
