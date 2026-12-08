# Running WebWatch behind a reverse proxy

WebWatch serves its own dashboard on `http://127.0.0.1:8000` (bound to localhost by default). To expose it over HTTPS you can put a reverse proxy in front of it. Two settings matter:

- **`WEBWATCH_PASSWORD`** — set a dashboard password before exposing WebWatch beyond localhost. It is required for anything reachable over the network.
- **`WEBWATCH_TRUST_PROXY`** — the number of reverse proxies in front of WebWatch (e.g. `1`). This makes WebWatch read the real client address from `X-Forwarded-For` so the wrong-password lockout works correctly. `0` (the default) means WebWatch is connected directly.

> If your proxy sits on the same machine, keep `WEBWATCH_HOST=127.0.0.1` (the default) so the dashboard itself is not reachable directly. If WebWatch runs in another container, point the proxy at that container's host/port.

## Caddy

`Caddyfile`:

```
webwatch.example.com {
    reverse_proxy 127.0.0.1:8000 {
        header_up X-Forwarded-For {remote_host}
        header_up X-Forwarded-Proto {scheme}
    }
}
```

Caddy terminates TLS automatically (it provisions and renews a certificate). With exactly one proxy in front of WebWatch, set:

```
WEBWATCH_PASSWORD=your-strong-password
WEBWATCH_TRUST_PROXY=1
WEBWATCH_HOST=127.0.0.1
WEBWATCH_PORT=8000
```

## nginx

`/etc/nginx/sites-available/webwatch` (adjust `server_name` and the certificate paths for your setup):

```nginx
server {
    listen 443 ssl;
    server_name webwatch.example.com;

    ssl_certificate     /etc/letsencrypt/live/webwatch.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/webwatch.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_http_version 1.1;
    }
}

server {
    listen 80;
    server_name webwatch.example.com;
    return 301 https://$host$request_uri;
}
```

With exactly one proxy in front of WebWatch, set:

```
WEBWATCH_PASSWORD=your-strong-password
WEBWATCH_TRUST_PROXY=1
WEBWATCH_HOST=127.0.0.1
WEBWATCH_PORT=8000
```

## Verifying it works

1. Start WebWatch with the environment variables above.
2. Start (or reload) your proxy and open `https://webwatch.example.com`.
3. Log in with `WEBWATCH_PASSWORD`; the dashboard should load.
4. Enter the password wrong a few times: the lockout should kick in after repeated failures (this only works correctly when `WEBWATCH_TRUST_PROXY` matches your proxy chain).
