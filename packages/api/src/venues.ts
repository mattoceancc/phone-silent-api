import type { Coordinates, DayOfWeek, QuietWindow, Schedule } from "@phone-silent/shared";
import {
  coveringCircle,
  evaluateSilence,
  FREE_RADIUS_METERS,
  FREE_SPACE_LIMIT,
  reasonCopy,
} from "@phone-silent/shared";
import { db, id, nowIso, touchVenue } from "./db";
import { evaluateSpaceClaim, SpaceClaimedError } from "./space-claim";

export type SpacePlan = "free" | "paid";

export type VenueRow = {
  id: string;
  owner_id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  radius_meters: number;
  timezone: string;
  join_code: string;
  active: number;
  created_at: string;
  plan: string;
  polygon: string | null;
  logo_data: string | null;
  billing_interval: string | null;
  billing_provider: string | null;
  apple_original_transaction_id: string | null;
  apple_product_id: string | null;
  apple_expires_at: string | null;
  apple_environment: string | null;
  activate_on_verify: number;
  claim_released: number;
  comped_at?: string | null;
  comped_by?: string | null;
};

/** True when the owning account has been comped the paid tier by a super-admin. */
export function ownerComped(ownerId: string): boolean {
  const row = db.prepare(`SELECT comped_at FROM admins WHERE id = ?`).get(ownerId) as
    | { comped_at: string | null }
    | undefined;
  return Boolean(row?.comped_at);
}

/** Comped spaces get paid features but are never stored as plan = 'paid'. */
export function isComped(row: Pick<VenueRow, "owner_id" | "comped_at">): boolean {
  return Boolean(row.comped_at) || ownerComped(row.owner_id);
}

/** True when the account is paid or comped: comped owner, or any paid/comped space. */
export function accountHasPaidTier(ownerId: string): boolean {
  if (ownerComped(ownerId)) return true;
  const rows = db
    .prepare(`SELECT plan, owner_id, comped_at FROM venues WHERE owner_id = ?`)
    .all(ownerId) as Pick<VenueRow, "plan" | "owner_id" | "comped_at">[];
  return rows.some((row) => hasPaidTier(row));
}

export function hasPaidTier(row: Pick<VenueRow, "plan" | "owner_id" | "comped_at">): boolean {
  return row.plan === "paid" || isComped(row);
}

export type PublicVenue = {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  radiusMeters: number;
  timezone: string;
  joinCode: string;
  active: boolean;
  createdAt: string;
  windows: QuietWindow[];
  plan: SpacePlan;
  alwaysOn: boolean;
  polygon: Coordinates[] | null;
  hasLogo: boolean;
  billingInterval: "month" | "year" | null;
  /** Admin who registered the space and manages its settings. Stored as owner_id. */
  accountManagerId: string;
  /** Paid features granted free by a super-admin (not a paying customer). */
  comped: boolean;
};

function parsePolygon(raw: string | null): Coordinates[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Coordinates[];
    return Array.isArray(parsed) && parsed.length >= 3 ? parsed : null;
  } catch {
    return null;
  }
}

export function windowsFor(venueId: string): QuietWindow[] {
  const rows = db
    .prepare(`SELECT days, start, end FROM quiet_windows WHERE venue_id = ?`)
    .all(venueId) as { days: string; start: string; end: string }[];
  return rows.map((row) => ({
    days: JSON.parse(row.days) as DayOfWeek[],
    start: row.start,
    end: row.end,
  }));
}

export function toPublic(row: VenueRow): PublicVenue {
  const plan: SpacePlan = hasPaidTier(row) ? "paid" : "free";
  const windows = plan === "paid" ? windowsFor(row.id) : [];
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    radiusMeters: row.radius_meters,
    timezone: row.timezone,
    joinCode: row.join_code,
    active: row.active === 1,
    createdAt: row.created_at,
    windows,
    plan,
    // Free spaces are always quiet. A paid space stays quiet at all hours
    // until the account manager sets quiet hours.
    alwaysOn: plan === "free" || windows.length === 0,
    polygon: plan === "paid" ? parsePolygon(row.polygon) : null,
    hasLogo: plan === "paid" && Boolean(row.logo_data),
    billingInterval:
      row.billing_interval === "year" || row.billing_interval === "month"
        ? row.billing_interval
        : null,
    accountManagerId: row.owner_id,
    comped: row.plan !== "paid" && isComped(row),
  };
}

export function getVenue(venueId: string): PublicVenue | null {
  const row = db.prepare(`SELECT * FROM venues WHERE id = ?`).get(venueId) as
    | VenueRow
    | undefined;
  return row ? toPublic(row) : null;
}

export function getVenueRow(venueId: string): VenueRow | undefined {
  return db.prepare(`SELECT * FROM venues WHERE id = ?`).get(venueId) as
    | VenueRow
    | undefined;
}

export function getVenueByCode(code: string): PublicVenue | null {
  const row = db
    .prepare(`SELECT * FROM venues WHERE join_code = ?`)
    .get(code.toUpperCase().trim()) as VenueRow | undefined;
  return row ? toPublic(row) : null;
}

export function listVenuesForOwner(ownerId: string): PublicVenue[] {
  const rows = db
    .prepare(`SELECT * FROM venues WHERE owner_id = ? ORDER BY created_at DESC`)
    .all(ownerId) as VenueRow[];
  return rows.map(toPublic);
}

export function countFreeSpaces(ownerId: string): number {
  // Comped accounts are treated as paid: no free-space limit.
  if (ownerComped(ownerId)) return 0;
  return freeSpaceCount(ownerId);
}

function freeSpaceCount(ownerId: string, exceptVenueId?: string): number {
  const row = exceptVenueId
    ? (db
        .prepare(
          `SELECT COUNT(*) AS n FROM venues WHERE owner_id = ? AND plan = 'free' AND comped_at IS NULL AND id != ?`,
        )
        .get(ownerId, exceptVenueId) as { n: number | bigint })
    : (db
        .prepare(`SELECT COUNT(*) AS n FROM venues WHERE owner_id = ? AND plan = 'free' AND comped_at IS NULL`)
        .get(ownerId) as { n: number | bigint });
  return Number(row.n);
}

export function listPublicVenues(): PublicVenue[] {
  const rows = db
    .prepare(`SELECT * FROM venues WHERE active = 1 ORDER BY name ASC`)
    .all() as VenueRow[];
  return rows.map(toPublic);
}

export function nearbyVenues(lat: number, lng: number, limit = 25): PublicVenue[] {
  const venues = listPublicVenues();
  return venues
    .map((venue) => ({
      venue,
      distance: evaluateSilence({
        geofence: {
          lat: venue.lat,
          lng: venue.lng,
          radiusMeters: venue.radiusMeters,
          polygon: venue.polygon ?? undefined,
        },
        schedule: scheduleOf(venue),
        now: new Date(),
        location: { lat, lng },
        venueActive: venue.active,
      }).distanceMeters,
    }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, limit)
    .map((item) => item.venue);
}

export function replaceWindows(venueId: string, windows: QuietWindow[]): void {
  db.prepare(`DELETE FROM quiet_windows WHERE venue_id = ?`).run(venueId);
  const insert = db.prepare(
    `INSERT INTO quiet_windows (id, venue_id, days, start, end) VALUES (?, ?, ?, ?, ?)`,
  );
  for (const window of windows) {
    insert.run(id("win"), venueId, JSON.stringify(window.days), window.start, window.end);
  }
}

export function createVenue(input: {
  ownerId: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  timezone: string;
  joinCode: string;
  active: boolean;
  plan?: SpacePlan;
  billingInterval?: "month" | "year" | null;
  radiusMeters?: number;
  windows?: QuietWindow[];
  polygon?: Coordinates[] | null;
  logoData?: string | null;
  activateOnVerify?: boolean;
}): PublicVenue {
  const claim = evaluateSpaceClaim({
    ownerId: input.ownerId,
    lat: input.lat,
    lng: input.lng,
    address: input.address,
    adoptReleased: true,
  });
  if (claim.kind === "blocked") {
    throw new SpaceClaimedError(claim.ownerEmail, claim.supportUrl, claim.venueId);
  }
  const storedPlan: SpacePlan = input.plan === "paid" ? "paid" : "free";
  const plan: SpacePlan = storedPlan === "paid" || ownerComped(input.ownerId) ? "paid" : "free";
  const exceptVenueId = claim.kind === "takeover" ? claim.venueId : undefined;
  if (plan === "free" && freeSpaceCount(input.ownerId, exceptVenueId) >= FREE_SPACE_LIMIT) {
    throw new Error(
      `Free facilities can have ${FREE_SPACE_LIMIT} space. Additional spaces are paid — $39/mo or $390/yr per space.`,
    );
  }
  const radius = plan === "free" ? FREE_RADIUS_METERS : (input.radiusMeters ?? FREE_RADIUS_METERS);
  const polygon = plan === "paid" && input.polygon ? JSON.stringify(input.polygon) : null;
  const billingInterval = storedPlan === "paid" ? (input.billingInterval ?? "month") : null;
  const logo = plan === "paid" ? (input.logoData ?? null) : null;
  const active = input.active ? 1 : 0;
  const activateOnVerify = input.activateOnVerify ? 1 : 0;
  if (claim.kind === "takeover") {
    db.prepare(
      `UPDATE venues SET
        owner_id = ?, name = ?, address = ?, lat = ?, lng = ?, radius_meters = ?,
        timezone = ?, join_code = ?, active = ?, plan = ?, polygon = ?,
        billing_interval = ?, logo_data = ?, activate_on_verify = ?, claim_released = 0,
        comped_at = NULL, comped_by = NULL,
        billing_provider = NULL, apple_original_transaction_id = NULL,
        apple_product_id = NULL, apple_expires_at = NULL, apple_environment = NULL
       WHERE id = ?`,
    ).run(
      input.ownerId,
      input.name,
      input.address,
      input.lat,
      input.lng,
      radius,
      input.timezone,
      input.joinCode.toUpperCase(),
      active,
      storedPlan,
      polygon,
      billingInterval,
      logo,
      activateOnVerify,
      claim.venueId,
    );
    if (plan === "paid" && input.windows?.length) {
      replaceWindows(claim.venueId, input.windows);
    } else {
      db.prepare(`DELETE FROM quiet_windows WHERE venue_id = ?`).run(claim.venueId);
    }
    touchVenue(claim.venueId);
    return getVenue(claim.venueId)!;
  }
  const venueId = id("ven");
  db.prepare(
    `INSERT INTO venues
      (id, owner_id, name, address, lat, lng, radius_meters, timezone, join_code, active, created_at, plan, polygon, billing_interval, logo_data, activate_on_verify)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    venueId,
    input.ownerId,
    input.name,
    input.address,
    input.lat,
    input.lng,
    radius,
    input.timezone,
    input.joinCode.toUpperCase(),
    active,
    nowIso(),
    storedPlan,
    polygon,
    billingInterval,
    logo,
    activateOnVerify,
  );
  if (plan === "paid" && input.windows?.length) {
    replaceWindows(venueId, input.windows);
  }
  touchVenue(venueId);
  return getVenue(venueId)!;
}

export function updateVenue(
  venueId: string,
  patch: Partial<{
    name: string;
    address: string;
    lat: number;
    lng: number;
    radiusMeters: number;
    timezone: string;
    joinCode: string;
    active: boolean;
    windows: QuietWindow[];
    polygon: Coordinates[] | null;
    logoData: string | null;
  }>,
): PublicVenue | null {
  const current = getVenueRow(venueId);
  if (!current) return null;
  const plan: SpacePlan = hasPaidTier(current) ? "paid" : "free";
  const nextRadius =
    plan === "free" ? FREE_RADIUS_METERS : (patch.radiusMeters ?? current.radius_meters);
  const nextPolygon =
    plan === "free"
      ? null
      : patch.polygon === undefined
        ? current.polygon
        : patch.polygon
          ? JSON.stringify(patch.polygon)
          : null;
  db.prepare(
    `UPDATE venues SET
      name = ?, address = ?, lat = ?, lng = ?, radius_meters = ?,
      timezone = ?, join_code = ?, active = ?, polygon = ?
     WHERE id = ?`,
  ).run(
    patch.name ?? current.name,
    patch.address ?? current.address,
    patch.lat ?? current.lat,
    patch.lng ?? current.lng,
    nextRadius,
    patch.timezone ?? current.timezone,
    (patch.joinCode ?? current.join_code).toUpperCase(),
    patch.active === undefined ? current.active : patch.active ? 1 : 0,
    nextPolygon,
    venueId,
  );
  if (plan === "paid" && patch.windows) replaceWindows(venueId, patch.windows);
  if (plan === "free") replaceWindows(venueId, []);
  if (plan === "paid" && patch.logoData !== undefined) {
    db.prepare(`UPDATE venues SET logo_data = ? WHERE id = ?`).run(patch.logoData, venueId);
  }
  touchVenue(venueId);
  return getVenue(venueId);
}

export function markPaid(venueId: string, interval: "month" | "year"): PublicVenue | null {
  db.prepare(
    `UPDATE venues SET plan = 'paid', billing_interval = ? WHERE id = ?`,
  ).run(interval, venueId);
  touchVenue(venueId);
  return getVenue(venueId);
}

export class AppleSubscriptionInUseError extends Error {
  readonly code = "in_use" as const;
  constructor() {
    super("That Apple subscription is already linked to another space.");
    this.name = "AppleSubscriptionInUseError";
  }
}

function isUniqueConstraint(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.message.includes("UNIQUE constraint failed")) return true;
  return (err as { errcode?: number }).errcode === 19;
}

/** Mark a space paid from a verified Apple subscription. Same original transaction id on this space is a restore. */
export function applyAppleSubscription(
  venueId: string,
  input: {
    interval: "month" | "year";
    originalTransactionId: string;
    productId: string;
    expiresAt: string | null;
    environment: string;
  },
): { venue: PublicVenue; restored: boolean } | null {
  const current = getVenueRow(venueId);
  if (!current) return null;
  const restored =
    current.billing_provider === "apple" &&
    current.apple_original_transaction_id === input.originalTransactionId;
  try {
    const result = db
      .prepare(
        `UPDATE venues SET
          plan = 'paid',
          billing_interval = ?,
          billing_provider = 'apple',
          apple_original_transaction_id = ?,
          apple_product_id = ?,
          apple_expires_at = ?,
          apple_environment = ?
         WHERE id = ?`,
      )
      .run(
        input.interval,
        input.originalTransactionId,
        input.productId,
        input.expiresAt,
        input.environment,
        venueId,
      );
    if (Number(result.changes) !== 1) return null;
  } catch (err) {
    if (isUniqueConstraint(err)) throw new AppleSubscriptionInUseError();
    throw err;
  }
  touchVenue(venueId);
  const venue = getVenue(venueId);
  if (!venue) return null;
  return { venue, restored };
}

export function applyWalkFence(venueId: string, points: Coordinates[]): PublicVenue | null {
  const current = getVenueRow(venueId);
  if (!current) return null;
  if (!hasPaidTier(current)) {
    throw new Error("Walk-to-set fence is a paid feature — $39/mo per space.");
  }
  if (points.length < 3) {
    throw new Error("Walk at least three points, then finish. You can edit the shape afterward.");
  }
  const circle = coveringCircle(points);
  db.prepare(
    `UPDATE venues SET lat = ?, lng = ?, radius_meters = ?, polygon = ? WHERE id = ?`,
  ).run(circle.lat, circle.lng, Math.ceil(circle.radiusMeters), JSON.stringify(points), venueId);
  touchVenue(venueId);
  return getVenue(venueId);
}

export function scheduleOf(venue: PublicVenue): Schedule {
  return {
    timezone: venue.timezone,
    windows: venue.windows,
    alwaysOn: venue.alwaysOn,
  };
}

export function joinVenue(mobileUserId: string, venueId: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO memberships (mobile_user_id, venue_id, joined_at) VALUES (?, ?, ?)`,
  ).run(mobileUserId, venueId, nowIso());
}

export function leaveVenue(mobileUserId: string, venueId: string): void {
  db.prepare(
    `DELETE FROM memberships WHERE mobile_user_id = ? AND venue_id = ?`,
  ).run(mobileUserId, venueId);
}

export function joinedVenues(mobileUserId: string): PublicVenue[] {
  const rows = db
    .prepare(
      `SELECT v.* FROM venues v
       JOIN memberships m ON m.venue_id = v.id
       WHERE m.mobile_user_id = ?
       ORDER BY v.name ASC`,
    )
    .all(mobileUserId) as VenueRow[];
  return rows.map(toPublic);
}

export function evaluateFor(
  venues: PublicVenue[],
  lat: number,
  lng: number,
  at: Date,
) {
  // No membership filter: every active space in `venues` can silence the user.
  return venues.map((venue) => {
    const evaluation = evaluateSilence({
      geofence: {
        lat: venue.lat,
        lng: venue.lng,
        radiusMeters: venue.radiusMeters,
        polygon: venue.polygon ?? undefined,
      },
      schedule: scheduleOf(venue),
      now: at,
      location: { lat, lng },
      venueActive: venue.active,
    });
    return {
      venue,
      ...evaluation,
      reasonCopy: reasonCopy(evaluation.reason),
    };
  });
}

export function randomJoinCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i += 1) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  const exists = db.prepare(`SELECT id FROM venues WHERE join_code = ?`).get(code);
  return exists ? randomJoinCode() : code;
}

export function recordEvent(venueId: string, kind: "join" | "silence", at = new Date()): void {
  const day = at.toISOString().slice(0, 10);
  db.prepare(
    `INSERT INTO space_events (id, venue_id, kind, day, created_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(id("evt"), venueId, kind, day, nowIso());
}

export type VisitorCounts = {
  joins: number;
  silences: number;
};

function emptyVisitorCounts(): VisitorCounts {
  return { joins: 0, silences: 0 };
}

function applyKindCount(counts: VisitorCounts, kind: string, n: number | bigint): void {
  if (kind === "join") counts.joins += Number(n);
  if (kind === "silence") counts.silences += Number(n);
}

/** All-time anonymous join and silence events for every space. */
export function visitorCountsByVenue(): Map<string, VisitorCounts> {
  const rows = db
    .prepare(
      `SELECT venue_id, kind, COUNT(*) AS n FROM space_events GROUP BY venue_id, kind`,
    )
    .all() as { venue_id: string; kind: string; n: number | bigint }[];
  const map = new Map<string, VisitorCounts>();
  for (const row of rows) {
    const current = map.get(row.venue_id) ?? emptyVisitorCounts();
    applyKindCount(current, row.kind, row.n);
    map.set(row.venue_id, current);
  }
  return map;
}

export function visitorCountsFor(venueId: string): VisitorCounts {
  const rows = db
    .prepare(
      `SELECT kind, COUNT(*) AS n FROM space_events WHERE venue_id = ? GROUP BY kind`,
    )
    .all(venueId) as { kind: string; n: number | bigint }[];
  const counts = emptyVisitorCounts();
  for (const row of rows) applyKindCount(counts, row.kind, row.n);
  return counts;
}

export function metricsFor(venueId: string) {
  const rows = db
    .prepare(
      `SELECT day, kind, COUNT(*) AS n FROM space_events
       WHERE venue_id = ?
       GROUP BY day, kind
       ORDER BY day DESC
       LIMIT 60`,
    )
    .all(venueId) as { day: string; kind: string; n: number | bigint }[];
  const byDay = new Map<string, { day: string; joins: number; silences: number }>();
  for (const row of rows) {
    const current = byDay.get(row.day) ?? { day: row.day, joins: 0, silences: 0 };
    applyKindCount(current, row.kind, row.n);
    byDay.set(row.day, current);
  }
  return {
    days: [...byDay.values()],
    totals: visitorCountsFor(venueId),
  };
}

export function logoData(venueId: string): string | null {
  const row = getVenueRow(venueId);
  if (!row || !hasPaidTier(row)) return null;
  return row.logo_data;
}
