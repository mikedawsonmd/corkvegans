/**
 * Tells iPhones that a member's Apple Wallet pass has changed, so they fetch
 * the new one from the membership Worker (worker/apple-wallet.js). Run by
 * .github/workflows/apple-wallet-push.yml every few hours; a Worker can't do
 * it, as Apple's push service needs HTTP/2 with the pass certificate as a
 * client certificate.
 *
 *   1. POST <Worker>/apple-wallet/push-queue  → the push tokens of devices
 *      whose pass changed since the last finished run (and, at the start of
 *      a month, every pass, as its month moves on).
 *   2. An empty push for each token to Apple (topic: the Pass Type ID).
 *   3. POST <Worker>/apple-wallet/push-done   → marks the run finished and
 *      drops the tokens Apple says are no longer valid.
 *
 * If anything fails before step 3, the next run sends the same pushes again,
 * which is harmless: a device with nothing new simply finds nothing.
 *
 * Environment: APPLE_PASS_CERT, APPLE_PASS_KEY (PEM, as the Worker's secrets),
 * APPLE_PUSH_SECRET (the same as the Worker's), MEMBERSHIP_ENDPOINT (the
 * Worker's address), APPLE_PASS_TYPE_ID. Logs counts only, never tokens.
 */

import { connect, constants } from "node:http2";

const APNS = "https://api.push.apple.com";

function required(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`${name} is not set`);
    return value;
}

async function worker(endpoint: string, path: string, secret: string, body: unknown) {
    const res = await fetch(`${endpoint}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} responded ${res.status}`);
    return res.json();
}

type PushResult = { token: string; status: number; reason?: string };

/** Sends an empty push to each token over one HTTP/2 connection. */
async function pushAll(tokens: string[], { cert, key, topic }: { cert: string; key: string; topic: string }): Promise<PushResult[]> {
    const session = connect(APNS, { cert, key });
    session.on("error", () => {});
    try {
        const send = (token: string) =>
            new Promise<PushResult>((resolve) => {
                const req = session.request({
                    [constants.HTTP2_HEADER_METHOD]: "POST",
                    [constants.HTTP2_HEADER_PATH]: `/3/device/${token}`,
                    "apns-topic": topic,
                    "content-type": "application/json",
                });
                let status = 0;
                let data = "";
                req.setEncoding("utf8");
                req.on("response", (headers) => (status = Number(headers[constants.HTTP2_HEADER_STATUS])));
                req.on("data", (chunk) => (data += chunk));
                req.on("end", () => {
                    let reason: string | undefined;
                    try {
                        reason = data ? JSON.parse(data).reason : undefined;
                    } catch {
                        reason = undefined;
                    }
                    resolve({ token, status, reason });
                });
                req.on("error", (err) => resolve({ token, status: 0, reason: err.message }));
                req.end("{}");
            });
        const results: PushResult[] = [];
        // A few at a time: plenty for a few hundred members.
        for (let i = 0; i < tokens.length; i += 20) results.push(...(await Promise.all(tokens.slice(i, i + 20).map(send))));
        return results;
    } finally {
        session.close();
    }
}

const endpoint = required("MEMBERSHIP_ENDPOINT").replace(/\/+$/, "");
const secret = required("APPLE_PUSH_SECRET");
const queue = (await worker(endpoint, "/apple-wallet/push-queue", secret, {})) as { pushTokens: string[]; until: number };
const tokens = Array.isArray(queue.pushTokens) ? queue.pushTokens : [];
console.log(`${tokens.length} device(s) to tell about a changed pass.`);

let gone: string[] = [];
if (tokens.length) {
    const results = await pushAll(tokens, { cert: required("APPLE_PASS_CERT"), key: required("APPLE_PASS_KEY"), topic: required("APPLE_PASS_TYPE_ID") });
    const sent = results.filter((r) => r.status === 200).length;
    // 410: the device no longer has the pass. 400 BadDeviceToken: never valid.
    gone = results.filter((r) => r.status === 410 || (r.status === 400 && r.reason === "BadDeviceToken")).map((r) => r.token);
    const failed = results.filter((r) => r.status !== 200 && !gone.includes(r.token));
    console.log(`Sent ${sent}; ${gone.length} no longer registered; ${failed.length} failed.`);
    for (const reason of new Set(failed.map((r) => `${r.status} ${r.reason ?? ""}`.trim()))) console.log(`  failure: ${reason}`);
    // Nothing reached Apple (an expired certificate, say): fail the run, so
    // it shows in GitHub, and don't mark it finished, so the next run retries.
    if (sent === 0 && failed.length) throw new Error("no pushes were accepted");
}

const done = (await worker(endpoint, "/apple-wallet/push-done", secret, { until: queue.until, gone })) as { removed?: number };
console.log(`Finished; ${done.removed ?? 0} old registration(s) removed.`);
