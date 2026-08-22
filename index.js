const express = require("express");
const axios = require("axios");
const nodemailer = require("nodemailer");
const dotenv = require("dotenv");
const fs = require("fs");
const net = require("net");
const dns = require("dns");
const path = require("path");
const crypto = require("crypto");

const APP_DIR = __dirname;
dotenv.config({ path: path.join(APP_DIR, ".env") });

const app = express();
const SERVERS_FILE = path.resolve(APP_DIR, process.env.SERVERS_FILE || "servers.json");
const servers = JSON.parse(fs.readFileSync(SERVERS_FILE, "utf8"));

const PORT = Number(process.env.PORT || 9000);
const CHECK_INTERVAL = Number(process.env.CHECK_INTERVAL || 30000);
const FAILS_BEFORE_ALERT = Number(process.env.FAILS_BEFORE_ALERT || 3);
const HISTORY_FILE = path.resolve(APP_DIR, process.env.HISTORY_FILE || "history.log");
const MAX_HISTORY_BYTES = Number(process.env.MAX_HISTORY_BYTES || 5 * 1024 * 1024);
const HISTORY_MEMORY_LIMIT = Number(process.env.HISTORY_MEMORY_LIMIT || 200);

const state = {};
let history = loadHistory();

function validateConfiguration() {
  if (!Array.isArray(servers) || servers.length === 0) {
    throw new Error(`${SERVERS_FILE} trebuie să conțină cel puțin un serviciu.`);
  }

  if (!Number.isFinite(PORT) || PORT < 1 || PORT > 65535) {
    throw new Error("PORT trebuie să fie un număr între 1 și 65535.");
  }

  if (!Number.isFinite(CHECK_INTERVAL) || CHECK_INTERVAL < 5000) {
    throw new Error("CHECK_INTERVAL trebuie să fie de minimum 5000 ms.");
  }

  if (!Number.isInteger(FAILS_BEFORE_ALERT) || FAILS_BEFORE_ALERT < 1) {
    throw new Error("FAILS_BEFORE_ALERT trebuie să fie un întreg pozitiv.");
  }

  const names = new Set();
  const validTypes = new Set(["http", "tcp", "dns", "smtp"]);

  for (const target of servers) {
    if (!target.name || names.has(target.name)) {
      throw new Error(`Nume de serviciu lipsă sau duplicat: ${target.name || "<gol>"}.`);
    }

    names.add(target.name);
    const type = target.type || "http";
    if (!validTypes.has(type)) {
      throw new Error(`Tip necunoscut pentru ${target.name}: ${type}.`);
    }

    if (type === "http" && !target.url) {
      throw new Error(`Lipsește URL-ul pentru ${target.name}.`);
    }

    if (type !== "http" && !target.host) {
      throw new Error(`Lipsește host-ul pentru ${target.name}.`);
    }
  }
}

function loadHistory() {
  try {
    return fs
      .readFileSync(HISTORY_FILE, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-HISTORY_MEMORY_LIMIT)
      .reverse();
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error(`Nu s-a putut citi ${HISTORY_FILE}:`, error.message);
    }
    return [];
  }
}

validateConfiguration();

const mailer = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 465),
  secure: process.env.SMTP_SECURE === "true",
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

function now() {
  return new Date().toISOString();
}

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function addHistory(line) {
  const entry = `${now()} ${line}`;
  console.log(entry);

  history.unshift(entry);

  if (history.length > HISTORY_MEMORY_LIMIT) {
    history = history.slice(0, HISTORY_MEMORY_LIMIT);
  }

  try {
    if (fs.existsSync(HISTORY_FILE) && fs.statSync(HISTORY_FILE).size >= MAX_HISTORY_BYTES) {
      const rotatedFile = `${HISTORY_FILE}.1`;
      fs.rmSync(rotatedFile, { force: true });
      fs.renameSync(HISTORY_FILE, rotatedFile);
    }
    fs.appendFileSync(HISTORY_FILE, entry + "\n");
  } catch (error) {
    console.error(`Nu s-a putut scrie în ${HISTORY_FILE}:`, error.message);
  }
}

async function sendTelegram(text) {
  if (process.env.TELEGRAM_ENABLED !== "true") return;

  await axios.post(
    `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      chat_id: process.env.TELEGRAM_CHAT_ID,
      text,
    },
    {
      timeout: 10000,
    }
  );
}

async function sendEmail(subject, text) {
  if (process.env.EMAIL_ENABLED !== "true") return;

  await mailer.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to: process.env.MAIL_TO,
    subject,
    text,
  });
}

async function notify(subject, text) {
  const [telegramResult, emailResult] = await Promise.allSettled([
    sendTelegram(`${subject}\n\n${text}`),
    sendEmail(subject, text),
  ]);

  if (telegramResult.status === "rejected") {
    addHistory(`TELEGRAM ERROR: ${telegramResult.reason?.message || telegramResult.reason}`);
  }

  if (emailResult.status === "rejected") {
    addHistory(`EMAIL ERROR: ${emailResult.reason?.message || emailResult.reason}`);
  }
}

function checkTcp(target) {
  const started = Date.now();

  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;

    function finish(result) {
      if (done) return;

      done = true;
      socket.destroy();
      resolve(result);
    }

    socket.setTimeout(target.timeout || 5000);

    socket.on("connect", () => {
      finish({
        online: true,
        httpStatus: null,
        responseTime: Date.now() - started,
        reason: `TCP ${target.host}:${target.port} OK`,
      });
    });

    socket.on("timeout", () => {
      finish({
        online: false,
        httpStatus: null,
        responseTime: Date.now() - started,
        reason: `TCP timeout ${target.host}:${target.port}`,
      });
    });

    socket.on("error", (error) => {
      finish({
        online: false,
        httpStatus: null,
        responseTime: Date.now() - started,
        reason: error.code || error.message,
      });
    });

    socket.connect(target.port, target.host);
  });
}

async function checkHttp(target) {
  const started = Date.now();

  try {
    const response = await axios.get(target.url, {
      timeout: target.timeout || 5000,
      validateStatus: () => true,
      maxRedirects: 5,
    });

    const responseTime = Date.now() - started;
    const statusOk = response.status >= 200 && response.status < 400;
    const expectedJson = target.expectJson || null;
    const bodyOk = expectedJson
      ? response.data && Object.entries(expectedJson).every(([key, value]) => response.data[key] === value)
      : true;
    const online = statusOk && bodyOk;

    return {
      online,
      httpStatus: response.status,
      responseTime,
      reason: online
        ? "OK"
        : !statusOk
          ? `HTTP ${response.status}`
          : `Răspuns JSON neașteptat; se aștepta ${JSON.stringify(expectedJson)}`,
    };
  } catch (error) {
    return {
      online: false,
      httpStatus: null,
      responseTime: Date.now() - started,
      reason: error.message,
    };
  }
}

function checkDns(target) {
  const started = Date.now();

  return new Promise((resolve) => {
    const resolver = new dns.Resolver();
    resolver.setServers([target.host]);

    const domain = target.domain || "google.com";
    let done = false;

    function finish(result) {
      if (done) return;

      done = true;
      clearTimeout(timer);
      resolve(result);
    }

    const timer = setTimeout(() => {
      finish({
        online: false,
        httpStatus: null,
        responseTime: Date.now() - started,
        reason: `DNS timeout for ${domain}`,
      });
    }, target.timeout || 5000);

    resolver.resolve4(domain, (error, addresses) => {
      if (error) {
        finish({
          online: false,
          httpStatus: null,
          responseTime: Date.now() - started,
          reason: error.code || error.message,
        });

        return;
      }

      finish({
        online: Array.isArray(addresses) && addresses.length > 0,
        httpStatus: null,
        responseTime: Date.now() - started,
        reason: `DNS OK: ${domain} -> ${addresses.join(", ")}`,
      });
    });
  });
}

function checkSmtp(target) {
  const started = Date.now();

  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    let banner = "";

    function finish(result) {
      if (done) return;

      done = true;
      socket.destroy();
      resolve(result);
    }

    socket.setTimeout(target.timeout || 7000);

    socket.on("connect", () => {
      // Așteptăm bannerul SMTP.
    });

    socket.on("data", (data) => {
      banner += data.toString();

      if (banner.startsWith("220")) {
        finish({
          online: true,
          httpStatus: null,
          responseTime: Date.now() - started,
          reason: `SMTP OK: ${banner.trim().slice(0, 120)}`,
        });
      } else if (banner.length > 0) {
        finish({
          online: false,
          httpStatus: null,
          responseTime: Date.now() - started,
          reason: `SMTP unexpected banner: ${banner.trim().slice(0, 120)}`,
        });
      }
    });

    socket.on("timeout", () => {
      finish({
        online: false,
        httpStatus: null,
        responseTime: Date.now() - started,
        reason: `SMTP timeout ${target.host}:${target.port}`,
      });
    });

    socket.on("error", (error) => {
      finish({
        online: false,
        httpStatus: null,
        responseTime: Date.now() - started,
        reason: error.code || error.message,
      });
    });

    socket.connect(target.port || 25, target.host);
  });
}

async function checkOne(target) {
  if (!target.type || target.type === "http") {
    return checkHttp(target);
  }

  if (target.type === "tcp") {
    return checkTcp(target);
  }

  if (target.type === "dns") {
    return checkDns(target);
  }

  if (target.type === "smtp") {
    return checkSmtp(target);
  }

  return {
    online: false,
    httpStatus: null,
    responseTime: null,
    reason: `Unknown type: ${target.type}`,
  };
}

function targetAddress(target) {
  if (target.type === "tcp") {
    return `${target.host}:${target.port}`;
  }

  if (target.type === "dns") {
    return `DNS ${target.host} / ${target.domain || "google.com"}`;
  }

  if (target.type === "smtp") {
    return `SMTP ${target.host}:${target.port || 25}`;
  }

  return target.url;
}

function ensureState(target) {
  if (!state[target.name]) {
    state[target.name] = {
      name: target.name,
      type: target.type || "http",
      address: targetAddress(target),
      online: null,
      failCount: 0,
      okCount: 0,
      lastReason: null,
      lastHttpStatus: null,
      lastResponseTime: null,
      lastCheckedAt: null,
      lastChangedAt: null,
      totalChecks: 0,
      totalFailures: 0,
    };
  }

  return state[target.name];
}

let checksRunning = false;

async function runChecks() {
  if (checksRunning) {
    addHistory("CHECK SKIPPED: verificarea anterioară nu s-a încheiat încă");
    return;
  }

  checksRunning = true;

  try {
    const results = await Promise.all(
      servers.map(async (target) => ({ target, result: await checkOne(target) })),
    );
    const notifications = [];

    for (const { target, result } of results) {
      const current = ensureState(target);

      current.totalChecks += 1;
      current.lastCheckedAt = now();
      current.lastReason = result.reason;
      current.lastHttpStatus = result.httpStatus;
      current.lastResponseTime = result.responseTime;

      if (result.online) {
        current.okCount += 1;
        current.failCount = 0;

        if (current.online === null) {
          current.online = true;
          current.lastChangedAt = now();
          addHistory(`${target.name}: INITIAL ONLINE`);
          continue;
        }

        if (current.online === false) {
          current.online = true;
          current.lastChangedAt = now();

          const message =
            `${target.name} a revenit ONLINE.\n` +
            `Adresa: ${current.address}\n` +
            `Motiv: ${result.reason}\n` +
            `Timp răspuns: ${result.responseTime} ms\n` +
            `Ora: ${current.lastChangedAt}`;

          addHistory(`${target.name}: ONLINE`);
          notifications.push(() => notify(`✅ Alma Monitor: ${target.name} ONLINE`, message));
        }

        continue;
      }

      current.failCount += 1;
      current.okCount = 0;
      current.totalFailures += 1;

      if (current.online === null) {
        current.online = false;
        current.lastChangedAt = now();
        addHistory(`${target.name}: INITIAL OFFLINE - ${result.reason}`);
        continue;
      }

      if (
        current.online === true &&
        current.failCount >= FAILS_BEFORE_ALERT
      ) {
        current.online = false;
        current.lastChangedAt = now();

        const message =
          `${target.name} este OFFLINE.\n` +
          `Adresa: ${current.address}\n` +
          `Motiv: ${result.reason}\n` +
          `Eșuări consecutive: ${current.failCount}\n` +
          `Ora: ${current.lastChangedAt}`;

        addHistory(`${target.name}: OFFLINE - ${result.reason}`);
        notifications.push(() => notify(`❌ Alma Monitor: ${target.name} OFFLINE`, message));
      }
    }

    await Promise.all(notifications.map((send) => send()));
  } catch (error) {
    addHistory(`CHECK ERROR: ${error.message}`);
  } finally {
    checksRunning = false;
  }
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  });

  if (req.path === "/health" || !process.env.MONITOR_USER || !process.env.MONITOR_PASSWORD) {
    next();
    return;
  }

  const authorization = req.headers.authorization || "";
  const [scheme, encoded] = authorization.split(" ");
  let username = "";
  let password = "";

  if (scheme === "Basic" && encoded) {
    [username, password] = Buffer.from(encoded, "base64").toString("utf8").split(":", 2);
  }

  if (safeEqual(username, process.env.MONITOR_USER) && safeEqual(password, process.env.MONITOR_PASSWORD)) {
    next();
    return;
  }

  res.set("WWW-Authenticate", 'Basic realm="AIP Monitor"');
  res.status(401).send("Autentificare necesară.");
});

app.get("/health", (req, res) => {
  const services = Object.values(state);
  res.json({
    status: "ok",
    service: "aip-monitor",
    checksRunning,
    monitoredServices: servers.length,
    online: services.filter((service) => service.online === true).length,
    offline: services.filter((service) => service.online === false).length,
    pending: services.filter((service) => service.online === null).length,
    checkedAt: now(),
  });
});

app.get("/", (req, res) => {
  const services = Object.values(state);

  const onlineCount = services.filter((service) => service.online === true).length;
  const offlineCount = services.filter((service) => service.online === false).length;
  const pendingCount = services.filter((service) => service.online === null).length;
  const totalCount = services.length;

  const summaryItems = services
    .map((service) => {
      const isOnline = service.online === true;
      const isPending = service.online === null;

      const statusClass = isPending
        ? "status-pending"
        : isOnline
          ? "status-online"
          : "status-offline";

      const statusLabel = isPending
        ? "ÎN AȘTEPTARE"
        : isOnline
          ? "ONLINE"
          : "OFFLINE";

      return `
        <a class="summary-item" href="#${encodeURIComponent(service.name)}">
          <span class="status-dot ${statusClass}" aria-hidden="true"></span>
          <span class="summary-name">${escapeHtml(service.name)}</span>
          <span class="summary-status ${statusClass}">${statusLabel}</span>
        </a>
      `;
    })
    .join("");

  const detailCards = services
    .map((service) => {
      const isOnline = service.online === true;
      const isPending = service.online === null;

      const cardClass = isPending
        ? "detail-pending"
        : isOnline
          ? "detail-online"
          : "detail-offline";

      const dotClass = isPending
        ? "status-pending"
        : isOnline
          ? "status-online"
          : "status-offline";

      const statusLabel = isPending
        ? "ÎN AȘTEPTARE"
        : isOnline
          ? "ONLINE"
          : "OFFLINE";

      const httpStatus =
        service.lastHttpStatus === null || service.lastHttpStatus === undefined
          ? "-"
          : service.lastHttpStatus;

      const responseTime =
        service.lastResponseTime === null ||
        service.lastResponseTime === undefined
          ? "-"
          : `${service.lastResponseTime} ms`;

      return `
        <section
          class="detail-card ${cardClass}"
          id="${encodeURIComponent(service.name)}"
        >
          <div class="detail-header">
            <div class="detail-title">
              <span class="status-dot ${dotClass}" aria-hidden="true"></span>
              <h2>${escapeHtml(service.name)}</h2>
            </div>
            <span class="detail-status ${dotClass}">${statusLabel}</span>
          </div>

          <div class="detail-grid">
            <div class="detail-row">
              <span class="detail-label">Tip</span>
              <span class="detail-value">${escapeHtml(service.type)}</span>
            </div>

            <div class="detail-row">
              <span class="detail-label">Adresă</span>
              <span class="detail-value detail-address">${escapeHtml(service.address)}</span>
            </div>

            <div class="detail-row detail-row-full">
              <span class="detail-label">Motiv</span>
              <span class="detail-value">${escapeHtml(service.lastReason || "-")}</span>
            </div>

            <div class="detail-row">
              <span class="detail-label">HTTP</span>
              <span class="detail-value">${escapeHtml(httpStatus)}</span>
            </div>

            <div class="detail-row">
              <span class="detail-label">Timp răspuns</span>
              <span class="detail-value">${escapeHtml(responseTime)}</span>
            </div>

            <div class="detail-row">
              <span class="detail-label">Verificări totale</span>
              <span class="detail-value">${service.totalChecks}</span>
            </div>

            <div class="detail-row">
              <span class="detail-label">Eșuări totale</span>
              <span class="detail-value">${service.totalFailures}</span>
            </div>

            <div class="detail-row">
              <span class="detail-label">Eșuări consecutive</span>
              <span class="detail-value">${service.failCount}</span>
            </div>

            <div class="detail-row">
              <span class="detail-label">Verificări OK consecutive</span>
              <span class="detail-value">${service.okCount}</span>
            </div>

            <div class="detail-row">
              <span class="detail-label">Ultima verificare</span>
              <span class="detail-value">${escapeHtml(service.lastCheckedAt || "-")}</span>
            </div>

            <div class="detail-row">
              <span class="detail-label">Ultima schimbare</span>
              <span class="detail-value">${escapeHtml(service.lastChangedAt || "-")}</span>
            </div>
          </div>
        </section>
      `;
    })
    .join("");

  const historyItems = history
    .slice(0, 50)
    .map((entry) => `<li>${escapeHtml(entry)}</li>`)
    .join("");

  res.send(`
    <!DOCTYPE html>
    <html lang="ro">
      <head>
        <meta charset="UTF-8">
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1.0"
        >
        <meta http-equiv="refresh" content="30">
        <title>Alma Monitor</title>

        <style>
          :root {
            color-scheme: light;
            --page-bg: #f1f5f9;
            --card-bg: #ffffff;
            --text-main: #0f172a;
            --text-secondary: #64748b;
            --border: #dbe3ec;
            --online: #16a34a;
            --online-bg: #dcfce7;
            --offline: #dc2626;
            --offline-bg: #fee2e2;
            --pending: #d97706;
            --pending-bg: #fef3c7;
            --shadow: 0 8px 24px rgba(15, 23, 42, 0.07);
          }

          * {
            box-sizing: border-box;
          }

          html {
            scroll-behavior: smooth;
          }

          body {
            margin: 0;
            min-height: 100vh;
            font-family:
              Inter,
              -apple-system,
              BlinkMacSystemFont,
              "Segoe UI",
              Arial,
              sans-serif;
            background: var(--page-bg);
            color: var(--text-main);
          }

          a {
            color: inherit;
          }

          .page {
            width: min(1180px, calc(100% - 32px));
            margin: 0 auto;
            padding: 32px 0 48px;
          }

          .page-header {
            display: flex;
            justify-content: space-between;
            align-items: flex-start;
            gap: 24px;
            margin-bottom: 24px;
          }

          .page-title {
            margin: 0 0 8px;
            font-size: clamp(28px, 4vw, 42px);
            line-height: 1.1;
          }

          .page-subtitle {
            margin: 0;
            color: var(--text-secondary);
            line-height: 1.6;
          }

          .refresh-info {
            flex: 0 0 auto;
            padding: 10px 14px;
            border: 1px solid var(--border);
            border-radius: 999px;
            background: var(--card-bg);
            color: var(--text-secondary);
            font-size: 14px;
            box-shadow: var(--shadow);
          }

          .overview-card,
          .detail-card,
          .history-card {
            background: var(--card-bg);
            border: 1px solid var(--border);
            border-radius: 16px;
            box-shadow: var(--shadow);
          }

          .overview-card {
            padding: 22px;
            margin-bottom: 28px;
          }

          .section-heading {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 16px;
            margin-bottom: 18px;
          }

          .section-heading h2 {
            margin: 0;
            font-size: 22px;
          }

          .counters {
            display: flex;
            flex-wrap: wrap;
            gap: 10px;
          }

          .counter {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            padding: 7px 11px;
            border-radius: 999px;
            font-size: 13px;
            font-weight: 700;
          }

          .counter-online {
            color: var(--online);
            background: var(--online-bg);
          }

          .counter-offline {
            color: var(--offline);
            background: var(--offline-bg);
          }

          .counter-pending {
            color: var(--pending);
            background: var(--pending-bg);
          }

          .summary-grid {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 12px;
          }

          .summary-item {
            display: grid;
            grid-template-columns: auto minmax(0, 1fr) auto;
            align-items: center;
            gap: 12px;
            min-height: 54px;
            padding: 12px 14px;
            border: 1px solid var(--border);
            border-radius: 12px;
            text-decoration: none;
            background: #f8fafc;
            transition:
              transform 0.15s ease,
              box-shadow 0.15s ease,
              border-color 0.15s ease;
          }

          .summary-item:hover {
            transform: translateY(-1px);
            border-color: #94a3b8;
            box-shadow: 0 6px 16px rgba(15, 23, 42, 0.08);
          }

          .summary-name {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-weight: 700;
          }

          .summary-status,
          .detail-status {
            font-size: 13px;
            font-weight: 800;
            letter-spacing: 0.04em;
          }

          .status-dot {
            display: inline-block;
            width: 12px;
            height: 12px;
            flex: 0 0 12px;
            border-radius: 50%;
            box-shadow: 0 0 0 4px rgba(148, 163, 184, 0.18);
          }

          .status-online {
            color: var(--online);
          }

          .status-dot.status-online {
            background: var(--online);
            box-shadow: 0 0 0 4px rgba(22, 163, 74, 0.16);
          }

          .status-offline {
            color: var(--offline);
          }

          .status-dot.status-offline {
            background: var(--offline);
            box-shadow: 0 0 0 4px rgba(220, 38, 38, 0.14);
          }

          .status-pending {
            color: var(--pending);
          }

          .status-dot.status-pending {
            background: var(--pending);
            box-shadow: 0 0 0 4px rgba(217, 119, 6, 0.15);
          }

          .details-title {
            margin: 0 0 16px;
            font-size: 24px;
          }

          .details-list {
            display: grid;
            gap: 18px;
          }

          .detail-card {
            padding: 20px;
            scroll-margin-top: 20px;
            border-left-width: 5px;
          }

          .detail-online {
            border-left-color: var(--online);
          }

          .detail-offline {
            border-left-color: var(--offline);
          }

          .detail-pending {
            border-left-color: var(--pending);
          }

          .detail-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 16px;
            padding-bottom: 16px;
            margin-bottom: 16px;
            border-bottom: 1px solid var(--border);
          }

          .detail-title {
            display: flex;
            align-items: center;
            gap: 12px;
            min-width: 0;
          }

          .detail-title h2 {
            margin: 0;
            min-width: 0;
            font-size: 21px;
            overflow-wrap: anywhere;
          }

          .detail-grid {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 10px 22px;
          }

          .detail-row {
            display: grid;
            grid-template-columns: minmax(140px, 0.8fr) minmax(0, 1.2fr);
            gap: 12px;
            padding: 9px 0;
            border-bottom: 1px dashed #e2e8f0;
          }

          .detail-row-full {
            grid-column: 1 / -1;
          }

          .detail-label {
            color: var(--text-secondary);
            font-size: 14px;
            font-weight: 700;
          }

          .detail-value {
            min-width: 0;
            overflow-wrap: anywhere;
            font-size: 14px;
          }

          .detail-address {
            font-family:
              "SFMono-Regular",
              Consolas,
              "Liberation Mono",
              monospace;
          }

          .history-card {
            padding: 22px;
            margin-top: 28px;
          }

          .history-card h2 {
            margin: 0 0 16px;
            font-size: 22px;
          }

          .history-list {
            max-height: 420px;
            margin: 0;
            padding: 0;
            list-style: none;
            overflow: auto;
            border: 1px solid var(--border);
            border-radius: 12px;
            background: #0f172a;
          }

          .history-list li {
            padding: 10px 12px;
            border-bottom: 1px solid rgba(148, 163, 184, 0.18);
            color: #e2e8f0;
            font-family:
              "SFMono-Regular",
              Consolas,
              "Liberation Mono",
              monospace;
            font-size: 13px;
            line-height: 1.5;
            overflow-wrap: anywhere;
          }

          .history-list li:last-child {
            border-bottom: 0;
          }

          .empty-message {
            padding: 16px;
            color: var(--text-secondary);
            text-align: center;
          }

          @media (max-width: 760px) {
            .page {
              width: min(100% - 20px, 1180px);
              padding-top: 20px;
            }

            .page-header,
            .section-heading {
              align-items: stretch;
              flex-direction: column;
            }

            .refresh-info {
              align-self: flex-start;
            }

            .summary-grid,
            .detail-grid {
              grid-template-columns: 1fr;
            }

            .detail-row-full {
              grid-column: auto;
            }

            .detail-row {
              grid-template-columns: 1fr;
              gap: 5px;
            }

            .summary-item {
              grid-template-columns: auto minmax(0, 1fr);
            }

            .summary-status {
              grid-column: 2;
            }
          }
        </style>
      </head>

      <body>
        <main class="page">
          <header class="page-header">
            <div>
              <h1 class="page-title">Alma Server Monitor</h1>
              <p class="page-subtitle">
                Interval verificare: ${CHECK_INTERVAL / 1000} secunde ·
                Alertă după ${FAILS_BEFORE_ALERT} eșuări consecutive
              </p>
            </div>

            <div class="refresh-info">
              Actualizare automată la 30 secunde
            </div>
          </header>

          <section class="overview-card">
            <div class="section-heading">
              <h2>Stare generală</h2>

              <div class="counters">
                <span class="counter counter-online">
                  ${onlineCount} online
                </span>

                <span class="counter counter-offline">
                  ${offlineCount} offline
                </span>

                ${
                  pendingCount > 0
                    ? `
                      <span class="counter counter-pending">
                        ${pendingCount} în așteptare
                      </span>
                    `
                    : ""
                }

                <span class="counter">
                  ${totalCount} total
                </span>
              </div>
            </div>

            ${
              summaryItems
                ? `<div class="summary-grid">${summaryItems}</div>`
                : `<div class="empty-message">Nu există încă rezultate.</div>`
            }
          </section>

          <h2 class="details-title">Detalii elemente monitorizate</h2>

          <div class="details-list">
            ${
              detailCards ||
              `<div class="empty-message">Nu există încă rezultate.</div>`
            }
          </div>

          <section class="history-card">
            <h2>Istoric recent</h2>

            ${
              historyItems
                ? `<ul class="history-list">${historyItems}</ul>`
                : `<div class="empty-message">Istoricul este momentan gol.</div>`
            }
          </section>
        </main>
      </body>
    </html>
  `);
});

const httpServer = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Dashboard pornit pe http://0.0.0.0:${PORT}`);
});

let checkTimer = null;

async function scheduleChecks() {
  await runChecks();
  checkTimer = setTimeout(scheduleChecks, CHECK_INTERVAL);
}

function shutdown(signal) {
  console.log(`${signal}: oprire controlată.`);
  if (checkTimer) clearTimeout(checkTimer);
  httpServer.close(() => process.exit(0));
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

scheduleChecks();
