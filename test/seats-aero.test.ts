import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { test } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";

import { readFileSync } from "node:fs";

import { compareAvailability } from "../src/availability-compare.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { createSeatsAeroMcpServer } from "../src/mcp-server.js";
import { SeatsAeroClient, type FetchImplementation } from "../src/seats-aero-client.js";

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function config(plan: AppConfig["plan"]): AppConfig {
  return {
    apiKey: "test-secret",
    plan,
    baseUrl: "https://seats.aero/partnerapi",
    requestTimeoutMs: 1_000,
    httpHost: "127.0.0.1",
    httpPort: 30_001
  };
}

function mockFetch(...responses: Array<{ status?: number; body: unknown }>): {
  calls: FetchCall[];
  fetchImplementation: FetchImplementation;
} {
  const calls: FetchCall[] = [];
  let index = 0;
  const fetchImplementation: FetchImplementation = async (input, init) => {
    calls.push({ url: String(input), init });
    const response = responses[Math.min(index++, responses.length - 1)];
    return new Response(JSON.stringify(response.body), {
      status: response.status ?? 200,
      headers: { "content-type": "application/json" }
    });
  };
  return { calls, fetchImplementation };
}

async function callTool(
  appConfig: AppConfig,
  fetchImplementation: FetchImplementation,
  name: string,
  args: Record<string, unknown>
) {
  const apiClient = new SeatsAeroClient({
    apiKey: appConfig.apiKey,
    baseUrl: appConfig.baseUrl,
    timeoutMs: appConfig.requestTimeoutMs,
    fetchImplementation
  });
  const handler = createMcpHandler(() => createSeatsAeroMcpServer(appConfig, apiClient));
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init))
  });
  const client = new Client(
    { name: "seats-aero-test-client", version: "0.1.0" },
    { versionNegotiation: { mode: "auto" } }
  );

  try {
    await client.connect(transport);
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
    await handler.close();
  }
}

function textResult(result: { content?: Array<{ type: string; text?: string }> }): string {
  const text = result.content?.find((content) => content.type === "text")?.text;
  assert.ok(text, "expected a text content block");
  return text;
}

test("serializes GET requests and sends the raw Partner-Authorization key", async () => {
  const mocked = mockFetch({ body: { ok: true } });
  const client = new SeatsAeroClient({
    apiKey: "raw-key",
    baseUrl: "https://seats.aero/partnerapi",
    fetchImplementation: mocked.fetchImplementation
  });

  await client.get("/destinations", { origin_airport: "SFO", include_filtered: false });

  assert.equal(
    mocked.calls[0]?.url,
    "https://seats.aero/partnerapi/destinations?origin_airport=SFO&include_filtered=false"
  );
  assert.equal(mocked.calls[0]?.init?.headers
    ? new Headers(mocked.calls[0].init.headers).get("Partner-Authorization")
    : null, "raw-key");
  assert.equal(new Headers(mocked.calls[0]?.init?.headers).get("User-Agent"), "seats-aero-mcp");
  assert.equal(new Headers(mocked.calls[0]?.init?.headers).get("Authorization"), null);
});

test("award searches reject impossible or reversed dates before using the API", async () => {
  const invalidCases = [
    ["seats_aero_cached_search", {
      originAirports: ["SEA"], destinationAirports: ["HND"], startDate: "2027-02-29"
    }, /valid date/i],
    ["seats_aero_cached_search", {
      originAirports: ["SEA"], destinationAirports: ["HND"], startDate: "2028-03-01", endDate: "2028-02-29"
    }, /endDate must be on or after startDate/i],
    ["seats_aero_bulk_availability", {
      source: "aeroplan", startDate: "2028-04-01", endDate: "2028-04-00"
    }, /valid date/i],
    ["seats_aero_bulk_availability", {
      source: "aeroplan", startDate: "2028-04-02", endDate: "2028-04-01"
    }, /endDate must be on or after startDate/i],
    ["seats_aero_live_search", {
      source: "aeroplan", originAirport: "SEA", destinationAirport: "HND", departureDate: "2028-04-31"
    }, /valid date/i]
  ] as const;
  const mocked = mockFetch({ body: { data: [] } });

  for (const [name, args, error] of invalidCases) {
    const invalid = await callTool(config("commercial"), mocked.fetchImplementation, name, args);
    assert.equal(invalid.isError, true, name);
    assert.match(textResult(invalid), error);
  }
  assert.equal(mocked.calls.length, 0);

  const valid = await callTool(config("commercial"), mocked.fetchImplementation, "seats_aero_cached_search", {
    originAirports: ["SEA"], destinationAirports: ["HND"], startDate: "2028-02-29", endDate: "2028-02-29"
  });
  assert.equal(valid.isError, undefined);
  assert.equal(mocked.calls.length, 1);
  const query = new URL(mocked.calls[0]!.url).searchParams;
  assert.equal(query.get("start_date"), "2028-02-29");
  assert.equal(query.get("end_date"), "2028-02-29");
});

test("get destinations requires exactly one direction and serializes it", async () => {
  const mocked = mockFetch({ body: [{ airport: "JFK" }] });
  const result = await callTool(config("pro"), mocked.fetchImplementation, "seats_aero_get_destinations", {
    originAirport: "sfo"
  });

  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(textResult(result)), [{ airport: "JFK" }]);
  assert.match(mocked.calls[0]?.url ?? "", /origin_airport=SFO/);
  assert.doesNotMatch(mocked.calls[0]?.url ?? "", /destination_airport/);

  const invalidMock = mockFetch({ body: { shouldNot: "be called" } });
  const invalid = await callTool(config("pro"), invalidMock.fetchImplementation, "seats_aero_get_destinations", {
    originAirport: "SFO",
    destinationAirport: "JFK"
  });
  assert.equal(invalid.isError, true);
  assert.match(textResult(invalid), /exactly one/i);
  assert.equal(invalidMock.calls.length, 0);
});

test("refresh cached data is Pro-only and posts availability_ids", async () => {
  const mocked = mockFetch({ body: { complete: false, items: [{ id: "a", status: "queued" }] } });
  const proConfig = config("pro");
  const first = await callTool(proConfig, mocked.fetchImplementation, "seats_aero_refresh_cached_data", {
    availabilityIds: ["a", "b"]
  });

  assert.equal(first.isError, undefined);
  assert.deepEqual(JSON.parse(String(mocked.calls[0]?.init?.body)), { availability_ids: ["a", "b"] });
  assert.equal(new Headers(mocked.calls[0]?.init?.headers).get("content-type"), "application/json");
  assert.equal(new Headers(mocked.calls[0]?.init?.headers).get("User-Agent"), "seats-aero-mcp");

  const commercialMock = mockFetch({ body: { shouldNot: "be called" } });
  const commercial = await callTool(config("commercial"), commercialMock.fetchImplementation, "seats_aero_refresh_cached_data", {
    availabilityIds: ["a"]
  });
  assert.equal(commercial.isError, true);
  assert.match(textResult(commercial), /Pro API key/i);
  assert.equal(commercialMock.calls.length, 0);
});

test("refresh status can be polled by repeating the same call without internal retries", async () => {
  const mocked = mockFetch(
    { body: { complete: false, items: [{ id: "a", status: "queued" }] } },
    { body: { complete: true, items: [{ id: "a", status: "complete" }] } }
  );
  const appConfig = config("pro");
  const first = await callTool(appConfig, mocked.fetchImplementation, "seats_aero_refresh_cached_data", {
    availabilityIds: ["a"]
  });
  const second = await callTool(appConfig, mocked.fetchImplementation, "seats_aero_refresh_cached_data", {
    availabilityIds: ["a"]
  });

  assert.equal(JSON.parse(textResult(first)).complete, false);
  assert.equal(JSON.parse(textResult(second)).complete, true);
  assert.equal(mocked.calls.length, 2);
});

test("Live Search is commercial-only", async () => {
  const commercialMock = mockFetch({ body: [{ id: "live-trip" }] });
  const commercial = await callTool(config("commercial"), commercialMock.fetchImplementation, "seats_aero_live_search", {
    originAirport: "SFO",
    destinationAirport: "LHR",
    departureDate: "2026-09-01",
    source: "united",
    seatCount: 2
  });
  assert.equal(commercial.isError, undefined);
  assert.deepEqual(JSON.parse(textResult(commercial)), [{ id: "live-trip" }]);
  assert.equal(JSON.parse(String(commercialMock.calls[0]?.init?.body)).origin_airport, "SFO");

  const proMock = mockFetch({ body: { shouldNot: "be called" } });
  const pro = await callTool(config("pro"), proMock.fetchImplementation, "seats_aero_live_search", {
    originAirport: "SFO",
    destinationAirport: "LHR",
    departureDate: "2026-09-01",
    source: "united"
  });
  assert.equal(pro.isError, true);
  assert.match(textResult(pro), /commercial/i);
  assert.equal(proMock.calls.length, 0);
});

test("upstream errors are returned as tool errors without leaking the API key", async () => {
  const mocked = mockFetch({ status: 403, body: { error: "bad test-secret credential" } });
  const result = await callTool(config("pro"), mocked.fetchImplementation, "seats_aero_get_routes", {
    source: "united"
  });

  assert.equal(result.isError, true);
  assert.match(textResult(result), /HTTP 403/);
  assert.doesNotMatch(textResult(result), /test-secret/);
});

test("request timeouts abort the upstream request", async () => {
  const client = new SeatsAeroClient({
    apiKey: "timeout-key",
    timeoutMs: 10,
    fetchImplementation: async (_input, init) => {
      await new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
          once: true
        });
      });
      throw new Error("unreachable");
    }
  });

  await assert.rejects(() => client.get("/routes", { source: "united" }), /timed out after 10ms/);
});

const syntheticAvailability = (
  JSON.parse(readFileSync(new URL("./fixtures/synthetic-availability.json", import.meta.url), "utf8")) as {
    data: Array<Record<string, unknown>>;
  }
).data;

type Comparison = ReturnType<typeof compareAvailability>;

function programGroup(result: Comparison, cabin: string, program: string | null) {
  const group = result.cabins.find((entry) => entry.cabin === cabin)?.programs.find((entry) => entry.program === program);
  assert.ok(group, `expected ${cabin}/${program} group`);
  return group;
}

test("compareAvailability groups by program and never ranks points across programs", () => {
  const result = compareAvailability(syntheticAvailability);

  assert.equal(result.recordsAnalyzed, 8);
  assert.equal(result.recordsSkipped, 1);
  assert.deepEqual(result.cabins.map((cabin) => cabin.cabin), ["economy", "premium", "business", "first"]);

  const economy = result.cabins.find((cabin) => cabin.cabin === "economy")!;
  // Alphabetical program order (unknown last), not cheapest-first: the 10,000-point
  // unnamed-program option must not be promoted above the others.
  assert.deepEqual(economy.programs.map((group) => group.program), ["programone", "programthree", "programtwo", null]);
  assert.doesNotMatch(economy.summary, /\bbest\b|lowest overall/i);
  assert.match(economy.summary, /not comparable across programs/);

  for (const cabin of result.cabins) {
    for (const group of cabin.programs) {
      for (const option of group.options) {
        assert.equal(option.program, group.program, "options stay inside their program");
        assert.ok(!option.notes.some((note) => /lowest mileage in this comparison/.test(note)));
      }
    }
  }

  const business = result.cabins.find((cabin) => cabin.cabin === "business")!;
  const businessOne = programGroup(result, "business", "programone");
  assert.deepEqual(businessOne.options.map((option) => option.mileageCost), [70000, 85000]);
  assert.ok(businessOne.options[0]?.notes.includes("lowest mileage within programone"));
  assert.ok(businessOne.options[1]?.notes.includes("15,000 more programone miles than its lowest option"));
  assert.ok(businessOne.options[1]?.notes.includes("mixed carriers (ZZ, QQ)"));
  // programtwo's cheaper 60,000-point fare is not used as a baseline for programone.
  assert.deepEqual(programGroup(result, "business", "programtwo").options.map((option) => option.id), ["synthetic-avail-003"]);
  assert.equal(business.optionCount, 3);

  assert.deepEqual(result.cabins.find((cabin) => cabin.cabin === "first")?.programs, []);
  assert.ok(result.caveats.some((caveat) => /never ranked against each other/.test(caveat)));
});

test("compareAvailability reports cached summary taxes raw with units unconfirmed", () => {
  const result = compareAvailability(syntheticAvailability, { cabins: ["economy"] });

  // Summary YTotalTaxes is never converted, including USD.
  const usd = programGroup(result, "economy", "programtwo").options[0]!;
  assert.deepEqual(usd.taxes, {
    raw: 1290,
    currency: "USD",
    unitsConfirmed: false,
    units: "raw provider-reported value; units unconfirmed"
  });
  assert.match(programGroup(result, "economy", "programtwo").summary, /raw taxes 1290 USD, units unconfirmed/);
  assert.doesNotMatch(JSON.stringify(result), /12\.9|"amount"/);

  const eur = programGroup(result, "economy", "programthree").options.find((option) => option.id === "synthetic-avail-006")!;
  assert.deepEqual(eur.taxes, {
    raw: 100,
    currency: "EUR",
    unitsConfirmed: false,
    units: "raw provider-reported value; units unconfirmed"
  });

  const unknownCurrency = programGroup(result, "economy", null).options[0]!;
  assert.equal(unknownCurrency.taxes?.currency, null);
  assert.equal(unknownCurrency.taxes?.unitsConfirmed, false);
  assert.match(programGroup(result, "economy", null).summary, /raw taxes 500 \(currency unknown\), units unconfirmed/);
  assert.ok(result.caveats.some((caveat) => /not converted/.test(caveat)));
});

test("compareAvailability breaks ties on taxes only within one known currency", () => {
  const result = compareAvailability(syntheticAvailability, { cabins: ["economy"] });

  // Same program, same mileage, both USD: the lower raw provider-reported value
  // (1290 < 5600) orders first even though the other option has a verified
  // seat count. Only raw values are ordered; nothing is converted.
  assert.deepEqual(
    programGroup(result, "economy", "programone").options.map((option) => option.id),
    ["synthetic-avail-005", "synthetic-avail-001"]
  );

  // Same mileage, EUR 100 vs GBP 9000: raw fee numbers are not compared, so the
  // nonstop option ranks first rather than the smaller raw number.
  assert.deepEqual(
    programGroup(result, "economy", "programthree").options.map((option) => option.id),
    ["synthetic-avail-007", "synthetic-avail-006"]
  );

  // Deterministic regardless of input order.
  const reversed = compareAvailability([...syntheticAvailability].reverse(), { cabins: ["economy"] });
  assert.deepEqual(reversed.cabins, result.cabins);
});

test("compareAvailability treats zero seats as unknown and separates them under minSeats", () => {
  const all = compareAvailability(syntheticAvailability, { cabins: ["economy"] });
  const zeroSeats = programGroup(all, "economy", "programone").options.find((option) => option.id === "synthetic-avail-005")!;
  assert.equal(zeroSeats.remainingSeats, null);
  assert.equal(zeroSeats.seatCountKnown, false);
  assert.ok(zeroSeats.notes.includes("seat count not reported (0 may mean unknown)"));
  assert.equal(programGroup(all, "economy", "programone").unknownSeatCountOptions, undefined);

  const filtered = compareAvailability(syntheticAvailability, { cabins: ["economy"], minSeats: 2 });
  const one = programGroup(filtered, "economy", "programone");
  assert.deepEqual(one.options.map((option) => option.id), ["synthetic-avail-001"]);
  assert.deepEqual(one.unknownSeatCountOptions?.map((option) => option.id), ["synthetic-avail-005"]);
  assert.match(one.unknownSeatCountOptions?.[0]?.notes[0] ?? "", /seat count unknown; not verified to have 2\+ seats/);
  assert.match(one.summary, /1 more with unknown seat count listed separately/);

  const three = programGroup(filtered, "economy", "programthree");
  assert.deepEqual(three.options.map((option) => option.id), ["synthetic-avail-007"]);
  assert.deepEqual(three.unknownSeatCountOptions?.map((option) => option.id), ["synthetic-avail-006"]);

  // A missing seat field is unknown too: no verified matches at all.
  const unnamed = programGroup(filtered, "economy", null);
  assert.equal(unnamed.optionCount, 0);
  assert.deepEqual(unnamed.unknownSeatCountOptions?.map((option) => option.id), ["synthetic-avail-008"]);
  assert.match(unnamed.summary, /No verified unknown program options/);

  // Verified-only count: programone 1 + programthree 1 + programtwo 1.
  assert.equal(filtered.cabins[0]?.optionCount, 3);
  assert.ok(filtered.caveats.some((caveat) => /verified matches with 2\+ seats/.test(caveat)));

  // A verified count below the minimum is excluded, not listed as unknown.
  const strict = compareAvailability(syntheticAvailability, { cabins: ["business"], minSeats: 2 });
  const businessOne = programGroup(strict, "business", "programone");
  assert.deepEqual(businessOne.options.map((option) => option.id), ["synthetic-avail-002"]);
  assert.deepEqual(businessOne.unknownSeatCountOptions, []);
});

test("compareAvailability ranks same-currency fares after applying the party's minimum seat count", () => {
  const fare = { Source: "aeroplan", YAvailable: true, YMileageCost: 25000, YDirect: true };
  const result = compareAvailability([
    { ...fare, ID: "cheaper", YRemainingSeats: 2, YTotalTaxes: 1500, TaxesCurrency: "USD" },
    { ...fare, ID: "more-expensive", YRemainingSeats: 3, YTotalTaxes: 5500, TaxesCurrency: "USD" },
    { ...fare, ID: "too-few", YRemainingSeats: 1, YTotalTaxes: 500, TaxesCurrency: "CAD" },
    { ...fare, ID: "unknown-count", YRemainingSeats: 0, YTotalTaxes: 200, TaxesCurrency: "EUR" }
  ], { cabins: ["economy"], minSeats: 2, maxResultsPerProgram: 1 });

  const aeroplan = programGroup(result, "economy", "aeroplan");
  assert.equal(aeroplan.optionCount, 2);
  assert.deepEqual(aeroplan.options.map((option) => option.id), ["cheaper"]);
  assert.deepEqual(aeroplan.unknownSeatCountOptions?.map((option) => option.id), ["unknown-count"]);
});

test("compareAvailability applies nonstop and per-program size filters", () => {
  const result = compareAvailability(syntheticAvailability, {
    cabins: ["economy"],
    onlyDirect: true,
    maxResultsPerProgram: 1
  });
  const one = programGroup(result, "economy", "programone");
  assert.equal(one.optionCount, 2);
  assert.deepEqual(one.options.map((option) => option.id), ["synthetic-avail-005"]);
  assert.deepEqual(programGroup(result, "economy", "programthree").options.map((option) => option.id), ["synthetic-avail-007"]);
  assert.ok(!result.cabins[0]?.programs.some((group) => group.program === "programtwo"));
});

test("compare availability tool runs offline for every plan", async () => {
  for (const plan of ["pro", "commercial"] as const) {
    const mocked = mockFetch({ body: { shouldNot: "be called" } });
    const result = await callTool(config(plan), mocked.fetchImplementation, "seats_aero_compare_availability", {
      availability: syntheticAvailability,
      cabins: ["economy"]
    });

    assert.equal(result.isError, undefined);
    const parsed = JSON.parse(textResult(result));
    const programTwo = parsed.cabins[0].programs.find((group: { program: string | null }) => group.program === "programtwo");
    assert.equal(programTwo.options[0].id, "synthetic-avail-003");
    assert.equal(mocked.calls.length, 0, "comparison must not call the Seats.aero API");
  }

  const emptyMock = mockFetch({ body: { shouldNot: "be called" } });
  const invalid = await callTool(config("pro"), emptyMock.fetchImplementation, "seats_aero_compare_availability", {
    availability: []
  });
  assert.equal(invalid.isError, true);
  assert.equal(emptyMock.calls.length, 0);
});

test("non-loopback HTTP configuration requires a bearer token", () => {
  assert.throws(
    () =>
      loadConfig({
        SEATS_AERO_API_KEY: "key",
        SEATS_AERO_PLAN: "pro",
        MCP_HTTP_HOST: "0.0.0.0"
      }),
    /MCP_HTTP_BEARER_TOKEN is required/
  );

  const configured = loadConfig({
    SEATS_AERO_API_KEY: "key",
    SEATS_AERO_PLAN: "commercial",
    MCP_HTTP_HOST: "0.0.0.0",
    MCP_HTTP_BEARER_TOKEN: "http-secret"
  });
  assert.equal(configured.httpBearerToken, "http-secret");
});

test("stdio transport initializes and lists the Seats.aero tools", async () => {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      SEATS_AERO_API_KEY: "stdio-test-key",
      SEATS_AERO_PLAN: "pro"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });

  let buffer = "";
  const messages: Array<Record<string, unknown>> = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (const line of buffer.split("\n").slice(0, -1)) {
      if (line.trim()) {
        messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
    buffer = buffer.split("\n").at(-1) ?? "";
  });

  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "stdio-test", version: "0.1.0" }
    }
  })}\n`);

  await waitFor(() => messages.some((message) => message.id === 1));
  assert.equal((messages.find((message) => message.id === 1)?.result as Record<string, unknown>)?.serverInfo instanceof Object, true);

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
  await waitFor(() => messages.some((message) => message.id === 2));
  const tools = ((messages.find((message) => message.id === 2)?.result as Record<string, unknown>)?.tools ?? []) as Array<{ name: string }>;
  assert.ok(tools.some((tool) => tool.name === "seats_aero_get_destinations"));
  assert.ok(tools.some((tool) => tool.name === "seats_aero_refresh_cached_data"));
  assert.ok(tools.some((tool) => tool.name === "seats_aero_compare_availability"));

  child.kill("SIGTERM");
  await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 2_000))]);
  if (!child.killed) {
    child.kill("SIGKILL");
  }
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for stdio MCP response");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
