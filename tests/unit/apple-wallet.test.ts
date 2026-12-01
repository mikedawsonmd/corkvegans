import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cardTokenFor } from "../../worker/card.js";
import { monthStart, noteApplePassChange, passAuthToken, passJson } from "../../worker/apple-wallet.js";
import { handleMembership } from "../../worker/membership.js";
import { crc32, zip } from "../../worker/pkpass.js";
import { handleStripeEvent } from "../../worker/stripe-webhook.js";
import { welcomeEmail } from "../../worker/welcome-email.js";
import { fakeServices, subscription, workerEnv } from "./fake-membership-services.ts";

// A throwaway self-signed certificate, made for each run: never a real one.
const dir = mkdtempSync(join(tmpdir(), "cv-apple-wallet-"));
let env: Record<string, unknown>;
let kv: ReturnType<typeof fakeKv>;

beforeAll(() => {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "2", "-subj", "/CN=TEST ONLY"], { stdio: "ignore" });
});

function fakeKv() {
    const store = new Map<string, { value: string; metadata?: Record<string, unknown> }>();
    return {
        store,
        async get(key: string) {
            return store.get(key)?.value ?? null;
        },
        async getWithMetadata(key: string) {
            const hit = store.get(key);
            return { value: hit?.value ?? null, metadata: hit?.metadata ?? null };
        },
        async put(key: string, value: string, options: { metadata?: Record<string, unknown> } = {}) {
            store.set(key, { value, metadata: options.metadata });
        },
        async delete(key: string) {
            store.delete(key);
        },
        async list({ prefix }: { prefix: string }) {
            const keys = [...store.entries()].filter(([k]) => k.startsWith(prefix)).map(([name, v]) => ({ name, metadata: v.metadata }));
            return { keys, list_complete: true };
        },
    };
}

function setUp(subs = [subscription({ id: "sub_1abcdefgh", metadata: { ...subscription().metadata, member_code: "CV-7K3P9Q" } })]) {
    kv = fakeKv();
    env = {
        ...workerEnv,
        APPLE_PASS_TYPE_ID: "pass.ie.corkvegans.membership",
        APPLE_TEAM_ID: "TEAM123456",
        APPLE_PASS_CERT: readFileSync(join(dir, "cert.pem"), "utf8"),
        APPLE_PASS_KEY: readFileSync(join(dir, "key.pem"), "utf8"),
        APPLE_PUSH_SECRET: "push-secret-for-tests",
        APPLE_WALLET: kv,
    };
    const services = fakeServices({ subscriptions: subs });
    vi.stubGlobal("fetch", services.fetchImpl);
    return services;
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const WORKER = "https://membership.example.workers.dev";
// 15 November 2026, midday in Cork.
const NOV = new Date("2026-11-15T12:00:00Z");

/** The files in a stored (uncompressed) zip, as our zip() writes them. */
function unzip(bytes: Uint8Array) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const files: Record<string, Uint8Array> = {};
    let at = 0;
    while (view.getUint32(at, true) === 0x04034b50) {
        const size = view.getUint32(at + 18, true);
        const nameLength = view.getUint16(at + 26, true);
        const name = new TextDecoder().decode(bytes.subarray(at + 30, at + 30 + nameLength));
        const start = at + 30 + nameLength;
        files[name] = bytes.subarray(start, start + size);
        expect(view.getUint32(at + 14, true)).toBe(crc32(files[name]));
        at = start + size;
    }
    return files;
}

const sha1 = (data: Uint8Array) => createHash("sha1").update(data).digest("hex");

function formPost(token: string, origin = "https://corkvegans.ie") {
    return new Request(`${WORKER}/membership/wallet/apple`, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": `198.51.100.${Math.floor(Math.random() * 200)}` },
        body: new URLSearchParams({ token }),
    });
}

const service = (method: string, path: string, { auth, body, headers = {} }: { auth?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    new Request(`${WORKER}/apple-wallet/${path}`, {
        method,
        headers: { ...(auth ? { Authorization: auth } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
    });

describe("Apple Wallet: packing and signing", () => {
    it("zips files that standard tools can read", () => {
        const out = zip({ "a.txt": new TextEncoder().encode("hello"), "b.bin": Uint8Array.of(0, 1, 2) });
        writeFileSync(join(dir, "t.zip"), out);
        expect(execFileSync("unzip", ["-p", join(dir, "t.zip"), "a.txt"]).toString()).toBe("hello");
    });

    it("makes a .pkpass whose manifest and signature check out", async () => {
        setUp();
        const token = await cardTokenFor("sub_1abcdefgh", workerEnv.MEMBER_CODE_SECRET);
        const res = await handleMembership(formPost(token), env);
        expect(res!.status).toBe(200);
        expect(res!.headers.get("Content-Type")).toBe("application/vnd.apple.pkpass");
        const files = unzip(new Uint8Array(await res!.arrayBuffer()));
        expect(Object.keys(files).sort()).toEqual(["icon.png", "icon@2x.png", "icon@3x.png", "logo.png", "logo@2x.png", "logo@3x.png", "manifest.json", "pass.json", "signature"]);
        const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]));
        for (const [name, hash] of Object.entries(manifest)) expect(sha1(files[name]), name).toBe(hash);
        expect(Object.keys(manifest)).not.toContain("signature");
        writeFileSync(join(dir, "manifest.json"), files["manifest.json"]);
        writeFileSync(join(dir, "signature"), files.signature);
        // Throws if the signature doesn't match the manifest.
        execFileSync("openssl", ["smime", "-verify", "-binary", "-inform", "der", "-in", join(dir, "signature"), "-content", join(dir, "manifest.json"), "-noverify"], { stdio: "pipe" });
        // It carries the signer's certificate and Apple's WWDR G4 intermediate.
        const certs = execFileSync("openssl", ["pkcs7", "-inform", "der", "-in", join(dir, "signature"), "-print_certs", "-noout"]).toString();
        expect(certs).toMatch(/TEST ONLY/);
        expect(certs).toMatch(/Apple Worldwide Developer Relations Certification Authority/);
    });
});

describe("Apple Wallet: the pass", () => {
    it("shows the first name, this month and the same QR code as the web card", async () => {
        setUp();
        const member = subscription({ id: "sub_1abcdefgh", metadata: { ...subscription().metadata, member_code: "CV-7K3P9Q" } });
        const pass = await passJson(env, member, { webServiceURL: `${WORKER}/apple-wallet`, now: NOV });
        const token = await cardTokenFor("sub_1abcdefgh", workerEnv.MEMBER_CODE_SECRET);
        expect(pass).toMatchObject({
            passTypeIdentifier: "pass.ie.corkvegans.membership",
            teamIdentifier: "TEAM123456",
            serialNumber: "sub_1abcdefgh",
            webServiceURL: `${WORKER}/apple-wallet`,
            authenticationToken: await passAuthToken("sub_1abcdefgh", workerEnv.MEMBER_CODE_SECRET),
            barcodes: [{ format: "PKBarcodeFormatQR", message: `https://corkvegans.ie/membership/check/#${token}` }],
            // 3 days after the paid period (1_800_000_000 is 15 January 2027).
            expirationDate: "2027-01-18T08:00:00.000Z",
            sharingProhibited: true,
        });
        expect(pass.generic.primaryFields).toEqual([{ key: "month", label: "MEMBER", value: "November 2026" }]);
        expect(pass.generic.secondaryFields.map((f: { value: string }) => f.value)).toEqual(["Aoife", "Active"]);
        expect(pass.authenticationToken.length).toBeGreaterThanOrEqual(16);
        // The code is on the back only; never the surname or email.
        const front = JSON.stringify({ ...pass, generic: { ...pass.generic, backFields: [] } });
        expect(front).not.toMatch(/CV-7K3P9Q|Murphy/);
        expect(pass.generic.backFields).toContainEqual({ key: "code", label: "Your member code (for Eventbrite)", value: "CV-7K3P9Q" });
        expect(JSON.stringify(pass)).not.toMatch(/Murphy|example\.ie/);
    });

    it("shows the end date once cancelled, and is voided once the membership has ended", async () => {
        setUp();
        const cancelling = await passJson(env, subscription({ id: "sub_1abcdefgh", cancel_at_period_end: true } as never), { webServiceURL: "x", now: NOV });
        expect(cancelling.generic.secondaryFields.at(-1)?.value).toBe("Ends 15 January 2027");
        const ended = await passJson(env, subscription({ id: "sub_1abcdefgh", status: "canceled" }), { webServiceURL: "x", now: NOV });
        expect(ended).toMatchObject({ voided: true });
        expect(ended).not.toHaveProperty("expirationDate");
        expect(ended.generic.primaryFields[0].value).toBe("Membership ended");
        expect(JSON.stringify(ended)).not.toMatch(/CV-/);
    });

    it("knows when the Irish month starts, in winter and summer time", () => {
        expect(new Date(monthStart(NOV)).toISOString()).toBe("2026-11-01T00:00:00.000Z");
        expect(new Date(monthStart(new Date("2026-07-10T12:00:00Z"))).toISOString()).toBe("2026-06-30T23:00:00.000Z");
        // Just after midnight in Cork on 1 August is still 31 July in UTC.
        expect(new Date(monthStart(new Date("2026-07-31T23:30:00Z"))).toISOString()).toBe("2026-07-31T23:00:00.000Z");
    });
});

describe("Apple Wallet: adding from the card page", () => {
    it("only answers our own pages, genuine tokens and live memberships", async () => {
        setUp([subscription({ id: "sub_1abcdefgh" }), subscription({ id: "sub_2abcdefgh", status: "canceled" })]);
        const token = await cardTokenFor("sub_1abcdefgh", workerEnv.MEMBER_CODE_SECRET);
        expect((await handleMembership(formPost(token, "https://evil.example"), env))!.status).toBe(403);
        expect((await handleMembership(formPost("sub_1abcdefgh.AAAAAAAAAAAAAAAAAAAAAA"), env))!.status).toBe(404);
        expect((await handleMembership(formPost(await cardTokenFor("sub_2abcdefgh", workerEnv.MEMBER_CODE_SECRET)), env))!.status).toBe(409);
        expect((await handleMembership(new Request(`${WORKER}/membership/wallet/apple`), env))!.status).toBe(405);
    });

    it("is 404 until it's set up", async () => {
        setUp();
        const token = await cardTokenFor("sub_1abcdefgh", workerEnv.MEMBER_CODE_SECRET);
        const { APPLE_PASS_CERT: _cert, ...without } = env;
        expect((await handleMembership(formPost(token), without))!.status).toBe(404);
        expect((await handleMembership(service("GET", "v1/devices/dev1/registrations/pass.ie.corkvegans.membership"), without))!.status).toBe(404);
    });
});

describe("Apple Wallet: the pass web service", () => {
    const TYPE = "pass.ie.corkvegans.membership";
    const PUSH = "a".repeat(64);

    it("registers devices, says which passes changed and serves the latest pass", async () => {
        setUp();
        const auth = `ApplePass ${await passAuthToken("sub_1abcdefgh", workerEnv.MEMBER_CODE_SECRET)}`;
        const reg = `v1/devices/dev1/registrations/${TYPE}/sub_1abcdefgh`;
        expect((await handleMembership(service("POST", reg, { auth: "ApplePass wrong-token-0000000000", body: { pushToken: PUSH } }), env))!.status).toBe(401);
        expect((await handleMembership(service("POST", reg, { auth, body: { pushToken: PUSH } }), env))!.status).toBe(201);
        expect((await handleMembership(service("POST", reg, { auth, body: { pushToken: PUSH } }), env))!.status).toBe(200);

        // A first ask lists the pass; asking again with the tag finds nothing new.
        const first = await handleMembership(service("GET", `v1/devices/dev1/registrations/${TYPE}`), env);
        const answer = (await first!.json()) as { serialNumbers: string[]; lastUpdated: string };
        expect(answer.serialNumbers).toEqual(["sub_1abcdefgh"]);
        const again = await handleMembership(service("GET", `v1/devices/dev1/registrations/${TYPE}?passesUpdatedSince=${answer.lastUpdated}`), env);
        expect(again!.status).toBe(204);

        // A renewal or cancellation from the webhook marks it changed again.
        await noteApplePassChange(env, { id: "sub_1abcdefgh" }, new Date(Number(answer.lastUpdated) + 1000));
        const later = await handleMembership(service("GET", `v1/devices/dev1/registrations/${TYPE}?passesUpdatedSince=${answer.lastUpdated}`), env);
        expect(((await later!.json()) as { serialNumbers: string[] }).serialNumbers).toEqual(["sub_1abcdefgh"]);

        const pass = await handleMembership(service("GET", `v1/passes/${TYPE}/sub_1abcdefgh`, { auth }), env);
        expect(pass!.status).toBe(200);
        expect(pass!.headers.get("Content-Type")).toBe("application/vnd.apple.pkpass");
        const modified = pass!.headers.get("Last-Modified")!;
        expect((await handleMembership(service("GET", `v1/passes/${TYPE}/sub_1abcdefgh`, { auth, headers: { "If-Modified-Since": modified } }), env))!.status).toBe(304);
        expect((await handleMembership(service("GET", `v1/passes/${TYPE}/sub_1abcdefgh`), env))!.status).toBe(401);

        expect((await handleMembership(service("DELETE", reg, { auth }), env))!.status).toBe(200);
        expect([...kv.store.keys()].filter((k) => k.startsWith("reg:") || k.startsWith("dev:"))).toEqual([]);
        expect((await handleMembership(service("GET", `v1/devices/dev1/registrations/${TYPE}`), env))!.status).toBe(204);
    });

    it("accepts device logs", async () => {
        setUp();
        vi.spyOn(console, "log").mockImplementation(() => {});
        expect((await handleMembership(service("POST", "v1/log", { body: { logs: ["something went wrong"] } }), env))!.status).toBe(200);
    });

    it("gives the push job the devices to tell, once, and forgets ones Apple says are gone", async () => {
        setUp([subscription({ id: "sub_1abcdefgh" }), subscription({ id: "sub_2abcdefgh" })]);
        for (const [serial, device, token] of [["sub_1abcdefgh", "dev1", "a".repeat(64)], ["sub_2abcdefgh", "dev2", "b".repeat(64)]]) {
            const auth = `ApplePass ${await passAuthToken(serial, workerEnv.MEMBER_CODE_SECRET)}`;
            await handleMembership(service("POST", `v1/devices/${device}/registrations/${TYPE}/${serial}`, { auth, body: { pushToken: token } }), env);
        }
        const job = { auth: "Bearer push-secret-for-tests", body: {} };
        expect((await handleMembership(service("POST", "push-queue", { auth: "Bearer wrong", body: {} }), env))!.status).toBe(404);

        const queue = async () => (await (await handleMembership(service("POST", "push-queue", job), env))!.json()) as { pushTokens: string[]; until: number };
        // The first run tells everyone (it's a new month as far as it knows).
        const first = await queue();
        expect(first.pushTokens.sort()).toEqual(["a".repeat(64), "b".repeat(64)]);
        expect((await handleMembership(service("POST", "push-done", { auth: job.auth, body: { until: first.until, gone: ["b".repeat(64)] } }), env))!.status).toBe(200);
        expect([...kv.store.keys()].filter((k) => k.includes("sub_2"))).toEqual([]);

        // Nothing changed since: nothing to send. Then one membership changes.
        expect((await queue()).pushTokens).toEqual([]);
        await noteApplePassChange(env, { id: "sub_1abcdefgh" }, new Date(Date.now() + 1000));
        expect((await queue()).pushTokens).toEqual(["a".repeat(64)]);
    });

    it("notes changes from the Stripe webhook", async () => {
        setUp();
        const member = subscription({ id: "sub_1abcdefgh", cancel_at_period_end: true } as never);
        await handleStripeEvent(env, { type: "customer.subscription.updated", data: { object: member } }, NOV);
        expect(kv.store.get("upd:sub_1abcdefgh")?.value).toBe(String(NOV.getTime()));
    });
});

describe("Apple Wallet: the welcome email", () => {
    it("offers Apple Wallet with Apple's badge when it's switched on", () => {
        const price = { amount: 10, interval: "month", custom: false };
        const { text, html } = welcomeEmail({ firstName: "Aoife", code: "CV-7K3P9Q", price, discountEur: 5, cardToken: "sub_1abc.sig", appleWallet: true, googleWallet: true });
        expect(text).toContain("Add it to Apple Wallet (iPhones): https://corkvegans.ie/membership/card/?add=apple-wallet#sub_1abc.sig/CV-7K3P9Q");
        expect(text).toContain("Add it to Google Wallet (Android phones): https://corkvegans.ie/membership/card/?add=google-wallet#sub_1abc.sig/CV-7K3P9Q");
        expect(html).toContain('alt="Add to Apple Wallet"');
        expect(html).toContain("Apple Wallet on an iPhone, Google Wallet on an Android phone.");
        const off = welcomeEmail({ firstName: "Aoife", code: "CV-7K3P9Q", price, discountEur: 5, cardToken: "sub_1abc.sig" });
        expect(off.html).not.toContain("Apple Wallet");
    });
});
