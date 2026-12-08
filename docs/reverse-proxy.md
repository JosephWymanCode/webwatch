# Running WebWatch behind a reverse proxy

If you expose WebWatch on a domain over HTTPS, put a reverse proxy in front of it and set `WEBWATCH_TRUST_PROXY` so WebWatch reads each visitor's real IP address from `X-Forwarded-For` for the wrong-password lockout.

## WebWatch environment

Set these environment variables on WebWatch (or in `docker-compose.yml`):

```bash
WEBWATCH_HOST=127.0.0.1   # or 0.0.0.0 if the proxy runs in another container
WEBWATCH_PORT=8000
WEBWATCH_PASSWORD=change-me
WEBWATCH_TRUST_PROXY=1    # number of reverse proxies in front of WebWatch
```

> **Note:** Set `WEBWATCH_TRUST_PROXY` to the exact number of proxies between the browser and WebWatch (`1` for a single Caddy or nginx instance; `2` if Cloudflare or another proxy sits in front of it).

## Caddy

Caddy provisions and renews Let's Encrypt HTTPS certificates automatically:

```caddyfile
watch.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8000
    header {
        Strict-Transport-Security "max-age=31536000"
        X-Content-Type-Options nosniff
        Referrer-Policy no-referrer
        -Server
    }
}
```

## nginx

With Certbot / Let's Encrypt certificates on Ubuntu or Debian:

```nginx
server {
    listen 80;
    server_name watch.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name watch.example.com;

    ssl_certificate     /etc/letsencrypt/live/watch.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/watch.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

If WebWatch runs in Docker alongside a proxy container on the same Docker network, replace `127.0.0.1:8000` with `webwatch:8000` (as in [deploy/oracle/Caddyfile](../deploy/oracle/Caddyfile)).
