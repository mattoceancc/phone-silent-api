import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { sign, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

process.env.DATABASE_PATH = path.join(mkdtempSync(path.join(tmpdir(), "ps-apple-db-")), "t.sqlite");
process.env.NODE_ENV = "test";
process.env.WEB_ORIGIN = "http://127.0.0.1:43123";
delete process.env.RESEND_API_KEY;
delete process.env.SITE_ADMIN_EMAILS;
delete process.env.APPLE_IAP_ALLOW_XCODE;

const OPENSSL_CNF = `
[req]
distinguished_name = dn
prompt = no
[dn]
CN = unused
[v3_ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[v3_intermediate]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always,issuer
[v3_leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always,issuer
1.2.840.113635.100.6.11.1 = ASN1:NULL
[v3_leaf_plain]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always,issuer
`;

type Chain = {
  root: X509Certificate;
  intermediate: X509Certificate;
  leaf: X509Certificate;
  leafKey: string;
  plainLeaf: X509Certificate;
  plainLeafKey: string;
};

function generateChain(): Chain {
  const dir = mkdtempSync(path.join(tmpdir(), "ps-apple-ca-"));
  writeFileSync(path.join(dir, "openssl.cnf"), OPENSSL_CNF);
  const run = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "root.key"]);
  run([
    "req", "-new", "-x509", "-key", "root.key", "-sha256", "-days", "3650",
    "-subj", "/CN=Test Apple Root CA G3/O=Phone Silent Test",
    "-config", "openssl.cnf", "-extensions", "v3_ca", "-out", "root.pem",
  ]);
  run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "inter.key"]);
  run([
    "req", "-new", "-key", "inter.key", "-sha256",
    "-subj", "/CN=Test Apple Intermediate/O=Phone Silent Test",
    "-out", "inter.csr",
  ]);
  run([
    "x509", "-req", "-in", "inter.csr", "-CA", "root.pem", "-CAkey", "root.key",
    "-sha256", "-days", "3650", "-set_serial", "2",
    "-extfile", "openssl.cnf", "-extensions", "v3_intermediate", "-out", "inter.pem",
  ]);
  const issueLeaf = (name: string, ext: string, serial: string) => {
    run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${name}.key`]);
    run([
      "req", "-new", "-key", `${name}.key`, "-sha256",
      "-subj", `/CN=Test ${name}/O=Phone Silent Test`,
      "-out", `${name}.csr`,
    ]);
    run([
      "x509", "-req", "-in", `${name}.csr`, "-CA", "inter.pem", "-CAkey", "inter.key",
      "-sha256", "-days", "3650", "-set_serial", serial,
      "-extfile", "openssl.cnf", "-extensions", ext, "-out", `${name}.pem`,
    ]);
  };
  issueLeaf("leaf", "v3_leaf", "3");
  issueLeaf("plain", "v3_leaf_plain", "4");
  const pem = (file: string) => readFileSync(path.join(dir, file));
  return {
    root: new X509Certificate(pem("root.pem")),
    intermediate: new X509Certificate(pem("inter.pem")),
    leaf: new X509Certificate(pem("leaf.pem")),
    leafKey: pem("leaf.key").toString("utf8"),
    plainLeaf: new X509Certificate(pem("plain.pem")),
    plainLeafKey: pem("plain.key").toString("utf8"),
  };
}

const chain = generateChain();

const { app } = await import("./index");
const { db } = await import("./db");
const {
  APPLE_ROOT_CA_G3_SHA256,
  AppleIapError,
  isAppleEnvironmentAccepted,
  setAppleIapVerificationOptions,
  verifyAppleSignedTransaction,
} = await import("./apple-iap");

function trustTestRoot() {
  setAppleIapVerificationOptions({ additionalRoots: [chain.root] });
}

trustTestRoot();

type Json = Record<string, unknown>;

function basePayload(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    transactionId: "2000000123456789",
    originalTransactionId: "2000000123456789",
    bundleId: "com.phonesilent.app",
    productId: "com.phonesilent.app.space.monthly",
    purchaseDate: now,
    originalPurchaseDate: now,
    expiresDate: now + 30 * 24 * 60 * 60 * 1000,
    quantity: 1,
    type: "Auto-Renewable Subscription",
    inAppOwnershipType: "PURCHASED",
    signedDate: now,
    environment: "Sandbox",
    ...overrides,
  };
}

function signJws(
  payload: Record<string, unknown>,
  opts: { keyPem?: string; certs?: X509Certificate[]; alg?: string } = {},
) {
  const certs = opts.certs ?? [chain.leaf, chain.intermediate];
  const header = {
    alg: opts.alg ?? "ES256",
    x5c: certs.map((cert) => cert.raw.toString("base64")),
  };
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const input = `${encodedHeader}.${encodedPayload}`;
  const signature = sign("sha256", Buffer.from(input), {
    key: opts.keyPem ?? chain.leafKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${input}.${Buffer.from(signature).toString("base64url")}`;
}

function tamperSignature(jws: string) {
  const parts = jws.split(".");
  const signature = Buffer.from(parts[2], "base64url");
  signature[0] ^= 0xff;
  parts[2] = signature.toString("base64url");
  return parts.join(".");
}

function assertCode(run: () => void, code: string) {
  assert.throws(run, (err: unknown) => {
    assert.ok(err instanceof AppleIapError, err instanceof Error ? err.message : String(err));
    assert.equal(err.code, code);
    return true;
  });
}

async function call(
  pathname: string,
  opts: { method?: string; token?: string; body?: unknown; ip?: string } = {},
) {
  const response = await app.request(pathname, {
    method: opts.method ?? "GET",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": opts.ip ?? "203.0.113.10",
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const data = (await response.json()) as Json;
  return { status: response.status, data };
}

let ownerN = 0;

async function owner(verified = true) {
  ownerN += 1;
  const registered = await call("/auth/register", {
    method: "POST",
    ip: `203.0.113.${ownerN}`,
    body: {
      email: `apple-${ownerN}@example.com`,
      firstName: "Ada",
      lastName: "Owner",
      password: "correcthorsebattery",
    },
  });
  assert.equal(registered.status, 200, JSON.stringify(registered.data));
  const admin = registered.data.admin as Json;
  if (verified) {
    db.prepare(`UPDATE admins SET email_verified_at = ? WHERE id = ?`).run(
      new Date().toISOString(),
      String(admin.id),
    );
  }
  return { token: String(registered.data.token), id: String(admin.id) };
}

async function space(token: string) {
  ownerN += 1;
  const lat = 30 + ownerN;
  const created = await call("/admin/venues", {
    method: "POST",
    token,
    body: {
      name: `Chapel ${ownerN}`,
      address: `${ownerN} Main St, Austin, TX`,
      lat,
      lng: -97.74,
      timezone: "America/Chicago",
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return created.data.venue as Json;
}

function billingRow(venueId: string) {
  return db
    .prepare(
      `SELECT plan, billing_interval, billing_provider, apple_original_transaction_id,
              apple_product_id, apple_expires_at, apple_environment
       FROM venues WHERE id = ?`,
    )
    .get(venueId) as {
    plan: string;
    billing_interval: string | null;
    billing_provider: string | null;
    apple_original_transaction_id: string | null;
    apple_product_id: string | null;
    apple_expires_at: string | null;
    apple_environment: string | null;
  };
}

describe("Apple StoreKit 2 verification", { concurrency: 1 }, () => {
  test("pins Apple Root CA - G3", () => {
    assert.equal(
      APPLE_ROOT_CA_G3_SHA256,
      "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79",
    );
  });

  test("accepts a signed Sandbox monthly transaction, including a chain that embeds the root", () => {
    const verified = verifyAppleSignedTransaction(signJws(basePayload()));
    assert.equal(verified.productId, "com.phonesilent.app.space.monthly");
    assert.equal(verified.interval, "month");
    assert.equal(verified.environment, "Sandbox");
    assert.equal(verified.bundleId, "com.phonesilent.app");
    const withRoot = verifyAppleSignedTransaction(
      signJws(basePayload({ originalTransactionId: "root-in-chain", transactionId: "root-in-chain" }), {
        certs: [chain.leaf, chain.intermediate, chain.root],
      }),
    );
    assert.equal(withRoot.originalTransactionId, "root-in-chain");
  });

  test("rejects a bad signature, a non-ES256 alg, a missing App Store OID, and an untrusted chain", () => {
    assertCode(() => verifyAppleSignedTransaction(tamperSignature(signJws(basePayload()))), "invalid_signature");
    assertCode(
      () => verifyAppleSignedTransaction(signJws(basePayload(), { alg: "none" })),
      "invalid_signature",
    );
    assertCode(() => verifyAppleSignedTransaction("not-a-jws"), "invalid_jws");
    assertCode(
      () =>
        verifyAppleSignedTransaction(
          signJws(basePayload(), { keyPem: chain.plainLeafKey, certs: [chain.plainLeaf, chain.intermediate] }),
        ),
      "invalid_chain",
    );
    setAppleIapVerificationOptions({ additionalRoots: [] });
    try {
      assertCode(() => verifyAppleSignedTransaction(signJws(basePayload())), "invalid_chain");
    } finally {
      trustTestRoot();
    }
  });

  test("rejects the wrong bundle, wrong product, expiry, and revocation", () => {
    assertCode(
      () => verifyAppleSignedTransaction(signJws(basePayload({ bundleId: "com.example.other" }))),
      "wrong_bundle",
    );
    assertCode(
      () => verifyAppleSignedTransaction(signJws(basePayload({ productId: "com.phonesilent.app.tip" }))),
      "wrong_product",
    );
    assertCode(
      () => verifyAppleSignedTransaction(signJws(basePayload({ expiresDate: Date.now() - 1000 }))),
      "expired",
    );
    assertCode(
      () => verifyAppleSignedTransaction(signJws(basePayload({ revocationDate: Date.now() - 1000 }))),
      "revoked",
    );
    const openEnded = verifyAppleSignedTransaction(
      signJws(basePayload({ expiresDate: undefined })),
    );
    assert.equal(openEnded.expiresAt, null);
  });

  test("accepts Xcode only when explicitly enabled, and never in production", () => {
    const xcode = signJws(basePayload({ environment: "Xcode" }));
    assert.equal(isAppleEnvironmentAccepted("Sandbox"), true);
    assert.equal(isAppleEnvironmentAccepted("Production"), true);
    assert.equal(isAppleEnvironmentAccepted("Xcode"), false);
    assertCode(() => verifyAppleSignedTransaction(xcode), "environment");

    process.env.APPLE_IAP_ALLOW_XCODE = "1";
    try {
      assert.equal(isAppleEnvironmentAccepted("Xcode"), true);
      const verified = verifyAppleSignedTransaction(xcode);
      assert.equal(verified.environment, "Xcode");
      const previous = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        assert.equal(isAppleEnvironmentAccepted("Xcode"), false);
        assert.equal(isAppleEnvironmentAccepted("Sandbox"), true);
        assertCode(() => verifyAppleSignedTransaction(signJws(basePayload())), "invalid_chain");
        assertCode(() => verifyAppleSignedTransaction(xcode), "invalid_chain");
      } finally {
        process.env.NODE_ENV = previous;
      }
    } finally {
      delete process.env.APPLE_IAP_ALLOW_XCODE;
    }
  });

  test("requires a signed-in verified owner of the space", async () => {
    assert.equal((await call("/admin/venues/ven_missing/iap/apple/verify", { method: "POST", body: { jws: "x" } })).status, 401);

    const unverified = await owner(false);
    const hidden = await space(unverified.token);
    const blocked = await call(`/admin/venues/${String(hidden.id)}/iap/apple/verify`, {
      method: "POST",
      token: unverified.token,
      body: { jws: "not-a-jws" },
    });
    assert.equal(blocked.status, 403);
    assert.equal(billingRow(String(hidden.id)).plan, "free");

    const ada = await owner();
    const chapel = await space(ada.token);
    const stranger = await owner();
    const missing = await call(`/admin/venues/${String(chapel.id)}/iap/apple/verify`, {
      method: "POST",
      token: stranger.token,
      body: { jws: signJws(basePayload()) },
    });
    assert.equal(missing.status, 404);
    const badBody = await call(`/admin/venues/${String(chapel.id)}/iap/apple/verify`, {
      method: "POST",
      token: ada.token,
      body: {},
    });
    assert.equal(badBody.status, 400);
    assert.equal(badBody.data.code, "invalid_jws");
  });

  test("marks the space paid from a monthly Sandbox receipt and restores it idempotently", async () => {
    const ada = await owner();
    const chapel = await space(ada.token);
    const expiresDate = Date.now() + 30 * 24 * 60 * 60 * 1000;
    const jws = signJws(
      basePayload({
        transactionId: "tx-monthly-1",
        originalTransactionId: "orig-monthly-1",
        expiresDate,
      }),
    );
    const first = await call(`/admin/venues/${String(chapel.id)}/iap/apple/verify`, {
      method: "POST",
      token: ada.token,
      body: { jws },
    });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    const venue = first.data.venue as Json;
    const billing = first.data.billing as Json;
    assert.equal(venue.plan, "paid");
    assert.equal(venue.billingInterval, "month");
    assert.equal(billing.provider, "apple");
    assert.equal(billing.productId, "com.phonesilent.app.space.monthly");
    assert.equal(billing.interval, "month");
    assert.equal(billing.environment, "Sandbox");
    assert.equal(billing.originalTransactionId, "orig-monthly-1");
    assert.equal(billing.transactionId, "tx-monthly-1");
    assert.equal(billing.expiresAt, new Date(expiresDate).toISOString());
    assert.equal(billing.restored, false);
    const row = billingRow(String(chapel.id));
    assert.equal(row.plan, "paid");
    assert.equal(row.billing_interval, "month");
    assert.equal(row.billing_provider, "apple");
    assert.equal(row.apple_original_transaction_id, "orig-monthly-1");
    assert.equal(row.apple_product_id, "com.phonesilent.app.space.monthly");
    assert.equal(row.apple_expires_at, new Date(expiresDate).toISOString());
    assert.equal(row.apple_environment, "Sandbox");

    const again = await call(`/admin/venues/${String(chapel.id)}/iap/apple/verify`, {
      method: "POST",
      token: ada.token,
      body: { jws },
    });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.equal((again.data.billing as Json).restored, true);
    assert.equal((again.data.venue as Json).plan, "paid");
    assert.equal((again.data.venue as Json).billingInterval, "month");
    assert.equal(billingRow(String(chapel.id)).apple_original_transaction_id, "orig-monthly-1");
  });

  test("rejects invalid signatures and bad claims on the endpoint without upgrading", async () => {
    const ada = await owner();
    const chapel = await space(ada.token);
    const cases: { jws: string; code: string }[] = [
      { jws: tamperSignature(signJws(basePayload({ originalTransactionId: "sig", transactionId: "sig" }))), code: "invalid_signature" },
      { jws: signJws(basePayload({ bundleId: "com.example.other", originalTransactionId: "bundle", transactionId: "bundle" })), code: "wrong_bundle" },
      { jws: signJws(basePayload({ productId: "com.phonesilent.app.tip", originalTransactionId: "product", transactionId: "product" })), code: "wrong_product" },
      { jws: signJws(basePayload({ expiresDate: Date.now() - 5_000, originalTransactionId: "expired", transactionId: "expired" })), code: "expired" },
      { jws: signJws(basePayload({ revocationDate: Date.now() - 5_000, originalTransactionId: "revoked", transactionId: "revoked" })), code: "revoked" },
    ];
    for (const item of cases) {
      const response = await call(`/admin/venues/${String(chapel.id)}/iap/apple/verify`, {
        method: "POST",
        token: ada.token,
        body: { jws: item.jws },
      });
      assert.equal(response.status, 400, JSON.stringify(response.data));
      assert.equal(response.data.code, item.code);
    }
    assert.equal(billingRow(String(chapel.id)).plan, "free");
    assert.equal(billingRow(String(chapel.id)).billing_provider, null);
  });

  test("a yearly Production receipt sets interval year, and the same original transaction cannot unlock a second space", async () => {
    const ada = await owner();
    const chapel = await space(ada.token);
    const expiresDate = Date.now() + 365 * 24 * 60 * 60 * 1000;
    const jws = signJws(
      basePayload({
        productId: "com.phonesilent.app.space.yearly",
        environment: "Production",
        transactionId: "tx-year-1",
        originalTransactionId: "orig-year-1",
        expiresDate,
      }),
    );
    const paid = await call(`/admin/venues/${String(chapel.id)}/iap/apple/verify`, {
      method: "POST",
      token: ada.token,
      body: { jws },
    });
    assert.equal(paid.status, 200, JSON.stringify(paid.data));
    assert.equal((paid.data.venue as Json).billingInterval, "year");
    assert.equal((paid.data.billing as Json).interval, "year");
    assert.equal((paid.data.billing as Json).environment, "Production");
    assert.equal(billingRow(String(chapel.id)).apple_environment, "Production");
    assert.equal(billingRow(String(chapel.id)).apple_product_id, "com.phonesilent.app.space.yearly");

    const other = await owner();
    const second = await space(other.token);
    const conflict = await call(`/admin/venues/${String(second.id)}/iap/apple/verify`, {
      method: "POST",
      token: other.token,
      body: { jws },
    });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.data));
    assert.equal(conflict.data.code, "in_use");
    assert.equal(billingRow(String(second.id)).plan, "free");
    assert.equal(billingRow(String(chapel.id)).plan, "paid");
  });

  test("Xcode receipts are refused on the endpoint until the dev flag is set", async () => {
    const ada = await owner();
    const chapel = await space(ada.token);
    const jws = signJws(
      basePayload({
        environment: "Xcode",
        transactionId: "tx-xcode-1",
        originalTransactionId: "orig-xcode-1",
      }),
    );
    const refused = await call(`/admin/venues/${String(chapel.id)}/iap/apple/verify`, {
      method: "POST",
      token: ada.token,
      body: { jws },
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.data.code, "environment");
    assert.equal(billingRow(String(chapel.id)).plan, "free");

    process.env.APPLE_IAP_ALLOW_XCODE = "1";
    try {
      const allowed = await call(`/admin/venues/${String(chapel.id)}/iap/apple/verify`, {
        method: "POST",
        token: ada.token,
        body: { jws },
      });
      assert.equal(allowed.status, 200, JSON.stringify(allowed.data));
      assert.equal((allowed.data.billing as Json).environment, "Xcode");
      assert.equal(billingRow(String(chapel.id)).apple_environment, "Xcode");
      assert.equal(billingRow(String(chapel.id)).plan, "paid");
    } finally {
      delete process.env.APPLE_IAP_ALLOW_XCODE;
    }
  });
});
