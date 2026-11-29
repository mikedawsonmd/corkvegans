/**
 * The membership card in Apple Wallet: a Generic pass per membership (serial
 * number = the Stripe subscription ID) showing the first name, the month and
 * year, and the same QR code as the web card, which opens the check page.
 *
 * - "Add to Apple Wallet" on the card page posts a form to
 *   POST /membership/wallet/apple (token=<card token>), which answers with the
 *   signed .pkpass; Safari then offers to add it.
 * - Apple's pass web service, under /apple-wallet/v1/ (the pass's
 *   webServiceURL): devices register for updates with a push token and fetch
 *   the latest pass. Each pass's authenticationToken is an HMAC of its serial
 *   number, so nothing about the pass itself is stored. Registrations live in
 *   the APPLE_WALLET KV namespace:
 *     reg:<serial>:<device>  metadata { t: push token }
 *     dev:<device>:<serial>  for "which passes are on this device"
 *     upd:<serial>           when the membership last changed (ms), from the
 *                            Stripe webhook (noteApplePassChange)
 *     push:last              when the push job last finished (ms)
 *   A pass also counts as changed at the start of each Irish month, when its
 *   month moves on.
 * - Apple's push service only speaks HTTP/2 with the certificate as a client
 *   certificate, which a Worker can't do, so a GitHub Actions job
 *   (.github/workflows/apple-wallet-push.yml, scripts/apple-wallet-push.ts)
 *   sends the pushes: it asks POST /apple-wallet/push-queue for the devices
 *   whose pass changed since its last run, pushes, and reports back to
 *   POST /apple-wallet/push-done. Both need APPLE_PUSH_SECRET.
 * - The pass expires on its own a few days after the paid period ends, should
 *   pushes stop, and shows "Membership ended" (voided) once it has.
 *
 * Variables: APPLE_PASS_TYPE_ID, APPLE_TEAM_ID (wrangler.toml); secrets
 * APPLE_PASS_CERT and APPLE_PASS_KEY (PEM), APPLE_PUSH_SECRET; KV binding
 * APPLE_WALLET. Without them every route here answers 404. Setup:
 * docs/ADMIN-GUIDE.md, "Apple Wallet".
 */

import { APPLE_WWDR_G4 } from "./apple-wwdr.js";
import { PASS_IMAGES } from "./apple-wallet-images.js";
import { cardLink, cardTokenFor, subscriptionForCard } from "./card.js";
import { StripeError, cors, json, rateLimit, safeMessage, stripe } from "./http.js";
import { CODE_PATTERN, LIVE, SOURCE, codeEndDate } from "./members.js";
import { buildPkpass } from "./pkpass.js";
import { SITE_URL } from "./site.js";

const ZONE = "Europe/Dublin";
const SERIAL = /^sub_[A-Za-z0-9]{8,64}$/;
const DEVICE = /^[A-Za-z0-9]{1,128}$/;
const PUSH_TOKEN = /^[A-Fa-f0-9]{16,200}$/;
/** Change records outlive any pass's last update by a wide margin. */
const UPDATE_TTL_SECONDS = 400 * 86_400;
const cardLimit = rateLimit("CARD_RATE_LIMITER", 30);

export const appleWalletEnabled = (env) =>
    Boolean(env.APPLE_PASS_TYPE_ID && env.APPLE_TEAM_ID && env.APPLE_PASS_CERT && env.APPLE_PASS_KEY && env.APPLE_WALLET && env.MEMBER_CODE_SECRET);
/** Whether emails offer "Add to Apple Wallet": APPLE_WALLET_PUBLISHED = "true", with membership.appleWallet in src/config/site.ts. */
export const appleWalletInEmails = (env) => appleWalletEnabled(env) && env.APPLE_WALLET_PUBLISHED === "true";

const monthAndYear = (date) => date.toLocaleDateString("en-IE", { month: "long", year: "numeric", timeZone: ZONE });
const longDate = (seconds) => new Date(seconds * 1000).toLocaleDateString("en-IE", { day: "numeric", month: "long", year: "numeric", timeZone: ZONE });
const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Midnight at the start of this Irish month, in ms. */
export function monthStart(now) {
    const [year, month] = now.toLocaleDateString("en-CA", { timeZone: ZONE }).split("-").map(Number);
    const utcMidnight = Date.UTC(year, month - 1, 1);
    // Irish time is UTC or UTC+1, so midnight there is 00:00 or 23:00 UTC.
    const hourThere = Number(new Date(utcMidnight).toLocaleString("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: ZONE }));
    return utcMidnight - hourThere * 3_600_000;
}

// ── The pass ──────────────────────────────────────────────────────────────

/** The pass's authenticationToken: an HMAC of its serial number, so it needs nothing stored. */
export async function passAuthToken(serial, secret) {
    if (!secret) throw new Error("MEMBER_CODE_SECRET is not set");
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    // "apple-wallet:" keeps these apart from card tokens and member codes.
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`apple-wallet:${serial}`)));
    return base64url(bytes.slice(0, 24));
}

const link = (key, label, url, text) => ({ key, label, value: url, attributedValue: `<a href="${url}">${text}</a>` });

/** pass.json for this membership as it should look now. */
export async function passJson(env, subscription, { webServiceURL, now = new Date() }) {
    const token = await cardTokenFor(subscription.id, env.MEMBER_CODE_SECRET);
    const live = LIVE.has(subscription.status);
    const firstName = subscription.metadata?.first_name;
    const endsAt = subscription.cancel_at ?? (subscription.cancel_at_period_end ? subscription.items?.data?.[0]?.current_period_end : null);
    // On the back (only the member sees it), not on the front a business sees.
    const code = live && CODE_PATTERN.test(subscription.metadata?.member_code ?? "") ? subscription.metadata.member_code : null;
    return {
        formatVersion: 1,
        passTypeIdentifier: env.APPLE_PASS_TYPE_ID,
        teamIdentifier: env.APPLE_TEAM_ID,
        serialNumber: subscription.id,
        organizationName: "Cork Vegans",
        description: "Cork Vegans membership card",
        logoText: "Cork Vegans",
        backgroundColor: "rgb(39, 93, 73)",
        foregroundColor: "rgb(255, 255, 255)",
        labelColor: "rgb(182, 239, 212)",
        sharingProhibited: true,
        webServiceURL,
        authenticationToken: await passAuthToken(subscription.id, env.MEMBER_CODE_SECRET),
        barcodes: [{ format: "PKBarcodeFormatQR", message: `${SITE_URL}/membership/check/#${token}`, messageEncoding: "iso-8859-1", altText: "Businesses: scan to check" }],
        // Expires on its own soon after the paid period, should an update be missed.
        ...(live ? { expirationDate: codeEndDate(subscription, env).toISOString() } : { voided: true }),
        generic: {
            primaryFields: [{ key: "month", label: "MEMBER", value: live ? monthAndYear(now) : "Membership ended" }],
            secondaryFields: [
                ...(firstName ? [{ key: "name", label: "NAME", value: firstName }] : []),
                { key: "status", label: "MEMBERSHIP", value: !live ? "Ended" : Number.isInteger(endsAt) ? `Ends ${longDate(endsAt)}` : "Active", changeMessage: "Your membership: %@" },
            ],
            backFields: [
                ...(code ? [{ key: "code", label: "Your member code (for Eventbrite)", value: code }] : []),
                ...(code ? [link("book", "Book events", `${SITE_URL}/events/?member=${code}`, "Book with your member discount")] : []),
                link("card", "Your card online", cardLink(SITE_URL, token, code), "Open your card"),
                link("partners", "Member discounts", `${SITE_URL}/membership/#partners`, "Partner businesses"),
                { key: "about", label: "About this card", value: "Businesses can scan the QR code to check your membership is current. The card moves on to the new month each month while your membership is active. It's just for you, so please don't share it." },
            ],
        },
    };
}

/** The signed .pkpass for this membership. */
export async function pkpassFor(env, subscription, { webServiceURL, now = new Date() }) {
    const images = Object.fromEntries(Object.entries(PASS_IMAGES).map(([name, b64]) => [name, Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]));
    const pass = await passJson(env, subscription, { webServiceURL, now });
    return buildPkpass({ "pass.json": JSON.stringify(pass), ...images }, { certPem: env.APPLE_PASS_CERT, keyPem: env.APPLE_PASS_KEY, chainPem: [APPLE_WWDR_G4], now });
}

const pkpassResponse = (bytes, lastModified) =>
    new Response(bytes, {
        status: 200,
        headers: {
            "Content-Type": "application/vnd.apple.pkpass",
            "Content-Disposition": 'attachment; filename="cork-vegans-membership.pkpass"',
            "Cache-Control": "no-store",
            ...(lastModified ? { "Last-Modified": new Date(lastModified).toUTCString() } : {}),
        },
    });

// ── Changes ───────────────────────────────────────────────────────────────

/** When this pass last changed (ms): its last recorded change, or the start of this month. */
async function lastModified(env, serial, now) {
    const at = Number(await env.APPLE_WALLET.get(`upd:${serial}`)) || 0;
    return Math.max(at, monthStart(now));
}

/**
 * From the Stripe webhook: notes that this membership's pass changed, so the
 * next push run tells its devices. Never fails the webhook.
 */
export async function noteApplePassChange(env, subscription, now = new Date()) {
    if (!appleWalletEnabled(env) || !SERIAL.test(subscription?.id ?? "")) return "no pass";
    try {
        const at = now.getTime();
        await env.APPLE_WALLET.put(`upd:${subscription.id}`, String(at), { metadata: { at }, expirationTtl: UPDATE_TTL_SECONDS });
        return "noted";
    } catch (err) {
        console.error(`apple wallet: could not note a pass change (${safeMessage(err)})`);
        return "failed";
    }
}

async function listAll(kv, prefix) {
    const keys = [];
    let cursor;
    do {
        const page = await kv.list({ prefix, cursor });
        keys.push(...page.keys);
        cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return keys;
}

// ── POST /membership/wallet/apple ─────────────────────────────────────────

const errorPage = (status, message) =>
    new Response(
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cork Vegans membership card</title><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.4rem">${message}</h1><p><a href="javascript:history.back()">Back to your card</a></p></body></html>`,
        { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
    );

/**
 * The card page's "Add to Apple Wallet" form. A form post (not fetch), so
 * Safari receives the pass itself and offers to add it. The token is in the
 * body, never the address, and only our own pages may post it.
 */
export async function addToAppleWallet(request, env) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
    if (!cors(request).allowed) return errorPage(403, "Please add your card from your card page on corkvegans.ie.");
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (!(await cardLimit(env, ip))) return errorPage(429, "Too many tries just now. Please wait a minute and try again.");
    let token = null;
    try {
        const form = await request.formData();
        token = form.get("token");
    } catch {
        // falls through to "not found"
    }
    try {
        const id = typeof token === "string" ? await subscriptionForCard(token, env.MEMBER_CODE_SECRET) : null;
        const subscription = id ? await stripe(env, "GET", `/v1/subscriptions/${id}`).catch((err) => (err instanceof StripeError && err.status === 404 ? null : Promise.reject(err))) : null;
        if (subscription?.metadata?.source !== SOURCE) return errorPage(404, "We couldn't find that membership card. Please open it from your welcome email.");
        if (!LIVE.has(subscription.status)) return errorPage(409, "Your membership has ended, so this card can't be added.");
        const now = new Date();
        const bytes = await pkpassFor(env, subscription, { webServiceURL: `${new URL(request.url).origin}/apple-wallet`, now });
        return pkpassResponse(bytes, await lastModified(env, subscription.id, now));
    } catch (err) {
        console.error(`membership: could not make an Apple Wallet pass (${safeMessage(err)})`);
        return errorPage(502, "Sorry, we couldn't add your card to Apple Wallet just now. Please try again.");
    }
}

// ── Apple's pass web service: /apple-wallet/v1/… ──────────────────────────

async function authorised(request, env, serial) {
    const header = request.headers.get("Authorization") ?? "";
    if (!SERIAL.test(serial) || !header.startsWith("ApplePass ")) return false;
    const expected = await passAuthToken(serial, env.MEMBER_CODE_SECRET);
    const given = header.slice("ApplePass ".length).trim();
    if (given.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
    return diff === 0;
}

const empty = (status) => new Response(null, { status });

/**
 * Routes Apple's web service and the push job's endpoints. Null for any other
 * path; 404 for all of them until Apple Wallet is set up.
 */
export async function handleAppleWallet(request, env, now = new Date()) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/apple-wallet/")) return null;
    if (!appleWalletEnabled(env)) return new Response("Not found", { status: 404 });
    const parts = url.pathname.slice("/apple-wallet/".length).split("/").map(decodeURIComponent);
    try {
        if (parts[0] === "push-queue" && parts.length === 1) return await pushQueue(request, env, now);
        if (parts[0] === "push-done" && parts.length === 1) return await pushDone(request, env, now);
        if (parts[0] !== "v1") return empty(404);
        const [, kind, a, b, c, d] = parts;
        if (kind === "log" && parts.length === 2 && request.method === "POST") return await logFromDevice(request);
        if (kind === "passes" && parts.length === 4 && request.method === "GET") return await latestPass(request, env, a, b, now);
        if (kind === "devices" && b === "registrations" && parts.length === 6) {
            if (request.method === "POST") return await register(request, env, a, c, d);
            if (request.method === "DELETE") return await unregister(request, env, a, c, d);
        }
        if (kind === "devices" && b === "registrations" && parts.length === 5 && request.method === "GET") return await passesOnDevice(env, a, c, url.searchParams.get("passesUpdatedSince"), now);
        return empty(404);
    } catch (err) {
        console.error(`apple wallet: ${request.method} ${parts[1] ?? parts[0]} failed (${safeMessage(err)})`);
        return empty(500);
    }
}

/** POST v1/devices/<device>/registrations/<type>/<serial> { pushToken }: 201 new, 200 already registered. */
async function register(request, env, device, passType, serial) {
    if (passType !== env.APPLE_PASS_TYPE_ID || !(await authorised(request, env, serial))) return empty(401);
    if (!DEVICE.test(device)) return empty(400);
    const body = await request.json().catch(() => null);
    const pushToken = body?.pushToken;
    if (typeof pushToken !== "string" || !PUSH_TOKEN.test(pushToken)) return empty(400);
    const key = `reg:${serial}:${device}`;
    const existing = await env.APPLE_WALLET.getWithMetadata(key);
    if (existing.value !== null && existing.metadata?.t === pushToken) return empty(200);
    await env.APPLE_WALLET.put(key, "1", { metadata: { t: pushToken } });
    await env.APPLE_WALLET.put(`dev:${device}:${serial}`, "1");
    return empty(existing.value !== null ? 200 : 201);
}

/** DELETE v1/devices/<device>/registrations/<type>/<serial>: the pass was removed from the device. */
async function unregister(request, env, device, passType, serial) {
    if (passType !== env.APPLE_PASS_TYPE_ID || !(await authorised(request, env, serial))) return empty(401);
    if (!DEVICE.test(device)) return empty(400);
    await env.APPLE_WALLET.delete(`reg:${serial}:${device}`);
    await env.APPLE_WALLET.delete(`dev:${device}:${serial}`);
    return empty(200);
}

/** GET v1/devices/<device>/registrations/<type>?passesUpdatedSince=<tag>: which of its passes changed. */
async function passesOnDevice(env, device, passType, since, now) {
    if (passType !== env.APPLE_PASS_TYPE_ID || !DEVICE.test(device)) return empty(404);
    const serials = (await listAll(env.APPLE_WALLET, `dev:${device}:`)).map((k) => k.name.slice(`dev:${device}:`.length)).filter((s) => SERIAL.test(s));
    if (!serials.length) return empty(204);
    const after = Number(since) || 0;
    const changed = [];
    for (const serial of serials) if ((await lastModified(env, serial, now)) > after) changed.push(serial);
    if (!changed.length) return empty(204);
    return json({ serialNumbers: changed, lastUpdated: String(now.getTime()) }, 200);
}

/** GET v1/passes/<type>/<serial>: the pass as it is now. */
async function latestPass(request, env, passType, serial, now) {
    if (passType !== env.APPLE_PASS_TYPE_ID || !(await authorised(request, env, serial))) return empty(401);
    const modified = await lastModified(env, serial, now);
    const since = Date.parse(request.headers.get("If-Modified-Since") ?? "");
    // HTTP dates are to the second.
    if (Number.isFinite(since) && Math.floor(modified / 1000) * 1000 <= since) return empty(304);
    let subscription;
    try {
        subscription = await stripe(env, "GET", `/v1/subscriptions/${serial}`);
    } catch (err) {
        if (err instanceof StripeError && err.status === 404) return empty(404);
        throw err;
    }
    if (subscription.metadata?.source !== SOURCE) return empty(404);
    const webServiceURL = `${new URL(request.url).origin}/apple-wallet`;
    return pkpassResponse(await pkpassFor(env, subscription, { webServiceURL, now }), modified);
}

/** POST v1/log { logs: [...] }: errors the device met with our passes. */
async function logFromDevice(request) {
    const body = await request.json().catch(() => null);
    const logs = Array.isArray(body?.logs) ? body.logs.slice(0, 10) : [];
    for (const line of logs) if (typeof line === "string") console.log(`apple wallet device log: ${safeMessage(new Error(line.slice(0, 300)))}`);
    return empty(200);
}

// ── The push job: /apple-wallet/push-queue and /apple-wallet/push-done ─────

async function pushJobAllowed(request, env) {
    if (request.method !== "POST" || !env.APPLE_PUSH_SECRET) return false;
    const given = (request.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
    const expected = env.APPLE_PUSH_SECRET;
    if (given.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
    return diff === 0;
}

/** { pushTokens, until }: the devices whose pass changed since the last run finished. */
async function pushQueue(request, env, now) {
    if (!(await pushJobAllowed(request, env))) return empty(404);
    const last = Number(await env.APPLE_WALLET.get("push:last")) || 0;
    const changes = new Map((await listAll(env.APPLE_WALLET, "upd:")).map((k) => [k.name.slice(4), Number(k.metadata?.at) || 0]));
    const start = monthStart(now);
    const tokens = new Set();
    for (const key of await listAll(env.APPLE_WALLET, "reg:")) {
        const serial = key.name.split(":")[1];
        if (Math.max(changes.get(serial) ?? 0, start) > last && typeof key.metadata?.t === "string") tokens.add(key.metadata.t);
    }
    return json({ pushTokens: [...tokens], until: now.getTime() }, 200, { "Cache-Control": "no-store" });
}

/** { until, gone }: the run finished; forget registrations Apple says are gone. */
async function pushDone(request, env, now) {
    if (!(await pushJobAllowed(request, env))) return empty(404);
    const body = await request.json().catch(() => null);
    const until = body?.until;
    const gone = Array.isArray(body?.gone) ? body.gone.filter((t) => typeof t === "string" && PUSH_TOKEN.test(t)) : [];
    if (!Number.isInteger(until) || until > now.getTime()) return json({ error: "invalid_request" }, 400);
    if (gone.length) {
        const dead = new Set(gone);
        for (const key of await listAll(env.APPLE_WALLET, "reg:")) {
            if (!dead.has(key.metadata?.t)) continue;
            const [, serial, device] = key.name.split(":");
            await env.APPLE_WALLET.delete(key.name);
            await env.APPLE_WALLET.delete(`dev:${device}:${serial}`);
        }
    }
    const last = Number(await env.APPLE_WALLET.get("push:last")) || 0;
    if (until > last) await env.APPLE_WALLET.put("push:last", String(until));
    return json({ ok: true, removed: gone.length }, 200);
}
