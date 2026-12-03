import express from "express";
import cors from "cors";
import crypto from "crypto";
import { readFileSync } from "fs";
import pg from "pg";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import Anthropic from "@anthropic-ai/sdk";
import { createMailer, templates } from "./email.js";

// On AWS, secrets (Anthropic, Resend) come from Secrets Manager (APP_SECRET_ARN) and everything else from
// /etc/greenxp.env. Locally, put them all in the environment and set DATABASE_URL.
const sm = new SecretsManagerClient({});
const secretJson = async (id) => JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: id }))).SecretString);
const env = { ...process.env, ...(process.env.APP_SECRET_ARN ? await secretJson(process.env.APP_SECRET_ARN) : {}) };

const REQUIRED = ["COGNITO_USER_POOL_ID", "COGNITO_CLIENT_ID", "UPLOADS_BUCKET",
  ...(env.DATABASE_URL ? [] : ["DB_HOST", "DB_NAME", "DB_SECRET_ARN"])];
const missing = REQUIRED.filter((k) => !env[k]);
if (missing.length) { console.error("Missing settings: " + missing.join(", ")); process.exit(1); }

const { FRONTEND_URL, UPLOADS_BUCKET, PORT = 3000 } = env;

// Match PostgREST's JSON: numeric and bigint as numbers, dates as "YYYY-MM-DD" strings.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, parseFloat);
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => parseInt(v, 10));
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);
const dbUser = env.DATABASE_URL ? null : await secretJson(env.DB_SECRET_ARN);
const pool = new pg.Pool(env.DATABASE_URL ? { connectionString: env.DATABASE_URL } : {
  host: env.DB_HOST, port: +(env.DB_PORT || 5432), database: env.DB_NAME, user: dbUser.username,
  // RDS rotates the password; each new connection reads the current one.
  password: async () => (await secretJson(env.DB_SECRET_ARN)).password,
  ssl: { ca: readFileSync(env.DB_CA_FILE || "/opt/greenxp/rds-ca.pem", "utf8") },
  max: 10, idleTimeoutMillis: 300000,
});
pool.on("error", (e) => console.error("database pool:", e.message));

const q = async (sql, params) => (await pool.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0] ?? null;
// Runs fn in one transaction. With uid, it runs as that signed-in user: the database's row-level security
// policies and auth.uid() apply, exactly as they did for the browser's own queries on Supabase.
async function tx(fn, uid) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    if (uid) {
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claim.sub', $1, true)", [uid]);
    }
    const r = await fn(async (sql, params) => (await c.query(sql, params)).rows);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally { c.release(); }
}
const asUser = (uid, fn) => tx(fn, uid);
// Database errors the user can act on (bad input, a rule in a function); anything else is a real failure.
const userError = (e) => {
  if (/^(22|23|P0)/.test(e.code || "")) return e.message;
  throw e;
};

const s3 = new S3Client({});
const verifier = CognitoJwtVerifier.create({ userPoolId: env.COGNITO_USER_POOL_ID, tokenUse: "id", clientId: env.COGNITO_CLIENT_ID });
// Optional: reading utility bills needs ANTHROPIC_API_KEY. Without it, students type the values themselves.
const anthropic = env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }) : null;
// Optional: emails to students need RESEND_API_KEY. Without it, the app works the same but sends none.
const mailer = createMailer({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM || "GreenXP <noreply@greenxp.in>" });
const mail = templates(FRONTEND_URL || "https://greenxp.in");
const app = express();
app.set("trust proxy", "loopback"); // Caddy, on the same server, says who the visitor is
if (FRONTEND_URL) app.use(cors({ origin: FRONTEND_URL }));
const isId = (s) => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
// Every async handler and middleware goes through wrap: in Express 4 an uncaught rejection would kill the process.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => {
  console.error(e);
  if (!res.headersSent) res.status(500).json({ error: "Something went wrong. Please try again." });
});
const currentYear = (college) =>
  one("select id, start_date, end_date from public.academic_years where college_id = $1 and is_current limit 1", [college]);

// Uploaded files live in one bucket as <bucket>/<user id>/<random>.<ext>; the database stores the part after <bucket>/.
async function readUpload(bucket, path) {
  try {
    const o = await s3.send(new GetObjectCommand({ Bucket: UPLOADS_BUCKET, Key: `${bucket}/${path}` }));
    return Buffer.from(await o.Body.transformToByteArray());
  } catch (e) {
    if (e.name === "NoSuchKey") return null;
    throw e;
  }
}

app.use(express.json({ limit: "1mb" })); // room for bulk institution imports
app.get(["/health", "/api/health"], (_, res) => res.json({ ok: true }));
app.param("id", (req, res, next, id) => isId(id) ? next() : res.status(404).json({ error: "Not found" }));

// 0. Public: the sign-up page's institution list and counters, and certificate checks.
app.get("/api/public/colleges", wrap(async (req, res) => {
  res.json(await q("select id, name, city, state, pincode from public.colleges where active order by name"));
}));
app.get("/api/public/stats", wrap(async (req, res) => {
  res.json((await one("select public.public_stats() s")).s);
}));
app.get("/api/public/certificates/:code", wrap(async (req, res) => {
  res.json(await one("select * from public.verify_certificate($1)", [String(req.params.code).slice(0, 64)]));
}));

// Cognito proves who the user is; auth.users maps their Cognito account to their GreenXP id.
async function userFor(claims) {
  const u = await one("select id, email from auth.users where cognito_sub = $1", [claims.sub]);
  if (u) return u;
  // Accounts moved from Supabase are not linked to Cognito yet: the first sign-in with the same verified email claims it.
  if (claims.email_verified === true || claims.email_verified === "true") {
    const moved = await one("update auth.users set cognito_sub = $1 where cognito_sub is null and lower(email) = lower($2) returning id, email",
      [claims.sub, claims.email]);
    if (moved) return moved;
  }
  // First sign-in after signing up: add the account. The on_auth_user_created trigger then creates the profile.
  return one(`insert into auth.users (id, cognito_sub, email, raw_user_meta_data) values ($1, $2, $3, $4)
    on conflict (cognito_sub) do update set email = excluded.email returning id, email`,
    [claims.sub, claims.sub, claims.email, { full_name: claims.name || "", college_id: claims["custom:college_id"] || "" }]);
}
const auth = wrap(async (req, res, next) => {
  let claims;
  try { claims = await verifier.verify((req.headers.authorization || "").replace("Bearer ", "")); }
  catch { return res.status(401).json({ error: "Please sign in" }); }
  req.user = await userFor(claims);
  req.profile = await one("select * from public.profiles where id = $1", [req.user.id]);
  if (!req.profile) return res.status(403).json({ error: "Your profile is not set up yet" });
  if (req.profile.deleted_at) return res.status(403).json({ error: "This account has been deleted. Please contact greenxpglobal@gmail.com." });
  next();
});
const admin = (req, res, next) =>
  ["admin", "super_admin"].includes(req.profile.role) ? next() : res.status(403).json({ error: "Admins only" });
// Verifying their email is enough for students; only an account an admin has blocked is kept out.
const approved = (req, res, next) =>
  req.profile.role !== "student" || req.profile.approval_status !== "rejected" ? next()
    : res.status(403).json({ error: "Your account has been blocked. Please contact greenxpglobal@gmail.com." });
// Students need this year's membership (paid or waived) for the leaderboard, certificates and logging footprint entries.
// Home, Earn XP (browsing) and the footprint dashboard stay open; activity submissions are checked in submit_activity.
const paid = wrap(async (req, res, next) => {
  const p = req.profile;
  if (p.role !== "student") return next();
  const y = p.college_id ? await currentYear(p.college_id) : null;
  const m = y && await one("select 1 from public.memberships where user_id = $1 and academic_year_id = $2 and status in ('active', 'waived') limit 1", [p.id, y.id]);
  return m ? next() : res.status(402).json({ error: "Please pay the yearly membership to continue." });
});

// 1. The signed-in student's own data. These run as the user, so row-level security applies.
const photoUrl = (path) => path ? getSignedUrl(s3, new GetObjectCommand({ Bucket: UPLOADS_BUCKET, Key: `photos/${path}` }), { expiresIn: 3600 }) : null;
app.get("/api/me", auth, wrap(async (req, res) => {
  const p = req.profile, y = p.college_id ? await currentYear(p.college_id) : null;
  const [survey, member] = await Promise.all([
    one("select * from public.lifestyle_surveys where user_id = $1", [p.id]),
    y ? one("select 1 from public.memberships where user_id = $1 and academic_year_id = $2 and status in ('active', 'waived') limit 1", [p.id, y.id]) : null,
  ]);
  const college = p.college_id ? (await one("select name from public.colleges where id = $1", [p.college_id]))?.name : null;
  res.json({ profile: { ...p, college, photo_url: await photoUrl(p.photo_path) }, survey, year: y, member: !!member });
}));

app.post("/api/me/profile", auth, wrap(async (req, res) => {
  const { usn, department, year, phone } = req.body;
  try {
    await asUser(req.profile.id, (sql) => sql("update public.profiles set usn = $1, department = $2, year = $3, phone = $4 where id = auth.uid()",
      [String(usn || "").trim(), String(department || ""), Number(year) || null, String(phone || "")]));
  } catch (e) {
    return res.status(400).json({ error: e.code === "23505" ? "That USN is already registered. Check it, or contact your college admin." : userError(e) });
  }
  res.json({ ok: true });
}));

// The optional parts of a student's profile: their passport-size photo and LinkedIn link.
app.post("/api/me/extras", auth, approved, wrap(async (req, res) => {
  const { photoPath } = req.body, raw = String(req.body.linkedinUrl || "").trim();
  let linkedin = null;
  if (raw) {
    try {
      const u = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw);
      if (!/(^|\.)linkedin\.com$/i.test(u.hostname) || raw.length > 200) throw new Error();
      u.protocol = "https:"; linkedin = u.href;
    } catch { return res.status(400).json({ error: "Enter your LinkedIn profile link, like https://www.linkedin.com/in/your-name" }); }
  }
  if (photoPath != null && (typeof photoPath !== "string" || !photoPath.startsWith(req.profile.id + "/") || photoPath.includes("..")))
    return res.status(400).json({ error: "Invalid photo" });
  // Full name (optional in the request): shown on certificates, so it is kept to plain text and every change is audited.
  let name = null;
  if (req.body.fullName != null) {
    name = String(req.body.fullName).replace(/\s+/g, " ").trim();
    if (name.length < 2 || name.length > 100 || /[<>{}\[\]\\/@#$%^*=_|~`"0-9]/.test(name))
      return res.status(400).json({ error: "Enter your full name using letters only (2 to 100 characters)" });
    if (name === req.profile.full_name) name = null;
  }
  await q("update public.profiles set linkedin_url = $2, photo_path = coalesce($3, photo_path), full_name = coalesce($4, full_name) where id = $1",
    [req.profile.id, linkedin, photoPath ?? null, name]);
  if (name) await audit(req.profile.id, "change_name", "profile", req.profile.id, { from: req.profile.full_name, to: name });
  res.json({ ok: true });
}));

app.put("/api/me/survey", auth, wrap(async (req, res) => {
  const { answers, footprint, total_kg } = req.body;
  try {
    const [row] = await asUser(req.profile.id, (sql) => sql(`insert into public.lifestyle_surveys (user_id, answers, footprint, total_kg, updated_at)
      values (auth.uid(), $1, $2, $3, now()) on conflict (user_id) do update
      set answers = excluded.answers, footprint = excluded.footprint, total_kg = excluded.total_kg, updated_at = now() returning *`,
      [answers, footprint, total_kg]));
    res.json(row);
  } catch (e) { res.status(400).json({ error: userError(e) }); }
}));

app.get("/api/me/xp", auth, wrap(async (req, res) => {
  const [[s], streak] = await Promise.all([asUser(req.profile.id, (sql) => sql("select * from public.my_xp_summary()")), myStreak(req.profile.id)]);
  res.json({ ...(s || { earned: 0, spendable: 0, year_earned: 0 }), streak });
}));
// Green streak: consecutive days (India time) with at least one activity submitted that wasn't rejected. A streak
// stays alive until a whole day is missed, so it still counts in the morning before today's activity.
async function myStreak(userId) {
  return one(`with d as (select distinct (submitted_at at time zone 'Asia/Kolkata')::date as day from public.activity_submissions
        where user_id = $1 and verification_status <> 'rejected'),
      today as (select (now() at time zone 'Asia/Kolkata')::date t),
      runs as (select max(day) last_day, count(*)::int n from (select day, day - (row_number() over (order by day))::int grp from d) g group by grp)
    select coalesce((select n from runs, today where last_day >= t - 1 order by last_day desc limit 1), 0) as current,
      coalesce((select max(n) from runs), 0) as longest,
      exists (select 1 from d, today where day = t) as today,
      (select array_agg(exists (select 1 from d where day = t - i) order by i desc) from today, generate_series(0, 6) i) as week`, [userId]);
}

app.get("/api/me/certificates", auth, paid, wrap(async (req, res) => {
  // Newest academic year first, with the year label for each certificate.
  res.json(await q(`select c.*, y.label academic_year from public.certificates c join public.academic_years y on y.id = c.academic_year_id
    where c.user_id = $1 and c.status = 'issued' order by y.start_date desc`, [req.profile.id]));
}));

// Active activities of the student's college, optionally only some categories (?categories=Energy,Food).
app.get("/api/activities", auth, wrap(async (req, res) => {
  const cats = req.query.categories ? String(req.query.categories).split(",") : null;
  res.json(await asUser(req.profile.id, (sql) =>
    sql("select * from public.activities where active and ($1::text[] is null or category = any($1)) order by category", [cats])));
}));

app.get("/api/fee", auth, wrap(async (req, res) => {
  const y = req.profile.college_id && await currentYear(req.profile.college_id);
  res.json(y ? await one("select amount, currency from public.fee_settings where college_id = $1 and academic_year_id = $2 and active",
    [req.profile.college_id, y.id]) : null);
}));

// Leaderboards by total XP earned (spending XP never lowers it): campus (the student's institution), city and state
// (institutions in the same city or state). ?scope= picks the board whose top 10 is returned; the student's own rank
// is returned for all three boards.
app.get("/api/leaderboard", auth, paid, wrap(async (req, res) => {
  const scope = ["campus", "city", "state"].includes(req.query.scope) ? req.query.scope : "campus";
  const c = await one("select name, city, state from public.colleges where id = $1", [req.profile.college_id]);
  const labels = { campus: c?.name || null, city: c?.city || null, state: c?.state || null };
  const rows = c ? await q(`with x as (select user_id, coalesce(sum(amount) filter (where source <> 'redemption'), 0)::int xp
        from public.xp_transactions group by user_id),
      scopes as (select unnest(array['campus', 'city', 'state']) scope),
      ranked as (select s.scope, rank() over (partition by s.scope order by x.xp desc)::int rank, p.id, coalesce(p.username, p.full_name) display_name,
          p.department, c.name college, x.xp, count(*) over (partition by s.scope)::int total
        from scopes s cross join x join public.profiles p on p.id = x.user_id join public.colleges c on c.id = p.college_id
        where p.role = 'student' and p.deleted_at is null and p.leaderboard_visibility and p.account_status <> 'suspended' and p.approval_status <> 'rejected'
          and x.xp > 0 and case s.scope when 'campus' then p.college_id = $2
            when 'city' then lower(trim(c.city)) = lower(trim($3)) and lower(trim(c.state)) = lower(trim(coalesce($4, c.state)))
            else lower(trim(c.state)) = lower(trim($4)) end)
    select scope, rank, display_name, department, college, xp, total, id = $1 as is_me from ranked
    where (scope = $5 and rank <= 10) or id = $1 order by scope, rank, display_name`,
    [req.profile.id, req.profile.college_id, c.city, c.state, scope]) : [];
  const standing = Object.fromEntries(Object.keys(labels).map((k) => {
    const m = rows.find((r) => r.scope === k && r.is_me);
    return [k, { label: labels[k], rank: m?.rank || null, total: m?.total || null, xp: m?.xp || 0 }];
  }));
  const strip = ({ scope: _s, total: _t, ...r }) => r;
  const board = rows.filter((r) => r.scope === scope);
  const me = board.find((r) => r.is_me);
  res.json({ scope, label: labels[scope], standing, rows: board.filter((r) => r.rank <= 10).map(strip), me: me && me.rank > 10 ? strip(me) : null });
}));

// Footprint logs: the last year of entries; students add and delete their own.
app.get("/api/footprint-logs", auth, wrap(async (req, res) => {
  res.json(await asUser(req.profile.id, (sql) => sql(`select * from public.footprint_logs where user_id = auth.uid()
    and period_end >= current_date - 364 order by period_start desc`)));
}));
app.post("/api/footprint-logs", auth, paid, wrap(async (req, res) => {
  const { category, period_start, period_end, details, kg_co2e, bill_path } = req.body;
  try {
    await asUser(req.profile.id, (sql) => sql(`insert into public.footprint_logs (user_id, category, period_start, period_end, details, kg_co2e, bill_path)
      values (auth.uid(), $1, $2, $3, $4, $5, $6)`, [category, period_start, period_end, details, kg_co2e, bill_path || null]));
  } catch (e) { return res.status(400).json({ error: userError(e) }); }
  res.json({ ok: true });
}));
app.delete("/api/footprint-logs/:id", auth, wrap(async (req, res) => {
  await asUser(req.profile.id, (sql) => sql("delete from public.footprint_logs where id = $1", [req.params.id]));
  res.json({ ok: true });
}));

// Uploads go straight from the browser to S3 with a short-lived form the API signs. The API picks the file name
// (inside the student's own folder), and S3 enforces the type and the 10 MB limit.
const UPLOAD_TYPES = {
  proofs: { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "image/heif": "heif" },
  bills: { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" },
  certificates: { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }, // admins' template and signature
  photos: { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }, // students' passport-size photos
  payments: { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp", "image/avif": "avif",
    "image/heic": "heic", "image/heif": "heif", "application/pdf": "pdf" },
};
app.post("/api/uploads", auth, approved, wrap(async (req, res) => {
  const { bucket, contentType } = req.body, ext = UPLOAD_TYPES[bucket]?.[contentType];
  if (bucket === "certificates" && req.profile.role === "student") return res.status(403).json({ error: "Admins only" });
  if (!ext) return res.status(400).json({ error: bucket === "bills" ? "Please upload a JPG, PNG, WebP or PDF." :
    bucket === "payments" ? "Please upload an image (JPG, PNG, HEIC…) or a PDF." :
    ["certificates", "photos"].includes(bucket) ? "Please upload a JPG, PNG or WebP image." : "Please choose a JPG, PNG, WebP or HEIC photo." });
  const path = `${req.profile.id}/${crypto.randomUUID()}.${ext}`;
  const form = await createPresignedPost(s3, { Bucket: UPLOADS_BUCKET, Key: `${bucket}/${path}`, Expires: 300,
    Fields: { "Content-Type": contentType }, Conditions: [["content-length-range", 1, 10 * 1024 * 1024]] });
  res.json({ path, url: form.url, fields: form.fields });
}));

// 2. Payments: students pay the fee by UPI and send the transaction ID or a screenshot. Neither proves the money arrived,
// so membership starts only when the super admin, who can see the bank account, confirms it (/api/super/payments).
app.get("/api/payments/upi", auth, wrap(async (req, res) => {
  const y = req.profile.college_id && await currentYear(req.profile.college_id);
  res.json(y ? await one(`select status, upi_ref, review_note from public.payments where user_id = $1 and academic_year_id = $2
    and status in ('submitted', 'failed') order by created_at desc limit 1`, [req.profile.id, y.id]) : null);
}));

app.post("/api/payments/upi", auth, approved, wrap(async (req, res) => {
  const p = req.profile, y = p.college_id && await currentYear(p.college_id);
  if (!y) return res.status(400).json({ error: "No current academic year" });
  const m = await one("select status from public.memberships where user_id = $1 and academic_year_id = $2", [p.id, y.id]);
  if (m && ["active", "waived"].includes(m.status)) return res.status(400).json({ error: "You are already a member" });
  // The amount comes from the database, never from the browser.
  const fee = await one("select amount, currency from public.fee_settings where college_id = $1 and academic_year_id = $2 and active", [p.college_id, y.id]);
  if (!fee || !(fee.amount > 0)) return res.status(400).json({ error: "The fee for this year has not been set yet" });

  const ref = String(req.body.transactionId ?? "").replace(/\s/g, "").toUpperCase() || null, { proofPath } = req.body;
  if (!ref && !proofPath) return res.status(400).json({ error: "Enter the transaction ID or upload a screenshot" });
  if (ref && !/^[A-Z0-9]{8,35}$/.test(ref)) return res.status(400).json({ error: "That doesn't look like a transaction ID. It is usually 12 digits; check your UPI app." });
  if (proofPath) {
    if (typeof proofPath !== "string" || !proofPath.startsWith(p.id + "/") || proofPath.includes("..")) return res.status(400).json({ error: "Invalid screenshot" });
    if (!await readUpload("payments", proofPath)) return res.status(400).json({ error: "Screenshot upload not found. Please try again." });
  }
  try {
    await q(`insert into public.payments (user_id, academic_year_id, amount, currency, status, upi_ref, proof_path)
      values ($1, $2, $3, $4, 'submitted', $5, $6)`, [p.id, y.id, fee.amount, fee.currency, ref, proofPath || null]);
  } catch (e) {
    if (e.constraint === "payments_upi_ref_key") return res.status(400).json({ error: "That transaction ID has already been used" });
    if (e.constraint === "payments_one_submitted_key") return res.status(400).json({ error: "Your payment is already waiting to be checked" });
    return res.status(400).json({ error: userError(e) });
  }
  res.json({ ok: true });
}));

// 3. Submissions: membership, limits and event-code checks run in one locked database transaction (submit_activity),
// so parallel requests cannot get past the frequency limit.
app.post("/api/submissions", auth, approved, wrap(async (req, res) => {
  const p = req.profile, { activityId, proofPath, eventCode } = req.body;
  // Extra questions some activities ask (e.g. walk or cycle, and distance): every answer is required and checked here.
  const act = isId(activityId) ? await one("select inputs from public.activities where id = $1", [activityId]) : null;
  const details = {};
  for (const q of act?.inputs || []) {
    const v = req.body.details?.[q.key];
    if (q.type === "choice") {
      if (!q.options.includes(v)) return res.status(400).json({ error: `Please answer: ${q.label}` });
      details[q.key] = v;
    } else if (q.type === "number") {
      const n = Number(v);
      if (!Number.isFinite(n) || n < (q.min ?? 0) || n > (q.max ?? 1e6))
        return res.status(400).json({ error: `${q.label}: enter a number between ${q.min ?? 0} and ${q.max ?? 1e6}` });
      details[q.key] = Math.round(n * 100) / 100;
    }
  }
  let proofHash = null;
  if (proofPath) {
    // Students may only attach photos from their own folder; the hash is computed here because the browser's can't be trusted.
    if (typeof proofPath !== "string" || !proofPath.startsWith(p.id + "/") || proofPath.includes(".."))
      return res.status(400).json({ error: "Invalid photo" });
    const file = await readUpload("proofs", proofPath);
    if (!file) return res.status(400).json({ error: "Photo upload not found. Please try again." });
    proofHash = crypto.createHash("sha256").update(file).digest("hex");
  }
  let data;
  try {
    data = (await one("select public.submit_activity($1, $2, $3, $4, $5) r", [p.id, isId(activityId) ? activityId : null, proofPath || null,
      proofHash, eventCode == null ? null : String(eventCode)])).r;
  } catch (e) { return res.status(400).json({ error: userError(e) }); }
  if (Object.keys(details).length && data?.id) await q("update public.activity_submissions set details = $1 where id = $2", [details, data.id]);
  res.json(data);
}));

// 4. Rewards
app.post("/api/rewards/:id/redeem", auth, approved, wrap(async (req, res) => {
  try { await q("select public.redeem_reward($1, $2)", [req.user.id, req.params.id]); }
  catch (e) { return res.status(400).json({ error: userError(e) }); }
  res.json({ ok: true });
}));

// 5. Admin dashboard
// The super admin reviews new users of every college (a new college may have no admin yet); others only their own.
const reviewScope = (p) => p.role === "super_admin" ? null : p.college_id;

app.get("/api/admin/stats", auth, admin, wrap(async (req, res) => {
  res.json(await one(`select
    (select count(*) from public.payments py join public.profiles pp on pp.id = py.user_id where py.status = 'submitted' and pp.deleted_at is null) "paymentsPending",
    (select count(*) from public.activity_submissions ws join public.profiles wp on wp.id = ws.user_id
      where ws.verification_status = 'pending' and wp.deleted_at is null and ($2::uuid is null or wp.college_id = $2)) pending,
    count(*) filter (where s.verification_status = 'verified' and s.verified_by is not null and s.verified_at >= now() - interval '7 days') "approvedWeek",
    count(*) filter (where s.verification_status = 'rejected' and s.verified_at >= now() - interval '7 days') "rejectedWeek",
    (select count(*) from public.memberships m join public.profiles mp on mp.id = m.user_id where mp.college_id = $1 and mp.deleted_at is null and m.status in ('active', 'waived')) members,
    (select count(*) from public.profiles where college_id = $1 and role = 'student' and deleted_at is null) students
    from public.activity_submissions s join public.profiles st on st.id = s.user_id where st.college_id = $1`, [req.profile.college_id, reviewScope(req.profile)]));
}));

app.get("/api/admin/lifestyle-summary", auth, admin, wrap(async (req, res) => {
  const [r] = await asUser(req.profile.id, (sql) => sql("select public.lifestyle_summary() s"));
  res.json(r.s);
}));

// Add an activity to the admin's college; the super admin can add it to every college at once.
// Event-code and automatic activities aren't offered: nothing in the portal can run them yet.
const ACTIVITY_CATEGORIES = ["Campus", "Community", "Energy", "Food", "Recycling", "Reuse", "Transport", "Waste", "Water"];
app.post("/api/admin/activities", auth, admin, wrap(async (req, res) => {
  const name = String(req.body.name || "").trim(), description = String(req.body.description || "").trim();
  const { category, verification, period } = req.body, xp = Number(req.body.xp), limit = Number(req.body.limit);
  if (!name || name.length > 80) return res.status(400).json({ error: "Enter the activity's name (up to 80 characters)" });
  if (!description || description.length > 500) return res.status(400).json({ error: "Say what students should do (up to 500 characters)" });
  if (!ACTIVITY_CATEGORIES.includes(category)) return res.status(400).json({ error: "Choose a category" });
  if (!["photo_admin", "self"].includes(verification)) return res.status(400).json({ error: "Choose how it is checked" });
  if (!["day", "week", "month", "total"].includes(period)) return res.status(400).json({ error: "Choose how often it can be done" });
  if (!Number.isInteger(xp) || xp < 1 || xp > 100) return res.status(400).json({ error: "XP must be a whole number from 1 to 100" });
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return res.status(400).json({ error: "The limit must be a whole number from 1 to 50" });
  const college = req.body.allColleges && req.profile.role === "super_admin" ? null : req.profile.college_id;
  const rows = await q(`insert into public.activities (college_id, name, description, category, xp_value, frequency_limit, frequency_period, verification_type)
    select c.id, $1::text, $2::text, $3::text, $4::int, $5::int, $6::text, $7::text from public.colleges c
    where ($8::uuid is null or c.id = $8) and not exists (select 1 from public.activities a
      where a.college_id = c.id and a.active and lower(trim(a.name)) = lower($1::text)) returning id`,
    [name, description, category, xp, limit, period, verification, college]);
  if (!rows.length) return res.status(400).json({ error: "An activity with this name already exists" });
  await audit(req.user.id, "create_activity", "activity", null, { name, colleges: rows.length });
  res.json({ added: rows.length });
}));

// The admin's activities with their XP, for the Activity XP points card.
app.get("/api/admin/activities", auth, admin, wrap(async (req, res) => {
  res.json(await q(`select id, name, category, xp_value, frequency_limit, frequency_period, verification_type from public.activities
    where college_id = $1 and active order by category, name`, [req.profile.college_id]));
}));
// Change the XP of several activities at once. New XP applies to submissions approved from now on (and to instant
// "mark as done" activities); XP already awarded stays as it was. The super admin can apply the same XP to the
// activity of the same name at every institution.
app.put("/api/admin/activities/xp", auth, admin, wrap(async (req, res) => {
  const changes = Array.isArray(req.body.changes) ? req.body.changes : [];
  if (!changes.length || changes.length > 500) return res.status(400).json({ error: "No changes to save" });
  for (const c of changes) if (typeof c.id !== "string" || !Number.isInteger(c.xp) || c.xp < 1 || c.xp > 100)
    return res.status(400).json({ error: "XP must be a whole number from 1 to 100" });
  const ids = changes.map((c) => c.id), xps = changes.map((c) => c.xp);
  const mine = await q(`update public.activities a set xp_value = v.xp from unnest($1::uuid[], $2::int[]) v(id, xp)
    where a.id = v.id and a.college_id = $3 returning a.name, a.xp_value`, [ids, xps, req.profile.college_id]);
  let others = 0;
  if (req.body.allColleges && req.profile.role === "super_admin" && mine.length)
    others = (await q(`update public.activities a set xp_value = v.xp from unnest($1::text[], $2::int[]) v(name, xp)
      where a.active and a.college_id <> $3 and lower(trim(a.name)) = lower(trim(v.name)) returning a.id`,
      [mine.map((m) => m.name), mine.map((m) => m.xp_value), req.profile.college_id])).length;
  await audit(req.user.id, "edit_activity_xp", "activity", null, { changes: mine, other_institutions: others });
  res.json({ updated: mine.length, others });
}));

// Students of the admin's college, newest first: everyone who can use GreenXP, or those blocked.
app.get("/api/admin/users", auth, admin, wrap(async (req, res) => {
  const blocked = req.query.status === "rejected";
  const rows = await q(`select u.id, u.email, u.full_name, u.usn, u.department, u.year, u.phone, u.created_at, u.approval_status, u.registration_id,
      u.linkedin_url, u.photo_path, u.approval_note, u.approved_at, c.name college, case when u.approved_by is not null then json_build_object('full_name', r.full_name) end approver,
      (select m.status from public.memberships m join public.academic_years y on y.id = m.academic_year_id and y.is_current where m.user_id = u.id limit 1) membership
    from public.profiles u left join public.profiles r on r.id = u.approved_by left join public.colleges c on c.id = u.college_id
    where ($1::uuid is null or u.college_id = $1) and u.role = 'student' and u.deleted_at is null and (u.approval_status = 'rejected') = $2
    order by ${blocked ? "u.approved_at" : "u.created_at"} desc limit 2000`, [reviewScope(req.profile), blocked]);
  await Promise.all(rows.map(async (u) => { u.photo_url = await photoUrl(u.photo_path); delete u.photo_path; }));
  res.json(rows);
}));

app.post("/api/admin/users/review", auth, admin, wrap(async (req, res) => {
  const { ids, approve, reason } = req.body, waive = !!(approve && req.body.waive);
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(isId))
    return res.status(400).json({ error: "Choose between 1 and 500 students" });
  // Approving only marks a student's details as checked, so it needs no email; unblocking and waiving the fee do.
  const wasBlocked = new Set((await q("select id from public.profiles where id = any($1::uuid[]) and approval_status = 'rejected'", [ids])).map((u) => u.id));
  const note = approve ? null : String(reason || "Not approved by your college admin").slice(0, 500);
  const done = await tx(async (sql) => {
    const rows = await sql(`update public.profiles set approval_status = $2, approval_note = $3, approved_by = $4, approved_at = now()
      where id = any($1::uuid[]) and ($5::uuid is null or college_id = $5) and role = 'student' returning id, email, full_name`,
      [ids, approve ? "approved" : "rejected", note, req.user.id, reviewScope(req.profile)]);
    if (rows.length) await sql(`insert into public.audit_logs (actor_id, action, target_type, target_id, details)
      select $1, $2, 'profile', id::text, $3 from unnest($4::uuid[]) id`,
      [req.user.id, approve ? "approve_user" : "reject_user", { reason: note, fee_waived: waive }, rows.map((u) => u.id)]);
    // "Approve + free year": this year's membership without paying, e.g. for a demo session. A paid membership stays as it is.
    if (waive && rows.length) await sql(`insert into public.memberships (user_id, academic_year_id, status, start_date, end_date, waived_by, waiver_reason)
      select p.id, y.id, 'waived', y.start_date, y.end_date, $2, 'Fee waived by admin'
      from public.profiles p join public.academic_years y on y.college_id = p.college_id and y.is_current where p.id = any($1::uuid[])
      on conflict (user_id, academic_year_id) do update set status = 'waived', start_date = excluded.start_date, end_date = excluded.end_date,
        waived_by = excluded.waived_by, waiver_reason = excluded.waiver_reason where public.memberships.status <> 'active'`,
      [rows.map((u) => u.id), req.user.id]);
    return rows;
  });
  mailer.notify(() => done.filter((u) => !approve || waive || wasBlocked.has(u.id)).map((u) => approve ? mail.accountActive(u, waive) : mail.accountBlocked(u, note)));
  res.json({ done: done.length, failed: ids.filter((id) => !done.some((u) => u.id === id)).map((id) => ({ id, error: "Not a student of your college" })) });
}));

// Delete students: they vanish from every admin list, leaderboard and count and can no longer sign in. Their records
// (payments, XP, certificates) are kept but hidden, so a mistake can be undone in the database by clearing deleted_at.
app.post("/api/admin/users/delete", auth, admin, wrap(async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(isId))
    return res.status(400).json({ error: "Choose between 1 and 500 students" });
  const done = await tx(async (sql) => {
    const rows = await sql(`update public.profiles set deleted_at = now(), deleted_by = $2, account_status = 'suspended'
      where id = any($1::uuid[]) and role = 'student' and deleted_at is null and ($3::uuid is null or college_id = $3)
      returning id, full_name, email, usn`, [ids, req.user.id, reviewScope(req.profile)]);
    if (rows.length) await sql(`insert into public.audit_logs (actor_id, action, target_type, target_id, details)
      select $1, 'delete_user', 'profile', r->>'id', r from jsonb_array_elements($2::jsonb) r`, [req.user.id, JSON.stringify(rows)]);
    return rows;
  });
  res.json({ done: done.length, failed: ids.filter((id) => !done.some((u) => u.id === id)).map((id) => ({ id, error: "Not a student of your college" })) });
}));

app.get("/api/admin/submissions", auth, admin, wrap(async (req, res) => {
  const status = ["pending", "verified", "rejected"].includes(req.query.status) ? req.query.status : "pending";
  const data = await q(`select s.id, s.user_id, s.submitted_at, s.proof_path, s.proof_hash, s.verification_status, s.rejection_reason, s.verified_at, s.details,
      json_build_object('name', a.name, 'category', a.category, 'xp_value', a.xp_value, 'verification_type', a.verification_type) activities,
      json_build_object('id', st.id, 'full_name', st.full_name, 'usn', st.usn, 'department', st.department, 'year', st.year, 'college_id', st.college_id) student,
      case when rv.id is not null then json_build_object('full_name', rv.full_name) end reviewer
    from public.activity_submissions s
    join public.activities a on a.id = s.activity_id
    join public.profiles st on st.id = s.user_id
    left join public.profiles rv on rv.id = s.verified_by
    where s.verification_status = $1 and st.deleted_at is null and ($2::uuid is null or st.college_id = $2) ${status === "verified" ? "and s.verified_by is not null" : ""}
    order by ${status === "pending" ? "s.submitted_at" : "s.verified_at desc"} limit 100`, [status, reviewScope(req.profile)]);

  await Promise.all(data.filter((s) => s.proof_path).map(async (s) => {
    s.proof_url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: UPLOADS_BUCKET, Key: `proofs/${s.proof_path}` }), { expiresIn: 600 });
  }));
  // Warnings for the reviewer: the same photo used in other submissions, and the student's review history.
  const hashes = [...new Set(data.map((s) => s.proof_hash).filter(Boolean))];
  if (hashes.length) {
    const others = await q("select id, user_id, proof_hash from public.activity_submissions where proof_hash = any($1)", [hashes]);
    for (const s of data) {
      const dup = others.filter((o) => o.proof_hash === s.proof_hash && o.id !== s.id);
      if (dup.length) s.duplicate = { count: dup.length, otherStudent: dup.some((o) => o.user_id !== s.student.id) };
    }
  }
  const studentIds = [...new Set(data.map((s) => s.student.id))];
  if (status === "pending" && studentIds.length) {
    const past = await q("select user_id, verification_status from public.activity_submissions where user_id = any($1::uuid[]) and verified_by is not null", [studentIds]);
    for (const s of data) {
      const mine = past.filter((p) => p.user_id === s.student.id);
      s.history = { approved: mine.filter((p) => p.verification_status === "verified").length, rejected: mine.filter((p) => p.verification_status === "rejected").length };
    }
  }
  for (const s of data) { delete s.proof_hash; delete s.proof_path; delete s.user_id; }
  res.json(data);
}));

// Approve or reject one or many submissions. Admins cannot review their own.
app.post("/api/admin/submissions/review", auth, admin, wrap(async (req, res) => {
  const { ids, approve, reason } = req.body;
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(isId))
    return res.status(400).json({ error: "Choose between 1 and 100 submissions" });
  const own = new Set((await q("select id from public.activity_submissions where id = any($1::uuid[]) and user_id = $2", [ids, req.user.id])).map((s) => s.id));
  const result = { done: 0, failed: [] }, reviewed = [];
  for (const id of ids) {
    if (own.has(id)) { result.failed.push({ id, error: "You can't review your own submission" }); continue; }
    try {
      await q("select public.review_submission($1, $2, $3, $4)", [id, req.user.id, !!approve, approve ? null : String(reason || "Rejected by admin").slice(0, 500)]);
      result.done++;
      reviewed.push(id);
    } catch (e) { result.failed.push({ id, error: userError(e) }); }
  }
  // Only rejections are emailed, one message per student: approvals show up as XP, and would use up the daily sending limit.
  if (!approve && reviewed.length) mailer.notify(async () => {
    const rows = await q(`select p.email, p.full_name, a.name activity, s.rejection_reason reason from public.activity_submissions s
      join public.activities a on a.id = s.activity_id join public.profiles p on p.id = s.user_id where s.id = any($1::uuid[])`, [reviewed]);
    const byStudent = new Map();
    for (const r of rows) byStudent.set(r.email, [...(byStudent.get(r.email) || []), r]);
    return [...byStudent.values()].map((items) => mail.submissionsRejected(items[0], items));
  });
  res.json(result);
}));
app.post("/api/admin/certificates/issue", auth, admin, wrap(async (req, res) => {
  const { t: since } = await one("select now() t");
  let issued;
  try { issued = (await one("select public.issue_certificates($1) n", [req.user.id])).n; }
  catch (e) { return res.status(400).json({ error: userError(e) }); }
  if (issued) mailer.notify(async () => (await q(`select p.email, p.full_name, c.tier, c.xp_earned, c.certificate_code from public.certificates c
    join public.profiles p on p.id = c.user_id where ($1::uuid is null or p.college_id = $1) and c.issued_at >= $2`, [reviewScope(req.profile), since]))
    .map((c) => mail.certificateIssued(c, c)));
  res.json({ issued });
}));

// Institutions (super admin only): list, add, switch on/off, and appoint each institution's admin.
const superAdmin = (req, res, next) =>
  req.profile.role === "super_admin" ? next() : res.status(403).json({ error: "Only the platform super admin can manage institutions" });
const audit = (actor, action, targetType, targetId, details) =>
  q("insert into public.audit_logs (actor_id, action, target_type, target_id, details) values ($1, $2, $3, $4, $5)",
    [actor, action, targetType, targetId ?? null, details]);
const createInstitution = (template, r) => one("select public.create_institution($1, $2, $3, $4, $5, $6) id",
  [template, String(r.name || ""), String(r.city || ""), String(r.state || ""), String(r.pincode || ""), Number(r.fee)]);

app.get("/api/super/institutions", auth, superAdmin, wrap(async (req, res) => {
  res.json(await q(`select c.id, c.name, c.city, c.state, c.pincode, c.active, c.created_at,
      count(p.id) filter (where p.role = 'student' and p.deleted_at is null)::int students,
      coalesce(array_agg(p.email order by p.email) filter (where p.role in ('admin', 'super_admin')), '{}') admins
    from public.colleges c left join public.profiles p on p.college_id = c.id group by c.id order by c.name`));
}));

app.post("/api/super/institutions", auth, superAdmin, wrap(async (req, res) => {
  let id;
  try { ({ id } = await createInstitution(req.profile.college_id, req.body)); }
  catch (e) { return res.status(400).json({ error: userError(e) }); }
  await audit(req.user.id, "create_institution", "college", id, { name: req.body.name });
  res.json({ id });
}));

// Bulk import from a spreadsheet (already parsed and checked in the browser). Each row is created on its own,
// so one bad row doesn't stop the rest; the result says what happened to every row.
app.post("/api/super/institutions/bulk", auth, superAdmin, wrap(async (req, res) => {
  const rows = req.body.rows;
  if (!Array.isArray(rows) || !rows.length || rows.length > 500) return res.status(400).json({ error: "Upload between 1 and 500 institutions at a time" });
  const results = [];
  for (const r of rows) {
    try { results.push({ ok: true, id: (await createInstitution(req.profile.college_id, r)).id }); }
    catch (e) { results.push({ ok: false, error: userError(e) }); }
  }
  const created = results.filter((r) => r.ok).length;
  await audit(req.user.id, "bulk_import_institutions", "college", null, { submitted: rows.length, created });
  res.json({ created, results });
}));

// Edit an institution's name and location.
app.post("/api/super/institutions/:id", auth, superAdmin, wrap(async (req, res) => {
  const f = Object.fromEntries(["name", "city", "state", "pincode"].map((k) => [k, String(req.body[k] || "").trim()]));
  if (!f.name || !f.city || !f.state) return res.status(400).json({ error: "Name, city and state are required" });
  if (!/^[1-9][0-9]{5}$/.test(f.pincode)) return res.status(400).json({ error: "Pincode must be 6 digits" });
  try { await q("update public.colleges set name = $2, city = $3, state = $4, pincode = $5 where id = $1", [req.params.id, f.name, f.city, f.state, f.pincode]); }
  catch (e) { return res.status(400).json({ error: e.code === "23505" ? "An institution with this name already exists" : userError(e) }); }
  await audit(req.user.id, "edit_institution", "college", req.params.id, f);
  res.json({ ok: true });
}));

app.post("/api/super/institutions/:id/active", auth, superAdmin, wrap(async (req, res) => {
  if (req.params.id === req.profile.college_id && !req.body.active) return res.status(400).json({ error: "You can't switch off your own institution" });
  await q("update public.colleges set active = $2 where id = $1", [req.params.id, !!req.body.active]);
  res.json({ ok: true });
}));

// Delete an institution nobody has signed up at (a mistake, test or duplicate). Its setup rows are removed
// by ON DELETE CASCADE; anything with student data is refused, and switching it off is suggested instead.
app.post("/api/super/institutions/:id/delete", auth, superAdmin, wrap(async (req, res) => {
  if (req.params.id === req.profile.college_id) return res.status(400).json({ error: "You can't delete your own institution" });
  const c = await one("select id, name, (select count(*) from public.profiles where college_id = $1) accounts from public.colleges where id = $1", [req.params.id]);
  if (!c) return res.status(404).json({ error: "Institution not found" });
  if (c.accounts) return res.status(400).json({ error: `${c.name} has ${c.accounts} account${c.accounts > 1 ? "s" : ""}, so it can't be deleted. Switch it off instead to hide it from sign-up.` });
  try { await q("delete from public.colleges where id = $1", [c.id]); }
  catch (e) { return res.status(400).json({ error: e.code === "23503" ? `${c.name} still has student records, so it can't be deleted. Switch it off instead.` : userError(e) }); }
  await audit(req.user.id, "delete_institution", "college", c.id, { name: c.name });
  res.json({ ok: true });
}));

app.post("/api/super/institutions/:id/admin", auth, superAdmin, wrap(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const p = await one("select id, college_id, role from public.profiles where lower(email) = $1", [email]);
  if (!p) return res.status(404).json({ error: "No account with that email. Ask them to sign up first, choosing this institution." });
  if (p.college_id !== req.params.id) return res.status(400).json({ error: "That person signed up at a different institution" });
  if (p.role === "super_admin") return res.status(400).json({ error: "That person is already the super admin" });
  await q("update public.profiles set role = 'admin', approval_status = 'approved', approved_by = $2, approved_at = now() where id = $1", [p.id, req.user.id]);
  await audit(req.user.id, "make_admin", "profile", p.id, { email });
  res.json({ ok: true });
}));

// UPI payments (super admin only): the fee goes to one account, so only its owner can tell whether the money arrived.
app.get("/api/super/payments", auth, superAdmin, wrap(async (req, res) => {
  const v = req.query.status, status = v === "paid" ? "paid" : v === "rejected" ? "failed" : "submitted";
  const rows = await q(`select y.id, y.amount, y.currency, y.upi_ref, y.proof_path, y.review_note, y.created_at, y.reviewed_at, c.name college,
      json_build_object('full_name', st.full_name, 'usn', st.usn, 'email', st.email) student
    from public.payments y join public.profiles st on st.id = y.user_id left join public.colleges c on c.id = st.college_id
    where y.status = $1 and st.deleted_at is null and (y.upi_ref is not null or y.proof_path is not null)
    order by ${status === "submitted" ? "y.created_at" : "y.reviewed_at desc"} limit 200`, [status]);
  await Promise.all(rows.filter((r) => r.proof_path).map(async (r) => {
    r.proof_url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: UPLOADS_BUCKET, Key: `payments/${r.proof_path}` }), { expiresIn: 600 });
    r.proof_ext = r.proof_path.split(".").pop(); // PDFs and HEIC photos can't be shown as an image, so the page links to them
  }));
  for (const r of rows) delete r.proof_path;
  res.json(rows);
}));

app.post("/api/super/payments/review", auth, superAdmin, wrap(async (req, res) => {
  const { ids, reason } = req.body, approve = !!req.body.approve;
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(isId))
    return res.status(400).json({ error: "Choose between 1 and 100 payments" });
  const note = approve ? null : String(reason || "We couldn't find this payment in our account").slice(0, 500);
  const done = await tx(async (sql) => {
    const rows = await sql(`update public.payments set status = $2, paid_at = case when $3::boolean then now() end, review_note = $4,
      reviewed_by = $5, reviewed_at = now() where id = any($1::uuid[]) and status = 'submitted' returning id`,
      [ids, approve ? "paid" : "failed", approve, note, req.user.id]);
    const confirmed = rows.map((r) => r.id);
    if (confirmed.length) await sql(`insert into public.audit_logs (actor_id, action, target_type, target_id, details)
      select $1, $2, 'payment', id::text, $3 from unnest($4::uuid[]) id`,
      [req.user.id, approve ? "confirm_payment" : "reject_payment", { reason: note }, confirmed]);
    if (approve && confirmed.length) await sql(`insert into public.memberships (user_id, academic_year_id, status, start_date, end_date)
      select p.user_id, y.id, 'active', y.start_date, y.end_date from public.payments p join public.academic_years y on y.id = p.academic_year_id
      where p.id = any($1::uuid[])
      on conflict (user_id, academic_year_id) do update set status = 'active', start_date = excluded.start_date, end_date = excluded.end_date`, [confirmed]);
    return confirmed;
  });
  if (done.length) mailer.notify(async () => (await q(`select s.email, s.full_name, p.amount, p.currency, p.upi_ref from public.payments p
    join public.profiles s on s.id = p.user_id where p.id = any($1::uuid[])`, [done]))
    .map((r) => approve ? mail.paymentReceipt(r, r) : mail.paymentRejected(r, note)));
  res.json({ done: done.length, failed: ids.filter((id) => !done.includes(id)).map((id) => ({ id, error: "Already reviewed" })) });
}));

// A student whose institution isn't listed adds it after verifying their email, and carries on straight away. It is kept off
// the public list until the super admin switches it on, so a typo or a fake never appears on the sign-up page.
const mainCollege = async () =>
  (await one("select college_id from public.profiles where role = 'super_admin' and college_id is not null order by created_at limit 1"))?.college_id;
const collegeNamed = (name) => one("select id from public.colleges where lower(trim(name)) = lower($1)", [name]);
function cleanWebsite(raw) {
  const v = String(raw || "").trim();
  if (!v) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(v) ? v : "https://" + v);
    return u.hostname.includes(".") && v.length <= 200 ? u.href : undefined;
  } catch { return undefined; }
}
// The institution a student names: by id from the public list, or by name/city/pincode for one that isn't listed
// (created switched off, as described above). Returns { id } or { error }.
async function institutionFor(req) {
  if (req.body.collegeId) {
    const c = isId(req.body.collegeId) && await one("select id from public.colleges where id = $1 and active", [req.body.collegeId]);
    return c ? { id: c.id } : { error: "Choose your institution from the list" };
  }
  const name = String(req.body.name || "").replace(/\s+/g, " ").trim(), city = String(req.body.city || "").trim(), pincode = String(req.body.pincode || "").trim();
  const website = cleanWebsite(req.body.website);
  if (name.length < 3 || name.length > 150) return { error: "Enter your institution's name as it appears on its website" };
  if (!city || city.length > 80) return { error: "Enter your institution's city" };
  if (!/^[1-9][0-9]{5}$/.test(pincode)) return { error: "Pincode must be 6 digits" };
  if (website === undefined) return { error: "That website link doesn't look right" };
  // Someone else may have added it already, under this exact name.
  let college = await collegeNamed(name);
  if (!college) {
    const template = await mainCollege();
    if (!template) return { error: "We can't add institutions right now. Please contact greenxpglobal@gmail.com." };
    try {
      college = await createInstitution(template, { name, city, state: "", pincode, fee: 199 });
      await q("update public.colleges set active = false, website = $2, added_by = $3 where id = $1", [college.id, website, req.user.id]);
      await audit(req.user.id, "add_institution", "college", college.id, { name });
    } catch (e) {
      college = await collegeNamed(name); // two students at the same moment
      if (!college) return { error: userError(e) };
    }
  }
  return { id: college.id };
}
app.post("/api/me/institution", auth, wrap(async (req, res) => {
  if (req.profile.college_id) return res.json({ ok: true });
  const c = await institutionFor(req);
  if (c.error) return res.status(400).json({ error: c.error });
  await q("update public.profiles set college_id = $2 where id = $1", [req.profile.id, c.id]);
  res.json({ ok: true });
}));
// Edit profile: a student can correct their institution until they pay. Payments and memberships belong to one
// institution's academic year, so once a payment is sent (or confirmed) the institution stays as it is.
app.post("/api/me/institution/change", auth, approved, wrap(async (req, res) => {
  const p = req.profile;
  if (p.role !== "student") return res.status(400).json({ error: "Only students can change their institution here" });
  const [paidUp, payment] = await Promise.all([
    one("select 1 from public.memberships where user_id = $1 and status in ('active', 'waived') limit 1", [p.id]),
    one("select status from public.payments where user_id = $1 and status in ('submitted', 'paid') order by status = 'paid' desc limit 1", [p.id]),
  ]);
  if (paidUp || payment?.status === "paid")
    return res.status(400).json({ error: "Your institution can't be changed after you've paid. Please contact greenxpglobal@gmail.com." });
  if (payment)
    return res.status(400).json({ error: "Your payment is waiting to be checked, so your institution can't be changed now. Please contact greenxpglobal@gmail.com." });
  const c = await institutionFor(req);
  if (c.error) return res.status(400).json({ error: c.error });
  if (c.id === p.college_id) return res.json({ ok: true });
  try {
    await q("update public.profiles set college_id = $2 where id = $1", [p.id, c.id]);
  } catch (e) {
    return res.status(400).json({ error: e.code === "23505" ? "Your USN is already registered at that institution. Check it, or contact us." : userError(e) });
  }
  await audit(p.id, "change_institution", "profile", p.id, { from: p.college_id, to: c.id });
  res.json({ ok: true });
}));

// Certificate design: the background and the signature are images in S3 (certificates/); the rest is drawn by the page.
// A college without its own design uses the main one, so the super admin's upload covers everyone.
async function certificateTemplate(collegeId) {
  const main = await mainCollege();
  const rows = await q("select college_id, template_config c from public.certificate_settings where college_id = any($1::uuid[])", [[collegeId, main].filter(Boolean)]);
  const designed = rows.filter((r) => r.c.background_path || r.c.signature_path);
  const c = (designed.find((r) => r.college_id === collegeId) || designed[0])?.c || {};
  const url = (k) => c[k] ? getSignedUrl(s3, new GetObjectCommand({ Bucket: UPLOADS_BUCKET, Key: `certificates/${c[k]}` }), { expiresIn: 3600 }) : null;
  return { background_url: await url("background_path"), signature_url: await url("signature_path"), signatory_name: c.signatory_name || "", signatory_title: c.signatory_title || "" };
}
app.get("/api/admin/certificate-template", auth, admin, wrap(async (req, res) => res.json(await certificateTemplate(req.profile.college_id))));
app.put("/api/admin/certificate-template", auth, admin, wrap(async (req, res) => {
  const patch = { signatory_name: String(req.body.signatoryName || "").trim().slice(0, 80), signatory_title: String(req.body.signatoryTitle || "").trim().slice(0, 120) };
  for (const [from, to] of [["backgroundPath", "background_path"], ["signaturePath", "signature_path"]]) {
    const path = req.body[from];
    if (path == null) continue;
    if (typeof path !== "string" || !path.startsWith(req.profile.id + "/") || path.includes("..")) return res.status(400).json({ error: "Invalid image" });
    patch[to] = path;
  }
  await q(`insert into public.certificate_settings (college_id, template_config) values ($1, $2) on conflict (college_id)
    do update set template_config = public.certificate_settings.template_config || excluded.template_config`, [req.profile.college_id, patch]);
  await audit(req.user.id, "edit_certificate_template", "college", req.profile.college_id, { signatory: patch.signatory_name });
  res.json({ ok: true });
}));

// Everything printed on one student's certificate. The activities come from their verified record for that year.
app.get("/api/me/certificates/:id/document", auth, paid, wrap(async (req, res) => {
  const p = req.profile;
  const c = await one(`select c.id, c.tier, c.xp_earned, c.certificate_code, c.issued_at, c.academic_year_id, c.study_year, y.label academic_year
    from public.certificates c join public.academic_years y on y.id = c.academic_year_id
    where c.id = $1 and c.user_id = $2 and c.status = 'issued'`, [req.params.id, p.id]);
  if (!c) return res.status(404).json({ error: "Certificate not found" });
  const [college, activities, template] = await Promise.all([
    one("select name, city, state, pincode from public.colleges where id = $1", [p.college_id]),
    q(`select a.name, count(*)::int times, sum(t.amount)::int xp from public.xp_transactions t
      join public.activity_submissions s on s.id = t.reference_id and s.verification_status = 'verified'
      join public.activities a on a.id = s.activity_id
      where t.user_id = $1 and t.academic_year_id = $2 and t.source = 'activity' group by a.name order by xp desc, a.name`, [p.id, c.academic_year_id]),
    certificateTemplate(p.college_id),
  ]);
  res.json({ ...c, student_name: p.full_name, usn: p.usn, registration_id: p.registration_id, institution: college?.name, city: college?.city, state: college?.state, pincode: college?.pincode, activities, template });
}));

// Enquiries go to the team's inbox, and a reply goes straight back to the person who asked. Anyone can use this, so it is
// limited per visitor and per day: otherwise a bot could use up the whole daily email allowance.
const enquiryLog = { day: "", total: 0, byVisitor: new Map() };
app.post("/api/public/enquiry", wrap(async (req, res) => {
  const fallback = "Please email greenxpglobal@gmail.com directly.";
  if (req.body.company) return res.json({ ok: true }); // a field people can't see: only bots fill it in
  const name = String(req.body.name || "").trim(), email = String(req.body.email || "").trim(), message = String(req.body.message || "").trim();
  if (!name || name.length > 100) return res.status(400).json({ error: "Enter your name" });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return res.status(400).json({ error: "Enter a valid email address, so we can reply" });
  if (message.length < 5 || message.length > 3000) return res.status(400).json({ error: "Write your question (up to 3000 characters)" });
  if (!env.RESEND_API_KEY) return res.status(503).json({ error: `We can't send this right now. ${fallback}` });
  const today = new Date().toISOString().slice(0, 10);
  if (enquiryLog.day !== today) Object.assign(enquiryLog, { day: today, total: 0, byVisitor: new Map() });
  const mine = enquiryLog.byVisitor.get(req.ip) || 0;
  if (mine >= 5 || enquiryLog.total >= 30) return res.status(429).json({ error: `Too many messages today. ${fallback}` });
  enquiryLog.byVisitor.set(req.ip, mine + 1); enquiryLog.total++;
  try { await mailer.send([mail.enquiry({ name, email, message })]); }
  catch (e) { console.error("enquiry not sent:", e.message); return res.status(502).json({ error: `We couldn't send that. ${fallback}` }); }
  res.json({ ok: true });
}));

// 6. Utility bills: read units and the billing period from an uploaded bill; the student checks and corrects them before saving.
const num = { anyOf: [{ type: "number" }, { type: "null" }] }, date = { anyOf: [{ type: "string", format: "date" }, { type: "null" }] };
const BILL_SCHEMA = {
  type: "object",
  properties: { kwh: num, period_start: date, period_end: date, amount_inr: num },
  required: ["kwh", "period_start", "period_end", "amount_inr"],
  additionalProperties: false,
};
const BILL_PROMPT = "This is a household electricity bill, probably from India. Extract: kwh = electricity units consumed in this " +
  "billing period (not the meter readings themselves, and not the sanctioned load); period_start and period_end = the billing " +
  "period as YYYY-MM-DD (if only a reading date and the number of days are shown, work out the start date); amount_inr = the " +
  "total amount payable. Use null for anything that is not on the bill or that you cannot read clearly.";
const MEDIA = { pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const billReads = new Map(); // user id -> { day, n }: a simple cap on paid model calls per student per day

app.post("/api/bills/extract", auth, approved, wrap(async (req, res) => {
  if (!anthropic) return res.status(501).json({ error: "Automatic bill reading isn't switched on yet. Please type the values from your bill." });
  const { path } = req.body;
  if (typeof path !== "string" || !path.startsWith(req.profile.id + "/") || path.includes(".."))
    return res.status(400).json({ error: "Invalid file" });
  const today = new Date().toISOString().slice(0, 10), used = billReads.get(req.profile.id);
  const n = used?.day === today ? used.n : 0;
  if (n >= 10) return res.status(429).json({ error: "You've reached today's limit for reading bills. Please type the values." });
  billReads.set(req.profile.id, { day: today, n: n + 1 });

  const file = await readUpload("bills", path);
  if (!file) return res.status(400).json({ error: "Bill upload not found. Please try again." });
  const type = MEDIA[path.split(".").pop().toLowerCase()];
  if (!type) return res.status(400).json({ error: "Upload a JPG, PNG, WebP or PDF bill." });
  const data = file.toString("base64");
  const media = type === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: type, data } }
    : { type: "image", source: { type: "base64", media_type: type, data } };

  const r = await anthropic.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: { type: "json_schema", schema: BILL_SCHEMA } },
    messages: [{ role: "user", content: [media, { type: "text", text: BILL_PROMPT }] }],
  });
  const text = r.content.find((b) => b.type === "text")?.text;
  if (r.stop_reason !== "end_turn" || !text) return res.status(422).json({ error: "We couldn't read this bill. Please type the values." });
  res.json(JSON.parse(text));
}));

// On the server HOST is 127.0.0.1, so the API is reachable only through Caddy.
app.listen(PORT, env.HOST || "0.0.0.0", () => console.log("GreenXP API on " + PORT));
