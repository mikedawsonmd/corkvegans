/**
 * Packs and signs an Apple Wallet pass (.pkpass) with nothing but Web
 * Crypto, so it runs in the Worker:
 *
 *   manifest.json  the SHA-1 of every file in the pass
 *   signature      a detached CMS (PKCS #7) signature of manifest.json, made
 *                  with the Pass Type ID certificate's key, carrying that
 *                  certificate and Apple's WWDR G4 intermediate
 *   a zip          of the files, the manifest and the signature (stored, not
 *                  compressed: the images are PNGs already)
 *
 * Check one by hand with:
 *   unzip -p card.pkpass signature > sig.der && unzip -p card.pkpass manifest.json > manifest.json
 *   openssl smime -verify -binary -inform der -in sig.der -content manifest.json -noverify
 */

const encoder = new TextEncoder();

// ── DER ───────────────────────────────────────────────────────────────────

const concat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
};

function length(n) {
    if (n < 0x80) return Uint8Array.of(n);
    const bytes = [];
    for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
    return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

const tlv = (tag, ...contents) => {
    const body = concat(...contents);
    return concat(Uint8Array.of(tag), length(body.length), body);
};
const seq = (...items) => tlv(0x30, ...items);
/** DER sorts a SET OF by each element's encoding. */
const set = (...items) => tlv(0x31, ...[...items].sort(compareBytes));
const int = (n) => tlv(0x02, Uint8Array.of(n));
const octets = (bytes) => tlv(0x04, bytes);
const NULL = Uint8Array.of(0x05, 0x00);

function compareBytes(a, b) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
}

function oid(dotted) {
    const [a, b, ...rest] = dotted.split(".").map(Number);
    const bytes = [40 * a + b];
    for (const n of rest) {
        const chunk = [n & 0x7f];
        for (let v = n >>> 7; v > 0; v >>>= 7) chunk.unshift(0x80 | (v & 0x7f));
        bytes.push(...chunk);
    }
    return tlv(0x06, Uint8Array.from(bytes));
}

/** UTCTime, YYMMDDHHMMSSZ (CMS uses it for dates before 2050). */
function utcTime(date) {
    const two = (n) => String(n).padStart(2, "0");
    const text = `${two(date.getUTCFullYear() % 100)}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`;
    return tlv(0x17, encoder.encode(text));
}

/** One element at `at`: its tag, where its contents start and where it ends. */
function read(der, at) {
    const tag = der[at];
    let len = der[at + 1];
    let start = at + 2;
    if (len & 0x80) {
        const count = len & 0x7f;
        len = 0;
        for (let i = 0; i < count; i++) len = len * 256 + der[start + i];
        start += count;
    }
    return { tag, start, end: start + len };
}

/** The certificate's issuer and serial number, as DER, to name the signer. */
export function issuerAndSerial(certDer) {
    const cert = read(certDer, 0);
    const tbs = read(certDer, cert.start);
    let at = tbs.start;
    if (certDer[at] === 0xa0) at = read(certDer, at).end; // [0] version
    const serial = read(certDer, at);
    const algorithm = read(certDer, serial.end);
    const issuer = read(certDer, algorithm.end);
    return seq(certDer.subarray(algorithm.end, issuer.end), certDer.subarray(at, serial.end));
}

// ── Keys and certificates ─────────────────────────────────────────────────

/** The DER inside a PEM block (or the first block of a PEM bundle). */
export function pemToDer(pem, label) {
    const match = new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`).exec(pem ?? "");
    if (!match) return null;
    return Uint8Array.from(atob(match[1].replace(/\s+/g, "")), (c) => c.charCodeAt(0));
}

const RSA_ENCRYPTION = "1.2.840.113549.1.1.1";

/** PKCS #8 for Web Crypto, from a "PRIVATE KEY" or an older "RSA PRIVATE KEY" PEM. */
export function privateKeyDer(pem) {
    const pkcs8 = pemToDer(pem, "PRIVATE KEY");
    if (pkcs8) return pkcs8;
    const pkcs1 = pemToDer(pem, "RSA PRIVATE KEY");
    if (!pkcs1) throw new Error("the pass key isn't a PEM private key");
    return seq(int(0), seq(oid(RSA_ENCRYPTION), NULL), octets(pkcs1));
}

const keys = new Map();
async function signingKey(pem) {
    if (!keys.has(pem)) keys.set(pem, await crypto.subtle.importKey("pkcs8", privateKeyDer(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]));
    return keys.get(pem);
}

// ── The signature ─────────────────────────────────────────────────────────

const OID = {
    data: "1.2.840.113549.1.7.1",
    signedData: "1.2.840.113549.1.7.2",
    contentType: "1.2.840.113549.1.9.3",
    messageDigest: "1.2.840.113549.1.9.4",
    signingTime: "1.2.840.113549.1.9.5",
    sha256: "2.16.840.1.101.3.4.2.1",
};

/**
 * A detached CMS SignedData over `content` (SHA-256 with RSA), with the
 * content type, signing time and message digest as signed attributes.
 */
export async function signDetached(content, { certPem, keyPem, chainPem = [], now = new Date() }) {
    const cert = pemToDer(certPem, "CERTIFICATE");
    if (!cert) throw new Error("the pass certificate isn't a PEM certificate");
    const chain = chainPem.map((pem) => pemToDer(pem, "CERTIFICATE"));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", content));
    const attributes = [
        seq(oid(OID.contentType), set(oid(OID.data))),
        seq(oid(OID.signingTime), set(utcTime(now))),
        seq(oid(OID.messageDigest), set(octets(digest))),
    ];
    // The signature covers the attributes encoded as a SET; in the
    // SignerInfo the same bytes carry the [0] IMPLICIT tag instead.
    const signedAttributes = set(...attributes);
    const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await signingKey(keyPem), signedAttributes));
    const sha256 = seq(oid(OID.sha256), NULL);
    const signerInfo = seq(
        int(1),
        issuerAndSerial(cert),
        sha256,
        concat(Uint8Array.of(0xa0), signedAttributes.subarray(1)),
        seq(oid(RSA_ENCRYPTION), NULL),
        octets(signature),
    );
    const signedData = seq(int(1), set(sha256), seq(oid(OID.data)), tlv(0xa0, cert, ...chain), set(signerInfo));
    return seq(oid(OID.signedData), tlv(0xa0, signedData));
}

// ── The zip ───────────────────────────────────────────────────────────────

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});

export function crc32(bytes) {
    let c = 0xffffffff;
    for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

/** Little-endian fields: [value, bytes] pairs. */
function le(...fields) {
    const out = new Uint8Array(fields.reduce((n, [, size]) => n + size, 0));
    const view = new DataView(out.buffer);
    let at = 0;
    for (const [value, size] of fields) {
        if (size === 2) view.setUint16(at, value, true);
        else view.setUint32(at, value, true);
        at += size;
    }
    return out;
}

/** A zip of the files, stored without compression. 1 January 1980 for every date. */
export function zip(files) {
    const DOS_DATE = (0 << 9) | (1 << 5) | 1;
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const [name, data] of Object.entries(files)) {
        const nameBytes = encoder.encode(name);
        const crc = crc32(data);
        const common = [[20, 2], [0x0800, 2], [0, 2], [0, 2], [DOS_DATE, 2], [crc, 4], [data.length, 4], [data.length, 4], [nameBytes.length, 2], [0, 2]];
        const local = concat(le([0x04034b50, 4], ...common), nameBytes, data);
        centrals.push(concat(le([0x02014b50, 4], [20, 2], ...common, [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]), nameBytes));
        locals.push(local);
        offset += local.length;
    }
    const directory = concat(...centrals);
    const end = le([0x06054b50, 4], [0, 2], [0, 2], [centrals.length, 2], [centrals.length, 2], [directory.length, 4], [offset, 4], [0, 2]);
    return concat(...locals, directory, end);
}

// ── The pass ──────────────────────────────────────────────────────────────

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The .pkpass for these files (pass.json and images, as bytes or strings),
 * signed with the Pass Type ID certificate and key.
 */
export async function buildPkpass(files, { certPem, keyPem, chainPem, now }) {
    const bytes = Object.fromEntries(Object.entries(files).map(([name, data]) => [name, typeof data === "string" ? encoder.encode(data) : data]));
    const manifest = {};
    for (const [name, data] of Object.entries(bytes)) manifest[name] = hex(await crypto.subtle.digest("SHA-1", data));
    const manifestBytes = encoder.encode(JSON.stringify(manifest));
    const signature = await signDetached(manifestBytes, { certPem, keyPem, chainPem, now });
    return zip({ ...bytes, "manifest.json": manifestBytes, signature });
}
