/**
 * Makes the images inside the Apple Wallet pass and writes them, as base64,
 * to worker/apple-wallet-images.js (the Worker builds each pass on the fly
 * and has no file system). Run again after changing the logo:
 *
 *   node scripts/build-apple-wallet-images.ts
 *
 * - icon: the logo on white, square (lock screen and notifications), 29 pt.
 * - logo: the logo in a white circle, as on the web card, top left of the
 *   pass on the green background, 50 pt tall.
 * Each at 1x, 2x and 3x, as Apple asks.
 */

import { writeFile } from "node:fs/promises";
import sharp from "sharp";

const LOGO = "public/images/logo.png";
const OUT = "worker/apple-wallet-images.js";
const WHITE = { r: 255, g: 255, b: 255, alpha: 1 };
const CLEAR = { r: 0, g: 0, b: 0, alpha: 0 };

/** The logo, fitted inside a box of this size, on a transparent background. */
const fitted = (size: number) => sharp(LOGO).resize({ width: size, height: size, fit: "contain", background: CLEAR }).png().toBuffer();

async function icon(px: number) {
    const inner = Math.round(px * 0.86);
    const offset = Math.round((px - inner) / 2);
    return sharp({ create: { width: px, height: px, channels: 4, background: WHITE } })
        .composite([{ input: await fitted(inner), left: offset, top: offset }])
        .png({ compressionLevel: 9 })
        .toBuffer();
}

async function circleLogo(px: number) {
    const circle = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}"><circle cx="${px / 2}" cy="${px / 2}" r="${px / 2}" fill="#fff"/></svg>`);
    const inner = Math.round(px * 0.8);
    const offset = Math.round((px - inner) / 2);
    return sharp(circle)
        .composite([{ input: await fitted(inner), left: offset, top: offset }])
        .png({ compressionLevel: 9 })
        .toBuffer();
}

const images: Record<string, Buffer> = {
    "icon.png": await icon(29),
    "icon@2x.png": await icon(58),
    "icon@3x.png": await icon(87),
    "logo.png": await circleLogo(50),
    "logo@2x.png": await circleLogo(100),
    "logo@3x.png": await circleLogo(150),
};

const body = Object.entries(images)
    .map(([name, data]) => `    "${name}": "${data.toString("base64")}",`)
    .join("\n");
await writeFile(
    OUT,
    `// Made by scripts/build-apple-wallet-images.ts from ${LOGO}. Don't edit by hand.\n/** The Apple Wallet pass's images, base64 PNG by file name. */\nexport const PASS_IMAGES = {\n${body}\n};\n`,
);
console.log(`Wrote ${OUT}: ${Object.keys(images).join(", ")} (${Object.values(images).reduce((n, b) => n + b.length, 0)} bytes).`);
