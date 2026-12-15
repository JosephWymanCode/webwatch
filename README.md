<div align="center">

# WebWatch

**A free, self-hosted monitor for online stores and web pages.**
Get alerted when products appear, vanish, change price, or sell out, without handing your data to anyone.

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![Node.js 22.13+](https://img.shields.io/badge/node-%E2%89%A522.13-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white)
![Docker ready](https://img.shields.io/badge/docker-ready-2496ed?logo=docker&logoColor=white)
[![Sponsor](https://img.shields.io/badge/sponsor-%E2%9D%A4-ea4aaa?logo=github-sponsors&logoColor=white)](https://github.com/sponsors/JosephWymanCode)

<img src="docs/screenshots/dashboard.png" alt="WebWatch dashboard showing new products, price drops and restocks" width="800">

<sub>Screenshots use a demo store, not real data.</sub>

</div>

## Why WebWatch?

- **Self-hosted and private.** Runs on your own machine; your watch list and history never leave it.
- **No AI, no accounts, no paid services.**
- **Works on almost any shop**, from Shopify and WooCommerce to sites you teach it by clicking.
- **Polite by design.** Honors `robots.txt` and never hammers a store.

## Features

WebWatch tells you when a store or page:

- **adds new products** (with image and price)
- **removes products** (confirmed over two checks, so a hiccup doesn't cause a false alarm)
- **changes prices**: every size/colour is tracked separately, with a **price history** chart per option
- **sells out or restocks**, including individual sizes or colours
- **changes stock quantity**, on stores that publish it
- **changes any page's text**, with a before/after diff and optional screenshots

**Choose what to watch.** After adding a store you pick which products to follow (all by default, with search and
filters). Products you don't watch stay silent, but brand-new products always alert you.

**Works on any shop.** Shopify, WooCommerce and stores with structured data are read automatically. For anything
else, WebWatch opens the page in a hidden browser and you **click on a product** to show it where the products are,
then pick all of them or just the ones you want.

**Built for many sites.** Add hundreds of stores at once by pasting a list, organise them with tags, act on many
at a time, and get alerts instantly or as hourly/daily digests. Checks are polite: never more than one request to a
store at a time, with automatic back-off when a site keeps failing. (Tested with 300 sites and 60,000 products.)

Notifications can go to **browser notifications** (even with the tab closed, on desktop and phone), **desktop
pop-ups, phone push (ntfy), Discord, email, Telegram, SMS** (carrier email gateway, free; or Twilio, paid) or any
**webhook**. Rules narrow each destination by site, tag, change type, minimum % price move, or title keywords.

<div align="center"><img src="docs/screenshots/product.png" alt="Per-option price history chart" width="700"></div>

## How it reads stores

| Reader | Works with | What you get |
| --- | --- | --- |
| **Shopify** | Any Shopify store (auto-detected) | Every product, variants, price, availability, sometimes quantity |
| **WooCommerce** | WordPress + WooCommerce stores (auto-detected) | Products, price, stock status, low-stock counts |
| **Structured data** | Most other stores (schema.org data embedded for Google) | Product pages found from a category page or the sitemap |
| **Click-to-pick** | Anything else | Click a product on the page; WebWatch finds the rest (needs the headless browser) |
| **Page watch** | Any page | Text diff of the whole page or one element, plus screenshots |

> Exact stock quantities only appear when a store publishes them. Many stores only say "in stock" or "sold out".

## Quick start (Windows, macOS, Linux)

Requires **Node.js 22.13 or newer** ([nodejs.org](https://nodejs.org)).

```bash
npm install
npm run build
npm start            # open http://localhost:8000
```

On Windows you can just double-click **`start-webwatch.bat`**.

Optional: install the headless browser for JavaScript-heavy sites and screenshots:

```bash
npm run install-browser
```

### Run it 24/7

WebWatch only checks while it's running. To keep it going around the clock, run it on something that's always on (an always-on PC, a Raspberry Pi 4/5, or a NAS) with Docker:

```bash
echo "WEBWATCH_PASSWORD=pick-a-long-password" > .env
docker compose up -d --build     # dashboard on http://<that-machine>:8000
```

To expose the dashboard over HTTPS instead of raw HTTP, see [docs/reverse-proxy.md](docs/reverse-proxy.md) for Caddy and nginx examples — set `WEBWATCH_TRUST_PROXY` to the number of proxies in front of WebWatch.

Data lives in `./data` (SQLite database and snapshots). WebWatch saves a safe copy of the database to `data/backups` once a day (the last 7 are kept). To back up, copy those files, or stop WebWatch and copy the whole folder; copying the folder while it runs can give a broken copy. **Settings → Export settings** saves sites and notification setup only, not price history.

Using Docker with an existing `./data` folder from an older version? The container now runs as the `node` user (id 1000): run `sudo chown -R 1000:1000 data` once.

**No always-on machine?** Oracle Cloud's Always Free tier gives you a free Arm VM that runs WebWatch around the clock, with HTTPS and a password. See [deploy/oracle/README.md](deploy/oracle/README.md).

To start it automatically with Windows instead, put a shortcut to `start-webwatch.bat` in `shell:startup` (press Win+R and type `shell:startup`).

> **Security:** WebWatch listens only on `localhost` unless you set `WEBWATCH_HOST=0.0.0.0` (Docker does this). Listening on any other address requires `WEBWATCH_PASSWORD` (or `WEBWATCH_ALLOW_NO_PASSWORD=1`), or it won't start. Without a password on `localhost`, open it as `http://localhost:8000` or `http://127.0.0.1:8000`; other host names are refused so web pages can't reach it.

## Configuration

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `WEBWATCH_PORT` | `8000` | HTTP port |
| `WEBWATCH_HOST` | `127.0.0.1` | Bind address (`0.0.0.0` to allow other devices) |
| `WEBWATCH_DATA_DIR` | `./data` | Database and snapshots folder |
| `WEBWATCH_PASSWORD` | *(none)* | Turns on a password prompt for the dashboard (10 wrong tries locks an address out for 15 minutes) |
| `WEBWATCH_ALLOW_NO_PASSWORD` | `0` | WebWatch refuses to start on a non-localhost address without a password; set `1` to allow it on a network only you use |
| `WEBWATCH_TRUST_PROXY` | `0` | Number of reverse proxies in front of WebWatch (e.g. `1` behind Caddy or nginx), so it sees visitors' real addresses |

`GET /healthz` answers `{"ok":true}` without a password while WebWatch and its database are working, for uptime monitors. The Docker image uses it as its health check.

Everything else (intervals, politeness delay, robots.txt, retention, screenshots) is in the dashboard under **Settings**.

## Responsible scraping

WebWatch follows `robots.txt` by default, spaces out requests to the same store, retries politely when rate-limited, and won't check a site more often than every 5 minutes. Respect each site's terms of service.

## Development

```bash
npm run dev          # API on :8000 + dashboard with hot reload on :5173
npm test             # adapters, diff engine, notifications, picker (real browser) and end-to-end tests
npm run loadtest     # 300 sites / 60k products through the real scheduler; checks per-store limits and API speed
npm run check -w server -- https://some-store.com   # try a reader from the command line
```

Project layout:

```
server/src/
  adapters/    one file per store reader (add new ones in adapters/index.ts)
  diff/        product and text change detection
  engine/      checker (scan → diff → save → notify) and scheduler
  notify/      notification channels and rule matching
  db/          SQLite schema and versioned migrations
  api/         REST API used by the dashboard
web/src/       React dashboard
```

**Upgrades:** database changes go in `server/src/db/migrations.ts` as new numbered migrations. They run automatically on start, so existing users keep their data.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and guidelines. Look for [`good first issue`](https://github.com/JosephWymanCode/webwatch/labels/good%20first%20issue) to get started.

## Support the project

WebWatch is free and MIT-licensed. If it saves you money or time, you can support its development through [GitHub Sponsors](https://github.com/sponsors/JosephWymanCode). Stars and bug reports help too.

## License

[MIT](LICENSE)
