import os
import unittest
from unittest.mock import Mock, patch

from services.masterdb import masterdb_client


class MasterdbClientAuthTests(unittest.TestCase):
    @patch.dict(os.environ, {
        "SARATHI_URL": "http://sarathi.test",
        "SARATHI_ACTOR": "tantra-core",
    }, clear=False)
    @patch("services.masterdb.masterdb_client.requests.post")
    def test_token_request_uses_rs256_sarathi_principal(self, post):
        response = Mock()
        response.json.return_value = {"token": "test-token"}
        post.return_value = response

        self.assertEqual(masterdb_client.get_masterdb_token(), "test-token")
        args, kwargs = post.call_args
        self.assertEqual(args[0], "http://sarathi.test/token")
        self.assertEqual(kwargs["timeout"], masterdb_client.TIMEOUT_SECONDS)
        payload = kwargs["json"]
        self.assertEqual(
            {key: payload[key] for key in ("algorithm", "actor", "audience", "roles")},
            {
                "algorithm": "RS256",
                "actor": "tantra-core",
                "audience": "masterdb",
                "roles": ["ecosystem-reader"],
            },
        )
        self.assertRegex(payload["trace_id"], r"^[0-9a-f-]{36}$")
        self.assertRegex(payload["execution_id"], r"^[0-9a-f-]{36}$")

    @patch.dict(os.environ, {"SARATHI_URL": "http://sarathi.test"}, clear=False)
    @patch("services.masterdb.masterdb_client.requests.post")
    def test_token_request_fails_if_sarathi_returns_no_token(self, post):
        response = Mock()
        response.json.return_value = {}
        post.return_value = response

        with self.assertRaisesRegex(RuntimeError, "Sarathi did not return an RS256 token"):
            masterdb_client.get_masterdb_token()

    @patch.dict(os.environ, {"SARATHI_URL": "http://sarathi.test"}, clear=False)
    @patch.object(masterdb_client, "MASTERDB_BASE_URL", "http://masterdb.test")
    @patch("services.masterdb.masterdb_client.requests.request")
    @patch("services.masterdb.masterdb_client.requests.post")
    def test_discovery_uses_sarathi_bearer_and_tantra_route(self, post, request):
        token_response = Mock()
        token_response.json.return_value = {"token": "test-token"}
        post.return_value = token_response
        masterdb_response = Mock()
        masterdb_response.json.return_value = [{"capability_id": "cap-gev-earthquake-monitoring"}]
        request.return_value = masterdb_response

        result = masterdb_client.discover_capabilities(search="earthquake")

        self.assertEqual(result[0]["capability_id"], "cap-gev-earthquake-monitoring")
        self.assertEqual(request.call_args.args[:2], (
            "GET",
            "http://masterdb.test/tantra/capabilities",
        ))
        self.assertEqual(
            request.call_args.kwargs["headers"]["Authorization"],
            "Bearer test-token",
        )
        self.assertEqual(request.call_args.kwargs["params"], {"search": "earthquake"})


if __name__ == "__main__":
    unittest.main()
