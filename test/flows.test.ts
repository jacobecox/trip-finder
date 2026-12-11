import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { apiUsage, flightQuote, listing, listingsUpload, property, propertyAirport, propertyTag, settings, type Db } from "@/lib/db";
import { ingestUpload } from "@/lib/ingest";
import { runGeocodeBatch } from "@/lib/geo/geocode-job";
import { getCurrentListings, getPropertiesWithCounts, getSettings } from "@/lib/queries";
import type { ParsedListing } from "@/lib/parser/types";
import { QuotaError } from "@/lib/geo/util";
import { useTestDb } from "./db";

const me = { email: "me@example.com" };
vi.mock("@/lib/auth", () => ({ requireUser: async () => me, requireAdmin: async () => me }));
vi.mock("@/lib/storage", () => ({ getBlobStore: () => ({ put: async () => "mem://pdf" }) }));
vi.mock("@/lib/geo/nominatim", () => ({
  geocodeProperty: vi.fn(),
  geocodeText: vi.fn(),
  searchNear: vi.fn(),
  cityPopulation: vi.fn(async () => null),
}));
vi.mock("@/lib/geo/ors", async (orig) => ({ ...(await orig<object>()), driveRoute: vi.fn(), driveMatrix: vi.fn() }));
vi.mock("@/lib/geo/osrm", () => ({ osrmMatrix: vi.fn(), osrmRoute: vi.fn() }));
vi.mock("@/lib/flights/serpapi", async (orig) => ({ ...(await orig<object>()), searchFares: vi.fn() }));

const nominatim = await import("@/lib/geo/nominatim");
const ors = await import("@/lib/geo/ors");
const geocodeProperty = vi.mocked(nominatim.geocodeProperty);
const geocodeText = vi.mocked(nominatim.geocodeText);
const searchNear = vi.mocked(nominatim.searchNear);
const driveRoute = vi.mocked(ors.driveRoute);
const driveMatrix = vi.mocked(ors.driveMatrix);
const osrmMatrix = vi.mocked((await import("@/lib/geo/osrm")).osrmMatrix);
const osrmRoute = vi.mocked((await import("@/lib/geo/osrm")).osrmRoute);
const searchFares = vi.mocked((await import("@/lib/flights/serpapi")).searchFares);
const { runFareBatch, fareStatus } = await import("@/lib/flights/job");
const { fareFrom } = await import("@/lib/flights/pick");
type ListingFare = import("@/lib/flights/fares").ListingFare;

const { PATCH } = await import("@/app/api/properties/[id]/route");
const { PUT } = await import("@/app/api/settings/route");
const { POST: upload } = await import("@/app/api/upload/route");

function mk(inv: string, prop: string, city = "Fraser", state = "CO", price = 100): ParsedListing {
  return {
    inventoryNumber: inv,
    arrivalDate: "2026-12-01",
    checkoutDate: "2026-12-08",
    property: prop,
    city,
    state,
    countryCode: "USA",
    country: "United States",
    unitType: "2 Bedroom",
    priceUsd: price,
  };
}
const json = (body: unknown) => ({
  method: "PUT",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const patchProp = (id: number, body: unknown) =>
  PATCH(new Request("http://x", { ...json(body), method: "PATCH" }), { params: Promise.resolve({ id: String(id) }) });

let db: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await useTestDb());
  geocodeProperty.mockReset().mockResolvedValue({ lat: 39.9, lng: -105.8, source: "osm-venue" });
  driveRoute.mockReset().mockResolvedValue({ hours: 3, miles: 150 });
  // airports: the i-th nearest is (i + 1) × 30 min away
  driveMatrix.mockReset().mockImplementation(async (_from, to) => to.map((_, i) => ({ hours: (i + 1) / 2, miles: (i + 1) * 30 })));
  searchFares.mockReset();
  osrmMatrix.mockReset();
  osrmRoute.mockReset();
  geocodeText.mockReset();
  // every location has a beach and nothing else
  searchNear.mockReset().mockImplementation(async (q, c) =>
    q === "[natural=beach]" ? [{ name: "Test Beach", category: "natural", type: "beach", lat: c.lat, lng: c.lng }] : [],
  );
});
afterEach(() => close());

const props = () => db.select().from(property).orderBy(property.id);
const byName = async (name: string) => (await db.select().from(property).where(eq(property.name, name)))[0];

describe("second upload", () => {
  it("becomes the current list, reuses properties, and only queues new ones", async () => {
    await ingestUpload({ filename: "nov.pdf", blobUrl: "a", warnings: [], listings: [mk("100001", "Indian Peaks"), mk("100002", "Tahiti", "Las Vegas", "NV")] });
    await runGeocodeBatch();
    // manual override on an existing property
    const peaks = await byName("Indian Peaks");
    await patchProp(peaks.id, { lat: 1, lng: 2, driveHours: 9.5 });
    geocodeProperty.mockClear();
    driveRoute.mockClear();

    await ingestUpload({
      filename: "dec.pdf",
      blobUrl: "b",
      warnings: [],
      // same inventory number in a new upload is fine; one new property; name differs only by case/spacing
      listings: [mk("100001", "indian  peaks", "fraser"), mk("200001", "New Resort", "Moab", "UT")],
    });

    expect(await props()).toHaveLength(3);
    const { upload, rows } = await getCurrentListings();
    expect(upload?.filename).toBe("dec.pdf");
    expect(rows.map((r) => r.inventoryNumber).sort()).toEqual(["100001", "200001"]);
    expect((await byName("New Resort")).geocodeStatus).toBe("pending");

    const res = await runGeocodeBatch();
    // the new property, plus a re-tag of Indian Peaks because its location was edited
    expect(res).toMatchObject({ processed: 2, remaining: 0 });
    expect(geocodeProperty).toHaveBeenCalledTimes(1);
    const after = await byName("Indian Peaks");
    expect(after).toMatchObject({ lat: 1, lng: 2, driveHours: 9.5, latLngOverridden: true, driveOverridden: true });
    // history kept
    expect(await db.select().from(listingsUpload)).toHaveLength(2);
    expect(await db.select().from(listing)).toHaveLength(4);
  });
});

describe("geocode job", () => {
  it("marks drivable by max hours, unroutable as not drivable, and failures as failed", async () => {
    await ingestUpload({
      filename: "x.pdf",
      blobUrl: "a",
      warnings: [],
      listings: [mk("1", "Near"), mk("2", "Far", "Orlando", "FL"), mk("3", "Island", "Honolulu", "HI"), mk("4", "Nowhere", "Zzz", "ZZ")],
    });
    geocodeProperty.mockImplementation(async (p) =>
      p.name === "Nowhere" ? null : p.name === "Island" ? { lat: 21.3, lng: -157.8, source: "osm-venue" } : { lat: 30, lng: -90, source: "osm-city" },
    );
    driveRoute.mockImplementation(async (_o, to) => (to.lat === 21.3 ? null : { hours: 25, miles: 1800 }));
    driveRoute.mockResolvedValueOnce({ hours: 4, miles: 250 }); // "Near" is processed first

    expect(await runGeocodeBatch()).toMatchObject({ processed: 4, failed: 1, remaining: 0 });
    expect(await byName("Near")).toMatchObject({ isDrivable: true, driveHours: 4 });
    expect(await byName("Far")).toMatchObject({ isDrivable: false, driveHours: 25 });
    expect(await byName("Island")).toMatchObject({ isDrivable: false, driveHours: null, geocodeStatus: "ok" });
    expect(await byName("Nowhere")).toMatchObject({ geocodeStatus: "failed" });
  });

  it("skips routing outside North America", async () => {
    await ingestUpload({ filename: "x.pdf", blobUrl: "a", warnings: [], listings: [mk("1", "Alps", "Kaprun", "")] });
    geocodeProperty.mockResolvedValue({ lat: 47.3, lng: 12.7, source: "osm-city" });
    await runGeocodeBatch();
    expect(driveRoute).not.toHaveBeenCalled();
    expect(await byName("Alps")).toMatchObject({ isDrivable: false, geocodeStatus: "ok" });
  });

  it("stops on a rate/quota error and leaves the property pending", async () => {
    await ingestUpload({ filename: "x.pdf", blobUrl: "a", warnings: [], listings: [mk("1", "A"), mk("2", "B")] });
    geocodeProperty.mockRejectedValue(new QuotaError("Nominatim"));
    expect(await runGeocodeBatch()).toMatchObject({ quotaExceeded: true, processed: 0, remaining: 2 });
    expect((await props()).every((p) => p.geocodeStatus === "pending")).toBe(true);
  });
});

describe("property overrides", () => {
  beforeEach(async () => {
    await ingestUpload({ filename: "x.pdf", blobUrl: "a", warnings: [], listings: [mk("1", "Indian Peaks")] });
    await runGeocodeBatch();
  });

  it("manual lat/lng is kept when re-geocoding; routing still runs", async () => {
    const p = await byName("Indian Peaks");
    expect((await patchProp(p.id, { lat: 40, lng: -106 })).status).toBe(200);
    await db.update(property).set({ geocodeStatus: "pending" }); // simulate a re-run
    geocodeProperty.mockClear();
    driveRoute.mockResolvedValue({ hours: 2, miles: 100 });
    await runGeocodeBatch();
    expect(geocodeProperty).not.toHaveBeenCalled();
    expect(driveRoute).toHaveBeenLastCalledWith(expect.anything(), { lat: 40, lng: -106 });
    expect(await byName("Indian Peaks")).toMatchObject({ lat: 40, lng: -106, geocodeSource: "manual", driveHours: 2 });
  });

  it("manual drive hours set drivable and survive re-routing", async () => {
    const p = await byName("Indian Peaks");
    await patchProp(p.id, { driveHours: 20 });
    expect(await byName("Indian Peaks")).toMatchObject({ driveHours: 20, isDrivable: false, driveOverridden: true });
    await db.update(property).set({ geocodeStatus: "pending" });
    driveRoute.mockClear();
    await runGeocodeBatch();
    expect(driveRoute).not.toHaveBeenCalled();
    expect((await byName("Indian Peaks")).driveHours).toBe(20);
  });

  it("reset clears overrides and re-queues", async () => {
    const p = await byName("Indian Peaks");
    await patchProp(p.id, { lat: 1, lng: 1, driveHours: 1 });
    await patchProp(p.id, { resetOverrides: true });
    expect(await byName("Indian Peaks")).toMatchObject({
      latLngOverridden: false,
      driveOverridden: false,
      lat: null,
      geocodeStatus: "pending",
    });
  });

  it("rejects invalid input", async () => {
    const p = await byName("Indian Peaks");
    expect((await patchProp(p.id, { lat: 200 })).status).toBe(400);
  });
});

describe("settings", () => {
  beforeEach(async () => {
    await ingestUpload({ filename: "x.pdf", blobUrl: "a", warnings: [], listings: [mk("1", "Five"), mk("2", "Seven"), mk("3", "Manual")] });
    driveRoute.mockResolvedValueOnce({ hours: 5, miles: 300 }).mockResolvedValueOnce({ hours: 7, miles: 450 });
    await runGeocodeBatch();
    await patchProp((await byName("Manual")).id, { driveHours: 6 });
  });
  const put = async (body: object) => PUT(new Request("http://x", json({ ...(await getSettings()), ...body })));

  it("changing max drive hours recomputes drivable without re-routing", async () => {
    driveRoute.mockClear();
    expect((await put({ maxDriveHours: 6 })).status).toBe(200);
    expect(await byName("Five")).toMatchObject({ isDrivable: true });
    expect(await byName("Seven")).toMatchObject({ isDrivable: false });
    expect(await byName("Manual")).toMatchObject({ isDrivable: true });
    expect(driveRoute).not.toHaveBeenCalled();
    expect((await props()).every((p) => p.geocodeStatus === "ok")).toBe(true);
  });

  it("changing the origin re-queues routing for non-overridden properties only", async () => {
    geocodeText.mockResolvedValue({ lat: 39.74, lng: -104.99 });
    const res = await put({ originLabel: "Denver, CO" });
    expect(await res.json()).toMatchObject({ requeued: 2 });
    expect(await getSettings()).toMatchObject({ originLabel: "Denver, CO", originLat: 39.74 });
    expect((await byName("Manual")).geocodeStatus).toBe("ok");

    driveRoute.mockClear().mockResolvedValue({ hours: 1, miles: 60 });
    geocodeProperty.mockClear();
    await runGeocodeBatch();
    expect(geocodeProperty).not.toHaveBeenCalled(); // coordinates reused, only routing re-runs
    expect(driveRoute).toHaveBeenCalledTimes(2);
    expect(driveRoute.mock.calls[0][0]).toEqual({ lat: 39.74, lng: -104.99 });
    expect(await byName("Seven")).toMatchObject({ driveHours: 1, isDrivable: true });
  });

  it("explicit coordinates skip the lookup", async () => {
    await put({ originLabel: "Home", originLat: 38.9, originLng: -104.7 });
    expect(geocodeText).not.toHaveBeenCalled();
    expect(await getSettings()).toMatchObject({ originLabel: "Home", originLat: 38.9 });
  });

  it("returns 422 when the origin can't be found", async () => {
    geocodeText.mockResolvedValue(null);
    expect((await put({ originLabel: "Nowhereville" })).status).toBe(422);
  });
});

// Runs against a real availability PDF when one is around: any PDF uploaded locally lands in
// .local-storage/ (gitignored, since the PDFs are real inventory). Skipped otherwise, e.g. in CI.
const dir = path.join(__dirname, "../.local-storage");
const pdf = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(".pdf")) : undefined;

describe.skipIf(!pdf)("upload route with the fixture PDF", () => {
  it("parses, stores, and re-upload does not duplicate properties", async () => {
    const send = () => {
      const fd = new FormData();
      fd.append("file", new File([readFileSync(path.join(dir, pdf!))], "nov.pdf", { type: "application/pdf" }));
      return upload(new Request("http://x", { method: "POST", body: fd }));
    };
    const first = await (await send()).json();
    expect(first.warnings).toEqual([]);
    expect(first.pending).toBeGreaterThan(50);
    const n = (await props()).length;
    const second = await (await send()).json();
    expect(second.rowCount).toBe(first.rowCount);
    expect(await props()).toHaveLength(n);
    expect((await getCurrentListings()).upload?.id).toBe(second.uploadId);
  });
});

describe("activity tags", () => {
  const tagsOf = async (name: string) => (await getPropertiesWithCounts()).find((p) => p.name === name)!;

  beforeEach(async () => {
    await ingestUpload({ filename: "x.pdf", blobUrl: "a", warnings: [], listings: [mk("1", "Resort"), mk("2", "Empty", "Moab", "UT")] });
  });

  it("auto-tags after geocoding and flags places with no tags", async () => {
    searchNear.mockImplementation(async (q, c) =>
      q === "[natural=beach]" && c.lat === 39.9 ? [{ name: "Test Beach", category: "natural", type: "beach", lat: c.lat, lng: c.lng }] : [],
    );
    geocodeProperty.mockImplementation(async (p) => ({ lat: p.name === "Resort" ? 39.9 : 38.5, lng: -105.8, source: "osm-city" }));
    expect(await runGeocodeBatch()).toMatchObject({ processed: 2, remaining: 0 });
    expect(await tagsOf("Resort")).toMatchObject({ tagStatus: "ok", tags: ["beach", "scenic"], untagged: false });
    expect(await tagsOf("Empty")).toMatchObject({ tagStatus: "ok", tags: [], untagged: true });
    const { rows } = await getCurrentListings();
    expect(rows.find((r) => r.property === "Resort")).toMatchObject({ tags: ["beach", "scenic"], untagged: false });
  });

  it("untagged until tagging runs; 'reviewed' clears the flag for places with no activities", async () => {
    expect((await tagsOf("Empty")).untagged).toBe(true);
    searchNear.mockResolvedValue([]);
    await runGeocodeBatch();
    const p = await tagsOf("Empty");
    expect(p.untagged).toBe(true);
    await patchProp(p.id, { tagsReviewed: true });
    expect((await tagsOf("Empty")).untagged).toBe(false);
  });

  it("manual tags win over auto tags and survive re-tagging; reset clears them", async () => {
    await runGeocodeBatch();
    const p = await tagsOf("Resort");
    await patchProp(p.id, { tags: { beach: false, scenic: false, skiing: true } });
    expect((await tagsOf("Resort")).tags).toEqual(["skiing"]);

    await db.update(property).set({ tagStatus: "pending" });
    await runGeocodeBatch();
    expect((await tagsOf("Resort")).tags).toEqual(["skiing"]);
    const beachRow = (await db.select().from(propertyTag).where(eq(propertyTag.propertyId, p.id))).find((r) => r.tag === "beach");
    expect(beachRow).toMatchObject({ osm: true, manual: false, osmEvidence: expect.stringContaining("Test Beach") });

    await patchProp(p.id, { resetTags: true });
    expect((await tagsOf("Resort")).tags).toEqual(["beach", "scenic"]);
  });

  it("moving a property (manual lat/lng) re-runs tagging at the new spot", async () => {
    await runGeocodeBatch();
    const p = await tagsOf("Resort");
    await patchProp(p.id, { lat: 10, lng: -80 });
    expect((await tagsOf("Resort")).tagStatus).toBe("pending");
    searchNear.mockClear();
    await runGeocodeBatch();
    expect(searchNear).toHaveBeenCalledWith("[natural=beach]", { lat: 10, lng: -80 }, 3);
  });

  it("a tagging failure is recorded without failing the location", async () => {
    searchNear.mockRejectedValue(new Error("Nominatim 500"));
    expect(await runGeocodeBatch()).toMatchObject({ failed: 2, remaining: 0 });
    expect(await tagsOf("Resort")).toMatchObject({ geocodeStatus: "ok", tagStatus: "failed", tagError: "Nominatim 500" });
  });

  it("settings store scoring weights and cost inputs", async () => {
    const cur = await getSettings();
    const res = await PUT(
      new Request("http://x", json({ ...cur, tickets: 5, costWeight: 0.5, tagWeights: { ...cur.tagWeights, skiing: 0 } })),
    );
    expect(res.status).toBe(200);
    expect(await getSettings()).toMatchObject({ tickets: 5, costWeight: 0.5, tagWeights: { skiing: 0, zoo_aquarium: 2 } });
    expect((await PUT(new Request("http://x", json({ ...cur, tickets: 0 })))).status).toBe(400);
  });
});

describe("flight fares", () => {
  const future = (l: ParsedListing): ParsedListing => ({ ...l, arrivalDate: "2030-03-02", checkoutDate: "2030-03-09" });
  const airportsOf = async (name: string) =>
    (await db.select().from(propertyAirport).where(eq(propertyAirport.propertyId, (await byName(name)).id))).sort(
      (a, b) => (a.driveHours ?? 0) - (b.driveHours ?? 0),
    );
  const fareOf = async (name: string) => (await getCurrentListings()).rows.find((r) => r.property === name)!.fare;

  beforeEach(async () => {
    await ingestUpload({
      filename: "x.pdf",
      blobUrl: "a",
      warnings: [],
      listings: [future(mk("1", "Near")), future(mk("2", "Resort", "Orlando", "FL")), mk("3", "Past", "Tampa", "FL")],
    });
    geocodeProperty.mockImplementation(async (p) =>
      p.name === "Near" ? { lat: 39.9, lng: -105.8, source: "osm-city" } : { lat: 28.4, lng: -81.4, source: "osm-city" },
    );
    driveRoute.mockImplementation(async (_o, to) => (to.lat > 39 ? { hours: 2, miles: 90 } : { hours: 27, miles: 1800 }));
    await runGeocodeBatch();
    // the Past listing arrives before today, so it's never priced
    await db.update(listing).set({ arrivalDate: "2020-01-01", checkoutDate: "2020-01-08" }).where(eq(listing.inventoryNumber, "3"));
  });

  it("gives located properties candidate airports, nearest first", async () => {
    const a = await airportsOf("Resort");
    expect(a.length).toBeGreaterThan(1);
    expect(a.length).toBeLessThanOrEqual(7);
    expect(a.map((x) => x.iata)).toContain("MCO");
    expect(a.every((x) => x.auto && !x.pinned && !x.excluded)).toBe(true);
    expect((await byName("Resort")).airportStatus).toBe("ok");
  });

  it("prices each fly-to search once (cached), skips drivable and past trips, and picks the best airport", async () => {
    const a = await airportsOf("Resort");
    const [near, far] = [a[0].iata, a[1].iata];
    searchFares.mockResolvedValue({
      status: "ok",
      searchUrl: "https://g/flights",
      options: [
        { iata: far, priceUsd: 900, airline: "Southwest", stops: 0, durationMin: 200 },
        { iata: near, priceUsd: 1000, airline: "United", stops: 1, durationMin: 260 },
      ],
    });
    expect(await fareStatus()).toMatchObject({ remaining: 1, refreshable: 1, usage: 0, cap: 240 });
    expect(await runFareBatch()).toMatchObject({ searched: 1, remaining: 0, usage: 1 });
    expect(searchFares).toHaveBeenCalledWith(
      expect.objectContaining({ origin: "COS,DEN", outboundDate: "2030-03-02", passengers: { adults: 1, children: 0, lapInfants: 0 } }),
    );
    expect(searchFares.mock.calls[0][0].airports).toEqual(a.map((x) => x.iata).sort());

    // the farther airport is $100 cheaper; +0.5 h each way costs 2 × 0.5 × $25 + gas, so it wins
    expect(await fareOf("Resort")).toMatchObject({ iata: far, fareUsd: 900, nearestIata: near, seats: 1, searchUrl: "https://g/flights" });
    expect(await fareOf("Near")).toBeNull(); // drivable

    // cached: nothing to do
    expect(await runFareBatch()).toMatchObject({ searched: 0, remaining: 0 });
    expect(searchFares).toHaveBeenCalledTimes(1);
    // searched per person, so a different seat count needs no new search at all
    await db.update(settings).set({ tickets: 1 });
    expect(await fareStatus()).toMatchObject({ remaining: 0, refreshable: 0 });
  });

  it("DEN: searched with COS, wins only after its drive + parking; the toggle shows either airport", async () => {
    const [near] = await airportsOf("Resort");
    searchFares.mockResolvedValue({
      status: "ok",
      searchUrl: null,
      options: [
        { origin: "COS", iata: near.iata, priceUsd: 1200, airline: "United", stops: 1, durationMin: 300 },
        { origin: "DEN", iata: near.iata, priceUsd: 600, airline: "Frontier", stops: 0, durationMin: 240 },
      ],
    });
    await runFareBatch();
    const f = (await fareOf("Resort")) as ListingFare;
    // defaults: drive 1.4 h each way at $25/h, 85 mi each way at 25 mpg × $3.50, and 8 days (7 nights + 1) × $10 parking
    const extra = 2 * 1.4 * 25 + ((2 * 85) / 25) * 3.5 + 8 * 10;
    expect(f).toMatchObject({ origin: "DEN", fareUsd: 600, airline: "Frontier" });
    expect(f.originExtraUsd).toBeCloseTo(extra);
    expect(f.byOrigin.COS).toMatchObject({ fareUsd: 1200, originExtraUsd: 0 });
    expect(fareFrom(f, "COS")).toMatchObject({ origin: "COS", fareUsd: 1200 });
    expect(fareFrom(f, "best")).toBe(f);

    // a big parking bill flips it back to COS
    await db.update(settings).set({ altOriginParkingUsdPerDay: 100 });
    expect(await fareOf("Resort")).toMatchObject({ origin: "COS", fareUsd: 1200 });
  });

  it("older COS-only quotes keep showing until the COS,DEN re-price; DEN shows as not priced", async () => {
    const [near] = await airportsOf("Resort");
    searchFares.mockResolvedValue({
      status: "ok",
      searchUrl: null,
      options: [{ iata: near.iata, priceUsd: 1000, airline: "United", stops: 0, durationMin: 200 }],
    });
    await db.update(settings).set({ altOriginAirport: "" });
    await runFareBatch(); // saved under origin "COS"
    await db.update(settings).set({ altOriginAirport: "DEN" });
    // already priced (from COS), so nothing is missing; a full refresh would search COS,DEN
    expect(await fareStatus()).toMatchObject({ remaining: 0, refreshable: 1 });
    const f = (await fareOf("Resort")) as ListingFare;
    expect(f).toMatchObject({ origin: "COS", fareUsd: 1000 });
    expect(fareFrom(f, "DEN")).toBeNull();
  });

  it("stops at the monthly cap", async () => {
    await db.update(settings).set({ serpapiMonthlyCap: 3 });
    await db.insert(apiUsage).values({ service: "serpapi", month: new Date().toISOString().slice(0, 7), count: 3 });
    expect(await runFareBatch()).toMatchObject({ searched: 0, capReached: true, remaining: 1 });
    expect(searchFares).not.toHaveBeenCalled();
  });

  it("a failed refresh keeps the older good quote", async () => {
    const [first] = await airportsOf("Resort");
    searchFares.mockResolvedValue({
      status: "ok",
      searchUrl: null,
      options: [{ iata: first.iata, priceUsd: 800, airline: "A", stops: 0, durationMin: 1 }],
    });
    await runFareBatch();
    await db.update(flightQuote).set({ fetchedAt: new Date("2020-01-01") }); // stale
    searchFares.mockRejectedValue(new Error("SerpApi 500"));
    expect(await runFareBatch()).toMatchObject({ searched: 0 }); // has a fare, so not "missing"
    expect(await runFareBatch(undefined, "refresh")).toMatchObject({ searched: 1, failed: 1, usage: 1 });
    expect(await fareOf("Resort")).toMatchObject({ fareUsd: 800 });
    const [q] = await db.select().from(flightQuote);
    expect(q).toMatchObject({ status: "ok", error: "SerpApi 500" });
  });

  it("no flights found is cached and shown as such", async () => {
    searchFares.mockResolvedValue({ status: "none", options: [], searchUrl: null });
    await runFareBatch();
    expect(await fareOf("Resort")).toMatchObject({ status: "none" });
    expect((await fareStatus()).remaining).toBe(0);
  });

  it("excluding or pinning an airport changes what gets searched; unknown codes are rejected", async () => {
    searchFares.mockResolvedValue({ status: "none", options: [], searchUrl: null });
    await runFareBatch();
    const p = await byName("Resort");
    const [first] = await airportsOf("Resort");

    expect((await patchProp(p.id, { airports: { [first.iata]: "exclude" } })).status).toBe(200);
    expect((await fareStatus()).remaining).toBe(1); // different airport list = new search
    expect((await airportsOf("Resort")).find((a) => a.iata === first.iata)).toMatchObject({ excluded: true });

    expect((await patchProp(p.id, { airports: { tpa: "pin" } })).status).toBe(200);
    expect((await byName("Resort")).airportStatus).toBe("pending"); // fetch its drive time
    await runGeocodeBatch();
    const after = await airportsOf("Resort");
    expect(after.find((a) => a.iata === "TPA")).toMatchObject({ pinned: true });
    expect(after.find((a) => a.iata === "TPA")?.driveHours).not.toBeNull();
    expect(after.find((a) => a.iata === first.iata)).toMatchObject({ excluded: true }); // survives the rebuild

    await patchProp(p.id, { airports: { [first.iata]: null } });
    await runGeocodeBatch();
    expect((await airportsOf("Resort")).find((a) => a.iata === first.iata)).toMatchObject({ excluded: false, auto: true });
    expect((await patchProp(p.id, { airports: { ZZQ: "pin" } })).status).toBe(400);
  });

  it("falls back to OSRM when ORS's matrix quota is used up", async () => {
    await db.update(property).set({ airportStatus: "pending" });
    await db.delete(propertyAirport);
    driveMatrix.mockRejectedValue(new QuotaError("OpenRouteService"));
    osrmMatrix.mockImplementation(async (_from, to) => to.map((_, i) => ({ hours: (i + 1) / 2, miles: (i + 1) * 30 })));
    expect(await runGeocodeBatch()).toMatchObject({ quotaExceeded: false, remaining: 0 });
    expect(osrmMatrix).toHaveBeenCalled();
    expect((await airportsOf("Resort")).map((a) => a.iata)).toContain("MCO");
  });

  it("drive times fall back to OSRM when ORS's directions quota is used up", async () => {
    await db.update(property).set({ geocodeStatus: "pending" });
    driveRoute.mockRejectedValue(new QuotaError("OpenRouteService directions"));
    osrmRoute.mockImplementation(async (_o, to) => (to.lat > 39 ? { hours: 2.1, miles: 95 } : null));
    expect(await runGeocodeBatch()).toMatchObject({ quotaExceeded: false, remaining: 0 });
    expect(await byName("Near")).toMatchObject({ driveHours: 2.1, isDrivable: true });
  });

  it("changing the airport rules in settings rebuilds airport lists", async () => {
    const cur = await getSettings();
    const res = await PUT(new Request("http://x", json({ ...cur, maxAirports: 2 })));
    expect(await res.json()).toMatchObject({ airportsRequeued: true });
    await runGeocodeBatch();
    const two = await airportsOf("Resort");
    expect(two).toHaveLength(2);

    // excluding one frees its slot for the next airport, and the exclusion is remembered
    await patchProp((await byName("Resort")).id, { airports: { [two[0].iata]: "exclude" } });
    await db.update(property).set({ airportStatus: "pending" });
    await runGeocodeBatch();
    const after = await airportsOf("Resort");
    expect(after.filter((a) => a.auto && !a.excluded)).toHaveLength(2);
    expect(after.find((a) => a.iata === two[0].iata)).toMatchObject({ excluded: true, auto: false });
  });
});
