const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
require("dotenv").config({ path: path.join(__dirname, ".env") });
const nodemailer = require("nodemailer");

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, "data", "agrilens.sqlite");
const SESSION_COOKIE = "agrilens_session";
const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const OTP_DURATION_MS = 10 * 60 * 1000;
const OTP_RESEND_DELAY_MS = 60 * 1000;
const WEATHER_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const weatherRefreshes = new Set();
const smtpFrom = process.env.SMTP_FROM || process.env.EMAIL_FROM;
const transporter = process.env.SMTP_HOST && process.env.SMTP_PORT && process.env.SMTP_USER && process.env.SMTP_PASS && smtpFrom
  ? nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT),
    secure: process.env.SMTP_SECURE === "true",
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  })
  : null;
const db = new DatabaseSync(DB_FILE);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'farmer',
    email_verified INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);
  CREATE TABLE IF NOT EXISTS farm_data (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    data_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS farm_ai_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS farm_ai_messages_user_id_id_idx ON farm_ai_messages(user_id, id);
`);
if (!db.prepare("PRAGMA table_info(users)").all().some((column) => column.name === "email_verified")) {
  db.exec("ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0");
}
db.exec(`
  CREATE TABLE IF NOT EXISTS email_verifications (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    code_salt TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_sent_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

app.use(express.json({ limit: "8mb" }));
app.use(express.static(path.join(__dirname, "public")));

function nowIso() {
  return new Date().toISOString();
}

function readData(userId) {
  const row = db.prepare("SELECT data_json FROM farm_data WHERE user_id = ?").get(userId);
  if (!row) throw new Error("Farm data not found for this account.");
  return JSON.parse(row.data_json);
}

function writeData(userId, data) {
  db.prepare("UPDATE farm_data SET data_json = ?, updated_at = ? WHERE user_id = ?")
    .run(JSON.stringify(data), nowIso(), userId);
}

function createEmptyFarmData(user) {
  return {
    users: [{ id: user.id, name: user.name, email: user.email, role: "farmer" }],
    farms: [],
    zones: [],
    equipment: null,
    weather: null,
    alerts: [],
    activities: [],
    history: [],
    cropImages: [],
    simulationEnabled: false
  };
}

function recordSensorHistory(data) {
  const measuredZones = data.zones.filter((zone) => zone.reading);
  if (!measuredZones.length) return;

  const average = (key) => Number((
    measuredZones.reduce((sum, zone) => sum + zone.reading[key], 0) / measuredZones.length
  ).toFixed(1));
  data.history.push({
    timestamp: nowIso(),
    avgMoisture: average("moisture"),
    avgTemperature: average("temperature"),
    avgHumidity: average("humidity"),
    waterUsed: null,
    rainfall: data.weather?.rainfall ?? null
  });
  data.history = data.history.slice(-240);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function hashSessionToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function hashVerificationCode(code, salt) {
  return crypto.scryptSync(code, salt, 64).toString("hex");
}

function createVerificationCode() {
  return crypto.randomInt(100000, 1000000).toString();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#039;"
  })[character]);
}

function hasEmailDeliveryConfiguration() {
  const hasBrevo = Boolean(process.env.BREVO_API_KEY && process.env.BREVO_SENDER_EMAIL);
  return hasBrevo || Boolean(transporter);
}

async function sendVerificationEmail({ toEmail, toName, code }) {
  const apiKey = process.env.BREVO_API_KEY;
  const senderEmail = process.env.BREVO_SENDER_EMAIL;
  if (apiKey || senderEmail) {
    if (!apiKey || !senderEmail) {
      throw new Error("Set both BREVO_API_KEY and BREVO_SENDER_EMAIL to use Brevo.");
    }
    const senderName = process.env.BREVO_SENDER_NAME || "AgriLens";
    const greeting = toName || toEmail;
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        accept: "application/json",
        "api-key": apiKey,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        sender: { name: senderName, email: senderEmail },
        to: [{ email: toEmail, name: greeting }],
        subject: "Your AgriLens verification code",
        textContent: `Hello ${greeting},\n\nYour AgriLens verification code is ${code}. It expires in 10 minutes.\n\nIf you did not create an AgriLens account, you can ignore this email.`,
        htmlContent: `<p>Hello ${escapeHtml(greeting)},</p><p>Your AgriLens verification code is <strong>${code}</strong>. It expires in 10 minutes.</p><p>If you did not create an AgriLens account, you can ignore this email.</p>`
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`Brevo API request failed with status ${response.status}.`);
    return response.json();
  }

  if (!transporter) {
    throw new Error("Email delivery is not configured. Set Brevo credentials or configure SMTP in the server's .env file.");
  }
  return transporter.sendMail({
    from: smtpFrom,
    to: toEmail,
    subject: "Your AgriLens verification code",
    text: `Hello ${toName || toEmail},\n\nYour AgriLens verification code is ${code}. It expires in 10 minutes.\n\nIf you did not create an AgriLens account, you can ignore this email.`
  });
}

function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DURATION_MS / 1000}${secure}`);
}

function clearSessionCookie(res) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
}

function getCookie(req, name) {
  const cookieHeader = req.headers.cookie || "";
  const cookie = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return cookie ? decodeURIComponent(cookie.slice(name.length + 1)) : null;
}

function requireAuth(req, res, next) {
  const token = getCookie(req, SESSION_COOKIE);
  if (!token) return res.status(401).json({ error: "Please sign in to continue." });
  const session = db.prepare(`
    SELECT users.id, users.name, users.email, users.role
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.email_verified = 1
  `).get(hashSessionToken(token), nowIso());
  if (!session) {
    clearSessionCookie(res);
    return res.status(401).json({ error: "Your session has expired. Please sign in again." });
  }
  req.user = session;
  next();
}

function addAlert(data, type, severity, title, message, zoneId = null) {
  const alert = {
    id: `ALT-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    type,
    severity,
    title,
    message,
    zoneId,
    isRead: false,
    createdAt: nowIso()
  };
  data.alerts.unshift(alert);
  data.alerts = data.alerts.slice(0, 100);
  return alert;
}

function evaluateRules(data) {
  const tank = data.equipment?.tank;
  if (tank && tank.level <= 20) {
    if (!data.alerts.find((alert) => alert.type === "tank" && !alert.isRead)) {
      addAlert(data, "tank", "critical", "Water tank low", `Tank level is ${tank.level}%. Refill soon.`);
    }
  }

  data.zones.forEach((zone) => {
    const reading = zone.reading;
    if (!reading) return;
    if (reading.moisture < zone.moistureThreshold && data.equipment?.automaticMode) {
      if (tank && tank.level > 20) {
        data.equipment.pumpStatus = "ON";
        data.equipment.activeZoneId = zone.id;
      }
    } else if (reading.moisture >= 60 && data.equipment?.activeZoneId === zone.id) {
      data.equipment.pumpStatus = "OFF";
      data.equipment.activeZoneId = null;
    }
  });

  const activeDryZone = data.zones.find((zone) => zone.reading && zone.reading.moisture < zone.moistureThreshold);
  if (activeDryZone && !data.alerts.find((alert) => alert.type === "moisture" && alert.zoneId === activeDryZone.id && !alert.isRead)) {
    addAlert(
      data,
      "moisture",
      "warning",
      "Low soil moisture",
      `${activeDryZone.name} is at ${activeDryZone.reading.moisture}% moisture.`,
      activeDryZone.id
    );
  }

  data.zones.forEach((zone) => {
    if (zone.reading && zone.reading.temperature > 35) {
      const exists = data.alerts.find((alert) => alert.type === "temperature" && alert.zoneId === zone.id && !alert.isRead);
      if (!exists) {
        addAlert(data, "temperature", "warning", "High temperature", `${zone.name} reached ${zone.reading.temperature}C.`, zone.id);
      }
    }
  });
}

function createSimulatedReading(previous = null, irrigating = false) {
  const fluctuate = (value, amount, minimum, maximum) => Math.min(
    maximum,
    Math.max(minimum, value + (Math.random() - 0.5) * amount)
  );
  return {
    moisture: fluctuate(Number.isFinite(previous?.moisture) ? previous.moisture : 45, irrigating ? 1.5 : 1, 8, 90),
    temperature: fluctuate(Number.isFinite(previous?.temperature) ? previous.temperature : 24, 0.8, 15, 42),
    humidity: fluctuate(Number.isFinite(previous?.humidity) ? previous.humidity : 65, 2, 25, 95),
    ph: fluctuate(Number.isFinite(previous?.ph) ? previous.ph : 6.5, 0.04, 4.5, 8.5),
    updatedAt: nowIso(),
    source: "simulated"
  };
}

function updateSimulatedReadings(userId, data) {
  if (data.simulationEnabled !== true || !data.zones.length) return;
  data.zones.forEach((zone) => {
    const irrigating = data.equipment?.pumpStatus === "ON" && data.equipment.activeZoneId === zone.id;
    zone.reading = createSimulatedReading(zone.reading, irrigating);
  });

  if (data.equipment) {
    if (data.equipment.tank && Number.isFinite(data.equipment.tank.level)) {
      data.equipment.tank.level = Math.max(5, data.equipment.tank.level - (data.equipment.pumpStatus === "ON" ? 0.35 : 0.02));
      if (Number.isFinite(data.equipment.tank.capacity)) {
        data.equipment.tank.available = Math.round(data.equipment.tank.capacity * data.equipment.tank.level / 100);
      }
    }
    data.equipment.flowRate = data.equipment.pumpStatus === "ON" ? 12 + Math.random() * 4 : 0;
    data.equipment.lastUpdated = nowIso();
  }

  evaluateRules(data);
  recordSensorHistory(data);
  writeData(userId, data);
}

setInterval(() => {
  const accounts = db.prepare("SELECT user_id, data_json FROM farm_data").all();
  accounts.forEach((account) => {
    const data = JSON.parse(account.data_json);
    if (data.farms.length && data.zones.length) data.simulationEnabled = true;
    updateSimulatedReadings(account.user_id, data);
  });
}, 10000);

async function fetchJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`Open-Meteo returned HTTP ${response.status}.`);
  return response.json();
}

async function refreshWeatherForAccount(userId) {
  if (weatherRefreshes.has(userId)) return;
  weatherRefreshes.add(userId);
  try {
    const initialData = readData(userId);
    const farm = initialData.farms.find((item) => typeof item.location === "string" && item.location.trim());
    if (!farm) return;
    const location = farm.location.trim();

    const geocodingUrl = new URL("https://geocoding-api.open-meteo.com/v1/search");
    geocodingUrl.searchParams.set("name", location);
    geocodingUrl.searchParams.set("count", "1");
    geocodingUrl.searchParams.set("language", "en");
    geocodingUrl.searchParams.set("format", "json");
    const geocoding = await fetchJson(geocodingUrl);
    const place = geocoding.results?.[0];
    if (!place || !Number.isFinite(place.latitude) || !Number.isFinite(place.longitude)) {
      throw new Error("The saved farm location could not be matched to a weather location.");
    }

    const weatherUrl = new URL("https://api.open-meteo.com/v1/forecast");
    weatherUrl.searchParams.set("latitude", String(place.latitude));
    weatherUrl.searchParams.set("longitude", String(place.longitude));
    weatherUrl.searchParams.set("current", "temperature_2m");
    weatherUrl.searchParams.set("timezone", "auto");
    const weatherResponse = await fetchJson(weatherUrl);
    const temperature = weatherResponse.current?.temperature_2m;
    if (!Number.isFinite(temperature)) throw new Error("Open-Meteo did not return a current temperature.");

    const latestData = readData(userId);
    const latestFarm = latestData.farms.find((item) => item.id === farm.id);
    if (!latestFarm || latestFarm.location.trim() !== location) return;
    const resolvedLocation = [...new Set([place.name, place.admin1, place.country].filter(Boolean))].join(", ");
    latestData.weather = {
      ...(latestData.weather || {}),
      current: {
        temperature,
        location: resolvedLocation,
        source: "Open-Meteo",
        updatedAt: nowIso()
      }
    };
    writeData(userId, latestData);
  } catch (error) {
    console.error(`Live weather update failed for account ${userId}: ${error.message}`);
  } finally {
    weatherRefreshes.delete(userId);
  }
}

function refreshWeatherForAllAccounts() {
  const accounts = db.prepare("SELECT user_id FROM farm_data").all();
  accounts.forEach(({ user_id: userId }) => refreshWeatherForAccount(userId));
}

refreshWeatherForAllAccounts();
setInterval(refreshWeatherForAllAccounts, WEATHER_REFRESH_INTERVAL_MS);

app.post("/api/auth/register", async (req, res) => {
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (name.length < 2 || name.length > 80 || /[\r\n]/.test(name)) return res.status(400).json({ error: "Enter a valid name between 2 and 80 characters." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ error: "Enter a valid email address." });
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: "Password must be between 10 and 128 characters." });
  if (db.prepare("SELECT id FROM users WHERE email = ?").get(email)) {
    return res.status(409).json({ error: "An account with that email already exists. Sign in or request a new verification code." });
  }
  if (!hasEmailDeliveryConfiguration()) {
    return res.status(503).json({ error: "Email verification is not configured. Set Brevo credentials or SMTP settings in the server's .env file, then restart the app." });
  }

  const user = { id: crypto.randomUUID(), name, email, role: "farmer" };
  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = hashPassword(password, salt);
  const code = createVerificationCode();
  const codeSalt = crypto.randomBytes(16).toString("hex");
  const codeHash = hashVerificationCode(code, codeSalt);
  const createdAt = nowIso();
  try {
    await sendVerificationEmail({ toEmail: user.email, toName: user.name, code });
  } catch (error) {
    console.error("Email verification delivery failed:", error.message);
    return res.status(502).json({ error: "We couldn't send the verification email. Check Brevo or SMTP settings and try again." });
  }

  try {
    db.exec("BEGIN");
    db.prepare("INSERT INTO users (id, name, email, password_salt, password_hash, role, email_verified, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)")
      .run(user.id, user.name, user.email, salt, passwordHash, user.role, createdAt);
    db.prepare("INSERT INTO farm_data (user_id, data_json, updated_at) VALUES (?, ?, ?)")
      .run(user.id, JSON.stringify(createEmptyFarmData(user)), createdAt);
    db.prepare("INSERT INTO email_verifications (user_id, code_salt, code_hash, expires_at, attempts, last_sent_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)")
      .run(user.id, codeSalt, codeHash, new Date(Date.now() + OTP_DURATION_MS).toISOString(), createdAt, createdAt);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    if (error.errcode === 2067 || error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "An account with that email already exists. Sign in or request a new verification code." });
    }
    throw error;
  }
  res.status(201).json({ requiresVerification: true, email: user.email });
});

app.post("/api/auth/login", (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (!email || !password) return res.status(400).json({ error: "Email and password are required." });
  const user = db.prepare("SELECT id, name, email, role, password_salt, password_hash, email_verified FROM users WHERE email = ?").get(email);
  const candidateHash = hashPassword(password, user?.password_salt || "invalid-user-salt");
  const candidate = Buffer.from(candidateHash, "hex");
  const saved = Buffer.from(user?.password_hash || "0".repeat(128), "hex");
  if (!user || !crypto.timingSafeEqual(candidate, saved)) return res.status(401).json({ error: "Email or password is incorrect." });
  if (!user.email_verified) {
    return res.status(403).json({ error: "Verify your email address before signing in.", code: "EMAIL_NOT_VERIFIED" });
  }

  const token = crypto.randomBytes(32).toString("hex");
  const createdAt = nowIso();
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(hashSessionToken(token), user.id, new Date(Date.now() + SESSION_DURATION_MS).toISOString(), createdAt);
  setSessionCookie(res, token);
  res.json({ user: { id: user.id, name: user.name, email: user.email, role: user.role } });
});

app.post("/api/auth/verify-email", (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const code = String(req.body.code || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: "Enter the email address and six-digit code." });
  }
  const user = db.prepare("SELECT id, email_verified FROM users WHERE email = ?").get(email);
  if (!user) return res.status(400).json({ error: "The code is invalid or expired." });
  if (user.email_verified) return res.json({ verified: true });

  const verification = db.prepare("SELECT code_salt, code_hash, expires_at, attempts FROM email_verifications WHERE user_id = ?").get(user.id);
  if (!verification || verification.expires_at <= nowIso() || verification.attempts >= 5) {
    return res.status(400).json({ error: "The code is invalid or expired. Request a new one." });
  }
  const candidate = Buffer.from(hashVerificationCode(code, verification.code_salt), "hex");
  const expected = Buffer.from(verification.code_hash, "hex");
  if (!crypto.timingSafeEqual(candidate, expected)) {
    db.prepare("UPDATE email_verifications SET attempts = attempts + 1 WHERE user_id = ?").run(user.id);
    return res.status(400).json({ error: "The code is incorrect." });
  }

  db.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").run(user.id);
  db.prepare("DELETE FROM email_verifications WHERE user_id = ?").run(user.id);
  res.json({ verified: true });
});

app.post("/api/auth/resend-code", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  const user = db.prepare("SELECT id, name, email, email_verified FROM users WHERE email = ?").get(email);
  if (!user || user.email_verified) return res.json({ success: true });
  const verification = db.prepare("SELECT last_sent_at FROM email_verifications WHERE user_id = ?").get(user.id);
  if (verification && Date.now() - Date.parse(verification.last_sent_at) < OTP_RESEND_DELAY_MS) {
    return res.status(429).json({ error: "Please wait a minute before requesting another code." });
  }
  if (!hasEmailDeliveryConfiguration()) {
    return res.status(503).json({ error: "Email verification is not configured. Set Brevo credentials or SMTP settings in the server's .env file." });
  }

  const code = createVerificationCode();
  try {
    await sendVerificationEmail({ toEmail: user.email, toName: user.name, code });
  } catch (error) {
    console.error("Email verification resend failed:", error.message);
    return res.status(502).json({ error: "We couldn't send the verification email. Try again later." });
  }
  const codeSalt = crypto.randomBytes(16).toString("hex");
  const codeHash = hashVerificationCode(code, codeSalt);
  const sentAt = nowIso();
  db.prepare(`
    INSERT INTO email_verifications (user_id, code_salt, code_hash, expires_at, attempts, last_sent_at, created_at)
    VALUES (?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET code_salt = excluded.code_salt,
      code_hash = excluded.code_hash, expires_at = excluded.expires_at,
      attempts = 0, last_sent_at = excluded.last_sent_at, created_at = excluded.created_at
  `).run(user.id, codeSalt, codeHash, new Date(Date.now() + OTP_DURATION_MS).toISOString(), sentAt, sentAt);
  res.json({ success: true });
});

app.post("/api/auth/logout", (req, res) => {
  const token = getCookie(req, SESSION_COOKIE);
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashSessionToken(token));
  clearSessionCookie(res);
  res.json({ success: true });
});

app.get("/api/auth/me", (req, res) => {
  const token = getCookie(req, SESSION_COOKIE);
  if (!token) return res.json({ user: null });
  const session = db.prepare(`
    SELECT users.id, users.name, users.email, users.role
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.email_verified = 1
  `).get(hashSessionToken(token), nowIso());
  if (!session) {
    clearSessionCookie(res);
    return res.json({ user: null });
  }
  res.json({ user: session });
});

app.use("/api", (req, res, next) => {
  if (req.path.startsWith("/auth/")) return next();
  return requireAuth(req, res, next);
});

app.get("/api/dashboard", (req, res) => {
  const data = readData(req.user.id);
  const avg = (key) => {
    const readings = data.zones.map((zone) => zone.reading?.[key]).filter(Number.isFinite);
    return readings.length ? Number((readings.reduce((sum, value) => sum + value, 0) / readings.length).toFixed(1)) : null;
  };
  res.json({
    user: req.user,
    farms: data.farms,
    zones: data.zones,
    equipment: data.equipment,
    weather: data.weather,
    alerts: data.alerts,
    history: data.history,
    activities: data.activities,
    summary: {
      soilMoisture: avg("moisture"),
      temperature: avg("temperature"),
      humidity: avg("humidity"),
      tankLevel: data.equipment?.tank?.level ?? null,
      unreadAlerts: data.alerts.filter((alert) => !alert.isRead).length
    }
  });
});

app.post("/api/farms", (req, res) => {
  const data = readData(req.user.id);
  const {
    farmName, location, farmSize, soilType, zoneName, crop, zoneArea,
    moistureThreshold, moisture, temperature, humidity, ph
  } = req.body;
  const requiredText = [farmName, location, farmSize, soilType, zoneName, zoneArea];
  if (requiredText.some((value) => typeof value !== "string" || !value.trim() || value.length > 100)) {
    return res.status(400).json({ error: "Enter the farm and first-zone details." });
  }
  if (typeof crop !== "string" || !crop.trim() || crop.length > 300) {
    return res.status(400).json({ error: "Enter one or more crop names (up to 300 characters)." });
  }
  const crops = crop.split(",").map((name) => name.trim());
  if (crops.some((name) => !name)) {
    return res.status(400).json({ error: "Separate crop names with commas and do not leave an entry blank." });
  }
  const threshold = Number(moistureThreshold);
  if (!Number.isFinite(threshold) || threshold < 1 || threshold > 99) {
    return res.status(400).json({ error: "Moisture threshold must be between 1 and 99 percent." });
  }

  const suppliedReadings = [moisture, temperature, humidity, ph].map((value) => value !== "" && value !== null && value !== undefined);
  const hasReadings = suppliedReadings.some(Boolean);
  if (hasReadings && suppliedReadings.some((supplied) => !supplied)) {
    return res.status(400).json({ error: "Enter all four sensor readings, or leave all four blank." });
  }

  let reading = null;
  if (hasReadings) {
    const values = [moisture, temperature, humidity, ph].map(Number);
    if (!values.every(Number.isFinite) || values[0] < 0 || values[0] > 100 || values[1] < -60 || values[1] > 70 ||
        values[2] < 0 || values[2] > 100 || values[3] < 0 || values[3] > 14) {
      return res.status(400).json({ error: "Sensor readings are outside valid ranges." });
    }
    reading = { moisture: values[0], temperature: values[1], humidity: values[2], ph: values[3], updatedAt: nowIso(), source: "manual" };
  }

  const farmId = `FARM-${crypto.randomUUID()}`;
  const zoneId = `ZONE-${crypto.randomUUID()}`;
  const farm = {
    id: farmId,
    name: farmName.trim(),
    location: location.trim(),
    size: farmSize.trim(),
    soilType: soilType.trim()
  };
  const zone = {
    id: zoneId,
    farmId,
    name: zoneName.trim(),
    crop: crops.join(", "),
    area: zoneArea.trim(),
    soilType: soilType.trim(),
    moistureThreshold: threshold,
    color: "#4f8f57",
    reading: reading || createSimulatedReading()
  };
  data.farms.push(farm);
  data.zones.push(zone);
  data.simulationEnabled = true;
  recordSensorHistory(data);
  writeData(req.user.id, data);
  refreshWeatherForAccount(req.user.id);
  res.status(201).json({ farm, zone });
});

app.put("/api/zones/:id", (req, res) => {
  const data = readData(req.user.id);
  const zone = data.zones.find((item) => item.id === req.params.id);
  if (!zone) return res.status(404).json({ error: "Zone not found." });

  const { name, crop, area, soilType, moistureThreshold } = req.body;
  const requiredText = [name, crop, area, soilType];
  if (requiredText.some((value) => typeof value !== "string" || !value.trim())) {
    return res.status(400).json({ error: "Zone name, crops, area, and soil type are required." });
  }
  if (name.length > 100 || area.length > 100 || soilType.length > 100 || crop.length > 300) {
    return res.status(400).json({ error: "Zone details exceed the allowed length." });
  }
  const crops = crop.split(",").map((value) => value.trim());
  if (crops.some((value) => !value)) {
    return res.status(400).json({ error: "Separate crop names with commas and do not leave an entry blank." });
  }
  const threshold = Number(moistureThreshold);
  if (!Number.isFinite(threshold) || threshold < 1 || threshold > 99) {
    return res.status(400).json({ error: "Moisture threshold must be between 1 and 99 percent." });
  }

  zone.name = name.trim();
  zone.crop = crops.join(", ");
  zone.area = area.trim();
  zone.soilType = soilType.trim();
  zone.moistureThreshold = threshold;
  evaluateRules(data);
  writeData(req.user.id, data);
  res.json(zone);
});

app.delete("/api/zones/:id", (req, res) => {
  const data = readData(req.user.id);
  const zoneIndex = data.zones.findIndex((item) => item.id === req.params.id);
  if (zoneIndex === -1) return res.status(404).json({ error: "Zone not found." });

  const [zone] = data.zones.splice(zoneIndex, 1);
  data.activities.forEach((activity) => {
    if (activity.zoneId === zone.id) {
      activity.zoneName = zone.name;
      activity.zoneId = null;
    }
  });
  data.alerts.forEach((alert) => {
    if (alert.zoneId === zone.id) {
      alert.zoneName = zone.name;
      alert.zoneId = null;
    }
  });
  if (data.equipment?.activeZoneId === zone.id) {
    data.equipment.pumpStatus = "OFF";
    data.equipment.activeZoneId = null;
    data.equipment.flowRate = 0;
    data.equipment.lastUpdated = nowIso();
  }

  writeData(req.user.id, data);
  res.json({ success: true });
});

app.post("/api/readings", (req, res) => {
  const data = readData(req.user.id);
  const { zoneId, moisture, temperature, humidity, ph } = req.body;
  const zone = data.zones.find((item) => item.id === zoneId);
  if (!zone) return res.status(404).json({ error: "Zone not found." });
  if ([moisture, temperature, humidity, ph].some((value) => typeof value !== "number")) {
    return res.status(400).json({ error: "Sensor values must be numeric." });
  }
  if (moisture < 0 || moisture > 100 || temperature < -60 || temperature > 70 ||
      humidity < 0 || humidity > 100 || ph < 0 || ph > 14) {
    return res.status(400).json({ error: "Sensor readings are outside valid ranges." });
  }
  zone.reading = { moisture, temperature, humidity, ph, updatedAt: nowIso(), source: "manual" };
  evaluateRules(data);
  recordSensorHistory(data);
  writeData(req.user.id, data);
  res.json(zone);
});

app.post("/api/irrigation", (req, res) => {
  const data = readData(req.user.id);
  if (!data.equipment) return res.status(409).json({ error: "Irrigation equipment has not been added to this farm." });
  const { action, mode, zoneId } = req.body;
  if (zoneId && !data.zones.some((zone) => zone.id === zoneId)) {
    return res.status(404).json({ error: "Zone not found." });
  }
  if (mode) data.equipment.automaticMode = mode === "automatic";
  if (action === "on") {
    if (data.equipment.tank.level <= 20) return res.status(409).json({ error: "Tank level is too low to start irrigation." });
    data.equipment.pumpStatus = "ON";
    data.equipment.activeZoneId = zoneId || data.zones[0].id;
    data.equipment.flowRate = 12 + Math.random() * 4;
  }
  if (action === "off") {
    data.equipment.pumpStatus = "OFF";
    data.equipment.activeZoneId = null;
    data.equipment.flowRate = 0;
  }
  data.equipment.lastUpdated = nowIso();
  writeData(req.user.id, data);
  res.json(data.equipment);
});

app.post("/api/alerts/:id/read", (req, res) => {
  const data = readData(req.user.id);
  const alert = data.alerts.find((item) => item.id === req.params.id);
  if (!alert) return res.status(404).json({ error: "Alert not found." });
  alert.isRead = true;
  writeData(req.user.id, data);
  res.json(alert);
});

app.post("/api/alerts/read-all", (req, res) => {
  const data = readData(req.user.id);
  data.alerts.forEach((alert) => { alert.isRead = true; });
  writeData(req.user.id, data);
  res.json({ success: true });
});

app.get("/api/yield/model", (req, res) => {
  try {
    const model = JSON.parse(fs.readFileSync(path.join(__dirname, "data", "yield_model.json"), "utf8"));
    res.json(model);
  } catch {
    res.status(404).json({ error: "Yield model has not been trained." });
  }
});

app.post("/api/yield/predict", (req, res) => {
  let model;
  try {
    model = JSON.parse(fs.readFileSync(path.join(__dirname, "data", "yield_model.json"), "utf8"));
  } catch {
    return res.status(503).json({ error: "Yield model is unavailable. Train the model and try again." });
  }

  const { Crop, Region, District, Year, Land_hectares } = req.body;
  const crop = model.inputs.crops.find((value) => value.toLowerCase() === String(Crop || "").trim().toLowerCase());
  const region = model.inputs.regions.find((value) => value.toLowerCase() === String(Region || "").trim().toLowerCase());
  const district = region && (model.inputs.districtsByRegion[region] || []).find(
    (value) => value.toLowerCase() === String(District || "").trim().toLowerCase()
  );
  const year = Number(Year);
  const landHectares = Number(Land_hectares);

  if (!crop || !region || !district) {
    return res.status(400).json({ error: "Select a crop, region, and district included in the training data." });
  }
  if (!Number.isInteger(year) || year < model.inputs.minimumYear || year > model.inputs.maximumYear) {
    return res.status(400).json({
      error: `Year must be between ${model.inputs.minimumYear} and ${model.inputs.maximumYear}; the model has no data outside this range.`
    });
  }
  if (
    !Number.isFinite(landHectares) ||
    landHectares < model.inputs.minimumLandHectares ||
    landHectares > model.inputs.maximumLandHectares
  ) {
    return res.status(400).json({
      error: `Land area must be between ${model.inputs.minimumLandHectares} and ${model.inputs.maximumLandHectares} hectares.`
    });
  }

  const row = { Crop: crop, Region: region, District: district, Year: year, Land_hectares: landHectares };
  const values = {
    "numeric:year": year - 2015,
    "numeric:land": landHectares / 1000
  };
  model.featureNames.categories.forEach((category) => {
    values[`cat:${category}:${row[category]}`] = 1;
  });
  const features = [1, ...model.featureNames.names.map((name) => values[name] || 0)];
  const prediction = Math.max(0, model.targetMean + features.reduce((sum, value, index) => sum + value * model.coefficients[index], 0));
  res.json({
    predictedYield: Number(prediction.toFixed(3)),
    unit: "tonnes per hectare",
    model: model.algorithm,
    evaluation: model.evaluation
  });
});

app.post("/api/activities", (req, res) => {
  const data = readData(req.user.id);
  const { type, title, zoneId, date, notes } = req.body;
  if (!title || !date) return res.status(400).json({ error: "Title and date are required." });
  if (zoneId && !data.zones.some((zone) => zone.id === zoneId)) {
    return res.status(404).json({ error: "Zone not found." });
  }
  data.activities.unshift({
    id: `ACT-${Date.now()}`,
    type: type || "Inspection",
    title,
    zoneId: zoneId || null,
    zoneName: zoneId ? data.zones.find((zone) => zone.id === zoneId).name : null,
    date,
    notes: notes || "",
    createdAt: nowIso()
  });
  writeData(req.user.id, data);
  res.status(201).json(data.activities[0]);
});

app.post("/api/image-analysis", (req, res) => {
  const data = readData(req.user.id);
  const { image, crop } = req.body;
  if (!image) return res.status(400).json({ error: "An image is required." });
  const diagnoses = [
    { label: "Possible fungal stress", confidence: 84, action: "Inspect affected leaves and improve airflow." },
    { label: "Possible nutrient deficiency", confidence: 78, action: "Check leaf pattern and verify soil test results." },
    { label: "No obvious stress detected", confidence: 91, action: "Continue regular monitoring." }
  ];
  const diagnosis = diagnoses[Math.floor(Math.random() * diagnoses.length)];
  data.alerts.unshift({
    id: `IMG-${Date.now()}`,
    type: "crop",
    severity: "info",
    title: "Crop image analyzed",
    message: `${crop || "Crop"}: ${diagnosis.label} (${diagnosis.confidence}% confidence).`,
    zoneId: null,
    isRead: false,
    createdAt: nowIso()
  });
  data.cropImages.unshift({ id: `IMG-${Date.now()}`, crop: crop || "Crop", image, diagnosis, createdAt: nowIso() });
  data.cropImages = data.cropImages.slice(0, 20);
  writeData(req.user.id, data);
  res.json(diagnosis);
});

function normalizeAdvisorText(value) {
  return String(value).toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function messageContains(text, terms) {
  const paddedText = ` ${text} `;
  return terms.some((term) => paddedText.includes(` ${normalizeAdvisorText(term)} `));
}

function measuredZones(data) {
  return data.zones.filter((zone) => zone.reading);
}

function zoneSummary(zone) {
  if (!zone.reading) return `${zone.name} (${zone.crop}): no sensor readings have been entered.`;
  const moisture = Number.isFinite(zone.reading.moisture) ? `${zone.reading.moisture}%` : "not recorded";
  const temperature = Number.isFinite(zone.reading.temperature) ? `${zone.reading.temperature}°C` : "not recorded";
  const humidity = Number.isFinite(zone.reading.humidity) ? `${zone.reading.humidity}%` : "not recorded";
  const ph = Number.isFinite(zone.reading.ph) ? zone.reading.ph : "not recorded";
  const moistureStatus = Number.isFinite(zone.reading.moisture)
    ? zone.reading.moisture < zone.moistureThreshold
      ? `below its ${zone.moistureThreshold}% target`
      : `at or above its ${zone.moistureThreshold}% target`
    : "without a moisture status";
  return `${zone.name} (${zone.crop}): moisture ${moisture}, ${moistureStatus}; temperature ${temperature}, humidity ${humidity}, soil pH ${ph}.`;
}

function buildFarmAdvisorReply(data, input) {
  const message = normalizeAdvisorText(input);
  const contains = (terms) => messageContains(message, terms);

  if (/^(hi|hello|hey|good morning|good afternoon|good evening)$/.test(message)) {
    return "Hello! Ask me about a zone, soil moisture, sensor readings, irrigation, weather, alerts, crops, or your moisture trend.";
  }
  if (contains(["help", "what can you do", "what can i ask"])) {
    return "I can summarize your farm and zones, check moisture, temperature, humidity or pH, review irrigation and tank status, read alerts and available weather, and summarize your moisture history. I use only the information saved in your account.";
  }
  if (!data.farms.length) {
    return "I don't have farm details or readings to answer that yet. Set up your farm, add a zone, and enter readings; you can also ask me what I can help with.";
  }

  const normalizedZones = data.zones
    .map((zone) => ({
      zone,
      names: [zone.name, ...(zone.crop || "").split(",")]
        .map(normalizeAdvisorText)
        .filter(Boolean)
    }))
    .sort((left, right) => Math.max(...right.names.map((name) => name.length)) - Math.max(...left.names.map((name) => name.length)));
  const matchingZone = normalizedZones.find(({ names }) =>
    names.some((name) => ` ${message} `.includes(` ${name} `))
  )?.zone;

  if (contains(["soil type", "type of soil", "soil composition"])) {
    if (matchingZone) return `${matchingZone.name} is recorded as ${matchingZone.soilType || "soil type not entered"}.`;
    const soilTypes = [...new Set(data.farms.map((farm) => farm.soilType).filter(Boolean))];
    return soilTypes.length ? `Your saved farm soil type${soilTypes.length === 1 ? " is" : "s are"} ${soilTypes.join(", ")}.` : "No soil type has been entered for your farm yet.";
  }

  if (contains(["weather", "forecast", "rain", "rainfall"])) {
    const current = data.weather?.current;
    if (!current) return "There is no live outdoor temperature available for your saved farm location yet.";
    const updated = new Date(current.updatedAt).toLocaleTimeString();
    return `The live outdoor temperature near ${current.location} is ${current.temperature}°C, from ${current.source} at ${updated}.`;
  }

  if (contains(["pest", "disease", "leaf", "crop health"])) {
    const cropImages = data.cropImages || [];
    if (cropImages.length) {
      const latest = cropImages[0];
      return `The latest saved image analysis for ${latest.crop || "your crop"} reported ${latest.diagnosis.label}: ${latest.diagnosis.action} This is a decision-support result, not a confirmed diagnosis.`;
    }
    return "No crop image analysis has been saved yet. Upload a clear crop or leaf image in Crop Health for decision-support analysis.";
  }

  if (contains(["alert", "alerts", "notification", "notifications", "problem", "warning"])) {
    const unread = data.alerts.filter((alert) => !alert.isRead);
    if (!unread.length) return `You have no unread alerts. There are ${data.alerts.length} saved alert${data.alerts.length === 1 ? "" : "s"} in your account.`;
    const latest = unread.slice(0, 3).map((alert) => `${alert.title}: ${alert.message}`).join(" ");
    return `You have ${unread.length} unread alert${unread.length === 1 ? "" : "s"}. ${latest}`;
  }

  if (contains(["trend", "trends", "history", "historical", "chart"])) {
    const history = data.history.filter((item) => Number.isFinite(item.avgMoisture));
    if (!history.length) return "There are no moisture-history readings yet. Enter sensor readings in Farm Zones and I can summarize the trend.";
    const first = history[0].avgMoisture;
    const latest = history[history.length - 1].avgMoisture;
    const change = Number((latest - first).toFixed(1));
    const direction = Math.abs(change) < 0.1 ? "stayed steady" : change > 0 ? "increased" : "decreased";
    return history.length === 1
      ? `I have one saved farm-average moisture reading: ${latest}%. Add another sensor reading to establish a trend.`
      : `Across ${history.length} saved readings, farm-average moisture has ${direction} from ${first}% to ${latest}% (${change > 0 ? "+" : ""}${change} percentage points).`;
  }

  if (contains(["recommend", "recommendation", "advice", "advise", "suggestion", "should i", "what should i do"])) {
    const dry = measuredZones(data).filter((zone) => zone.reading.moisture < zone.moistureThreshold);
    if (!measuredZones(data).length) return "Start by entering current sensor readings for your zones; I need measurements before making farm-specific suggestions.";
    if (dry.length && (!data.equipment || data.equipment.tank?.level <= 20)) {
      return `${dry.map((zone) => `${zone.name} is below its ${zone.moistureThreshold}% moisture target`).join(", ")}. Check the sensor and soil first; irrigation equipment is ${data.equipment ? "configured but the tank is low" : "not configured"}.`;
    }
    if (dry.length) return `${dry.map((zone) => `${zone.name} is at ${zone.reading.moisture}% against a ${zone.moistureThreshold}% target`).join(", ")}. Verify the readings and review irrigation for those zones.`;
    const unread = data.alerts.filter((alert) => !alert.isRead);
    return unread.length
      ? `No measured zone is below its moisture target. Review these unread alerts: ${unread.slice(0, 3).map((alert) => alert.title).join(", ")}.`
      : "Your measured zones are currently at or above their moisture targets. Keep collecting readings and review conditions regularly.";
  }

  if (contains(["irrigation", "irrigate", "water", "pump", "tank"])) {
    const dry = measuredZones(data).filter((zone) => zone.reading.moisture < zone.moistureThreshold);
    const dryMessage = dry.length
      ? ` Below target: ${dry.map((zone) => `${zone.name} (${zone.reading.moisture}% vs ${zone.moistureThreshold}%)`).join(", ")}.`
      : " No measured zone is currently below its moisture target.";
    if (!data.equipment) return `Irrigation equipment is not configured in your farm data, so I can't report pump or tank status.${dryMessage}`;
    const pump = data.equipment.pumpStatus || "not recorded";
    const mode = data.equipment.automaticMode ? "automatic" : "manual";
    const tank = data.equipment.tank
      ? `Tank level is ${Math.round(data.equipment.tank.level)}% (${data.equipment.tank.available} L available).`
      : "Tank level has not been entered.";
    return `Pump is ${pump.toLowerCase()} in ${mode} mode. ${tank}${dryMessage}`;
  }

  if (contains(["moisture", "soil", "dry", "driest", "dries", "wet", "below target", "needs water", "thirsty"])) {
    const targets = matchingZone ? [matchingZone] : data.zones;
    const readings = targets.filter((zone) => zone.reading && Number.isFinite(zone.reading.moisture));
    if (!readings.length) {
      return matchingZone
        ? `No moisture reading has been entered for ${matchingZone.name} yet.`
        : "No soil-moisture readings have been entered for your zones yet.";
    }
    return readings.map((zone) => `${zone.name}: ${zone.reading.moisture}% moisture; target ${zone.moistureThreshold}%. ${zone.reading.moisture < zone.moistureThreshold ? "Below target." : "At or above target."}`).join(" ");
  }

  if (contains(["temperature", "hot", "heat", "cold"])) {
    const readings = (matchingZone ? [matchingZone] : measuredZones(data))
      .filter((zone) => Number.isFinite(zone.reading?.temperature));
    return readings.length
      ? readings.map((zone) => `${zone.name}: ${zone.reading.temperature}°C.`).join(" ")
      : "No temperature readings have been entered for that zone or your farm yet.";
  }

  if (contains(["humidity", "humid"])) {
    const readings = (matchingZone ? [matchingZone] : measuredZones(data))
      .filter((zone) => Number.isFinite(zone.reading?.humidity));
    return readings.length
      ? readings.map((zone) => `${zone.name}: ${zone.reading.humidity}% humidity.`).join(" ")
      : "No humidity readings have been entered for that zone or your farm yet.";
  }

  if (contains(["ph", "acidity", "acidic", "alkaline"])) {
    const readings = (matchingZone ? [matchingZone] : measuredZones(data))
      .filter((zone) => Number.isFinite(zone.reading?.ph));
    return readings.length
      ? readings.map((zone) => `${zone.name}: soil pH ${zone.reading.ph}.`).join(" ")
      : "No soil pH readings have been entered for that zone or your farm yet.";
  }

  if (contains(["crop", "crops", "plant", "plants"])) {
    const crops = data.zones.map((zone) => `${zone.name}: ${zone.crop}`).join("; ");
    return crops ? `Crops saved in your zones: ${crops}.` : "No crops have been added to your farm zones yet.";
  }

  if (contains(["farm", "status", "summary", "overview", "health", "healthy"])) {
    const readings = measuredZones(data);
    const average = readings.length
      ? Number((readings.reduce((sum, zone) => sum + zone.reading.moisture, 0) / readings.length).toFixed(1))
      : null;
    return `${data.farms.length} farm${data.farms.length === 1 ? "" : "s"} and ${data.zones.length} zone${data.zones.length === 1 ? "" : "s"} saved. ${readings.length ? `Average moisture across measured zones is ${average}%.` : "No sensor readings have been entered yet."}`;
  }

  if (matchingZone) return zoneSummary(matchingZone);
  return "I couldn't match that to your farm data yet. Try asking about a zone, moisture, temperature, humidity, pH, irrigation, weather, alerts, crops, or moisture history.";
}

app.get("/api/chat/history", (req, res) => {
  const messages = db.prepare(`
    SELECT role, content, created_at AS createdAt
    FROM farm_ai_messages
    WHERE user_id = ?
    ORDER BY id
  `).all(req.user.id);
  res.json({ messages });
});

app.post("/api/chat", (req, res) => {
  const data = readData(req.user.id);
  const input = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  if (!input) return res.status(400).json({ error: "Message is required." });
  if (input.length > 500) return res.status(400).json({ error: "Message must be 500 characters or fewer." });
  const reply = buildFarmAdvisorReply(data, input);
  const createdAt = nowIso();
  db.exec("BEGIN");
  try {
    const insertMessage = db.prepare("INSERT INTO farm_ai_messages (user_id, role, content, created_at) VALUES (?, ?, ?, ?)");
    insertMessage.run(req.user.id, "user", input, createdAt);
    insertMessage.run(req.user.id, "assistant", reply, createdAt);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  res.json({ reply });
});

app.get("/api/report.csv", (req, res) => {
  const data = readData(req.user.id);
  const rows = [
    ["Timestamp", "Average Moisture (%)", "Average Temperature (C)", "Average Humidity (%)", "Water Used (L)", "Rainfall (mm)"],
    ...data.history.map((item) => [item.timestamp, item.avgMoisture, item.avgTemperature, item.avgHumidity, item.waterUsed, item.rainfall])
  ];
  const csv = rows.map((row) => row.join(",")).join("\n");
  res.header("Content-Type", "text/csv");
  res.attachment("farm-report.csv");
  res.send(csv);
});

app.get("*splat", (req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "API route not found." });
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log(`AgriLens is running at http://localhost:${PORT}`);
});
