/**
 * Offline comparison of cached Seats.aero availability objects.
 *
 * Everything here is a pure function over data the caller already has (for
 * example, the `data` array returned by seats_aero_cached_search). It never
 * calls the Seats.aero API, so it adds no upstream quota usage and needs no
 * plan-specific access.
 *
 * Ranking semantics:
 * - Options are grouped by mileage program and ranked only within a program.
 *   Point costs from different programs are never compared or called "best".
 * - Taxes are a tiebreak only when every tied option shares one known currency.
 * - A reported seat count of 0 is treated as unknown, not as "no seats".
 */

export const CABINS = ["economy", "premium", "business", "first"] as const;
export type Cabin = (typeof CABINS)[number];

const CABIN_PREFIX: Record<Cabin, "Y" | "W" | "J" | "F"> = {
  economy: "Y",
  premium: "W",
  business: "J",
  first: "F"
};

/**
 * Currencies whose TotalTaxes minor-unit encoding is confirmed by the public
 * Seats.aero documentation example (TotalTaxes 1290, USD = $12.90). Other
 * currencies keep their raw value and are labelled as unconfirmed.
 */
const CONFIRMED_MINOR_UNIT_CURRENCIES: ReadonlySet<string> = new Set(["USD"]);

/** Loose shape of an availability object; unknown fields are ignored. */
export type AvailabilityRecord = Record<string, unknown>;

export interface CompareOptions {
  cabins?: readonly Cabin[];
  /** Maximum ranked options returned per program within each cabin. */
  maxResultsPerProgram?: number;
  /**
   * Keep only options with a verified seat count of at least this many seats.
   * Options whose count is unknown are reported separately.
   */
  minSeats?: number;
  /** Only keep options explicitly reported as nonstop. */
  onlyDirect?: boolean;
}

export interface TaxInfo {
  /** Value exactly as reported by Seats.aero. */
  raw: number;
  currency: string | null;
  /** Major-unit amount; present only when the unit encoding is confirmed. */
  amount?: number;
  unitsConfirmed: boolean;
  units: string;
}

export interface CabinOption {
  id: string | null;
  date: string | null;
  origin: string | null;
  destination: string | null;
  program: string | null;
  mileageCost: number;
  taxes: TaxInfo | null;
  /** Verified seat count, or null when not reported (including a reported 0). */
  remainingSeats: number | null;
  seatCountKnown: boolean;
  direct: boolean | null;
  airlines: string[];
  updatedAt: string | null;
  notes: string[];
}

export interface ProgramComparison {
  /** Mileage program (Seats.aero source), or null if the record did not say. */
  program: string | null;
  optionCount: number;
  options: CabinOption[];
  /** Present only when minSeats is set: matches whose seat count is unknown. */
  unknownSeatCountOptions?: CabinOption[];
  summary: string;
}

export interface CabinComparison {
  cabin: Cabin;
  optionCount: number;
  programs: ProgramComparison[];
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
  const cabins = options.cabins?.length ? CABINS.filter((cabin) => options.cabins!.includes(cabin)) : [...CABINS];
  const maxResults = options.maxResultsPerProgram ?? 5;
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
      perCabin.get(cabin)!.push(option);
    }
    if (!usable) {
      skipped += 1;
    }
  }

  const comparisons = cabins.map((cabin) =>
    compareCabin(cabin, perCabin.get(cabin)!, maxResults, options.minSeats)
  );

  return {
    recordsAnalyzed: records.length,
    recordsSkipped: skipped,
    cabins: comparisons,
    caveats: buildCaveats(comparisons, options.minSeats)
  };
}

function compareCabin(
  cabin: Cabin,
  cabinOptions: CabinOption[],
  maxResults: number,
  minSeats: number | undefined
): CabinComparison {
  const groups = new Map<string | null, CabinOption[]>();
  for (const option of cabinOptions) {
    const group = groups.get(option.program) ?? [];
    group.push(option);
    groups.set(option.program, group);
  }

  // Programs are listed alphabetically (unknown last), never by price.
  const programNames = [...groups.keys()].sort(compareProgramNames);
  const programs = programNames.map((program) => {
    const ranked = rankWithinProgram(groups.get(program)!);
    let matches = ranked;
    let unknown: CabinOption[] | undefined;
    if (minSeats !== undefined) {
      matches = ranked.filter((option) => option.remainingSeats !== null && option.remainingSeats >= minSeats);
      unknown = ranked.filter((option) => option.remainingSeats === null);
    }
    annotateWithinProgram(matches, program);
    unknown?.forEach((option) => option.notes.unshift(`seat count unknown; not verified to have ${minSeats}+ seats`));

    const comparison: ProgramComparison = {
      program,
      optionCount: matches.length,
      options: matches.slice(0, maxResults),
      summary: summarizeProgram(program, matches, unknown)
    };
    if (unknown !== undefined) {
      comparison.unknownSeatCountOptions = unknown.slice(0, maxResults);
    }
    return comparison;
  });

  const optionCount = programs.reduce((total, program) => total + program.optionCount, 0);
  return { cabin, optionCount, programs, summary: summarizeCabin(cabin, programs) };
}

/**
 * Deterministic within-program ranking: mileage ascending; then, only inside a
 * block of equal mileage whose options all share one known currency, taxes
 * ascending; then nonstop first, more verified seats, earlier date, ID.
 */
function rankWithinProgram(options: CabinOption[]): CabinOption[] {
  const sorted = [...options].sort((a, b) => a.mileageCost - b.mileageCost || compareStable(a, b));
  const result: CabinOption[] = [];
  for (let start = 0; start < sorted.length; ) {
    let end = start + 1;
    while (end < sorted.length && sorted[end]!.mileageCost === sorted[start]!.mileageCost) {
      end += 1;
    }
    const block = sorted.slice(start, end);
    const currencies = new Set(block.map((option) => option.taxes?.currency ?? null));
    const taxComparable =
      block.length > 1 && currencies.size === 1 && !currencies.has(null) && block.every((option) => option.taxes);
    if (taxComparable) {
      block.sort((a, b) => a.taxes!.raw - b.taxes!.raw || compareStable(a, b));
    }
    result.push(...block);
    start = end;
  }
  return result;
}

function compareStable(a: CabinOption, b: CabinOption): number {
  return (
    Number(b.direct === true) - Number(a.direct === true) ||
    (b.remainingSeats ?? -1) - (a.remainingSeats ?? -1) ||
    (a.date ?? "").localeCompare(b.date ?? "") ||
    (a.id ?? "").localeCompare(b.id ?? "")
  );
}

function compareProgramNames(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a.localeCompare(b);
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
  const reportedSeats = toNumber(record[`${p}RemainingSeats`]);
  // Seats.aero documents that 0 remaining seats may mean "unknown".
  const remainingSeats = reportedSeats !== undefined && reportedSeats > 0 ? reportedSeats : null;
  const direct = record[`${p}Direct`];

  const option: CabinOption = {
    id: stringOrNull(record.ID),
    date: stringOrNull(record.Date),
    origin: stringOrNull(route.OriginAirport),
    destination: stringOrNull(route.DestinationAirport),
    program: stringOrNull(record.Source) ?? stringOrNull(route.Source),
    mileageCost,
    taxes: taxInfo(toNumber(record[`${p}TotalTaxes`]), stringOrNull(record.TaxesCurrency)),
    remainingSeats,
    seatCountKnown: remainingSeats !== null,
    direct: typeof direct === "boolean" ? direct : null,
    airlines: splitAirlines(record[`${p}Airlines`]),
    updatedAt: stringOrNull(record.UpdatedAt),
    notes: []
  };
  option.notes.push(...describe(option));
  return option;
}

function taxInfo(raw: number | undefined, currency: string | null): TaxInfo | null {
  if (raw === undefined) {
    return null;
  }
  const normalized = currency?.toUpperCase() ?? null;
  if (normalized && CONFIRMED_MINOR_UNIT_CURRENCIES.has(normalized)) {
    return { raw, currency: normalized, amount: raw / 100, unitsConfirmed: true, units: `${normalized} minor units (cents)` };
  }
  return { raw, currency: normalized, unitsConfirmed: false, units: "raw value; units unconfirmed" };
}

function formatTaxes(taxes: TaxInfo | null): string {
  if (!taxes) {
    return "taxes not reported";
  }
  if (taxes.amount !== undefined) {
    return `${taxes.amount.toFixed(2)} ${taxes.currency}`;
  }
  return `raw taxes ${taxes.raw}${taxes.currency ? ` ${taxes.currency}` : " (currency unknown)"}, units unconfirmed`;
}

function describe(option: CabinOption): string[] {
  const notes: string[] = [];
  if (option.direct === true) {
    notes.push("nonstop");
  } else if (option.direct === false) {
    notes.push("connecting itinerary");
  }
  if (option.remainingSeats === null) {
    notes.push("seat count not reported (0 may mean unknown)");
  } else if (option.remainingSeats === 1) {
    notes.push("only 1 seat reported; may not suit multiple travelers");
  } else {
    notes.push(`${option.remainingSeats} seats reported`);
  }
  if (option.airlines.length > 1) {
    notes.push(`mixed carriers (${option.airlines.join(", ")})`);
  }
  return notes;
}

function annotateWithinProgram(ranked: CabinOption[], program: string | null): void {
  const best = ranked[0];
  if (!best) {
    return;
  }
  const label = program ?? "unknown program";
  best.notes.unshift(`lowest mileage within ${label}`);
  for (const option of ranked.slice(1)) {
    const delta = option.mileageCost - best.mileageCost;
    if (delta > 0) {
      option.notes.unshift(`${delta.toLocaleString("en-US")} more ${label} miles than its lowest option`);
    }
  }
}

function summarizeProgram(program: string | null, matches: CabinOption[], unknown?: CabinOption[]): string {
  const label = program ?? "unknown program";
  const unknownText = unknown?.length ? ` ${unknown.length} more with unknown seat count listed separately.` : "";
  const best = matches[0];
  if (!best) {
    return `No verified ${label} options.${unknownText}`;
  }
  const where = [best.origin && best.destination ? `${best.origin}-${best.destination}` : undefined, best.date]
    .filter(Boolean)
    .join(" on ");
  return (
    `${matches.length} ${label} option(s); lowest ${best.mileageCost.toLocaleString("en-US")} ${label} miles ` +
    `(${formatTaxes(best.taxes)})${where ? ` ${where}` : ""}.${unknownText}`
  );
}

function summarizeCabin(cabin: Cabin, programs: ProgramComparison[]): string {
  if (programs.length === 0) {
    return `No ${cabin} availability in the supplied records.`;
  }
  const parts = programs.map((group) => {
    const label = group.program ?? "unknown program";
    const best = group.options[0];
    return best ? `${label} from ${best.mileageCost.toLocaleString("en-US")} miles` : `${label}: no verified options`;
  });
  return (
    `${cabin}: ${parts.join("; ")}. ` +
    (programs.length > 1 ? "Point costs are ranked within each program only and are not comparable across programs." : "")
  ).trimEnd();
}

function buildCaveats(comparisons: CabinComparison[], minSeats: number | undefined): string[] {
  const caveats = [
    "Results come from cached availability supplied as input and may be stale; confirm with the airline or program before transferring points.",
    "Options are ranked only within one mileage program. Points from different programs have different values and are never ranked against each other.",
    "Taxes are converted only for USD (minor units, per the Seats.aero documentation example); other values are kept raw with units unconfirmed, and taxes in different or unknown currencies are never compared.",
    "A reported remaining-seat count of 0 may mean unknown and is shown as null."
  ];
  if (minSeats !== undefined) {
    caveats.push(
      `options lists only verified matches with ${minSeats}+ seats; unknownSeatCountOptions lists options whose seat count was not reported.`
    );
  }
  if (comparisons.some((comparison) => comparison.programs.some((group) => group.program === null))) {
    caveats.push("Some records did not name their program; they are grouped under program null.");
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

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
