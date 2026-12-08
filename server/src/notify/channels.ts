import nodemailer from "nodemailer";
import { showDesktopNotification } from "./desktop.js";
import { sendPush } from "./push.js";
import { getSettings } from "../settings.js";
import { EVENT_META, eventDetail, eventLine, eventLink, messageLink, money, NotifyEvent, summaryTitle } from "./format.js";

export interface ChannelField {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean";
  placeholder?: string;
  required?: boolean;
}

export interface ChannelType {
  id: string;
  name: string;
  description: string;
  free: boolean;
  fields: ChannelField[];
  send(config: Record<string, any>, events: NotifyEvent[]): Promise<void>;
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

function required(config: Record<string, any>, ...keys: string[]) {
  for (const k of keys) if (!config[k]) throw new Error(`Missing setting: ${k}`);
}

function capped(events: NotifyEvent[]) {
  const max = getSettings().maxEventsPerMessage;
  return { shown: events.slice(0, max), more: Math.max(0, events.length - max) };
}

function plainText(events: NotifyEvent[]) {
  const { shown, more } = capped(events);
  // One change: a single link at the end. Several: each change gets its own link underneath.
  const lines = events.length === 1 ? shown.map(eventLine) : shown.flatMap((e) => [eventLine(e), eventLink(e) ?? ""]).filter(Boolean);
  if (more) lines.push(`…and ${more} more`);
  const link = events.length === 1 ? messageLink(events) : null;
  if (link) lines.push(link);
  return lines.join("\n");
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const discord: ChannelType = {
  id: "discord",
  name: "Discord",
  description: "Posts to a channel via webhook (Channel settings → Integrations → Webhooks).",
  free: true,
  fields: [{ key: "webhookUrl", label: "Webhook URL", type: "password", required: true, placeholder: "https://discord.com/api/webhooks/..." }],
  async send(c, events) {
    required(c, "webhookUrl");
    const { shown, more } = capped(events);
    const store = events.length > 1 ? messageLink(events) : null;
    const embeds = shown.slice(0, 10).map((e) => {
      const m = EVENT_META[e.type];
      return {
        title: `${m.emoji} ${e.title}`.slice(0, 256),
        url: eventLink(e) ?? undefined,
        description: [m.label, eventDetail(e)].filter(Boolean).join(" — ").slice(0, 2000),
        color: m.color,
        thumbnail: e.image ? { url: e.image } : undefined,
        footer: { text: e.siteName },
        timestamp: e.at,
      };
    });
    await post(c.webhookUrl, {
      username: "WebWatch",
      content: `**${summaryTitle(events)}**${more ? ` (+${more} more)` : ""}${store ? ` · <${store}>` : ""}`,
      embeds,
    });
  },
};

const ntfy: ChannelType = {
  id: "ntfy",
  name: "Phone push (ntfy)",
  description: "Free push notifications through the open-source ntfy app (Android/iOS). Pick a hard-to-guess topic name and subscribe to it in the app.",
  free: true,
  fields: [
    { key: "topic", label: "Topic", type: "text", required: true, placeholder: "webwatch-7f3k2q" },
    { key: "server", label: "Server", type: "text", placeholder: "https://ntfy.sh" },
    { key: "token", label: "Access token (optional)", type: "password" },
    { key: "priority", label: "Priority 1-5", type: "number", placeholder: "3" },
  ],
  async send(c, events) {
    required(c, "topic");
    const server = (c.server || "https://ntfy.sh").replace(/\/$/, "");
    const one = events.length === 1 ? events[0] : undefined;
    await post(
      server,
      {
        topic: c.topic,
        title: summaryTitle(events),
        message: plainText(events),
        tags: [...new Set(events.map((e) => EVENT_META[e.type].tag))].slice(0, 5),
        priority: Number(c.priority) || 3,
        click: messageLink(events) ?? undefined,
        attach: one?.image ?? undefined,
      },
      c.token ? { Authorization: `Bearer ${c.token}` } : {},
    );
  },
};

const pushover: ChannelType = {
  id: "pushover",
  name: "Phone push (Pushover)",
  description: "Push notifications through the Pushover app (Android/iOS). Create an application at pushover.net to get an API token.",
  free: false,
  fields: [
    { key: "userKey", label: "User key", type: "text", required: true, placeholder: "uXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX" },
    { key: "apiToken", label: "API token / application key", type: "password", required: true, placeholder: "aXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX" },
  ],
  async send(c, events) {
    required(c, "userKey", "apiToken");
    const params = new URLSearchParams({
      token: c.apiToken,
      user: c.userKey,
      title: `WebWatch: ${summaryTitle(events)}`.slice(0, 250),
      message: plainText(events).slice(0, 1024),
    });
    const link = events.length === 1 ? messageLink(events) : null;
    if (link) {
      params.set("url", link);
      params.set("url_title", "Open");
    }
    const res = await fetch("https://api.pushover.net/1/messages.json", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`Pushover HTTP ${res.status}: ${(await res.text()).slice(0,200)}`);
  },
};

const telegram: ChannelType = {
  id: "telegram",
  name: "Telegram",
  description: "Messages from your own bot. Create one with @BotFather, send it a message, then use your chat ID.",
  free: true,
  fields: [
    { key: "botToken", label: "Bot token", type: "password", required: true },
    { key: "chatId", label: "Chat ID", type: "text", required: true },
  ],
  async send(c, events) {
    required(c, "botToken", "chatId");
    const { shown, more } = capped(events);
    const lines = shown.map((e) => {
      const link = eventLink(e);
      const t = link ? `<a href="${esc(link)}">${esc(e.title)}</a>` : esc(e.title);
      const d = eventDetail(e);
      return `${EVENT_META[e.type].emoji} <b>${EVENT_META[e.type].label}</b>: ${t}${d ? ` — ${esc(d)}` : ""}`;
    });
    if (more) lines.push(`…and ${more} more`);
    await post(`https://api.telegram.org/bot${c.botToken}/sendMessage`, {
      chat_id: c.chatId,
      text: `<b>${esc(summaryTitle(events))}</b>\n${lines.join("\n")}`,
      parse_mode: "HTML",
      disable_web_page_preview: events.length !== 1,
    });
  },
};

function transport(c: Record<string, any>) {
  required(c, "host", "from", "to");
  const port = Number(c.port) || 587;
  return nodemailer.createTransport({
    host: c.host,
    port,
    secure: c.secure ?? port === 465,
    auth: c.user ? { user: c.user, pass: c.pass } : undefined,
  });
}

const emailFields: ChannelField[] = [
  { key: "host", label: "SMTP host", type: "text", required: true, placeholder: "smtp.gmail.com" },
  { key: "port", label: "Port", type: "number", placeholder: "587" },
  { key: "secure", label: "Use SSL (port 465)", type: "boolean" },
  { key: "user", label: "Username", type: "text", placeholder: "you@gmail.com" },
  { key: "pass", label: "Password / app password", type: "password" },
  { key: "from", label: "From address", type: "text", required: true },
];

const email: ChannelType = {
  id: "email",
  name: "Email",
  description: "Sends through your own email account via SMTP. For Gmail, create an App Password (Google Account → Security).",
  free: true,
  fields: [...emailFields, { key: "to", label: "Send to", type: "text", required: true }],
  async send(c, events) {
    const { shown, more } = capped(events);
    const store = events.length > 1 ? messageLink(events) : null;
    const rows = shown
      .map((e) => {
        const m = EVENT_META[e.type];
        const img = e.image ? `<img src="${esc(e.image)}" width="64" style="border-radius:6px">` : "";
        const link = eventLink(e);
        const title = link ? `<a href="${esc(link)}">${esc(e.title)}</a>` : esc(e.title);
        return `<tr><td style="padding:8px">${img}</td><td style="padding:8px"><div style="color:#${m.color
          .toString(16)
          .padStart(6, "0")};font-weight:600">${m.emoji} ${m.label}</div><div>${title}</div><div style="color:#555">${esc(
          eventDetail(e),
        )}</div><div style="color:#999;font-size:12px">${esc(e.siteName)}</div></td></tr>`;
      })
      .join("");
    await transport(c).sendMail({
      from: c.from,
      to: c.to,
      subject: `WebWatch: ${summaryTitle(events)}`,
      text: plainText(events),
      html: `<div style="font-family:system-ui,sans-serif"><h2>${esc(summaryTitle(events))}</h2><table>${rows}</table>${
        more ? `<p>…and ${more} more.</p>` : ""
      }${store ? `<p><a href="${esc(store)}">Open ${esc(events[0].siteName)}</a></p>` : ""}</div>`,
    });
  },
};

const smsEmail: ChannelType = {
  id: "sms_email",
  name: "SMS via carrier email gateway",
  description:
    "Free SMS by emailing your carrier's gateway (e.g. 5551234567@tmomail.net). Some carriers have discontinued this — test it first. Uses your SMTP account.",
  free: true,
  fields: [...emailFields, { key: "to", label: "Gateway address", type: "text", required: true, placeholder: "5551234567@tmomail.net" }],
  async send(c, events) {
    const text = events.length === 1 ? eventLine(events[0]) : `${summaryTitle(events)}: ${events.slice(0, 3).map((e) => e.title).join("; ")}`;
    await transport(c).sendMail({ from: c.from, to: c.to, subject: "", text: text.slice(0, 150) });
  },
};

const twilio: ChannelType = {
  id: "twilio",
  name: "SMS via Twilio (paid)",
  description: "Reliable SMS through a Twilio account (about $0.01 per message; not free).",
  free: false,
  fields: [
    { key: "accountSid", label: "Account SID", type: "text", required: true },
    { key: "authToken", label: "Auth token", type: "password", required: true },
    { key: "from", label: "From number", type: "text", required: true, placeholder: "+15550001111" },
    { key: "to", label: "To number", type: "text", required: true, placeholder: "+15552223333" },
  ],
  async send(c, events) {
    required(c, "accountSid", "authToken", "from", "to");
    const body = events.length === 1 ? eventLine(events[0]) : `WebWatch: ${summaryTitle(events)}\n${events.slice(0, 3).map(eventLine).join("\n")}`;
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${c.accountSid}/Messages.json`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${c.accountSid}:${c.authToken}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ From: c.from, To: c.to, Body: body.slice(0, 320) }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`Twilio HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  },
};

const desktop: ChannelType = {
  id: "desktop",
  name: "Desktop pop-up",
  description:
    "A pop-up on the computer running WebWatch (not when it runs in Docker or on a Raspberry Pi; use phone or browser notifications there). If nothing appears, check that notifications and \"WebWatch\" are allowed in your system settings and that Do Not Disturb is off.",
  free: true,
  fields: [],
  async send(_c, events) {
    const one = events.length === 1 ? events[0] : undefined;
    await showDesktopNotification({
      title: summaryTitle(events),
      message: one ? [one.title, eventDetail(one)].filter(Boolean).join("\n") : events.slice(0, 4).map(eventLine).join("\n"),
      url: messageLink(events) ?? undefined,
    });
  },
};

const browser: ChannelType = {
  id: "browser",
  name: "Browser notifications",
  description:
    "Notifications in Chrome, Edge or Firefox (and Safari on iPhone after \"Add to Home Screen\"), even when the WebWatch tab is closed. Turn it on for each device from this page.",
  free: true,
  fields: [],
  async send(_c, events) {
    const one = events.length === 1 ? events[0] : undefined;
    await sendPush({
      title: summaryTitle(events),
      body: one ? [one.title, eventDetail(one)].filter(Boolean).join("\n") : events.slice(0, 5).map(eventLine).join("\n"),
      // The store's page when the message has one link; otherwise the dashboard's change list.
      url: messageLink(events) ?? "/changes",
      image: one?.image ?? null,
      tag: one ? `ww-${one.id}` : `ww-batch-${events[0]?.id ?? 0}`,
    });
  },
};

const webhook: ChannelType = {
  id: "webhook",
  name: "Generic webhook (JSON)",
  description: "POSTs the change events as JSON to any URL (Home Assistant, n8n, your own scripts…).",
  free: true,
  fields: [{ key: "url", label: "URL", type: "text", required: true }],
  async send(c, events) {
    required(c, "url");
    await post(c.url, {
      title: summaryTitle(events),
      events: events.map((e) => ({ ...e, label: EVENT_META[e.type].label, detail: eventDetail(e), price: money(e.newValue, e.currency) })),
    });
  },
};

export const channelTypes: ChannelType[] = [browser, desktop, ntfy, pushover, discord, email, telegram, smsEmail, twilio, webhook];

export function getChannelType(id: string): ChannelType {
  const t = channelTypes.find((x) => x.id === id);
  if (!t) throw new Error(`Unknown channel type "${id}"`);
  return t;
}
