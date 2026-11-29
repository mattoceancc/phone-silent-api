import { verify, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isProduction } from "./origins";

/** App Store bundle for the Phone Silent iOS app. */
export const APPLE_BUNDLE_ID = "com.phonesilent.app";

/**
 * Auto-renewing space subscriptions sold in the App Store.
 * Monthly is $39. Yearly is $300. Interval is derived from the product id.
 */
export const APPLE_SPACE_PRODUCTS = {
  "com.phonesilent.app.space.monthly": "month",
  "com.phonesilent.app.space.yearly": "year",
} as const;

export type AppleBillingInterval = (typeof APPLE_SPACE_PRODUCTS)[keyof typeof APPLE_SPACE_PRODUCTS];

/** SHA-256 fingerprint of Apple Root CA - G3, as Node's X509Certificate prints it. */
export const APPLE_ROOT_CA_G3_SHA256 =
  "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79";

/**
 * Leaf certificates that sign StoreKit 2 / App Store Server JWS payloads
 * carry this Apple extension. OID 1.2.840.113635.100.6.11.1.
 */
const APPLE_IAP_OID = Buffer.from([
  0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x06, 0x0b, 0x01,
]);

const CLOCK_SKEW_MS = 60_000;

const appleRoot = new X509Certificate(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "certs", "AppleRootCA-G3.pem"),
  ),
);

if (appleRoot.fingerprint256.toLowerCase() !== APPLE_ROOT_CA_G3_SHA256.toLowerCase()) {
  throw new Error("Bundled Apple Root CA - G3 does not match the pinned fingerprint");
}
if (!appleRoot.ca) {
  throw new Error("Bundled Apple Root CA - G3 is not a certificate authority");
}

export type AppleIapCode =
  | "invalid_jws"
  | "invalid_signature"
  | "invalid_chain"
  | "wrong_bundle"
  | "wrong_product"
  | "expired"
  | "revoked"
  | "environment";

export class AppleIapError extends Error {
  constructor(
    message: string,
    readonly code: AppleIapCode,
  ) {
    super(message);
    this.name = "AppleIapError";
  }
}

export type VerifiedAppleTransaction = {
  bundleId: string;
  productId: keyof typeof APPLE_SPACE_PRODUCTS;
  originalTransactionId: string;
  transactionId: string;
  environment: "Production" | "Sandbox" | "Xcode";
  interval: AppleBillingInterval;
  expiresAt: string | null;
  signedDate: number;
};

type VerificationOptions = {
  /** Extra trust anchors. Ignored when NODE_ENV is production. */
  additionalRoots: X509Certificate[];
  /** When null, Xcode follows APPLE_IAP_ALLOW_XCODE. Ignored in production. */
  allowXcode: boolean | null;
};

const verificationOptions: VerificationOptions = {
  additionalRoots: [],
  allowXcode: null,
};

/**
 * Test hook. Production always trusts only Apple Root CA - G3 and never
 * accepts Xcode receipts, even if this is called or APPLE_IAP_ALLOW_XCODE is set.
 */
export function setAppleIapVerificationOptions(
  options: { additionalRoots?: X509Certificate[]; allowXcode?: boolean } | null,
): void {
  if (isProduction()) return;
  if (!options) {
    verificationOptions.additionalRoots = [];
    verificationOptions.allowXcode = null;
    return;
  }
  verificationOptions.additionalRoots = options.additionalRoots ?? [];
  verificationOptions.allowXcode =
    options.allowXcode === undefined ? null : options.allowXcode;
}

function trustedRoots(): X509Certificate[] {
  if (isProduction()) return [appleRoot];
  return [appleRoot, ...verificationOptions.additionalRoots];
}

function xcodeAllowed(): boolean {
  if (isProduction()) return false;
  if (verificationOptions.allowXcode != null) return verificationOptions.allowXcode;
  return process.env.APPLE_IAP_ALLOW_XCODE === "1";
}

/** Production and Sandbox always. Xcode only outside production, and only when explicitly enabled. */
export function isAppleEnvironmentAccepted(environment: string): boolean {
  if (environment === "Production" || environment === "Sandbox") return true;
  if (environment === "Xcode") return xcodeAllowed();
  return false;
}

function invalidJws(): AppleIapError {
  return new AppleIapError("Check the App Store receipt.", "invalid_jws");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeBase64Url(segment: string): Buffer {
  if (!/^[-A-Za-z0-9_]+$/.test(segment)) throw invalidJws();
  const bytes = Buffer.from(segment, "base64url");
  if (bytes.length === 0) throw invalidJws();
  return bytes;
}

function decodeJson(segment: string): unknown {
  try {
    return JSON.parse(decodeBase64Url(segment).toString("utf8")) as unknown;
  } catch (err) {
    if (err instanceof AppleIapError) throw err;
    throw invalidJws();
  }
}

function certificateFromX5c(value: string): X509Certificate {
  if (typeof value !== "string" || value.length === 0 || value.length > 20_000) {
    throw new AppleIapError("The App Store certificate chain is invalid.", "invalid_chain");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new AppleIapError("The App Store certificate chain is invalid.", "invalid_chain");
  }
  try {
    return new X509Certificate(Buffer.from(value, "base64"));
  } catch {
    throw new AppleIapError("The App Store certificate chain is invalid.", "invalid_chain");
  }
}

function validAt(cert: X509Certificate, atMs: number): boolean {
  const from = Date.parse(cert.validFrom);
  const to = Date.parse(cert.validTo);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return false;
  return atMs >= from - CLOCK_SKEW_MS && atMs <= to + CLOCK_SKEW_MS;
}

function signedBy(child: X509Certificate, issuer: X509Certificate): boolean {
  try {
    return child.checkIssued(issuer) && child.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

function sameCert(a: X509Certificate, b: X509Certificate): boolean {
  return a.raw.equals(b.raw) || a.fingerprint256 === b.fingerprint256;
}

function chainAnchored(certs: X509Certificate[], atMs: number): boolean {
  if (certs.length < 2 || certs.length > 5) return false;
  if (certs[0].ca) return false;
  if (!certs[0].raw.includes(APPLE_IAP_OID)) return false;
  for (let i = 0; i < certs.length - 1; i += 1) {
    const issuer = certs[i + 1];
    if (!issuer.ca || !validAt(issuer, atMs) || !signedBy(certs[i], issuer)) return false;
  }
  const last = certs[certs.length - 1];
  return trustedRoots().some((root) => {
    if (!root.ca || !validAt(root, atMs)) return false;
    if (sameCert(last, root)) return true;
    return signedBy(last, root);
  });
}

function readId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) throw invalidJws();
  return value;
}

function readMillis(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalidJws();
  return value;
}

/**
 * Verify a StoreKit 2 signed transaction (the compact JWS from expo-iap).
 * Checks the ES256 signature against the leaf certificate, then the x5c
 * chain up to Apple Root CA - G3 (or a test root registered outside production).
 */
export function verifyAppleSignedTransaction(jws: string, now = Date.now()): VerifiedAppleTransaction {
  const parts = jws.trim().split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) throw invalidJws();
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const header = decodeJson(encodedHeader);
  const payload = decodeJson(encodedPayload);
  if (!isRecord(header) || !isRecord(payload)) throw invalidJws();
  if (header.crit != null) throw invalidJws();
  if (header.alg !== "ES256") {
    throw new AppleIapError("The App Store signature is invalid.", "invalid_signature");
  }
  if (!Array.isArray(header.x5c) || header.x5c.length < 2) {
    throw new AppleIapError("The App Store certificate chain is invalid.", "invalid_chain");
  }
  const certs = header.x5c.map((item) => {
    if (typeof item !== "string") {
      throw new AppleIapError("The App Store certificate chain is invalid.", "invalid_chain");
    }
    return certificateFromX5c(item);
  });
  const leaf = certs[0];
  const curve = leaf.publicKey.asymmetricKeyDetails?.namedCurve;
  if (
    leaf.publicKey.asymmetricKeyType !== "ec" ||
    (curve !== "prime256v1" && curve !== "P-256")
  ) {
    throw new AppleIapError("The App Store signature is invalid.", "invalid_signature");
  }
  const signature = decodeBase64Url(encodedSignature);
  if (signature.length !== 64) {
    throw new AppleIapError("The App Store signature is invalid.", "invalid_signature");
  }
  let signatureOk = false;
  try {
    signatureOk = verify(
      "sha256",
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      { key: leaf.publicKey, dsaEncoding: "ieee-p1363" },
      signature,
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    throw new AppleIapError("The App Store signature is invalid.", "invalid_signature");
  }

  const signedDate = readMillis(payload.signedDate);
  if (signedDate == null || signedDate > now + CLOCK_SKEW_MS) throw invalidJws();
  if (!validAt(leaf, signedDate) || !chainAnchored(certs, signedDate)) {
    throw new AppleIapError("The App Store certificate chain is invalid.", "invalid_chain");
  }

  if (payload.bundleId !== APPLE_BUNDLE_ID) {
    throw new AppleIapError("This purchase is for a different app.", "wrong_bundle");
  }
  const environment = payload.environment;
  if (
    environment !== "Production" &&
    environment !== "Sandbox" &&
    environment !== "Xcode"
  ) {
    throw new AppleIapError("This App Store environment is not accepted.", "environment");
  }
  if (!isAppleEnvironmentAccepted(environment)) {
    throw new AppleIapError("This App Store environment is not accepted.", "environment");
  }
  if (payload.type !== "Auto-Renewable Subscription") {
    throw new AppleIapError(
      "This purchase is not a Phone Silent space subscription.",
      "wrong_product",
    );
  }
  const productId = payload.productId;
  if (typeof productId !== "string" || !(productId in APPLE_SPACE_PRODUCTS)) {
    throw new AppleIapError(
      "This purchase is not a Phone Silent space subscription.",
      "wrong_product",
    );
  }
  const interval = APPLE_SPACE_PRODUCTS[productId as keyof typeof APPLE_SPACE_PRODUCTS];
  if (payload.revocationDate != null) {
    throw new AppleIapError("This subscription was revoked.", "revoked");
  }
  const expiresMs = readMillis(payload.expiresDate);
  if (expiresMs != null && expiresMs <= now) {
    throw new AppleIapError("This subscription has expired.", "expired");
  }

  return {
    bundleId: APPLE_BUNDLE_ID,
    productId: productId as keyof typeof APPLE_SPACE_PRODUCTS,
    originalTransactionId: readId(payload.originalTransactionId),
    transactionId: readId(payload.transactionId),
    environment,
    interval,
    expiresAt: expiresMs == null ? null : new Date(expiresMs).toISOString(),
    signedDate,
  };
}
