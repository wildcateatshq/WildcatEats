require("dotenv").config();
const express = require("express");
const session = require("express-session");
const crypto = require("crypto");
const path = require("path");
const config = require("./config");
const db = require("./db");
const mailer = require("./mailer");
const notifications = require("./notifications");
const payments = require("./payments");
const aiPricing = require("./aiPricing");
const weather = require("./weather");
const locations = require("./locations");
const webpush = require("web-push");
const percentleCrowd = require("./percentle/crowd").createCrowdStore();
const { createCrowdRouter } = require("./percentle/crowd-router");
const { createNativeCreditsRouter } = require("./native-credits");
const { createNativeOrdersRouter } = require("./native-orders");
const { createNativePaymentsRouter, nativeStripeReturn } = require("./native-payments");
const { createAdminAccountsRouter, checkCredentials, isAdminEmail, adminsConfigured } = require("./admin-accounts");
const percentlePuzzles = require("./percentle/puzzles").createPuzzleStore();
const { createPuzzleRouter } = require("./percentle/puzzle-router");
const percentleEndless = require("./percentle/endless").createEndlessStore();
const { createEndlessRouter } = require("./percentle/endless-router");
const percentleStats = require("./percentle/stats").createStatsStore();
const percentleAccounts = require("./percentle/accounts").createAccountStore();
const { createAccountsRouter } = require("./percentle/accounts-router");
const { createStatsRouter } = require("./percentle/stats-router");

// Push notifications are fully optional — with no VAPID keys set, the
// in-app unread badge still works fine, sendPushToUser() below just quietly
// no-ops instead of throwing.
const pushEnabled = Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
if (pushEnabled) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || "mailto:admin@example.com",
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

const VERIFICATION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RESEND_COOLDOWN_MS = 30 * 1000;

const app = express();
const PORT = process.env.PORT || 3000;

app.set("trust proxy", 1); // Render sits behind a proxy — needed for correct https:// URLs (Stripe Connect links)

// A logged-in Chargle player's save can be bigger than the default 100 KB a request may carry.
app.use("/api/percentle/accounts", express.json({ limit: "600kb" }));
app.use(express.json());
app.get("/admin.html", (req, res) => res.redirect(308, "/admin"));
// The public website is now informational. Keep these legacy files in the
// repository for reference, but never serve their ordering UI on the domain.
const retiredWebPages = new Set(["/order.html", "/deliver.html", "/messages.html", "/settings.html"]);
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  try {
    const pathname = path.posix.normalize(decodeURIComponent(req.path)).toLowerCase();
    if (retiredWebPages.has(pathname)) return res.redirect(302, "/");
  } catch (_) {
    // Let Express handle malformed URL encodings normally.
  }
  next();
});
app.use(express.static(path.join(__dirname, "public")));
app.use(
  session({
    secret: process.env.SESSION_SECRET || "wildcat-eats-dev-secret-change-me",
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 1000 * 60 * 60 * 24 * 7 } // 1 week
  })
);

// The native Swift app uses Supabase directly. Retain the legacy handlers
// below for reference, but do not expose website signup or ordering APIs.
app.use("/api", (req, res, next) => {
  const route = req.path;
  if (route === "/admin/login" || route === "/logout" || route === "/me" ||
      route.startsWith("/admin/") || route.startsWith("/percentle/") || route.startsWith("/native/") ||
      (req.method === "POST" && /^\/messages\/threads\/[^/]+\/read$/.test(route))) return next();
  res.status(404).json({ error: "This feature is available in the NovaDash app." });
});

// ---------- helpers ----------

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(":");
  const check = crypto.scryptSync(password, salt, 64).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(check));
}

function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: "Not logged in" });
  next();
}

// Ephemeral "browsing available deliveries" presence — in-memory only
// (unlike orders, this is pure liveness, not something worth persisting).
// The client only starts sending heartbeats after 5s on that tab, and a
// runner drops out if no heartbeat arrives for PRESENCE_TTL_MS (a couple
// missed beats' worth of grace beyond the client's 4s heartbeat interval).
const runnerPresence = new Map(); // userId -> last heartbeat timestamp
const PRESENCE_TTL_MS = 12000;

function getPresentRunnerIds() {
  const cutoff = Date.now() - PRESENCE_TTL_MS;
  const ids = [];
  for (const [userId, lastSeen] of runnerPresence) {
    if (lastSeen > cutoff) ids.push(userId);
    else runnerPresence.delete(userId);
  }
  return ids;
}

// Legacy helper for web-database report threads and admin notifications.
async function isUserAdmin(userId) {
  if (!userId) return false;
  const user = await db.getUserById(userId);
  return Boolean(user) && await isAdminEmail(user.email);
}

// For pushing a notification to "the admin" — there's exactly one, the
// account matching ADMIN_EMAIL, if that account exists yet.
async function getAdminUserId() {
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!adminEmail) return null;
  const user = await db.getUserByEmail(adminEmail);
  return user ? user.id : null;
}

// The owner (ADMIN_EMAIL) or an admin added from the dashboard. Rechecked on
// every request so removing an admin ends their access.
async function isAdminSession(req) {
  if (!req.session.userId || req.session.adminUnlockedFor !== req.session.userId) return false;
  return isAdminEmail(req.session.adminEmail);
}

async function requireAdmin(req, res, next) {
  if (!(await isAdminSession(req))) return res.status(401).json({ error: "Admin sign-in required." });
  next();
}

// Anyone with the link sees the sign-in page; only admin credentials get past it.
app.get("/admin", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!(await isAdminSession(req))) return res.sendFile(path.join(__dirname, "admin-login.html"));
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

// Admins sign in with the owner's server-configured email/password or with an
// account added from the dashboard. No website account is needed; a legacy DB
// identity is provisioned after sign-in so report-message actions keep a sender ID.
const adminLoginAttempts = new Map(); // IP -> { failures, lockedUntil }
app.post("/api/admin/login", async (req, res, next) => {
  if (!adminsConfigured()) {
    return res.status(503).json({ error: "No admin accounts are set up yet. Set ADMIN_EMAIL and ADMIN_PASSWORD on the server." });
  }
  const now = Date.now();
  const client = req.ip || "unknown";
  let attempts = adminLoginAttempts.get(client) || { failures: 0, lockedUntil: 0 };
  if (attempts.lockedUntil > now) {
    return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
  }
  if (attempts.lockedUntil) attempts = { failures: 0, lockedUntil: 0 };

  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const supplied = typeof req.body?.password === "string" ? req.body.password : "";
  let signedIn = null;
  try {
    signedIn = await checkCredentials(email, supplied);
  } catch (error) {
    return res.status(503).json({ error: error.message });
  }
  if (!signedIn) {
    attempts.failures += 1;
    if (attempts.failures >= 5) {
      attempts.lockedUntil = now + 15 * 60 * 1000;
      attempts.failures = 0;
      adminLoginAttempts.set(client, attempts);
      return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
    }
    adminLoginAttempts.set(client, attempts);
    return res.status(401).json({ error: "Invalid admin email or password." });
  }

  adminLoginAttempts.delete(client);
  let adminUser = await db.getUserByEmail(email);
  if (!adminUser) {
    try {
      adminUser = await db.createUser({
        name: "NovaDash Admin",
        email,
        phone: "",
        passwordHash: hashPassword(crypto.randomBytes(32).toString("hex"))
      });
    } catch (err) {
      adminUser = await db.getUserByEmail(email);
      if (!adminUser) throw err;
    }
  }
  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.userId = adminUser.id;
    req.session.adminEmail = signedIn;
    req.session.adminUnlockedFor = adminUser.id;
    res.json({ ok: true });
  });
});

function publicUser(u) {
  if (!u) return null;
  const adminEmail = (process.env.ADMIN_EMAIL || "").toLowerCase();
  const isAdmin = Boolean(adminEmail) && u.email.toLowerCase() === adminEmail;
  return { id: u.id, name: u.name, email: u.email, phone: u.phone, stripeOnboarded: Boolean(u.stripeOnboarded), isAdmin };
}

// forRunner: runners see what THEY earn, never the full fee the orderer
// paid — the platform's cut isn't any of their business to see.
function publicOrder(o, { forRunner = false } = {}) {
  if (!o) return null;
  return {
    id: o.id,
    store: o.store,
    hall: o.hall,
    dropoffDetails: o.dropoffDetails,
    items: o.items,
    orderNumber: o.orderNumber || "",
    ...(forRunner ? { runnerEarnings: Math.round(o.tip * (1 - payments.PLATFORM_CUT) * 100) / 100 } : { tip: o.tip }),
    status: o.status,
    createdAt: o.createdAt,
    claimedAt: o.claimedAt,
    pickedUpAt: o.pickedUpAt,
    arrivedAt: o.arrivedAt,
    deliveredAt: o.deliveredAt,
    ordererName: o.ordererName,
    runnerName: o.runnerName,
    paymentStatus: o.paymentStatus,
    disputeReason: o.disputeReason,
    disputedAt: o.disputedAt,
    refundedAt: o.refundedAt,
    disputeDismissedAt: o.disputeDismissedAt,
    runnerLat: o.runnerLat,
    runnerLng: o.runnerLng,
    runnerLocationAt: o.runnerLocationAt
  };
}

function isParticipant(order, userId) {
  return order.ordererId === userId || order.runnerId === userId;
}

// Pushes to every device that user has subscribed on. A dead subscription
// (410 Gone — the user uninstalled, cleared data, etc.) gets cleaned up
// automatically instead of failing loudly on every future message.
async function sendPushToUser(userId, payload) {
  if (!pushEnabled || !userId) return;
  const subs = await db.getPushSubscriptionsForUser(userId);
  await Promise.all(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(sub, JSON.stringify(payload));
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          await db.removePushSubscription(sub.endpoint);
        } else {
          console.error("push send failed:", err.message);
        }
      }
    })
  );
}

function publicMessage(m, viewerId) {
  return {
    id: m.id,
    orderId: m.orderId,
    senderId: m.senderId,
    senderName: m.senderName,
    text: m.text,
    createdAt: m.createdAt,
    mine: m.senderId === viewerId
  };
}

function isVillanovaEmail(email) {
  return /^[^\s@]+@villanova\.edu$/i.test(email || "");
}

function generateCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

async function findOrderOr404(req, res) {
  const order = await db.getOrderById(req.params.id);
  if (!order) {
    res.status(404).json({ error: "Order not found." });
    return null;
  }
  return order;
}

// ---------- auth routes ----------

// Step 1 of signup: collect details, email a verification code. No account
// exists yet — it's held in pending_verifications until the code is confirmed.
app.post("/api/signup", async (req, res) => {
  const { name, email, phone, password } = req.body || {};
  if (!name || !email || !phone || !password) {
    return res.status(400).json({ error: "Name, email, phone, and password are required." });
  }
  if (!isVillanovaEmail(email)) {
    return res.status(400).json({ error: "You need a villanova.edu email to sign up." });
  }
  const normalizedPhone = notifications.normalizePhone(phone);
  if (!normalizedPhone) {
    return res.status(400).json({ error: "Enter a valid 10-digit US phone number." });
  }
  if (password.length < 4) {
    return res.status(400).json({ error: "Password must be at least 4 characters." });
  }

  const emailKey = email.toLowerCase();
  const existing = await db.getUserByEmail(emailKey);
  if (existing) {
    return res.status(400).json({ error: "An account with that email already exists." });
  }

  const code = generateCode();
  await db.setPendingVerification(emailKey, {
    name,
    phone: normalizedPhone,
    passwordHash: hashPassword(password),
    code,
    expiresAt: Date.now() + VERIFICATION_TTL_MS,
    lastSentAt: Date.now()
  });

  const result = await mailer.sendVerificationEmail(emailKey, code);
  res.json({
    pendingVerification: true,
    email: emailKey,
    // Only present when real email sending isn't configured yet — lets you
    // test the flow without a mail provider. See mailer.js / .env.example.
    devCode: result.sent ? undefined : code
  });
});

// Step 2 of signup: confirm the code, actually create the account, log them in.
app.post("/api/verify-email", async (req, res) => {
  const { email, code } = req.body || {};
  const emailKey = (email || "").toLowerCase();
  const pending = await db.getPendingVerification(emailKey);

  if (!pending) {
    return res.status(400).json({ error: "No pending signup for that email. Please sign up again." });
  }
  if (Date.now() > pending.expiresAt) {
    await db.deletePendingVerification(emailKey);
    return res.status(400).json({ error: "That code expired. Please sign up again." });
  }
  if (pending.code !== (code || "").trim()) {
    return res.status(400).json({ error: "Incorrect code." });
  }

  const user = await db.createUser({
    name: pending.name,
    email: emailKey,
    phone: pending.phone,
    passwordHash: pending.passwordHash
  });
  await db.deletePendingVerification(emailKey);

  req.session.userId = user.id;
  delete req.session.adminUnlockedFor;
  res.json({ user: publicUser(user) });
});

app.post("/api/resend-code", async (req, res) => {
  const { email } = req.body || {};
  const emailKey = (email || "").toLowerCase();
  const pending = await db.getPendingVerification(emailKey);
  if (!pending) {
    return res.status(400).json({ error: "No pending signup for that email. Please sign up again." });
  }
  if (Date.now() - pending.lastSentAt < RESEND_COOLDOWN_MS) {
    return res.status(429).json({ error: "Please wait a bit before requesting another code." });
  }

  const code = generateCode();
  await db.setPendingVerification(emailKey, {
    ...pending,
    code,
    expiresAt: Date.now() + VERIFICATION_TTL_MS,
    lastSentAt: Date.now()
  });

  const result = await mailer.sendVerificationEmail(emailKey, code);
  res.json({ ok: true, devCode: result.sent ? undefined : code });
});

app.post("/api/login", async (req, res) => {
  const { email, password } = req.body || {};
  const emailKey = (email || "").toLowerCase();
  const user = await db.getUserByEmail(emailKey);
  if (!user || !verifyPassword(password || "", user.passwordHash)) {
    if (await db.getPendingVerification(emailKey)) {
      return res.status(401).json({ error: "Please verify your email first — check your inbox for the code." });
    }
    return res.status(401).json({ error: "Invalid email or password." });
  }
  req.session.userId = user.id;
  delete req.session.adminUnlockedFor;
  res.json({ user: publicUser(user) });
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get("/api/me", async (req, res) => {
  const admin = await isAdminSession(req);
  const user = admin ? await db.getUserById(req.session.userId) : null;
  res.json({ user: user ? { ...publicUser(user), isAdmin: true, email: req.session.adminEmail } : null });
});

// Percentle crowd comparisons store only anonymous daily totals under random,
// per-day browser IDs; no account or guess-level data is collected.
app.use("/api/percentle/crowd", createCrowdRouter(percentleCrowd));
// Daily Percentle puzzles are written by a scheduled AI agent (see percentle/AGENT_PROMPT.md)
// using PERCENTLE_PUBLISH_TOKEN; players can only read today's and earlier puzzles.
app.use("/api/percentle/puzzles", createPuzzleRouter(percentlePuzzles, { endless: percentleEndless }));
// Endless mode's two-week question banks and anonymous best runs (percentle/endless.js).
app.use("/api/percentle/endless", createEndlessRouter(percentleEndless, { puzzles: percentlePuzzles }));
// Daily player stats (anonymous visits, sources, shares) and the editor's spreadsheet feed.
app.use("/api/percentle/stats", createStatsRouter(percentleStats, percentleCrowd, { accounts: percentleAccounts }));
app.use("/api/percentle/accounts", createAccountsRouter(percentleAccounts, { puzzles: percentlePuzzles, endless: percentleEndless }));
app.use("/api/percentle/weather", require("./percentle/sky").createSkyRouter());

// "Late Night" is a pickup spot that only exists 9 PM – midnight, Eastern,
// every day — computed off the server clock (not the client's) so it's
// consistent no matter where someone's browser thinks it is.
function isLateNightWindowActive(date = new Date()) {
  const etHour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false }).format(date)
  );
  return etHour >= 21 && etHour <= 23;
}

app.get("/api/config", (req, res) => {
  const stores = [...config.stores];
  if (isLateNightWindowActive()) stores.push("Late Night");
  res.json({ ...config, stores });
});

app.get("/api/stripe/config", (req, res) => {
  res.json({ enabled: payments.enabled, publishableKey: payments.publishableKey, minFee: payments.MIN_FEE_DOLLARS });
});

app.get("/api/mapbox/config", (req, res) => {
  const token = process.env.MAPBOX_TOKEN || "";
  res.json({ enabled: Boolean(token), token });
});

app.get("/api/push/config", (req, res) => {
  res.json({ enabled: pushEnabled, publicKey: pushEnabled ? process.env.VAPID_PUBLIC_KEY : "" });
});

// subscription is the PushSubscription object the browser's PushManager
// hands back (endpoint + keys.p256dh/keys.auth) — stored as-is, one row
// per device, so someone with the app open on two phones gets pushes on
// both.
app.post("/api/push/subscribe", requireAuth, async (req, res) => {
  const subscription = req.body || {};
  if (!subscription.endpoint || !subscription.keys) {
    return res.status(400).json({ error: "Invalid push subscription." });
  }
  await db.addPushSubscription(req.session.userId, subscription);
  res.json({ ok: true });
});

app.post("/api/push/unsubscribe", requireAuth, async (req, res) => {
  const { endpoint } = req.body || {};
  if (endpoint) await db.removePushSubscription(endpoint);
  res.json({ ok: true });
});

// Distinct runners currently out on a delivery, who finished one within the
// last 2 minutes, or who've been browsing "Available deliveries" for at
// least 5 seconds — powers the live "Active Runners" counter and the
// pricing engine's runner-supply signal.
async function countRunnersOnlineNow() {
  const orders = await db.getActiveDeliveryOrders();
  const runnerIds = new Set(orders.filter((o) => o.runnerId != null).map((o) => o.runnerId));
  getPresentRunnerIds().forEach((id) => runnerIds.add(id));
  return runnerIds.size;
}

app.get("/api/stats/active-deliverers", requireAuth, async (req, res) => {
  res.json({ count: await countRunnersOnlineNow() });
});

app.post("/api/runner-presence/heartbeat", requireAuth, (req, res) => {
  runnerPresence.set(req.session.userId, Date.now());
  res.json({ ok: true });
});

app.post("/api/runner-presence/leave", requireAuth, (req, res) => {
  runnerPresence.delete(req.session.userId);
  res.json({ ok: true });
});

// ---------- order routes ----------

// Step 1 of placing an order: save a card against the orderer's Stripe
// Customer (no charge yet — that happens when a runner claims the order).
// The frontend confirms this SetupIntent client-side with Stripe.js.
app.post("/api/orders/setup-intent", requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.userId);
    const customerId = await payments.getOrCreateCustomer(user);
    if (customerId !== user.stripeCustomerId) {
      await db.updateUser(user.id, { stripeCustomerId: customerId });
    }
    const setupIntent = await payments.createSetupIntent(customerId);
    res.json({ clientSecret: setupIntent.client_secret });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const HOUR_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;

// Rough item-count estimate from the free-text "what did you order?" field,
// used only as a fallback when the caller doesn't supply total_items/
// order_complexity directly.
function estimateItemCount(itemsText) {
  if (!itemsText) return 3; // "standard" default — no order details to go on
  const segments = String(itemsText)
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return segments.length || 1;
}

// Assembles a pricing.recommendPrice() input from real signals we track
// today (order volume, open-order backlog, claim speed, runners online,
// live weather, and actual claim-rate-by-price history) plus the
// order-specific details the caller provides.
//
// Known gap: runner presence isn't logged historically (only live, in
// runnerPresence above), so runners_online_avg_this_hour/last_week fall
// back to the current count — i.e. supply reads as NORMAL until a presence
// history table gets added. For the same reason there's no 6-week runner
// average yet: runners_online_avg_same_hour_last_6_weeks is null.
//
// The AI agent (aiPricing.js) judges demand against the average of the same
// hour over the last 6 weeks, so one unusual week doesn't throw it off; the
// formula (pricing.js) still compares with the same hour last week.
async function buildPricingInput({ travel, total_items, order_complexity, prep_time_estimate, items, store, hall }) {
  const now = Date.now();
  const [ordersPastHour, ordersSameHourLastWeek, openOrders, avgClaimMinutes, runnersOnlineNow, currentWeather, pricingHistory, ...ordersSameHourPastWeeks] =
    await Promise.all([
      db.countOrdersCreatedInRange(now - HOUR_MS, now),
      db.countOrdersCreatedInRange(now - WEEK_MS - HOUR_MS, now - WEEK_MS),
      db.getOpenOrders(),
      db.getAvgClaimTimeMinutes(now - HOUR_MS, now),
      countRunnersOnlineNow(),
      weather.getCurrentWeather(),
      db.getPricingHistory(now - 30 * 24 * HOUR_MS),
      ...[1, 2, 3, 4, 5, 6].map((w) => db.countOrdersCreatedInRange(now - w * WEEK_MS - HOUR_MS, now - w * WEEK_MS))
    ]);
  const ordersSameHourAvg6Weeks =
    Math.round((ordersSameHourPastWeeks.reduce((sum, n) => sum + (Number(n) || 0), 0) / 6) * 10) / 10;

  return {
    orderData: {
      orders_past_hour: ordersPastHour,
      orders_past_hour_same_day_last_week: ordersSameHourLastWeek,
      orders_same_hour_avg_last_6_weeks: ordersSameHourAvg6Weeks,
      current_unclaimed_orders: openOrders.length,
      avg_claim_time_past_hour_minutes: avgClaimMinutes
    },
    runnerData: {
      runners_online_now: runnersOnlineNow,
      runners_online_avg_this_hour: runnersOnlineNow,
      runners_online_avg_same_time_last_week: runnersOnlineNow,
      runners_online_avg_same_hour_last_6_weeks: null
    },
    weatherData: currentWeather,
    orderDetails: {
      source_location: store || "",
      destination_location: hall || "",
      ...travel,
      total_items: total_items ?? estimateItemCount(items),
      order_complexity: order_complexity || undefined,
      prep_time_estimate: prep_time_estimate ?? 5,
      is_late_night: isLateNightWindowActive()
    },
    historicalData: { pricing_by_point: pricingHistory }
  };
}

// Suggests a dynamic delivery price for an order before it's posted. `store`
// must be the plain store name (no vendor prefix — e.g. "COVA", not "The
// Italian Kitchen (COVA)") and `hall` an exact entry from /api/config's
// halls list; travel between them (distance, or the Cabrini shuttle
// crossing) is resolved server-side. Everything else (demand, supply,
// weather, historical claim rates) is pulled from real, current data.
// The actual price comes from aiPricing.js — a real Claude call reasoning
// within pricing.js's fixed rules when ANTHROPIC_API_KEY is set, otherwise
// the deterministic formula alone (see `ai_used` in the response).
app.post("/api/pricing/recommend", requireAuth, async (req, res) => {
  const { store, hall, items, total_items, order_complexity, prep_time_estimate } = req.body || {};
  if (!store || !hall) {
    return res.status(400).json({ error: "store and hall are required." });
  }
  const travel = locations.resolveTravel(store, hall);
  if (!travel) {
    return res.status(400).json({ error: "Couldn't figure out the distance for that store/hall combination." });
  }
  if (order_complexity && !["simple", "standard", "complex"].includes(order_complexity)) {
    return res.status(400).json({ error: "order_complexity must be simple, standard, or complex." });
  }

  try {
    const input = await buildPricingInput({
      travel,
      total_items: total_items != null ? Number(total_items) : undefined,
      order_complexity,
      prep_time_estimate: prep_time_estimate != null ? Number(prep_time_estimate) : undefined,
      items,
      store,
      hall
    });
    res.json(await aiPricing.recommendPriceWithAI(input));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create a new order (place a food request). Requires a card already saved
// via /api/orders/setup-intent — the resulting payment method is what gets
// charged once someone claims it.
app.post("/api/orders", requireAuth, async (req, res) => {
  const { store: storeName, hall, dropoffDetails, items, orderNumber, tip, stripePaymentMethodId } = req.body || {};
  if (!storeName || !hall || !items) {
    return res.status(400).json({ error: "Store, hall, and items are required." });
  }
  if (storeName === "Late Night" && !isLateNightWindowActive()) {
    return res.status(400).json({ error: "Late Night pickup is only available 9 PM–midnight ET." });
  }
  const feeAmount = Number(tip);
  if (!feeAmount || feeAmount < payments.MIN_FEE_DOLLARS) {
    return res.status(400).json({ error: `Delivery fee must be at least $${payments.MIN_FEE_DOLLARS}.` });
  }
  if (payments.enabled && !stripePaymentMethodId) {
    return res.status(400).json({ error: "Add a payment method for the delivery fee before posting." });
  }
  const order = await db.createOrder({
    ordererId: req.session.userId,
    store: storeName,
    hall,
    dropoffDetails: dropoffDetails || "",
    items,
    // Late Night has no per-order ticket number to track — ignore
    // whatever's sent rather than trusting the client to have hidden it.
    orderNumber: storeName === "Late Night" ? "" : (orderNumber || ""),
    tip: feeAmount,
    stripePaymentMethodId: stripePaymentMethodId || null
  });
  res.json({ order: publicOrder(order) });
});

// Open orders available to claim — includes your own posted orders too
// (you're allowed to claim/deliver those yourself; see the claim route).
app.get("/api/orders/open", requireAuth, async (req, res) => {
  const open = await db.getOpenOrders();
  res.json({ orders: open.map((o) => publicOrder(o, { forRunner: true })) });
});

// Orders I placed
app.get("/api/orders/mine", requireAuth, async (req, res) => {
  const mine = await db.getOrdersByOrderer(req.session.userId);
  res.json({ orders: mine.map((o) => publicOrder(o)) });
});

// Orders I'm delivering
app.get("/api/orders/delivering", requireAuth, async (req, res) => {
  const mine = await db.getOrdersByRunner(req.session.userId);
  res.json({ orders: mine.map((o) => publicOrder(o, { forRunner: true })) });
});

// ---------- runner payouts (Stripe Connect) ----------

// Kicks off (or resumes) a runner's payout onboarding. Returns a one-time
// Stripe-hosted URL to redirect the browser to — can't be done from inside
// a fetch(), the frontend does `window.location.href = url`.
app.post("/api/stripe/connect/start", requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.userId);
    let accountId = user.stripeAccountId;
    if (accountId && !(await payments.accountExists(accountId))) {
      // Belongs to the other Stripe mode (e.g. a test-mode account from
      // before this server had live keys) — start fresh instead of
      // failing on it.
      accountId = null;
    }
    if (!accountId) {
      accountId = await payments.createConnectAccount(user);
      await db.updateUser(user.id, { stripeAccountId: accountId, stripeOnboarded: false });
    }
    const baseUrl = `${req.protocol}://${req.get("host")}`;
    const link = await payments.createAccountLink(
      accountId,
      `${baseUrl}/deliver.html?stripe_refresh=1`,
      `${baseUrl}/deliver.html?stripe_return=1`
    );
    res.json({ url: link.url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Called when the runner lands back from Stripe's hosted onboarding —
// checks whether their account is actually ready to receive transfers yet.
app.post("/api/stripe/connect/check", requireAuth, async (req, res) => {
  try {
    const user = await db.getUserById(req.session.userId);
    if (!user.stripeAccountId) return res.json({ onboarded: false });
    const ready = await payments.isAccountReady(user.stripeAccountId);
    if (ready !== user.stripeOnboarded) {
      await db.updateUser(user.id, { stripeOnboarded: ready });
    }
    res.json({ onboarded: ready });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Claim an order to deliver
app.post("/api/orders/:id/claim", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (order.status !== "open") return res.status(400).json({ error: "Order already claimed." });

  const runner = await db.getUserById(req.session.userId);

  if (payments.enabled) {
    if (!runner.stripeOnboarded || !runner.stripeAccountId) {
      return res
        .status(400)
        .json({ error: "Set up payouts before claiming a delivery — see the banner above." });
    }
    const orderer = await db.getUserById(order.ordererId);
    if (!orderer.stripeCustomerId || !order.stripePaymentMethodId) {
      return res.status(400).json({ error: "This order's payment method is missing — it can't be claimed." });
    }
    try {
      const paymentIntent = await payments.chargeDeliveryFee({
        customerId: orderer.stripeCustomerId,
        paymentMethodId: order.stripePaymentMethodId,
        runnerAccountId: runner.stripeAccountId,
        amountDollars: order.tip
      });
      await db.updateOrder(order.id, {
        stripePaymentIntentId: paymentIntent.id,
        paymentStatus: "paid"
      });
    } catch (err) {
      return res.status(402).json({
        error: `Payment failed (${err.message}) — this order is still open for someone else.`
      });
    }
  }

  const updated = await db.updateOrder(order.id, {
    runnerId: req.session.userId,
    status: "claimed",
    claimedAt: Date.now()
  });

  const orderer = await db.getUserById(order.ordererId);
  if (orderer) {
    notifications.sendSms(
      orderer.phone,
      `NovaDash: ${runner.name} claimed your order from ${order.store} and is heading over to grab it!`
    );
  }

  res.json({ order: publicOrder(updated, { forRunner: true }) });
});

// Runner's live GPS while actively delivering — only accepted while
// claimed/picked_up, only the assigned runner can post it. The orderer
// picks it up via their own polling of /api/orders/mine.
app.post("/api/orders/:id/location", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (order.runnerId !== req.session.userId) return res.status(403).json({ error: "Not your delivery." });
  if (order.status !== "claimed" && order.status !== "picked_up") {
    return res.status(400).json({ error: "This delivery isn't active." });
  }
  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return res.status(400).json({ error: "Invalid coordinates." });
  }
  await db.updateOrder(order.id, { runnerLat: lat, runnerLng: lng, runnerLocationAt: Date.now() });
  res.json({ ok: true });
});

// Mark picked up from the store
app.post("/api/orders/:id/picked-up", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (order.runnerId !== req.session.userId) return res.status(403).json({ error: "Not your delivery." });
  if (order.status !== "claimed") return res.status(400).json({ error: "Wrong order status." });

  const updated = await db.updateOrder(order.id, { status: "picked_up", pickedUpAt: Date.now() });
  res.json({ order: publicOrder(updated, { forRunner: true }) });
});

// "I'm here!" — notify the orderer the runner has arrived
app.post("/api/orders/:id/arrived", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (order.runnerId !== req.session.userId) return res.status(403).json({ error: "Not your delivery." });
  if (order.status !== "picked_up") return res.status(400).json({ error: "Wrong order status." });

  const updated = await db.updateOrder(order.id, { arrivedAt: Date.now() });

  const orderer = await db.getUserById(order.ordererId);
  if (orderer) {
    notifications.sendSms(orderer.phone, `NovaDash: Your runner is here with your order from ${order.store}!`);
    notifications.makeCall(
      orderer.phone,
      `Hi, this is NovaDash. Your delivery from ${order.store} has arrived. Go grab your food!`
    );
  }

  res.json({ order: publicOrder(updated, { forRunner: true }) });
});

// Mark fully delivered / handed off
app.post("/api/orders/:id/delivered", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (order.runnerId !== req.session.userId) return res.status(403).json({ error: "Not your delivery." });
  if (order.status !== "picked_up") return res.status(400).json({ error: "Wrong order status." });

  // Clear the runner's location once the delivery's done — no reason to
  // keep sharing (or storing) where they are after this point.
  const updated = await db.updateOrder(order.id, {
    status: "delivered",
    deliveredAt: Date.now(),
    runnerLat: null,
    runnerLng: null,
    runnerLocationAt: null
  });
  res.json({ order: publicOrder(updated, { forRunner: true }) });
});

// ---------- messages (orderer <-> runner, once claimed) ----------

// Three kinds of conversation can exist on a claimed order:
//   1. orderer <-> runner   — the normal delivery-logistics thread (threadUserId null)
//   2. admin <-> orderer    — private, only once the order's been reported (threadUserId = orderer's id)
//   3. admin <-> runner     — private, only once the order's been reported (threadUserId = runner's id)
// Keeping admin's conversations with each party separate (rather than one
// merged thread) means what the admin says to the runner never leaks to
// the orderer and vice versa.

function roleFor(order, userId) {
  if (order.ordererId === userId) return "orderer";
  if (order.runnerId === userId) return "runner";
  return null;
}

// Every conversation the current user is part of — across all their orders,
// newest activity first. Powers the Messages inbox page, so people don't
// have to hunt through each order card to find a chat thread.
// unread = there's a message from someone else, newer than the last time
// this user actually opened this specific thread (or they've never opened
// it at all).
async function isUnread(userId, threadKey, last) {
  if (!last || last.senderId === userId) return false;
  const lastReadAt = await db.getLastRead(userId, threadKey);
  return !lastReadAt || last.createdAt > lastReadAt;
}

app.get("/api/messages/threads", requireAuth, async (req, res) => {
  const userId = req.session.userId;
  const admin = req.session.adminUnlockedFor === userId && await isUserAdmin(userId);
  const [asOrderer, asRunner, disputed] = await Promise.all([
    db.getOrdersByOrderer(userId),
    db.getOrdersByRunner(userId),
    admin ? db.getDisputedOrders() : Promise.resolve([])
  ]);

  const byId = new Map();
  for (const o of [...asOrderer, ...asRunner]) byId.set(o.id, o);
  const own = [...byId.values()].filter((o) => o.runnerId && o.runnerId !== o.ordererId);

  const threads = [];

  for (const o of own) {
    const messages = await db.getMessagesByOrder(o.id, null);
    const last = messages[messages.length - 1] || null;
    const role = roleFor(o, userId);
    const threadKey = `order-${o.id}`;
    threads.push({
      threadKey,
      endpoint: `/api/orders/${o.id}/messages`,
      orderId: o.id,
      store: o.store,
      hall: o.hall,
      status: o.status,
      otherName: role === "orderer" ? o.runnerName : o.ordererName,
      lastMessage: last ? last.text : null,
      lastMessageAt: last ? last.createdAt : null,
      lastMessageMine: last ? last.senderId === userId : false,
      unread: await isUnread(userId, threadKey, last)
    });

    if (!admin && o.disputedAt) {
      const adminMessages = await db.getMessagesByOrder(o.id, userId);
      const adminLast = adminMessages[adminMessages.length - 1] || null;
      const adminThreadKey = `admin-${o.id}`;
      threads.push({
        threadKey: adminThreadKey,
        endpoint: `/api/orders/${o.id}/admin-messages`,
        orderId: o.id,
        store: o.store,
        hall: o.hall,
        status: o.status,
        otherName: "NovaDash Admin",
        lastMessage: adminLast ? adminLast.text : null,
        lastMessageAt: adminLast ? adminLast.createdAt : null,
        lastMessageMine: adminLast ? adminLast.senderId === userId : false,
        unread: await isUnread(userId, adminThreadKey, adminLast)
      });
    }
  }

  if (admin) {
    for (const o of disputed.filter((o) => o.runnerId && o.runnerId !== o.ordererId)) {
      for (const role of ["orderer", "runner"]) {
        const partyId = role === "orderer" ? o.ordererId : o.runnerId;
        const partyName = role === "orderer" ? o.ordererName : o.runnerName;
        const messages = await db.getMessagesByOrder(o.id, partyId);
        const last = messages[messages.length - 1] || null;
        const threadKey = `admin-${o.id}-${role}`;
        threads.push({
          threadKey,
          endpoint: `/api/admin/orders/${o.id}/messages/${role}`,
          orderId: o.id,
          store: o.store,
          hall: o.hall,
          status: o.status,
          otherName: partyName,
          lastMessage: last ? last.text : null,
          lastMessageAt: last ? last.createdAt : null,
          lastMessageMine: last ? last.senderId === userId : false,
          unread: await isUnread(userId, threadKey, last)
        });
      }
    }
  }

  threads.sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
  res.json({ threads, unreadCount: threads.filter((t) => t.unread).length });
});

app.post("/api/messages/threads/:threadKey/read", requireAdmin, async (req, res) => {
  await db.markThreadRead(req.session.userId, req.params.threadKey);
  res.json({ ok: true });
});

// ---- 1. orderer <-> runner (the normal thread) ----

app.get("/api/orders/:id/messages", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (!isParticipant(order, req.session.userId)) return res.status(403).json({ error: "Not your order." });
  if (!order.runnerId) return res.status(400).json({ error: "No one has claimed this order yet." });

  const messages = await db.getMessagesByOrder(order.id, null);
  res.json({ messages: messages.map((m) => publicMessage(m, req.session.userId)) });
});

app.post("/api/orders/:id/messages", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (!isParticipant(order, req.session.userId)) return res.status(403).json({ error: "Not your order." });
  if (!order.runnerId) return res.status(400).json({ error: "No one has claimed this order yet." });

  const text = (req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Message can't be empty." });
  if (text.length > 1000) return res.status(400).json({ error: "Message is too long." });

  const message = await db.createMessage({ orderId: order.id, senderId: req.session.userId, text });
  const recipientId = order.ordererId === req.session.userId ? order.runnerId : order.ordererId;
  sendPushToUser(recipientId, {
    title: `New message from ${message.senderName}`,
    body: text,
    url: "/messages.html"
  }).catch(() => {});
  res.json({ message: publicMessage(message, req.session.userId) });
});

// ---- 2. the orderer's or runner's own private thread with admin ----
// Only reachable once the order's actually been reported — nothing to
// discuss with admin before that.

app.get("/api/orders/:id/admin-messages", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (!isParticipant(order, req.session.userId)) return res.status(403).json({ error: "Not your order." });
  if (!order.disputedAt) return res.status(400).json({ error: "This order hasn't been reported." });

  const messages = await db.getMessagesByOrder(order.id, req.session.userId);
  res.json({ messages: messages.map((m) => publicMessage(m, req.session.userId)) });
});

app.post("/api/orders/:id/admin-messages", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (!isParticipant(order, req.session.userId)) return res.status(403).json({ error: "Not your order." });
  if (!order.disputedAt) return res.status(400).json({ error: "This order hasn't been reported." });

  const text = (req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Message can't be empty." });
  if (text.length > 1000) return res.status(400).json({ error: "Message is too long." });

  const message = await db.createMessage({ orderId: order.id, senderId: req.session.userId, text, threadUserId: req.session.userId });
  const adminId = await getAdminUserId();
  sendPushToUser(adminId, {
    title: `New message from ${message.senderName}`,
    body: text,
    url: "/messages.html"
  }).catch(() => {});
  res.json({ message: publicMessage(message, req.session.userId) });
});

// ---- 3. admin's own private thread with a specific party ----

app.get("/api/admin/orders/:id/messages/:role", requireAdmin, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  const partyId = req.params.role === "orderer" ? order.ordererId : req.params.role === "runner" ? order.runnerId : null;
  if (!partyId) return res.status(400).json({ error: "Unknown party." });

  const messages = await db.getMessagesByOrder(order.id, partyId);
  res.json({ messages: messages.map((m) => publicMessage(m, req.session.userId)) });
});

app.post("/api/admin/orders/:id/messages/:role", requireAdmin, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  const partyId = req.params.role === "orderer" ? order.ordererId : req.params.role === "runner" ? order.runnerId : null;
  if (!partyId) return res.status(400).json({ error: "Unknown party." });

  const text = (req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Message can't be empty." });
  if (text.length > 1000) return res.status(400).json({ error: "Message is too long." });

  const message = await db.createMessage({ orderId: order.id, senderId: req.session.userId, text, threadUserId: partyId });
  sendPushToUser(partyId, {
    title: `New message from ${message.senderName}`,
    body: text,
    url: "/messages.html"
  }).catch(() => {});
  res.json({ message: publicMessage(message, req.session.userId) });
});

// Orderer reports a problem with a delivered order (e.g. never actually
// got the food) — flags it for admin review, doesn't refund automatically.
app.post("/api/orders/:id/report", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (order.ordererId !== req.session.userId) return res.status(403).json({ error: "Not your order." });
  if (order.status !== "delivered") return res.status(400).json({ error: "Can only report a delivered order." });
  if (order.disputedAt) return res.status(400).json({ error: "This order was already reported." });

  const reason = (req.body?.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "Tell us what happened." });
  if (reason.length > 1000) return res.status(400).json({ error: "That's a bit long — keep it under 1000 characters." });

  const updated = await db.updateOrder(order.id, { disputeReason: reason, disputedAt: Date.now() });
  res.json({ order: publicOrder(updated) });
});

// ---------- admin dashboard and dispute review ----------

app.use("/api/admin/native-accounts", createNativeCreditsRouter(requireAdmin));
app.use("/api/admin/native-orders", createNativeOrdersRouter(requireAdmin));
app.use("/api/admin/admins", createAdminAccountsRouter(requireAdmin));
// The native app's card payments and runner payouts (Supabase sign-in, not the web session).
app.use("/api/native", createNativePaymentsRouter());
app.get("/native/stripe/return", nativeStripeReturn);

app.get("/api/admin/overview", requireAdmin, async (req, res) => {
  const overview = await db.getAdminOverview();
  res.set("Cache-Control", "no-store");
  res.json({ stats: overview.stats, recentOrders: overview.recentOrders.map((o) => publicOrder(o)) });
});

app.get("/api/admin/reports", requireAdmin, async (req, res) => {
  const reports = await db.getDisputedOrders();
  res.json({ orders: reports.map((o) => publicOrder(o)) });
});

// Refunds the orderer and tries to reverse the runner's transfer too. If the
// runner already cashed out, the transfer can't be clawed back — the
// response says so, and that money needs recovering from the runner directly.
app.post("/api/admin/orders/:id/refund", requireAdmin, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (order.paymentStatus !== "paid") return res.status(400).json({ error: "This order isn't in a refundable state." });
  if (!order.stripePaymentIntentId) return res.status(400).json({ error: "No payment on record for this order." });

  try {
    const { transferReversed } = await payments.refundPayment(order.stripePaymentIntentId);
    const updated = await db.updateOrder(order.id, { paymentStatus: "refunded", refundedAt: Date.now() });
    res.json({
      order: publicOrder(updated),
      transferReversed,
      warning: transferReversed
        ? undefined
        : "Refunded the orderer, but the runner already cashed out — recover their share manually."
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Dismisses a report with no refund — drops it off the open-reports queue
// and lets the orderer know via a message in the order's thread (from the
// admin, so it's clear a person looked at it and not a silent auto-reply).
app.post("/api/admin/orders/:id/dismiss", requireAdmin, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (!order.disputedAt) return res.status(400).json({ error: "This order wasn't reported." });
  if (order.refundedAt) return res.status(400).json({ error: "This order was already refunded." });
  if (order.disputeDismissedAt) return res.status(400).json({ error: "This report was already dismissed." });

  const note = (req.body?.note || "").trim();
  const updated = await db.updateOrder(order.id, { disputeDismissedAt: Date.now() });

  // Into the admin's private thread with the orderer specifically — they're
  // the one who filed the report, not the runner.
  const text = note || "We looked into your report for this order and won't be issuing a refund. Sorry about that.";
  await db.createMessage({ orderId: order.id, senderId: req.session.userId, text, threadUserId: order.ordererId });

  res.json({ order: publicOrder(updated) });
});

// Cancel an order (only the orderer, only while still open)
app.post("/api/orders/:id/cancel", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (order.ordererId !== req.session.userId) return res.status(403).json({ error: "Not your order." });
  if (order.status !== "open") return res.status(400).json({ error: "Can't cancel after it's claimed." });

  await db.deleteOrder(order.id);
  res.json({ ok: true });
});

// Edit an order's details — only allowed before anyone's claimed it, same
// window as cancel. Payment method isn't editable here; the card attached
// at posting time stays as-is.
app.post("/api/orders/:id/edit", requireAuth, async (req, res) => {
  const order = await findOrderOr404(req, res);
  if (!order) return;
  if (order.ordererId !== req.session.userId) return res.status(403).json({ error: "Not your order." });
  if (order.status !== "open") return res.status(400).json({ error: "Can't edit after it's claimed." });

  const { store: storeName, hall, dropoffDetails, items, tip } = req.body || {};
  if (!storeName || !hall || !items) {
    return res.status(400).json({ error: "Store, hall, and items are required." });
  }
  const feeAmount = Number(tip);
  if (!feeAmount || feeAmount < payments.MIN_FEE_DOLLARS) {
    return res.status(400).json({ error: `Delivery fee must be at least $${payments.MIN_FEE_DOLLARS}.` });
  }

  const updated = await db.updateOrder(order.id, {
    store: storeName,
    hall,
    dropoffDetails: dropoffDetails || "",
    items,
    tip: feeAmount
  });
  res.json({ order: publicOrder(updated) });
});

// Catch-all error handler — Express 5 forwards rejected async handlers here.
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Something went wrong on our end." });
});

db.init()
  .then(() => {
    return Promise.all([percentleCrowd.init(), percentlePuzzles.init(), percentleEndless.init(), percentleStats.init(), percentleAccounts.init()]);
  })
  .then(() => {
    app.listen(PORT, () => console.log(`NovaDash running at http://localhost:${PORT} (storage: ${db.backend})`));
  })
  .catch((err) => {
    console.error("Failed to set up the database:", err.message);
    process.exit(1);
  });
