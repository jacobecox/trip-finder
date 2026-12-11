import { Icon } from "@/components/icon";
import { Car, ExternalLink, MapPin, Plane, TrendingDown } from "lucide-react";
import { fmtDate, fmtHours, fmtMinutes, fmtUsd } from "@/lib/format";
import type { ClimateStats } from "@/lib/db/schema";
import { daysOf, rainOnly, SKY, skyOf } from "@/lib/weather/climate";
import type { FareInfo } from "@/lib/flights/fares";
import { originCost } from "@/lib/flights/pick";
import type { Scored } from "@/lib/scoring";
import type { Tag } from "@/lib/tags/constants";
import type { Photo } from "@/lib/photos/ref";

export interface Row {
  id: number;
  propertyId: number;
  arrivalDate: string;
  checkoutDate: string;
  unitType: string;
  priceUsd: number;
  property: string;
  city: string;
  state: string;
  country: string;
  driveHours: number | null;
  driveMiles: number | null;
  isDrivable: boolean;
  geocodeStatus: string;
  lat: number | null;
  lng: number | null;
  tags: Tag[];
  untagged: boolean;
  fare: FareInfo;
  isNew: boolean; // not on the previous list
  priceDropUsd: number; // stay got this much cheaper since the previous list (0 = no drop)
  climate: ClimateStats | null; // typical weather for these dates (null until looked up)
  forecast: ClimateStats | null; // real forecast, for stays starting within 16 days
  photo: Photo | null;
}

export type Trip = Row & Scored;

const muted = "text-xs text-muted";

export const placeLine = (r: { city: string; state: string; country: string }) =>
  [r.city, r.state, r.country].filter(Boolean).join(", ");

export function ScoreBadge({ score, color, size = "md" }: { score: number | null; color: string; size?: "sm" | "md" | "lg" }) {
  const dims = size === "lg" ? "h-12 w-12 text-lg rounded-xl" : size === "md" ? "h-8 w-10 text-sm rounded-lg" : "h-6 w-8 text-xs rounded-md";
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center font-bold text-white tabular-nums shadow-sm shadow-black/40 ${dims}`}
      style={{ background: color }}
    >
      {score == null ? "—" : Math.round(score)}
    </span>
  );
}

export function travelSummary(r: { travelMode: "drive" | "fly" | null; driveHours: number | null; fare: FareInfo }) {
  if (r.travelMode === "drive") return `drive ${fmtHours(r.driveHours)}`;
  const f = r.fare;
  if (f && "iata" in f) return `Fly to ${f.iata} · ${f.stops === 0 ? "nonstop" : `${f.stops} stop${f.stops > 1 ? "s" : ""}`}`;
  return r.travelMode === "fly" ? "Fly (est.)" : "";
}

export function scoreTitle(r: { costScore: number | null; activityScore: number }) {
  return r.costScore == null
    ? "No cost yet (location unknown)"
    : `Cost score ${Math.round(r.costScore)} · Activity score ${Math.round(r.activityScore)}`;
}

export const flightsUrl = (r: Trip) => (r.travelMode === "fly" && r.fare && "searchUrl" in r.fare ? r.fare.searchUrl : null);

/** "New" and "↓ $75" tags: what changed since the previous list. */
/** `hint` adds hover text; cards turn it off (the whole card is a link, so hover can't show it). */
export function ChangeBadges({ r, hint = true }: { r: Pick<Row, "isNew" | "priceDropUsd" | "priceUsd">; hint?: boolean }) {
  if (!r.isNew && !r.priceDropUsd) return null;
  return (
    <>
      {r.isNew && (
        <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-300" title={hint ? "Not on the previous list" : undefined}>
          New
        </span>
      )}
      {r.priceDropUsd > 0 && (
        <span
          className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300"
          title={hint ? `Stay was ${fmtUsd(r.priceUsd + r.priceDropUsd)} on the previous list` : undefined}
        >
          <Icon as={TrendingDown} className="text-current" /> {fmtUsd(r.priceDropUsd)}
        </span>
      )}
    </>
  );
}

/** The weather to show: the real forecast when the stay is close enough, else typical weather. */
export const weatherOf = (r: Pick<Row, "climate" | "forecast">) =>
  r.forecast ? { c: r.forecast, isForecast: true } : r.climate ? { c: r.climate, isForecast: false } : null;

/** Hover text for the weather chip. Forecast counts are out of the days the forecast reaches. */
export function weatherTitle(c: ClimateStats, nights: number, isForecast: boolean) {
  const sky = SKY[skyOf(c)];
  const of = isForecast ? c.days : nights;
  return [
    isForecast
      ? `Forecast${c.days < nights ? ` for the first ${c.days} of ${nights} days` : ""}: ${sky.label.toLowerCase()}`
      : `Typical for these dates (${c.years}), not a forecast: ${sky.label.toLowerCase()}`,
    `Highs around ${Math.round(c.highF)}°F, lows around ${Math.round(c.lowF)}°F`,
    `Rain on about ${daysOf(rainOnly(c), of)} of ${of} days`,
    c.snowFrac > 0.02 && `Snow on about ${daysOf(c.snowFrac, of)} of ${of} days`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** "⛅ 78°": the sky and high for the stay's dates; tagged when it's a real forecast. */
export function WeatherChip({ r, nights, hint = true }: { r: Pick<Row, "climate" | "forecast">; nights: number; hint?: boolean }) {
  const w = weatherOf(r);
  if (!w) return null;
  const sky = SKY[skyOf(w.c)];
  return (
    <span
      className="inline-flex items-center gap-1 whitespace-nowrap"
      title={hint ? weatherTitle(w.c, nights, w.isForecast) : undefined}
      aria-label={`${w.isForecast ? "Forecast" : "Typical"}: ${sky.label}, highs around ${Math.round(w.c.highF)} degrees`}
    >
      {sky.emoji} {Math.round(w.c.highF)}°
      {w.isForecast && <span className="rounded-full bg-sky-500/15 px-1.5 py-px text-[10px] font-medium text-sky-300">forecast</span>}
    </span>
  );
}

/** One-line travel summary for a trip card. */
export function TravelLine({ r, home }: { r: Trip; home: string }) {
  if (r.geocodeStatus !== "ok")
    return <span className="text-amber-300/90"><Icon as={MapPin} className="text-current" /> Still finding this resort on the map, so travel isn&apos;t priced yet</span>;
  if (r.travelMode === "drive")
    return (
      <span>
        <Icon as={Car} /> {fmtHours(r.driveHours)} drive · {Math.round(r.driveMiles ?? 0).toLocaleString()} mi
        <span className="ml-2 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">drivable</span>
      </span>
    );
  const f = r.fare;
  if (r.fareSource === "quote" && f && "iata" in f) {
    const stops = f.stops === 0 ? "nonstop" : `${f.stops} stop${f.stops > 1 ? "s" : ""}`;
    return (
      <span>
        <Icon as={Plane} /> {f.origin ?? home} → {f.iata} · {f.airline} ·{" "}
        <span className={f.stops === 0 ? "text-emerald-300" : ""}>{stops}</span>
        {f.durationMin > 0 && <span className="whitespace-nowrap"> · {fmtMinutes(f.durationMin)}</span>}
        {f.searchUrl && (
          <a className="link relative z-10 ml-2 whitespace-nowrap" href={f.searchUrl} target="_blank" rel="noreferrer">
            Google Flights <Icon as={ExternalLink} className="text-current opacity-70" />
          </a>
        )}
      </span>
    );
  }
  const none = f && "status" in f && f.status === "none";
  return (
    <span className="text-muted">
      <Icon as={Plane} /> {none ? "No flights found, so the cost is a rough estimate" : "Flight cost is an estimate until real fares are looked up"}
    </span>
  );
}

type Quote = Extract<FareInfo, { iata: string }>;

/** Every detail of a priced flight, one line each (table tooltip, trip page). */
export function flightFacts(f: Quote, tickets: number) {
  const others = Object.values(f.byOrigin ?? {}).filter((o) => o.origin !== f.origin);
  return [
    `${f.airline}: $${Math.round(f.fareUsd)} round trip ${f.seats === 1 ? "per person" : `for ${f.seats} seats`}`,
    f.stops > 0 &&
      (f.layovers?.length
        ? `Stops: ${f.layovers.map((l) => `${l.iata} ${fmtMinutes(l.minutes)}${l.overnight ? " overnight" : ""}`).join(", ")}`
        : `${f.stops} stop${f.stops > 1 ? "s" : ""} each way`),
    f.durationMin > 0 && `${fmtMinutes(f.durationMin)} outbound`,
    f.layoverUsd > 0.5 && `Layover time counted as $${Math.round(f.layoverUsd)} (both ways)`,
    f.extraDriveHours > 0.05 &&
      `+${fmtHours(f.extraDriveHours)} drive vs ${f.nearestIata} each way, counted as $${Math.round(f.extraDriveUsd)}`,
    f.nonstop && `Cheapest nonstop: ${f.nonstop.iata} ${f.nonstop.airline} $${Math.round(f.nonstop.fareUsd)}`,
    f.originExtraUsd > 0.5 && `Flying from ${f.origin}: drive there and back + parking counted as $${Math.round(f.originExtraUsd)}`,
    ...others.map(
      (o) => `From ${o.origin}: $${Math.round(originCost(o))} all-in (${o.iata}, ${o.stops === 0 ? "nonstop" : `${o.stops} stop`})`,
    ),
    tickets !== f.seats && (f.seats === 1 ? `× ${tickets} seats` : `Scaled to ${tickets} seats`),
    `Priced ${fmtDate(f.fetchedAt.slice(0, 10))}`,
  ].filter((x): x is string => !!x);
}

/** Full flight breakdown (table cell). */
export function TravelNote({ r, tickets, home, flyFrom }: { r: Trip; tickets: number; home: string; flyFrom: string }) {
  if (!r.travelMode) return null;
  if (r.travelMode === "drive") return <div className={muted}>gas, round trip</div>;
  const f = r.fare;
  if (r.fareSource === "quote" && f && "iata" in f) {
    const scaled = tickets !== f.seats;
    const label = `${f.origin && f.origin !== home ? `${f.origin}→` : ""}${f.iata} · ${f.airline}`;
    const others = Object.values(f.byOrigin ?? {}).filter((o) => o.origin !== f.origin);
    const stops =
      f.stops === 0
        ? "nonstop"
        : f.layovers?.length
          ? f.layovers.map((l) => `${l.iata} ${fmtMinutes(l.minutes)}${l.overnight ? " overnight" : ""}`).join(", ")
          : `${f.stops} stop${f.stops > 1 ? "s" : ""}`;
    const title = flightFacts(f, tickets).join("\n");
    return (
      <div className={`${muted} max-w-64 whitespace-normal`} title={title}>
        {f.searchUrl ? (
          <a className="underline decoration-dotted hover:text-accent" href={f.searchUrl} target="_blank" rel="noreferrer">
            <Icon as={Plane} /> {label}
          </a>
        ) : (
          <>
            <Icon as={Plane} /> {label}
          </>
        )}
        <div className={f.stops === 0 ? "text-emerald-300" : ""}>
          {f.stops > 0 && f.layovers?.length ? `${f.stops} stop${f.stops > 1 ? "s" : ""}: ` : ""}
          {stops}
          {f.durationMin > 0 && ` · ${fmtMinutes(f.durationMin)}`}
        </div>
        {f.nonstop && (
          <div>
            nonstop {f.nonstop.iata} {fmtUsd(f.nonstop.fareUsd)}
          </div>
        )}
        {f.extraDriveHours > 0.05 && <div>+{fmtHours(f.extraDriveHours)} drive vs {f.nearestIata}</div>}
        {f.originExtraUsd > 0.5 && (
          <div>
            +{fmtUsd(f.originExtraUsd)} {f.origin} drive &amp; parking
          </div>
        )}
        {others.map((o) => (
          <div key={o.origin}>
            vs {o.origin} {fmtUsd(originCost(o))}
          </div>
        ))}
        {scaled && <div>≈ {tickets} seats</div>}
      </div>
    );
  }
  const none = f && "status" in f && f.status === "none";
  const notFromHere = flyFrom !== "best" && !f;
  return (
    <div className={muted}>
      {none ? "no flights found · est." : notFromHere ? `not priced from ${flyFrom} yet · est.` : `${tickets} flights, est.`}
    </div>
  );
}
