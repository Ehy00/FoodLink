// Integration tests against a real (temporary) SQLite database: seeding,
// search, and the full organizer -> AI screening -> human review pipeline.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as askFoodLink } from "@/app/api/ask/route";
import { POST as previewDrive } from "@/app/api/driving-route/route";
import { POST as previewWalk } from "@/app/api/walking-route/route";
import { setLlmClientForTests } from "@/lib/ai/llm";
import { query, queryOne, run, useDatabaseForTests } from "@/lib/db/client";
import { SEED_LISTINGS } from "@/data/seed-listings";
import { getAlerts, getListingView, getPublishedListings, getUpcomingEvents, searchListings } from "@/lib/db/listings";
import {
  addConfirmation,
  addReport,
  confirmStillAccurate,
  decideReport,
  decideRevision,
  listOpenReports,
  listPendingRevisions,
  submitRevision,
} from "@/lib/db/moderation";
import { createApplicant, findUserByEmail, isLocked, MAX_FAILED_LOGINS, recordFailedLogin } from "@/lib/db/users";
import { zipToPoint } from "@/lib/geo";
import type { ListingDraft, SearchTags, SessionUser } from "@/lib/types";

const dir = mkdtempSync(path.join(tmpdir(), "foodlink-test-"));
const databaseUrl = `file:${path.join(dir, "test.db")}`;
const tags = (t: Partial<SearchTags> = {}): SearchTags => ({ needs: [], audiences: [], noId: false, wheelchair: false, when: "any", zip: null, ...t });

const organizer: SessionUser = { id: "user_test_org", role: "organizer", orgName: "Test Org", email: "org@example.org" };
const reviewer: SessionUser = { id: "user_test_rev", role: "reviewer", orgName: "Reviewers", email: "rev@example.org" };

const draft: ListingDraft = {
  name: "Lakewood Neighbors Pantry",
  type: "pantry",
  address: "77 Lakewood Dr NW",
  city: "Huntsville",
  zip: "35810",
  lat: 34.78,
  lng: -86.6,
  phone: "256-555-0123",
  website: null,
  hours: { weekly: [{ days: [0, 1, 2, 3, 4, 5, 6], open: "00:00", close: "23:59" }], monthly: [] },
  hoursNoteEn: null,
  eligibilityEn: "Anyone can come. No ID needed.",
  idRequired: "no",
  appointmentRequired: false,
  wheelchair: "yes",
  offers: ["groceries"],
  audiences: ["anyone"],
  startsAt: null,
  endsAt: null,
};

beforeAll(async () => {
  await useDatabaseForTests(databaseUrl);
  for (const u of [organizer, reviewer]) {
    await run(
      `INSERT INTO users (id, role, org_name, email_enc, email_index, password_hash, status, created_at)
       VALUES (?, ?, ?, 'x', ?, 'x', 'approved', ?)`,
      [u.id, u.role, u.orgName, u.id, new Date().toISOString()],
    );
  }
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("driving and walking previews", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function routeRequest(zip: string) {
    return new Request("http://foodlink.test/api/route", {
      method: "POST",
      headers: { origin: "http://foodlink.test", host: "foodlink.test", "content-type": "application/json" },
      body: JSON.stringify({ listingId: "manna-house", origin: zipToPoint(zip) }),
    });
  }

  it("uses the driving profile for a cross-city trip while retaining the walking limit", async () => {
    vi.stubEnv("OPENROUTESERVICE_API_KEY", "test-key");
    const coordinates = [[-86.979, 34.606], [-86.654, 34.658], [-86.5869, 34.714]];
    const provider = vi.fn().mockImplementation(() => Response.json({
      features: [{ geometry: { type: "LineString", coordinates }, properties: { summary: { distance: 47_800, duration: 2_160 } } }],
    }));
    vi.stubGlobal("fetch", provider);

    const drive = await previewDrive(routeRequest("35601"));
    expect(drive.status).toBe(200);
    expect(await drive.json()).toEqual({ coordinates, distanceMeters: 47_800, durationSeconds: 2_160 });
    expect(provider.mock.calls[0][0]).toContain("/directions/driving-car/geojson");
    expect(JSON.parse(provider.mock.calls[0][1].body).coordinates[0]).toEqual([-86.979, 34.606]);

    const longWalk = await previewWalk(routeRequest("35601"));
    expect(longWalk.status).toBe(422);
    expect(provider).toHaveBeenCalledTimes(1);

    const localWalk = await previewWalk(routeRequest("35805"));
    expect(localWalk.status).toBe(200);
    expect(provider.mock.calls[1][0]).toContain("/directions/foot-walking/geojson");
  });
});

describe("Ask FoodLink conversation", () => {
  afterEach(() => setLlmClientForTests(undefined));

  const ask = (body: Record<string, unknown>) => askFoodLink(new Request("http://foodlink.test/api/ask", {
    method: "POST",
    headers: { origin: "http://foodlink.test", host: "foodlink.test", "content-type": "application/json" },
    body: JSON.stringify({ previousTags: null, continueConversation: false, origin: null, ...body }),
  }));

  it.each([
    "Can you really help me find food?",
    "I’m hungry and tired",
    "I need help",
  ])("guides a resident who says %s before they share a location", async (text) => {
    const fillForm = vi.fn();
    setLlmClientForTests({ fillForm });
    const response = await ask({ text });
    const body = await response.json();
    expect(body.reply).toMatchObject({ kind: "answer", requestLocation: true });
    expect(body.reply.text).toMatch(/what city or ZIP code/i);
    expect(body.matches).toBeUndefined();
    expect(fillForm).not.toHaveBeenCalled();
  });

  it("uses a city or device location to find food after a short help request", async () => {
    const response = await ask({
      text: "Decatur",
      continueConversation: true,
      history: [{ question: "I’m hungry and tired", answer: "What city or ZIP code are you in?" }],
    });
    let body = await response.json();
    expect(body.tags.zip).toBe("35601");
    expect(body.matches[0].city).toBe("Decatur");

    const nearby = await ask({ text: "I need help", origin: zipToPoint("35611") });
    body = await nearby.json();
    expect(body.originKind).toBe("device");
    expect(body.matches[0].city).toBe("Athens");
  });

  it("returns a direct answer to an ordinary question without running a broad food search", async () => {
    const text = "Saturn is the planet best known for its rings.";
    setLlmClientForTests({
      fillForm: vi.fn().mockResolvedValue({
        search: null, refine_previous: false, answer: { text, listing_ids: [] },
      }),
    });
    const response = await ask({ text: "What planet is famous for its rings?" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ reply: { kind: "answer", text, references: [] }, engine: "llm" });
  });

  it("accepts a detailed plain-text answer with no listing references", async () => {
    const text = "The symbol < means less than. ".repeat(30).trim();
    setLlmClientForTests({ fillForm: vi.fn().mockResolvedValue({ answer: { text } }) });
    const response = await ask({
      text: "Can you give me more examples?",
      continueConversation: true,
      history: [{ question: "What does less than mean?", answer: text }],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ reply: { kind: "answer", text, references: [] }, engine: "llm" });
  });

  it("builds follow-up context from redacted turns and published listing facts", async () => {
    const fillForm = vi.fn().mockResolvedValue({
      search: null,
      refine_previous: false,
      answer: { text: "Manna House does not list an ID policy. Call to confirm.", listing_ids: ["manna-house", "made-up"] },
    });
    setLlmClientForTests({ fillForm });
    const response = await ask({
      text: "Do I need ID at the first place? My phone is 256-555-0100.",
      previousTags: tags({ zip: "35805" }),
      continueConversation: true,
      history: [{ question: "Groceries near 35805, email me@example.com", answer: "The first result is Manna House." }],
      listingIds: ["manna-house", "sample-mobile-pantry"],
      origin: { lat: 34.731, lng: -86.589 },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      reply: { kind: "answer", references: [{ id: "manna-house", name: "Manna House" }] },
    });
    const sent = fillForm.mock.calls[0][0].user as string;
    expect(sent).not.toMatch(/256-555-0100|me@example.com|34\.731|-86\.589|sample-mobile-pantry/);
    expect(JSON.parse(sent)).toMatchObject({
      recentListIds: ["manna-house"],
      recentTurns: [{ question: "Groceries near 35805, email [email]", answer: "The first result is Manna House." }],
      directoryRecords: [{ id: "manna-house", idRequired: "unknown" }],
    });
  });

  it("still ranks real listings for a food search and takes its ZIP from the user", async () => {
    setLlmClientForTests({
      fillForm: vi.fn().mockResolvedValue({
        search: { needs: ["groceries"], audiences: [], no_id: false, wheelchair: false, when: "any", language: "en", zip: "99999" },
        refine_previous: false,
        answer: null,
      }),
    });
    const response = await ask({ text: "Find groceries near 35611" });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ engine: "llm", tags: { needs: ["groceries"], zip: "35611" } });
    expect(body.matches[0].city).toBe("Athens");
  });

  it("keeps search available without passing a general question off as a listing request", async () => {
    setLlmClientForTests({ fillForm: vi.fn().mockRejectedValue(new Error("timeout")) });
    const question = await ask({ text: "What is the difference between a food bank and a food pantry?" });
    expect(await question.json()).toMatchObject({ reply: { kind: "unavailable" }, engine: "rules" });
    const search = await ask({ text: "Find a food pantry in Athens" });
    expect(await search.json()).toMatchObject({ engine: "rules", tags: { zip: "35611" } });
  });
});

describe("seed data", () => {
  it("retains the Huntsville listings and provides five resources in each expansion city", async () => {
    const listings = await getPublishedListings();
    const originalHuntsvilleIds = SEED_LISTINGS.filter((listing) => listing.city === "Huntsville").map((listing) => listing.id);
    expect(listings.filter((listing) => listing.city === "Huntsville").map((listing) => listing.id))
      .toEqual(expect.arrayContaining(originalHuntsvilleIds));
    for (const city of ["Madison", "Athens", "Decatur"]) {
      expect(listings.filter((listing) => listing.city === city)).toHaveLength(5);
    }
  });

  it("loads the pilot listings with complete, in-area records", async () => {
    const listings = await getPublishedListings();
    expect(listings.length).toBeGreaterThanOrEqual(25);
    expect(await queryOne("SELECT id FROM listings WHERE id = 'sample-mobile-pantry'")).toBeNull();
    for (const l of listings) {
      expect(l.zip).toMatch(/^35\d{3}$/);
      expect(l.lat).toBeGreaterThan(34.4);
      expect(l.lat).toBeLessThan(35.1);
      expect(l.offers.length).toBeGreaterThan(0);
      expect(l.eligibilityEs.length).toBeGreaterThan(0);
    }
  });

  it("stores nothing about residents: no table could hold a search or a location", async () => {
    const tables = (await query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map((t) => t.name);
    expect(tables.sort()).toEqual(["audit_log", "confirmations", "listings", "reports", "revisions", "sessions", "sqlite_sequence", "users"].sort());
    const columns = (await query<{ name: string }>("SELECT name FROM pragma_table_info('confirmations')")).map((c) => c.name);
    expect(columns).toEqual(["id", "listing_id", "created_day"]);
  });

  it("adds regional resources on an existing database without republishing archived entries", async () => {
    await run("DELETE FROM listings WHERE id = 'community-table-athens'");
    await run("UPDATE listings SET status = 'archived' WHERE id = 'st-johns-decatur-beans-rice'");
    await useDatabaseForTests(databaseUrl);
    const table = await getListingView("community-table-athens");
    expect(table).toMatchObject({ city: "Athens", idRequired: "yes", sourceUrl: "https://communitytableathens.org/assistance/" });
    expect(table?.lastVerifiedAt.slice(0, 10)).toBe("2026-12-05");
    expect(await getListingView("st-johns-decatur-beans-rice")).toBeNull();
    await run("UPDATE listings SET status = 'published' WHERE id = 'st-johns-decatur-beans-rice'");
  });

  it("corrects the old HAP address and ranks Athens and Decatur listings near their ZIPs", async () => {
    expect(await getListingView("huntsville-assistance-program")).toMatchObject({ address: "206 Beirne Ave NE" });
    for (const [zip, city] of [["35611", "Athens"], ["35601", "Decatur"]]) {
      const origin = zipToPoint(zip);
      expect(origin).not.toBeNull();
      const { matches } = await searchListings(tags({ zip }), origin);
      expect(matches[0]?.city).toBe(city);
    }
  });
});

describe("search API logic", () => {
  it("sorts closest first from a ZIP code", async () => {
    const { matches } = await searchListings(tags({ needs: ["groceries"] }), zipToPoint("35801"));
    const miles = matches.map((m) => m.distanceMiles ?? 0);
    expect(matches.length).toBeGreaterThan(5);
    // Ranking is by distance, with a half-mile band where audience fit may reorder.
    for (let i = 1; i < miles.length; i++) expect(miles[i]).toBeGreaterThanOrEqual(miles[i - 1] - 0.5);
  });

  it("keeps 'No ID' honest: confirmed places first, unconfirmed separately, ID-required never", async () => {
    const { matches, unconfirmed } = await searchListings(tags({ noId: true }), zipToPoint("35801"));
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.every((m) => m.idRequired === "no")).toBe(true);
    expect(unconfirmed.every((m) => m.idRequired === "unknown")).toBe(true);
    expect([...matches, ...unconfirmed].some((m) => m.id === "life-church-huntsville")).toBe(false);
  });

  it("only suggests the campus pantry to students", async () => {
    const everyone = await searchListings(tags(), null);
    const students = await searchListings(tags({ audiences: ["students"] }), null);
    const has = (r: typeof everyone) => [...r.matches, ...r.unconfirmed].some((m) => m.id === "bulldog-market-aamu");
    expect(has(everyone)).toBe(false);
    expect(has(students)).toBe(true);
  });

  it("treats a hostile listing id as plain data", async () => {
    expect(await getListingView("x' OR '1'='1")).toBeNull();
    expect(await getListingView("manna-house'; DROP TABLE listings;--")).toBeNull();
    expect((await getPublishedListings()).length).toBeGreaterThan(0);
  });

  it("retires a previously seeded sample event and preserves normal event scheduling and expiry", async () => {
    const now = new Date();
    const startsAt = new Date(now.getTime() + 86_400_000).toISOString();
    const endsAt = new Date(now.getTime() + 2 * 86_400_000).toISOString();
    for (const id of ["sample-mobile-pantry", "test-one-off-distribution"]) {
      await run(
        `INSERT INTO listings (id, name, type, address, city, zip, lat, lng, hours_json,
           eligibility_en, eligibility_es, id_required, wheelchair, offers_json, audiences_json,
           starts_at, ends_at, status, last_verified_at, created_at, updated_at)
         SELECT ?, ?, 'event', address, city, zip, lat, lng, hours_json,
           eligibility_en, eligibility_es, id_required, wheelchair, offers_json, audiences_json,
           ?, ?, 'published', last_verified_at, created_at, updated_at
         FROM listings WHERE id = 'manna-house'`,
        [id, id, startsAt, endsAt],
      );
    }

    await useDatabaseForTests(databaseUrl);
    const events = await getUpcomingEvents(null, 35, now);
    expect(events.some((e) => e.recurring)).toBe(true);
    expect(events.some((e) => e.listingId === "sample-mobile-pantry")).toBe(false);
    expect(await getListingView("sample-mobile-pantry", null, now)).toBeNull();
    expect(events.some((e) => e.listingId === "test-one-off-distribution")).toBe(true);
    expect(await getListingView("test-one-off-distribution", null, new Date(endsAt))).toBeNull();
    await run("DELETE FROM listings WHERE id = 'test-one-off-distribution'");
  });
});

describe("organizer -> AI screening -> human review", () => {
  let revisionId = "";

  it("a submission is screened and held: residents cannot see it", async () => {
    const outcome = await submitRevision(organizer, null, draft);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    revisionId = outcome.revisionId;
    expect(outcome.screening.decision).toBe("needs_human_review");
    expect((await listPendingRevisions()).some((r) => r.id === revisionId)).toBe(true);
    const { matches } = await searchListings(tags(), null);
    expect(matches.some((m) => m.name === draft.name)).toBe(false);
  });

  it("an organizer cannot edit a listing they do not own", async () => {
    const outcome = await submitRevision(organizer, "manna-house", { ...draft, name: "Hijacked" });
    expect(outcome).toMatchObject({ ok: false, status: 404 });
    expect(await confirmStillAccurate(organizer, "manna-house")).toBe(false);
  });

  it("after a reviewer approves, it is published as a verified-organizer listing", async () => {
    expect((await decideRevision(reviewer, revisionId, "approve", null)).ok).toBe(true);
    const { matches } = await searchListings(tags({ noId: true, wheelchair: true }), zipToPoint("35810"));
    const published = matches.find((m) => m.name === draft.name);
    expect(published).toBeDefined();
    expect(published?.verifiedOrganizer).toBe(true);
    expect(published?.freshness.level).toBe("fresh");
    // deciding twice is refused
    expect((await decideRevision(reviewer, revisionId, "reject", null)).ok).toBe(false);
    // and it shows up as a "new listing" alert nearby
    expect((await getAlerts(zipToPoint("35810"))).some((a) => a.kind === "new" && a.name === draft.name)).toBe(true);
  });

  it("a rejected submission never appears", async () => {
    const outcome = await submitRevision(organizer, null, { ...draft, name: "Should Not Appear Pantry", address: "9 Other Rd" });
    if (!outcome.ok) throw new Error("submit failed");
    await decideRevision(reviewer, outcome.revisionId, "reject", "Could not verify.");
    expect((await getPublishedListings()).some((l) => l.name === "Should Not Appear Pantry")).toBe(false);
  });

  it("flags a duplicate of an existing listing for the reviewer", async () => {
    const outcome = await submitRevision(organizer, null, { ...draft, name: "Manna House", address: "2110 Memorial Pkwy SW", zip: "35801", lat: 34.714, lng: -86.5869 });
    if (!outcome.ok) throw new Error("submit failed");
    expect(outcome.screening.flags.some((f) => f.code === "duplicate")).toBe(true);
  });
});

describe("resident feedback", () => {
  it("confirmations raise freshness and record no identity", async () => {
    await run("UPDATE listings SET last_verified_at = ? WHERE id = 'faith-chapel'", [new Date(Date.now() - 30 * 86_400_000).toISOString()]);
    const before = (await getListingView("faith-chapel"))!.freshness.score;
    await addConfirmation("faith-chapel");
    await addConfirmation("faith-chapel");
    const after = await getListingView("faith-chapel");
    expect(after!.freshness.score).toBe(before + 12);
    expect(after!.confirmations7d).toBe(2);
  });

  it("reports lower freshness, strip personal details, and go to a human", async () => {
    const before = (await getListingView("aldersgate-umc"))!.freshness.score;
    await addReport("aldersgate-umc", "closed", "Locked at noon. Text me 256-555-0147");
    const view = await getListingView("aldersgate-umc");
    expect(view!.freshness.score).toBe(before - 25);
    expect(view!.underReview).toBe(false); // one ordinary report is not enough to flag a listing
    const stored = (await listOpenReports()).find((r) => r.listingId === "aldersgate-umc");
    expect(stored?.note).toBe("Locked at noon. Text me [phone]");

    await addReport("aldersgate-umc", "asked_for_money", undefined);
    expect((await getListingView("aldersgate-umc"))!.underReview).toBe(true); // a safety report flags it at once
  });

  it("a reviewer resolving reports clears the flag and re-verifies the listing", async () => {
    for (const r of (await listOpenReports()).filter((x) => x.listingId === "aldersgate-umc")) {
      expect(await decideReport(reviewer, r.id, "resolve")).toBe(true);
    }
    const view = await getListingView("aldersgate-umc");
    expect(view!.underReview).toBe(false);
    expect(view!.freshness.daysSinceVerified).toBe(0);
  });

  it("a reviewer can take a listing down", async () => {
    await addReport("house-of-the-harvest", "closed", undefined);
    const report = (await listOpenReports()).find((r) => r.listingId === "house-of-the-harvest")!;
    await decideReport(reviewer, report.id, "unpublish");
    expect(await getListingView("house-of-the-harvest")).toBeNull();
  });
});

describe("accounts", () => {
  it("stores applicants encrypted and pending", async () => {
    expect(await createApplicant({ orgName: "Hope Pantry", email: "Hope@Example.org", phone: "256-555-0155", password: "maple-river-otter-42" })).toBe("created");
    expect(await createApplicant({ orgName: "Hope Pantry", email: "hope@example.org", phone: "256-555-0155", password: "maple-river-otter-42" })).toBe("exists");
    const row = await queryOne<Record<string, string>>("SELECT * FROM users WHERE org_name = 'Hope Pantry'");
    expect(row!.status).toBe("pending");
    const raw = JSON.stringify(row);
    expect(raw).not.toMatch(/hope@example\.org/i);
    expect(raw).not.toContain("256-555-0155");
    expect(raw).not.toContain("maple-river-otter-42");
    expect(await findUserByEmail("HOPE@example.org")).not.toBeNull();
  });

  it("locks an account after repeated failed sign-ins", async () => {
    for (let i = 0; i < MAX_FAILED_LOGINS; i++) {
      const user = (await findUserByEmail("hope@example.org"))!;
      expect(isLocked(user)).toBe(false);
      await recordFailedLogin(user);
    }
    expect(isLocked((await findUserByEmail("hope@example.org"))!)).toBe(true);
  });
});
