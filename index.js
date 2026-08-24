const express = require("express");
const axios = require("axios");
const nodemailer = require("nodemailer");
const dotenv = require("dotenv");
const fs = require("fs");
const net = require("net");
const dns = require("dns");
const path = require("path");
const crypto = require("crypto");
const { StatusHistoryStore, DAY_MS } = require("./lib/status-history");
const { recipientList } = require("./lib/recipients");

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
const STATUS_HISTORY_DIR = path.resolve(APP_DIR, process.env.STATUS_HISTORY_DIR || "status-history");
const STATUS_RETENTION_DAYS = Number(process.env.STATUS_RETENTION_DAYS || 90);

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

const statusHistory = new StatusHistoryStore({
  directory: STATUS_HISTORY_DIR,
  retentionDays: STATUS_RETENTION_DAYS,
  serviceNames: servers.map((target) => target.name),
});

const smtpOptions = {
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 465),
  secure: process.env.SMTP_SECURE === "true",
};

if (process.env.SMTP_USER) {
  smtpOptions.auth = {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  };
}

if (process.env.SMTP_TLS_SERVERNAME) {
  smtpOptions.tls = { servername: process.env.SMTP_TLS_SERVERNAME };
}

const mailer = nodemailer.createTransport(smtpOptions);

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

  const chatIds = recipientList(process.env.TELEGRAM_CHAT_ID);
  if (chatIds.length === 0) throw new Error("TELEGRAM_CHAT_ID nu conține niciun destinatar.");

  const deliveries = await Promise.allSettled(
    chatIds.map((chatId) =>
      axios.post(
        `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
        { chat_id: chatId, text },
        { timeout: 10000 },
      ),
    ),
  );
  const failures = deliveries
    .map((result, index) => ({ result, chatId: chatIds[index] }))
    .filter(({ result }) => result.status === "rejected");

  if (failures.length > 0) {
    throw new Error(`Trimiterea a eșuat pentru chat ID: ${failures.map(({ chatId }) => chatId).join(", ")}`);
  }
}

async function sendEmail(subject, text) {
  if (process.env.EMAIL_ENABLED !== "true") return;

  await mailer.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to: recipientList(process.env.MAIL_TO),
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

    try {
      await statusHistory.record(
        now(),
        results.map(({ target, result }) => ({ name: target.name, online: result.online })),
      );
    } catch (error) {
      addHistory(`STATUS HISTORY ERROR: ${error.message}`);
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

app.get("/api/status-history", async (req, res) => {
  const hours = Math.max(1, Math.min(Number(req.query.hours) || 24, STATUS_RETENTION_DAYS * 24));
  const maxBuckets = Math.max(100, Math.min(Number(req.query.maxBuckets) || 1600, 4000));
  const nowMs = Date.now();
  const oldestMs = nowMs - STATUS_RETENTION_DAYS * DAY_MS;
  const requestedTo = Date.parse(req.query.to);
  const requestedFrom = Date.parse(req.query.from);
  const toMs = Math.max(oldestMs, Math.min(Number.isFinite(requestedTo) ? requestedTo : nowMs, nowMs));
  const fallbackFrom = toMs - hours * 60 * 60 * 1000;
  const fromMs = Math.max(oldestMs, Math.min(Number.isFinite(requestedFrom) ? requestedFrom : fallbackFrom, toMs - 1000));
  const to = new Date(toMs);
  const from = new Date(fromMs);

  try {
    res.json(await statusHistory.query({ from, to, maxBuckets }));
  } catch (error) {
    addHistory(`STATUS HISTORY READ ERROR: ${error.message}`);
    res.status(500).json({ status: "error", message: "Istoricul nu a putut fi citit." });
  }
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

          .header-actions {
            display: flex;
            flex-wrap: wrap;
            justify-content: flex-end;
            gap: 10px;
          }

          .history-button,
          .chart-refresh,
          .chart-select {
            min-height: 40px;
            border: 1px solid var(--border);
            border-radius: 10px;
            background: var(--card-bg);
            color: var(--text-main);
            font: inherit;
            font-size: 14px;
            font-weight: 700;
          }

          .history-button,
          .chart-refresh {
            cursor: pointer;
            padding: 9px 14px;
            transition: border-color 0.15s ease, background 0.15s ease;
          }

          .history-button {
            border-color: #2563eb;
            background: #2563eb;
            color: #fff;
          }

          .history-button:hover {
            background: #1d4ed8;
          }

          .chart-refresh:hover {
            border-color: #94a3b8;
            background: #f8fafc;
          }

          .chart-select {
            padding: 8px 34px 8px 12px;
          }

          .chart-date-field {
            display: inline-flex;
            align-items: center;
            gap: 7px;
            color: var(--text-secondary);
            font-size: 13px;
          }

          .chart-date-input {
            min-width: 190px;
            min-height: 40px;
            padding: 8px 10px;
            border: 1px solid var(--border);
            border-radius: 10px;
            background: var(--card-bg);
            color: var(--text-main);
            font: inherit;
            font-size: 14px;
          }

          .overview-card,
          .detail-card,
          .history-card,
          .status-history-card {
            background: var(--card-bg);
            border: 1px solid var(--border);
            border-radius: 16px;
            box-shadow: var(--shadow);
          }

          .overview-card {
            padding: 22px;
            margin-bottom: 28px;
          }

          .status-history-card {
            width: calc(100vw - 32px);
            margin-left: 50%;
            margin-bottom: 28px;
            padding: 22px;
            transform: translateX(-50%);
          }

          .status-history-card[hidden] {
            display: none;
          }

          .chart-toolbar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 14px;
            margin-bottom: 14px;
          }

          .chart-toolbar h2 {
            margin: 0;
            font-size: 22px;
          }

          .chart-controls,
          .chart-legend {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 10px;
          }

          .history-slider {
            margin: 2px 0 14px;
            padding: 11px 14px 8px;
            border: 1px solid var(--border);
            border-radius: 12px;
            background: #f8fafc;
          }

          .history-slider-summary,
          .history-slider-scale {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            color: var(--text-secondary);
            font-size: 12px;
          }

          .history-slider-selection-label {
            color: var(--text-main);
            font-weight: 700;
            text-align: right;
          }

          .history-slider-track {
            position: relative;
            height: 30px;
            margin: 5px 0 2px;
          }

          .history-slider-rail,
          .history-slider-selected {
            position: absolute;
            top: 12px;
            height: 6px;
            border-radius: 999px;
          }

          .history-slider-rail {
            right: 0;
            left: 0;
            background: #cbd5e1;
          }

          .history-slider-selected {
            background: #2563eb;
          }

          .history-range-input {
            position: absolute;
            inset: 0;
            width: 100%;
            height: 30px;
            margin: 0;
            appearance: none;
            -webkit-appearance: none;
            background: transparent;
            pointer-events: none;
          }

          .history-range-input::-webkit-slider-runnable-track {
            height: 6px;
            background: transparent;
          }

          .history-range-input::-webkit-slider-thumb {
            width: 20px;
            height: 20px;
            margin-top: -7px;
            border: 3px solid #2563eb;
            border-radius: 50%;
            appearance: none;
            -webkit-appearance: none;
            background: #fff;
            box-shadow: 0 1px 5px rgba(15, 23, 42, 0.3);
            cursor: grab;
            pointer-events: auto;
          }

          .history-range-input::-moz-range-track {
            height: 6px;
            background: transparent;
          }

          .history-range-input::-moz-range-thumb {
            width: 14px;
            height: 14px;
            border: 3px solid #2563eb;
            border-radius: 50%;
            background: #fff;
            box-shadow: 0 1px 5px rgba(15, 23, 42, 0.3);
            cursor: grab;
            pointer-events: auto;
          }

          .history-range-input:focus-visible::-webkit-slider-thumb {
            outline: 3px solid rgba(37, 99, 235, 0.25);
            outline-offset: 2px;
          }

          .history-range-input:focus-visible::-moz-range-thumb {
            outline: 3px solid rgba(37, 99, 235, 0.25);
            outline-offset: 2px;
          }

          .chart-status {
            min-height: 22px;
            margin: 0 0 10px;
            color: var(--text-secondary);
            font-size: 13px;
          }

          .chart-viewport {
            width: 100%;
            overflow-x: auto;
            border: 1px solid var(--border);
            border-radius: 12px;
            background: #fff;
          }

          #status-history-canvas {
            display: block;
            width: 100%;
            cursor: crosshair;
            touch-action: none;
            user-select: none;
          }

          .chart-hover {
            min-height: 20px;
            margin-top: 9px;
            color: var(--text-main);
            font-size: 13px;
          }

          .chart-legend {
            margin-top: 12px;
            color: var(--text-secondary);
            font-size: 13px;
          }

          .legend-item {
            display: inline-flex;
            align-items: center;
            gap: 7px;
          }

          .legend-dot {
            width: 10px;
            height: 10px;
            border-radius: 50%;
          }

          .legend-online {
            background: var(--online);
          }

          .legend-offline {
            background: var(--offline);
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

            .header-actions {
              justify-content: flex-start;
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

            .status-history-card {
              width: calc(100vw - 12px);
              padding: 14px;
            }

            .chart-controls,
            .chart-date-field {
              align-items: stretch;
              width: 100%;
            }

            .chart-date-field {
              flex-direction: column;
              gap: 4px;
            }

            .chart-date-input,
            .chart-select {
              width: 100%;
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

            <div class="header-actions">
              <button id="history-toggle" class="history-button" type="button" aria-expanded="false" aria-controls="status-history-card">
                Afișează graficul
              </button>
              <div class="refresh-info">
                Actualizare automată la 30 secunde
              </div>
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

          <section id="status-history-card" class="status-history-card" hidden>
            <div class="chart-toolbar">
              <h2>Istoric stare servicii</h2>
              <div class="chart-controls">
                <label for="history-range">Interval</label>
                <select id="history-range" class="chart-select">
                  <option value="6">Ultimele 6 ore</option>
                  <option value="24" selected>Ultimele 24 ore</option>
                  <option value="168">Ultimele 7 zile</option>
                  <option value="720">Ultimele 30 zile</option>
                  <option value="2160">Ultimele 90 zile</option>
                  <option value="custom" hidden>Interval personalizat</option>
                </select>
                <label class="chart-date-field" for="history-from">De la
                  <input id="history-from" class="chart-date-input" type="datetime-local" step="60">
                </label>
                <label class="chart-date-field" for="history-to">Până la
                  <input id="history-to" class="chart-date-input" type="datetime-local" step="60">
                </label>
                <button id="history-apply" class="chart-refresh" type="button">Aplică</button>
                <button id="history-refresh" class="chart-refresh" type="button">Reîncarcă</button>
              </div>
            </div>
            <div class="history-slider" aria-label="Selectarea intervalului din ultimele 90 de zile">
              <div class="history-slider-summary">
                <span>Glisează capetele pentru a restrânge intervalul</span>
                <span id="history-slider-selection-label" class="history-slider-selection-label"></span>
              </div>
              <div class="history-slider-track">
                <div class="history-slider-rail"></div>
                <div id="history-slider-selected" class="history-slider-selected"></div>
                <input id="history-slider-from" class="history-range-input" type="range" min="0" max="10000" step="1" aria-label="Începutul intervalului">
                <input id="history-slider-to" class="history-range-input" type="range" min="0" max="10000" step="1" aria-label="Sfârșitul intervalului">
              </div>
              <div class="history-slider-scale">
                <span id="history-slider-scale-start"></span>
                <span id="history-slider-scale-end"></span>
              </div>
            </div>
            <p id="history-chart-status" class="chart-status">Graficul nu a fost încă încărcat.</p>
            <div class="chart-viewport">
              <canvas id="status-history-canvas" role="img" aria-label="Graficul stărilor serviciilor în timp"></canvas>
            </div>
            <div id="history-hover" class="chart-hover">Trage pe grafic pentru apropiere · rotița mouse-ului mărește sau micșorează · dublu clic revine la intervalul ales.</div>
            <div class="chart-legend">
              <span class="legend-item"><span class="legend-dot legend-online"></span>Online — deasupra liniei</span>
              <span class="legend-item"><span class="legend-dot legend-offline"></span>Offline — sub linie</span>
              <span>Pentru intervalele agregate, roșu indică cel puțin o cădere în acel interval.</span>
            </div>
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
        <script>
          (function () {
            var toggle = document.getElementById("history-toggle");
            var card = document.getElementById("status-history-card");
            var range = document.getElementById("history-range");
            var fromInput = document.getElementById("history-from");
            var toInput = document.getElementById("history-to");
            var apply = document.getElementById("history-apply");
            var refresh = document.getElementById("history-refresh");
            var sliderFrom = document.getElementById("history-slider-from");
            var sliderTo = document.getElementById("history-slider-to");
            var sliderSelected = document.getElementById("history-slider-selected");
            var sliderSelectionLabel = document.getElementById("history-slider-selection-label");
            var sliderScaleStart = document.getElementById("history-slider-scale-start");
            var sliderScaleEnd = document.getElementById("history-slider-scale-end");
            var status = document.getElementById("history-chart-status");
            var hover = document.getElementById("history-hover");
            var canvas = document.getElementById("status-history-canvas");
            var chartData = null;
            var chartLayout = null;
            var dragStartX = null;
            var dragCurrentX = null;
            var currentFrom = 0;
            var currentTo = 0;
            var retentionDays = ${STATUS_RETENTION_DAYS};
            var lastPreset = "24";
            var wheelTimer = null;
            var sliderTimer = null;
            var sliderScaleFrom = 0;
            var sliderScaleTo = 0;
            var SLIDER_STEPS = 10000;
            var MIN_SPAN = 5 * 60 * 1000;

            function pad(value) {
              return String(value).padStart(2, "0");
            }

            function localInputValue(value) {
              var date = new Date(value);
              return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + "T" + pad(date.getHours()) + ":" + pad(date.getMinutes());
            }

            function fullDateLabel(value) {
              return new Intl.DateTimeFormat("ro-RO", {
                day: "2-digit",
                month: "2-digit",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit"
              }).format(new Date(value));
            }

            function resetSliderScale() {
              sliderScaleTo = Date.now();
              sliderScaleFrom = sliderScaleTo - Math.min(90, retentionDays) * 24 * 60 * 60 * 1000;
              sliderScaleStart.textContent = fullDateLabel(sliderScaleFrom);
              sliderScaleEnd.textContent = fullDateLabel(sliderScaleTo);
            }

            function sliderValueForTime(value) {
              var span = Math.max(1, sliderScaleTo - sliderScaleFrom);
              return Math.round(Math.max(0, Math.min(1, (value - sliderScaleFrom) / span)) * SLIDER_STEPS);
            }

            function timeForSliderValue(value) {
              return sliderScaleFrom + Number(value) / SLIDER_STEPS * (sliderScaleTo - sliderScaleFrom);
            }

            function syncSlider() {
              if (!sliderScaleFrom || !sliderScaleTo) resetSliderScale();
              var fromValue = sliderValueForTime(currentFrom);
              var toValue = sliderValueForTime(currentTo);
              sliderFrom.value = String(fromValue);
              sliderTo.value = String(toValue);
              sliderSelected.style.left = fromValue / SLIDER_STEPS * 100 + "%";
              sliderSelected.style.right = (SLIDER_STEPS - toValue) / SLIDER_STEPS * 100 + "%";
              sliderSelectionLabel.textContent = fullDateLabel(currentFrom) + " — " + fullDateLabel(currentTo);
              sliderFrom.setAttribute("aria-valuetext", fullDateLabel(currentFrom));
              sliderTo.setAttribute("aria-valuetext", fullDateLabel(currentTo));
              sliderFrom.style.zIndex = fromValue > SLIDER_STEPS - 250 ? "5" : "3";
              sliderTo.style.zIndex = "4";
            }

            function setWindow(from, to, custom) {
              var nowMs = Date.now();
              var oldestMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
              var end = Math.min(Number(to) || nowMs, nowMs);
              var start = Number(from) || end - 24 * 60 * 60 * 1000;
              start = Math.max(oldestMs, Math.min(start, end - MIN_SPAN));
              end = Math.max(start + MIN_SPAN, end);
              if (end > nowMs) {
                end = nowMs;
                start = Math.max(oldestMs, end - Math.max(MIN_SPAN, Number(to) - Number(from)));
              }
              currentFrom = start;
              currentTo = end;
              fromInput.value = localInputValue(start);
              toInput.value = localInputValue(end);
              if (custom) range.value = "custom";
              syncSlider();
            }

            function applyPreset(load) {
              var hours = Number(range.value);
              if (!Number.isFinite(hours)) return;
              var end = Date.now();
              setWindow(end - hours * 60 * 60 * 1000, end, false);
              if (load) loadChart();
            }

            function timeLabel(value, span) {
              var options = span > 7 * 24 * 60 * 60 * 1000
                ? { day: "2-digit", month: "2-digit", year: "2-digit" }
                : { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" };
              return new Intl.DateTimeFormat("ro-RO", options).format(new Date(value));
            }

            function drawChart() {
              if (!chartData) return;
              var services = chartData.services || [];
              var viewportWidth = canvas.parentElement.clientWidth || 900;
              var cssWidth = Math.max(320, viewportWidth);
              var rowHeight = 42;
              var top = 30;
              var bottom = 58;
              var left = Math.min(175, Math.max(110, cssWidth * 0.22));
              var right = 24;
              var cssHeight = Math.max(260, top + bottom + services.length * rowHeight);
              var ratio = window.devicePixelRatio || 1;
              canvas.style.width = cssWidth + "px";
              canvas.style.height = cssHeight + "px";
              canvas.width = Math.round(cssWidth * ratio);
              canvas.height = Math.round(cssHeight * ratio);
              var context = canvas.getContext("2d");
              context.scale(ratio, ratio);
              context.clearRect(0, 0, cssWidth, cssHeight);
              context.font = "12px Inter, Arial, sans-serif";
              context.textBaseline = "middle";

              var from = Date.parse(chartData.from);
              var to = Date.parse(chartData.to);
              var span = Math.max(1, to - from);
              var plotWidth = cssWidth - left - right;
              var plotBottom = top + services.length * rowHeight;

              context.strokeStyle = "#e2e8f0";
              context.fillStyle = "#64748b";
              context.textAlign = "center";
              for (var grid = 0; grid <= 6; grid += 1) {
                var x = left + plotWidth * grid / 6;
                context.beginPath();
                context.moveTo(x, top - 10);
                context.lineTo(x, plotBottom + 8);
                context.stroke();
                context.fillText(timeLabel(from + span * grid / 6, span), x, plotBottom + 28);
              }

              services.forEach(function (service, serviceIndex) {
                var y = top + serviceIndex * rowHeight + rowHeight / 2;
                context.textAlign = "right";
                context.fillStyle = "#334155";
                context.font = "600 12px Inter, Arial, sans-serif";
                context.fillText(service, left - 14, y);
                context.strokeStyle = "#cbd5e1";
                context.beginPath();
                context.moveTo(left, y);
                context.lineTo(cssWidth - right, y);
                context.stroke();

                (chartData.points || []).forEach(function (point) {
                  if (typeof point.s[service] !== "boolean") return;
                  var pointX = left + (Date.parse(point.t) - from) / span * plotWidth;
                  var pointY = point.s[service] ? y - 7 : y + 7;
                  context.beginPath();
                  context.arc(pointX, pointY, chartData.aggregated ? 4.5 : 3.6, 0, Math.PI * 2);
                  context.fillStyle = point.s[service] ? "#16a34a" : "#dc2626";
                  context.fill();
                });
              });

              if (!chartData.rawSamples) {
                context.textAlign = "center";
                context.fillStyle = "#64748b";
                context.font = "14px Inter, Arial, sans-serif";
                context.fillText("Nu există încă verificări în intervalul selectat.", left + plotWidth / 2, cssHeight / 2);
              }

              chartLayout = { left: left, right: left + plotWidth, top: top - 10, bottom: plotBottom + 8, from: from, to: to };
              if (dragStartX !== null && dragCurrentX !== null) {
                var selectionLeft = Math.min(dragStartX, dragCurrentX);
                var selectionWidth = Math.abs(dragCurrentX - dragStartX);
                context.fillStyle = "rgba(37, 99, 235, 0.16)";
                context.fillRect(selectionLeft, chartLayout.top, selectionWidth, chartLayout.bottom - chartLayout.top);
                context.strokeStyle = "#2563eb";
                context.strokeRect(selectionLeft, chartLayout.top, selectionWidth, chartLayout.bottom - chartLayout.top);
              }
            }

            async function loadChart() {
              status.textContent = "Se încarcă istoricul...";
              try {
                var query = "from=" + encodeURIComponent(new Date(currentFrom).toISOString()) + "&to=" + encodeURIComponent(new Date(currentTo).toISOString()) + "&maxBuckets=1600";
                var response = await fetch("/api/status-history?" + query, { cache: "no-store" });
                if (!response.ok) throw new Error("HTTP " + response.status);
                chartData = await response.json();
                retentionDays = chartData.retentionDays || retentionDays;
                currentFrom = Date.parse(chartData.from);
                currentTo = Date.parse(chartData.to);
                fromInput.value = localInputValue(currentFrom);
                toInput.value = localInputValue(currentTo);
                syncSlider();
                var mode = chartData.aggregated ? " · afișare agregată" : " · fiecare test este afișat";
                status.textContent = chartData.rawSamples + " cicluri de verificare" + mode + " · retenție " + chartData.retentionDays + " zile";
                drawChart();
              } catch (error) {
                status.textContent = "Istoricul nu a putut fi încărcat: " + error.message;
              }
            }

            toggle.addEventListener("click", function () {
              card.hidden = !card.hidden;
              toggle.setAttribute("aria-expanded", String(!card.hidden));
              toggle.textContent = card.hidden ? "Afișează graficul" : "Ascunde graficul";
              if (!card.hidden) {
                resetSliderScale();
                applyPreset(false);
                loadChart();
              }
            });
            range.addEventListener("change", function () {
              if (range.value !== "custom") {
                lastPreset = range.value;
                applyPreset(true);
              }
            });
            apply.addEventListener("click", function () {
              var selectedFrom = new Date(fromInput.value).getTime();
              var selectedTo = new Date(toInput.value).getTime();
              if (!Number.isFinite(selectedFrom) || !Number.isFinite(selectedTo) || selectedFrom >= selectedTo) {
                status.textContent = "Alege un interval valid: «De la» trebuie să fie înainte de «Până la».";
                return;
              }
              setWindow(selectedFrom, selectedTo, true);
              loadChart();
            });
            refresh.addEventListener("click", function () {
              resetSliderScale();
              if (range.value === "custom") loadChart();
              else applyPreset(true);
            });

            function moveSlider(source) {
              var fromValue = Number(sliderFrom.value);
              var toValue = Number(sliderTo.value);
              var minimumGap = Math.max(1, Math.ceil(MIN_SPAN / (sliderScaleTo - sliderScaleFrom) * SLIDER_STEPS));
              if (toValue - fromValue < minimumGap) {
                if (source === sliderFrom) fromValue = Math.max(0, toValue - minimumGap);
                else toValue = Math.min(SLIDER_STEPS, fromValue + minimumGap);
              }
              sliderFrom.value = String(fromValue);
              sliderTo.value = String(toValue);
              setWindow(timeForSliderValue(fromValue), timeForSliderValue(toValue), true);
            }

            function previewSlider(source) {
              moveSlider(source);
              clearTimeout(sliderTimer);
              sliderTimer = setTimeout(loadChart, 180);
            }

            function commitSlider(source) {
              moveSlider(source);
              clearTimeout(sliderTimer);
              loadChart();
            }

            sliderFrom.addEventListener("input", function () { previewSlider(sliderFrom); });
            sliderTo.addEventListener("input", function () { previewSlider(sliderTo); });
            sliderFrom.addEventListener("change", function () { commitSlider(sliderFrom); });
            sliderTo.addEventListener("change", function () { commitSlider(sliderTo); });
            window.addEventListener("resize", drawChart);

            function canvasX(event) {
              var rect = canvas.getBoundingClientRect();
              return Math.max(chartLayout.left, Math.min(event.clientX - rect.left, chartLayout.right));
            }

            function timeAtX(x) {
              return chartLayout.from + (x - chartLayout.left) / (chartLayout.right - chartLayout.left) * (chartLayout.to - chartLayout.from);
            }

            canvas.addEventListener("mousedown", function (event) {
              if (!chartLayout || event.button !== 0) return;
              dragStartX = canvasX(event);
              dragCurrentX = dragStartX;
              drawChart();
            });
            canvas.addEventListener("mousemove", function (event) {
              if (!chartLayout || !chartData) return;
              var x = canvasX(event);
              if (dragStartX !== null) {
                dragCurrentX = x;
                drawChart();
                return;
              }
              var points = chartData.points || [];
              if (!points.length) return;
              var targetTime = timeAtX(x);
              var nearest = points.reduce(function (best, point) {
                return Math.abs(Date.parse(point.t) - targetTime) < Math.abs(Date.parse(best.t) - targetTime) ? point : best;
              }, points[0]);
              var online = [];
              var offline = [];
              Object.keys(nearest.s || {}).forEach(function (name) {
                (nearest.s[name] ? online : offline).push(name);
              });
              hover.textContent = new Intl.DateTimeFormat("ro-RO", { dateStyle: "medium", timeStyle: "medium" }).format(new Date(nearest.t)) + " · Online: " + (online.join(", ") || "—") + " · Offline: " + (offline.join(", ") || "—");
            });
            window.addEventListener("mouseup", function () {
              if (dragStartX === null || !chartLayout) return;
              var startX = dragStartX;
              var endX = dragCurrentX;
              dragStartX = null;
              dragCurrentX = null;
              if (Math.abs(endX - startX) < 8) {
                drawChart();
                return;
              }
              setWindow(timeAtX(Math.min(startX, endX)), timeAtX(Math.max(startX, endX)), true);
              loadChart();
            });
            canvas.addEventListener("mouseleave", function () {
              if (dragStartX === null) hover.textContent = "Trage pe grafic pentru apropiere · rotița mouse-ului mărește sau micșorează · dublu clic revine la intervalul ales.";
            });
            canvas.addEventListener("wheel", function (event) {
              if (!chartLayout) return;
              event.preventDefault();
              var anchor = timeAtX(canvasX(event));
              var oldSpan = currentTo - currentFrom;
              var factor = event.deltaY > 0 ? 1.25 : 0.8;
              var newSpan = Math.max(MIN_SPAN, Math.min(retentionDays * 24 * 60 * 60 * 1000, oldSpan * factor));
              var position = (anchor - currentFrom) / oldSpan;
              setWindow(anchor - newSpan * position, anchor + newSpan * (1 - position), true);
              clearTimeout(wheelTimer);
              wheelTimer = setTimeout(loadChart, 220);
            }, { passive: false });
            canvas.addEventListener("dblclick", function () {
              if (range.value === "custom") {
                range.value = lastPreset;
              }
              applyPreset(true);
            });

            resetSliderScale();
            applyPreset(false);
            window.setInterval(function () {
              if (card.hidden) window.location.reload();
              else if (range.value === "custom") loadChart();
              else applyPreset(true);
            }, 30000);
          })();
        </script>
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
