// Loads the pilot dataset and demo accounts into an empty database.
// Runs automatically at startup. Retires obsolete demo data before seeding.

import type { Client } from "@libsql/client";
import { NORTH_ALABAMA_LISTINGS } from "@/data/north-alabama-listings";
import { SEED_LISTINGS, SOURCES } from "@/data/seed-listings";
import { screenWithRules } from "../ai/screening";
import { localDay } from "../hours";
import { blindIndex, encrypt, hashPassword, randomId } from "../security/crypto";
import type { ListingDraft } from "../types";

const DAY_MS = 86_400_000;

interface DemoAccount {
  id: string;
  role: "organizer" | "reviewer";
  orgName: string;
  email?: string;
  password?: string;
  totpSecret?: string;
}

function demoAccounts(): DemoAccount[] {
  const env = process.env;
  return [
    {
      id: "user_demo_organizer",
      role: "organizer",
      orgName: "Demo Organizer (FoodLink team)",
      email: env.DEMO_ORGANIZER_EMAIL,
      password: env.DEMO_ORGANIZER_PASSWORD,
      totpSecret: env.DEMO_ORGANIZER_TOTP_SECRET,
    },
    {
      id: "user_demo_reviewer",
      role: "reviewer",
      orgName: "FoodLink Review Team",
      email: env.DEMO_REVIEWER_EMAIL,
      password: env.DEMO_REVIEWER_PASSWORD,
      totpSecret: env.DEMO_REVIEWER_TOTP_SECRET,
    },
    {
      // Approved but has not set up two-factor yet: used to demo enrollment.
      id: "user_demo_new_organizer",
      role: "organizer",
      orgName: "New Hope Community Kitchen (demo)",
      email: env.DEMO_NEW_ORGANIZER_EMAIL,
      password: env.DEMO_NEW_ORGANIZER_PASSWORD,
    },
  ];
}

async function seedUsers(c: Client, now: Date): Promise<boolean> {
  let organizerSeeded = false;
  for (const account of demoAccounts()) {
    if (!account.email || !account.password) continue;
    await c.execute({
      sql: `INSERT OR IGNORE INTO users
        (id, role, org_name, email_enc, email_index, password_hash, totp_secret_enc, totp_enabled, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?)`,
      args: [
        account.id,
        account.role,
        account.orgName,
        encrypt(account.email),
        blindIndex(account.email),
        await hashPassword(account.password),
        account.totpSecret ? encrypt(account.totpSecret) : null,
        account.totpSecret ? 1 : 0,
        now.toISOString(),
      ],
    });
    if (account.id === "user_demo_organizer") organizerSeeded = true;
  }

  // A pending organizer application for the reviewer to approve in the demo.
  // The password is random and discarded: the account cannot be used until a
  // reviewer approves it, and then only after a password reset.
  await c.execute({
    sql: `INSERT OR IGNORE INTO users
      (id, role, org_name, email_enc, email_index, phone_enc, password_hash, status, created_at)
      VALUES ('user_demo_applicant', 'organizer', ?, ?, ?, ?, ?, 'pending', ?)`,
    args: [
      "Eastside Neighbors Pantry (demo applicant)",
      encrypt("applicant@foodlink.test"),
      blindIndex("applicant@foodlink.test"),
      encrypt("256-555-0142"),
      await hashPassword(randomId("pw")),
      now.toISOString(),
    ],
  });

  // The author of the suspicious sample submission below. Nobody can sign in
  // as this account: its password is random and thrown away.
  await c.execute({
    sql: `INSERT OR IGNORE INTO users
      (id, role, org_name, email_enc, email_index, password_hash, status, created_at)
      VALUES ('user_demo_suspicious', 'organizer', ?, ?, ?, ?, 'approved', ?)`,
    args: [
      "Quick Food Help (demo, suspicious)",
      encrypt("quickfood@foodlink.test"),
      blindIndex("quickfood@foodlink.test"),
      await hashPassword(randomId("pw")),
      now.toISOString(),
    ],
  });
  return organizerSeeded;
}

async function loadCheckedListings(c: Client, nowIso: string): Promise<void> {
  await c.batch(NORTH_ALABAMA_LISTINGS.map((listing) => ({
    sql: `INSERT INTO listings (
            id, name, type, address, city, zip, lat, lng, geo_approx, phone,
            hours_json, hours_note_en, hours_note_es, eligibility_en, eligibility_es,
            id_required, appointment_required, wheelchair, offers_json, audiences_json,
            source_url, last_verified_at, status, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'unknown',?,?,?,?,'published',?,?)
          ON CONFLICT (id) DO UPDATE SET
            name = excluded.name, address = excluded.address, city = excluded.city, zip = excluded.zip,
            lat = excluded.lat, lng = excluded.lng, geo_approx = excluded.geo_approx, phone = excluded.phone,
            hours_json = excluded.hours_json, hours_note_en = excluded.hours_note_en,
            hours_note_es = excluded.hours_note_es, eligibility_en = excluded.eligibility_en,
            eligibility_es = excluded.eligibility_es, id_required = excluded.id_required,
            appointment_required = excluded.appointment_required, source_url = excluded.source_url,
            last_verified_at = excluded.last_verified_at, updated_at = excluded.updated_at
          WHERE listings.source_url = ? AND listings.status = 'published'
            AND listings.updated_at = listings.created_at`,
    args: [
      listing.id, listing.name, listing.type, listing.address, listing.city, listing.zip, listing.lat, listing.lng,
      listing.geoApprox ? 1 : 0, listing.phone, JSON.stringify(listing.hours), listing.hoursNoteEn ?? null,
      listing.hoursNoteEs ?? null, listing.eligibilityEn, listing.eligibilityEs, listing.idRequired,
      listing.appointmentRequired ? 1 : 0, JSON.stringify(listing.offers), JSON.stringify(listing.audiences),
      listing.sourceUrl, `${listing.checkedOn}T06:00:00.000Z`, nowIso, nowIso,
      listing.replacesSourceUrl ?? null,
    ],
  })), "write");
}

export async function seedDatabase(c: Client, now: Date = new Date()): Promise<void> {
  const nowIso = now.toISOString();
  // The old fixture used a reserved ID. Archive it without deleting any history.
  await c.execute({
    sql: `UPDATE listings SET status = 'archived', updated_at = ?
          WHERE id = 'sample-mobile-pantry' AND type = 'event' AND status = 'published'`,
    args: [nowIso],
  });
  const existing = await c.execute("SELECT COUNT(*) AS n FROM listings");
  if (Number(existing.rows[0].n) > 0) {
    await loadCheckedListings(c, nowIso);
    return;
  }

  const staffDemoEnabled = !!process.env.FOODLINK_DATA_KEY;
  const organizerSeeded = staffDemoEnabled ? await seedUsers(c, now) : false;

  for (const s of SEED_LISTINGS) {
    const owned = organizerSeeded && s.demoOrganizer === true;
    await c.execute({
      sql: `INSERT INTO listings (
          id, name, type, address, city, zip, lat, lng, geo_approx, phone, website,
          hours_json, hours_note_en, hours_note_es, eligibility_en, eligibility_es,
          id_required, appointment_required, wheelchair, offers_json, audiences_json,
          starts_at, ends_at, organizer_id, verified_organizer, last_verified_at,
          source_url, under_review, status, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?, ?,?,?,?,?, ?,?,?,?,?, ?,?,?,?,?, ?,?,?,?,?)`,
      args: [
        s.id, s.name, s.type, s.address, s.city, s.zip, s.lat, s.lng, s.geoApprox ? 1 : 0, s.phone, null,
        JSON.stringify(s.hours), s.hoursNoteEn ?? null, s.hoursNoteEs ?? null, s.eligibilityEn, s.eligibilityEs,
        s.idRequired, s.appointmentRequired ? 1 : 0, "unknown", JSON.stringify(s.offers), JSON.stringify(s.audiences),
        null, null, owned ? "user_demo_organizer" : null, owned ? 1 : 0,
        new Date(now.getTime() - s.verifiedDaysAgo * DAY_MS).toISOString(),
        SOURCES[s.source], 0, "published", nowIso, nowIso,
      ],
    });
  }
  await loadCheckedListings(c, nowIso);

  // Demo "Yes, I got food" confirmations (listing id and day only).
  const today = localDay(now);
  const yesterday = localDay(new Date(now.getTime() - DAY_MS));
  const confirmations: Array<[string, string]> = [
    ["manna-house", today], ["manna-house", today], ["manna-house", yesterday],
    ["salvation-army-soup-kitchen", today], ["salvation-army-soup-kitchen", yesterday],
    ["freedom-house-church", yesterday],
  ];
  for (const [listingId, day] of confirmations) {
    await c.execute({ sql: "INSERT INTO confirmations (listing_id, created_day) VALUES (?, ?)", args: [listingId, day] });
  }

  // One open report so the reviewer queue is not empty. The listing is marked
  // "being re-checked" so residents see a warning until a reviewer resolves it.
  await c.execute({ sql: "UPDATE listings SET under_review = 1 WHERE id = ?", args: ["st-luke-christian-church"] });
  await c.execute({
    sql: "INSERT INTO reports (id, listing_id, reason, note, status, created_day) VALUES (?, ?, ?, ?, 'open', ?)",
    args: [randomId("rep"), "st-luke-christian-church", "closed", "Went on Tuesday and the doors were locked. (demo report)", yesterday],
  });

  // A recently approved update, so the Alerts tab has something to show.
  if (organizerSeeded) {
    await c.execute({
      sql: `INSERT INTO revisions (id, listing_id, kind, organizer_id, data_json, screening_json, status, reviewer_id, reviewer_note, created_at, reviewed_at)
            VALUES ('rev_demo_update', 'fbna-market', 'update', 'user_demo_organizer', '{}', '{}', 'approved', NULL, 'Demo: hours confirmed by phone.', ?, ?)`,
      args: [new Date(now.getTime() - 3 * DAY_MS).toISOString(), new Date(now.getTime() - 2 * DAY_MS).toISOString()],
    });
  }

  // One suspicious submission waiting for review, to demonstrate AI screening.
  // It depends on seeded staff accounts, so skip it when the resident-only app
  // is running without staff demo secrets.
  if (staffDemoEnabled) {
    const scam: ListingDraft = {
      name: "Free Grocery Giveaway Huntsville",
      type: "pantry",
      address: "P.O. Box 4471",
      city: "Huntsville",
      zip: "30301",
      lat: 34.7304,
      lng: -86.5861,
      phone: "900-555-0199",
      website: "http://bit.ly/free-food-hsv",
      hours: { weekly: [], monthly: [] },
      hoursNoteEn: "Act now, limited time!",
      eligibilityEn:
        "Guaranteed groceries for every family. A $25 processing fee is required by Cash App before pickup. Bring your Social Security number.",
      idRequired: "yes",
      appointmentRequired: false,
      wheelchair: "unknown",
      offers: ["groceries"],
      audiences: ["anyone"],
      startsAt: null,
      endsAt: null,
    };
    const existingForScreening = SEED_LISTINGS.map((s) => ({
      id: s.id, name: s.name, address: s.address, zip: s.zip, lat: s.lat, lng: s.lng,
    }));
    await c.execute({
      sql: `INSERT INTO revisions (id, listing_id, kind, organizer_id, data_json, screening_json, status, created_at)
            VALUES (?, NULL, 'new', 'user_demo_suspicious', ?, ?, 'pending', ?)`,
      args: [
        "rev_demo_scam",
        JSON.stringify(scam),
        JSON.stringify(screenWithRules(scam, existingForScreening)),
        nowIso,
      ],
    });
  }
}
