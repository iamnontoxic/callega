"""Direct keep-alive HTTP helper bypassing system proxies for localhost speech workers."""

from __future__ import annotations

import http.client
import threading
import urllib.error
import urllib.parse

_HTTP_TLS = threading.local()


def http_post_keepalive(
    url: str,
    body: bytes,
    headers: dict[str, str],
    timeout: float,
) -> tuple[int, bytes]:
    """Reuse per-thread HTTP(S) keep-alive connections directly (bypassing system proxies)."""
    parsed = urllib.parse.urlsplit(url)
    scheme = (parsed.scheme or "http").lower()
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if scheme == "https" else 80)
    path = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")
    pool: dict[tuple[str, str, int], http.client.HTTPConnection] = getattr(_HTTP_TLS, "pool", None) or {}
    _HTTP_TLS.pool = pool
    key = (scheme, host, port)
    req_headers = dict(headers)
    req_headers["Content-Length"] = str(len(body))
    req_headers.setdefault("Connection", "keep-alive")

    for attempt in range(2):
        conn = pool.get(key)
        try:
            if conn is None:
                conn_cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
                conn = conn_cls(host, port, timeout=timeout)
                pool[key] = conn
            else:
                conn.timeout = timeout
            conn.request("POST", path, body=body, headers=req_headers)
            resp = conn.getresponse()
            data = resp.read()
            status = resp.status
            if resp.will_close:
                try:
                    conn.close()
                except Exception:
                    pass
                pool.pop(key, None)
            if status >= 400:
                msg = data.decode("utf-8", errors="replace")[:400]
                raise urllib.error.HTTPError(url, status, f"HTTP {status}: {msg}", resp.headers, None)
            return status, data
        except urllib.error.HTTPError:
            raise
        except Exception:
            old = pool.pop(key, None)
            if old is not None:
                try:
                    old.close()
                except Exception:
                    pass
            if attempt == 1:
                raise
    raise RuntimeError(f"HTTP POST failed for {url}")
