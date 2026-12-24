"""Local HTTP transport fixture, never a Laya accuracy benchmark or deployment."""
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send_json(self, value):
        body = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/api/version":
            self.send_json({"version": "fixture-1"})
        elif self.path == "/api/tags":
            self.send_json({"models": [{"name": "laya:multilingual", "digest": "a" * 64}]})
        else:
            self.send_error(404)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == "/v1/systemone"
        assert set(body) == {"model", "state", "questions"}
        assert set(body["state"]) == {"query"}
        assert "expected" not in body and "correct" not in body
        # Deliberately constant, independent of both query and sealed gold.
        categories = body["questions"]["intent"]["criteria"]
        self.send_json({"answers": {"intent": {"choice": "product", "confidence": .9,
                       "probabilities": {key: .9 if key == "product" else .1 / 7 for key in categories}}}})


if __name__ == "__main__":
    host, port = os.environ["OLLAYA_HOST"].split(":")
    HTTPServer((host, int(port)), Handler).serve_forever()
