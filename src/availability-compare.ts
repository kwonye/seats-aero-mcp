/**
 * Offline comparison of cached Seats.aero availability objects.
 *
 * Everything here is a pure function over data the caller already has (for
 * example, the `data` array returned by seats_aero_cached_search). It never
 * calls the Seats.aero API, so it adds no upstream quota usage and needs no
 * plan-specific access.
 */

export const CABINS = ["economy", "premium", "business", "first"] as const;
export type Cabin = (typeof CABINS)[number];

const CABIN_PREFIX: Record<Cabin, "Y" | "W" | "J" | "F"> = {
  economy: "Y",
  premium: "W",
  business: "J",
  first: "F"
};

/** Loose shape of an availability object; unknown fields are ignored. */
export type AvailabilityRecord = Record<string, unknown>;

export interface CompareOptions {
  cabins?: readonly Cabin[];
  /** Maximum ranked options returned per cabin. */
  maxResultsPerCabin?: number;
  /** Only keep options with at least this many remaining seats (when the record reports a count). */
  minSeats?: number;
  /** Only keep nonstop options. */
  onlyDirect?: boolean;
}

export interface CabinOption {
  id?: string;
  date?: string;
  origin?: string;
  destination?: string;
  source?: string;
  mileageCost: number;
  totalTaxes?: number;
  taxesCurrency?: string;
  remainingSeats?: number;
  direct?: boolean;
  airlines: string[];
  updatedAt?: string;
  notes: string[];
}

export interface CabinComparison {
  cabin: Cabin;
  optionCount: number;
  programs: string[];
  options: CabinOption[];
  summary: string;
}

export interface AvailabilityComparison {
  recordsAnalyzed: number;
  recordsSkipped: number;
  cabins: CabinComparison[];
  caveats: string[];
}

export function compareAvailability(
  records: readonly AvailabilityRecord[],
  options: CompareOptions = {}
): AvailabilityComparison {
  const cabins = options.cabins?.length ? [...new Set(options.cabins)] : [...CABINS];
  const maxResults = options.maxResultsPerCabin ?? 5;
  let skipped = 0;

  const perCabin = new Map<Cabin, CabinOption[]>(cabins.map((cabin) => [cabin, []]));
  for (const record of records) {
    if (!isObject(record)) {
      skipped += 1;
      continue;
    }
    let usable = false;
    for (const cabin of cabins) {
      const option = extractOption(record, cabin);
      if (!option) {
        continue;
      }
      usable = true;
      if (options.onlyDirect && option.direct !== true) {
        continue;
      }
      if (options.minSeats !== undefined && option.remainingSeats !== undefined && option.remainingSeats < options.minSeats) {
        continue;
      }
      perCabin.get(cabin)!.push(option);
    }
    if (!usable) {
      skipped += 1;
    }
  }

  const comparisons = cabins.map((cabin) => {
    const all = perCabin.get(cabin)!.sort(compareOptions);
    const programs = [...new Set(all.map((option) => option.source).filter(isString))].sort();
    const ranked = all.slice(0, maxResults);
    annotateRelative(ranked);
    return {
      cabin,
      optionCount: all.length,
      programs,
      options: ranked,
      summary: summarize(cabin, all, programs)
    };
  });

  return {
    recordsAnalyzed: records.length,
    recordsSkipped: skipped,
    cabins: comparisons,
    caveats: buildCaveats(comparisons)
  };
}

function extractOption(record: AvailabilityRecord, cabin: Cabin): CabinOption | undefined {
  const p = CABIN_PREFIX[cabin];
  if (record[`${p}Available`] !== true) {
    return undefined;
  }
  const mileageCost = toNumber(record[`${p}MileageCost`]);
  if (mileageCost === undefined || mileageCost <= 0) {
    return undefined;
  }

  const route = isObject(record.Route) ? record.Route : {};
  const rawTaxes = toNumber(record[`${p}TotalTaxes`]);
  const option: CabinOption = {
    id: stringOrUndefined(record.ID),
    date: stringOrUndefined(record.Date),
    origin: stringOrUndefined(route.OriginAirport),
    destination: stringOrUndefined(route.DestinationAirport),
    source: stringOrUndefined(record.Source) ?? stringOrUndefined(route.Source),
    mileageCost,
    // Seats.aero reports taxes in the currency's minor unit (e.g. cents).
    totalTaxes: rawTaxes === undefined ? undefined : rawTaxes / 100,
    taxesCurrency: stringOrUndefined(record.TaxesCurrency),
    remainingSeats: toNumber(record[`${p}RemainingSeats`]),
    direct: typeof record[`${p}Direct`] === "boolean" ? (record[`${p}Direct`] as boolean) : undefined,
    airlines: splitAirlines(record[`${p}Airlines`]),
    updatedAt: stringOrUndefined(record.UpdatedAt),
    notes: []
  };
  option.notes.push(...describe(option));
  return option;
}

function describe(option: CabinOption): string[] {
  const notes: string[] = [];
  if (option.direct === true) {
    notes.push("nonstop");
  } else if (option.direct === false) {
    notes.push("connecting itinerary");
  }
  if (option.remainingSeats !== undefined && option.remainingSeats > 0) {
    notes.push(
      option.remainingSeats === 1
        ? "only 1 seat reported; may not suit multiple travelers"
        : `${option.remainingSeats} seats reported`
    );
  }
  if (option.airlines.length > 1) {
    notes.push(`mixed carriers (${option.airlines.join(", ")})`);
  }
  return notes;
}

function annotateRelative(ranked: CabinOption[]): void {
  const best = ranked[0];
  if (!best) {
    return;
  }
  best.notes.unshift("lowest mileage in this comparison");
  // Miles are only comparable within one program, so deltas are per program.
  const bestByProgram = new Map<string, CabinOption>();
  for (const option of ranked) {
    if (!option.source) {
      continue;
    }
    const programBest = bestByProgram.get(option.source);
    if (!programBest) {
      bestByProgram.set(option.source, option);
      continue;
    }
    const delta = option.mileageCost - programBest.mileageCost;
    if (delta > 0) {
      option.notes.unshift(`${delta.toLocaleString("en-US")} more miles than the best ${option.source} option`);
    }
  }
}

function compareOptions(a: CabinOption, b: CabinOption): number {
  return (
    a.mileageCost - b.mileageCost ||
    (a.totalTaxes ?? Number.POSITIVE_INFINITY) - (b.totalTaxes ?? Number.POSITIVE_INFINITY) ||
    Number(b.direct === true) - Number(a.direct === true) ||
    (b.remainingSeats ?? 0) - (a.remainingSeats ?? 0) ||
    (a.date ?? "").localeCompare(b.date ?? "")
  );
}

function summarize(cabin: Cabin, all: CabinOption[], programs: string[]): string {
  const best = all[0];
  if (!best) {
    return `No ${cabin} availability in the supplied records.`;
  }
  const where = [best.origin && best.destination ? `${best.origin}-${best.destination}` : undefined, best.date]
    .filter(Boolean)
    .join(" on ");
  const taxes =
    best.totalTaxes !== undefined ? ` + ${best.totalTaxes.toFixed(2)} ${best.taxesCurrency ?? ""}`.trimEnd() : "";
  return (
    `${all.length} ${cabin} option(s) across ${programs.length || "unknown"} program(s). ` +
    `Lowest: ${best.mileageCost.toLocaleString("en-US")} ${best.source ?? "unknown program"} miles${taxes}` +
    (where ? ` (${where})` : "") +
    "."
  );
}

function buildCaveats(comparisons: CabinComparison[]): string[] {
  const caveats = [
    "Results come from cached availability supplied as input and may be stale; confirm with the airline or program before transferring points.",
    "Taxes are converted from minor currency units (e.g. cents) as reported by Seats.aero."
  ];
  if (comparisons.some((comparison) => comparison.programs.length > 1)) {
    caveats.push(
      "Mileage from different programs is not directly comparable: each program's miles have a different value and transfer path."
    );
  }
  return caveats;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function splitAirlines(value: unknown): string[] {
  if (typeof value !== "string") {
    return [];
  }
  return [...new Set(value.split(",").map((part) => part.trim()).filter(Boolean))];
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
