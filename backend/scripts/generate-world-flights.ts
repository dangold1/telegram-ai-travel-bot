/**
 * Generates `src/agent/tools/worldFlights.json`: one main airport per country and the flights
 * between them, from the OpenFlights database (ODbL; route data as of June 2014).
 *
 * Routes and carriers are real: a nonstop flight exists where an airline operated that route
 * (codeshares excluded); a one-stop flight exists where the same airline flies both legs through
 * a hub with at most a 50 % detour. Schedules and prices are synthetic and deterministic.
 * The pairs between the eleven hand-written cities of `handCatalog.ts` are never generated.
 *
 * Times use each airport's UTC offset on 15 January (northern winter; daylight time in the southern
 * hemisphere), read from Node's time-zone data: the same Node version gives the same file.
 *
 * Run from the repo root: npx tsx backend/scripts/generate-world-flights.ts [--carriers]
 * (`--carriers` also prints every airline with its flight count, to review the name fixes.)
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// Only the hand-written catalog: the generator must run even when worldFlights.json is missing or broken.
import { handCatalog, normalizeName } from "../src/agent/tools/handCatalog.js";

const { cities: HAND_CITIES, layoverAirports: HAND_LAYOVERS, lowCost: HAND_LOW_COST, flights: handFlights } = handCatalog;

const COMMIT = "2e38b7b630b1ad1341e36357ede6eb8b8247d544";
const FILES = {
  "airports.dat": "9387cdb38df5bd664da823f8ccb69fdd9b33a1888f5b7cca09c34a3cd9ff59f9",
  "routes.dat": "bd373706238134f619c624c606dccc74c05c2582a977c489c81de501735f2390",
  "airlines.dat": "39be1a432e8b04ebc12860c29281c974a9cb52169c82b2456a835d66ab1548a1",
} as const;
const OUTPUT = fileURLToPath(new URL("../src/agent/tools/worldFlights.json", import.meta.url));

const MAX_NONSTOP_CARRIERS = 3;
const MAX_CONNECTIONS = 2;
const MAX_DETOUR = 1.5;

// --- Fixes for what changed after 2014 ------------------------------------------------------------

/** Carriers that no longer fly. */
const DEFUNCT = new Set(["AB", "9W", "UN", "ZB", "WW", "MT", "DK", "HQ", "BE", "XL", "5Q", "VG", "OS-defunct", "JP", "7I", "OA-defunct", "E8", "N4-defunct", "IG", "EI-defunct"].filter((c) => !c.includes("-")));
/** Carriers that merged or were renamed: old IATA code → current code and name. */
const RENAMED: Record<string, { code: string; name: string }> = {
  US: { code: "AA", name: "American Airlines" },
  VX: { code: "AS", name: "Alaska Airlines" },
  "4U": { code: "EW", name: "Eurowings" },
  JJ: { code: "LA", name: "LATAM Airlines" },
  LA: { code: "LA", name: "LATAM Airlines" },
  AZ: { code: "AZ", name: "ITA Airways" },
  TO: { code: "TO", name: "Transavia" },
  HV: { code: "HV", name: "Transavia" },
  FL: { code: "WN", name: "Southwest Airlines" },
  CO: { code: "UA", name: "United Airlines" },
  NW: { code: "DL", name: "Delta Air Lines" },
};
/** Shorter or current names, and the spellings the hand-written catalog uses. */
const NAMES: Record<string, string> = {
  KL: "KLM", SK: "SAS", SU: "Aeroflot", SV: "Saudia", AI: "Air India", DY: "Norwegian", D8: "Norwegian",
  DE: "Condor", X3: "TUI fly", "6E": "IndiGo", LS: "Jet2", B6: "JetBlue", FZ: "flydubai", LY: "El Al",
  AV: "Avianca", CM: "Copa Airlines", VY: "Vueling", GS: "Tianjin Airlines", G3: "GOL", U2: "easyJet",
  W6: "Wizz Air", FR: "Ryanair", QF: "Qantas", NZ: "Air New Zealand", SQ: "Singapore Airlines",
  CX: "Cathay Pacific", ET: "Ethiopian Airlines", KQ: "Kenya Airways", MS: "EgyptAir", AT: "Royal Air Maroc",
  TP: "TAP Air Portugal", A3: "Aegean Airlines", OS: "Austrian Airlines", LX: "Swiss", LO: "LOT Polish Airlines",
  IB: "Iberia", AF: "Air France", BA: "British Airways", VS: "Virgin Atlantic", LH: "Lufthansa",
  TK: "Turkish Airlines", EK: "Emirates", QR: "Qatar Airways", EY: "Etihad Airways", DL: "Delta Air Lines",
  UA: "United Airlines", AA: "American Airlines", AC: "Air Canada", WS: "WestJet", AM: "Aeromexico",
  NH: "All Nippon Airways", JL: "Japan Airlines", KE: "Korean Air", OZ: "Asiana Airlines", CA: "Air China",
  MU: "China Eastern Airlines", CZ: "China Southern Airlines", HU: "Hainan Airlines", PK: "PIA",
  AK: "AirAsia", D7: "AirAsia X", FD: "Thai AirAsia", QZ: "Indonesia AirAsia", Z2: "Philippines AirAsia",
  "5J": "Cebu Pacific", SG: "SpiceJet", JQ: "Jetstar", "3K": "Jetstar Asia", TR: "Scoot", MM: "Peach",
  "9C": "Spring Airlines", JT: "Lion Air", VJ: "VietJet Air", Y4: "Volaris", VB: "VivaAerobus",
  G9: "Air Arabia", XY: "flynas", J9: "Jazeera Airways", PC: "Pegasus Airlines", NK: "Spirit Airlines",
  F9: "Frontier Airlines", G4: "Allegiant Air", WN: "Southwest Airlines", V7: "Volotea", "0B": "Blue Air",
  EW: "Eurowings", AD: "Azul", SA: "South African Airways", MH: "Malaysia Airlines", TG: "Thai Airways",
  GA: "Garuda Indonesia", PR: "Philippine Airlines", VN: "Vietnam Airlines", BR: "EVA Air", CI: "China Airlines",
};
/** Carriers by name that stopped flying, or names the data attaches to a reused code by mistake. */
const DROPPED_AIRLINES = new Set([
  "Aigle Azur", "Germania", "Air One", "FlyNordic", "Eurolot", "Atlantis European Airways", "Santa Barbara Airlines",
  "Wizz Air Ukraine", "Albanian Airlines", "Mandala Airlines", "Gabon Airlines", "Shaheen Air International",
  "CAL Cargo Air Lines", "Air Florida", "Belair Airlines", "SOCHI AIR CHATER", "Myway Airlines", "T.J. Air",
  "Homer Air", "Scat Air", "Patriot Airways", "Flightline", "Safi Airlines", "Comores Airlines", "Asian Wings Airways",
  "LAN Argentina", "Astrakhan Airlines", "BusinessAir", "Volotea Costa Rica", "Air Atlanta Icelandic", "Carpatair",
  "Aero Lanka", "BVI Airways", "Atlant-Soyuz Airlines", "Varig Log", "Cyprus Turkish Airlines", "Estonian Air",
  "Air Lituanica", "Air Namibia", "TAME", "Onur Air", "Thomas Cook Airlines", "Equatorial Congo Airlines",
  // Reviewed from the generated carrier list (`--carriers`): stopped flying, not a passenger airline, or misnamed.
  "Aereonautica militare", "Air Antilles Express", "Air Bosna", "Air Moldova", "Air Vanuatu", "Amaszonas",
  "Aserca Airlines", "Atlasjet", "Avianca Ecuador", "Czech Airlines", "Daallo Airlines", "Dennis Sky",
  "Eagle Atlantic Airlines", "Fly540", "Interjet (ABC Aerolineas)", "L", "Maastricht Airlines", "Montenegro Airlines",
  "Nasair", "Niki", "Northern Dene Airways", "Pacific East Asia Cargo Airlines", "Rainbow Air Polynesia",
  "Regional Air Iceland", "Royal Falcon", "Salzburg arrows", "Senegal Airlines", "Servicios de Transportes A",
  "Skynet Airlines", "TransAsia Airways", "United Airways", "World Scale Airlines", "XL Airways France", "Zoom Airlines",
]);
const RENAMED_AIRLINES: Record<string, string> = {
  Tuninter: "Tunisair Express",
  "Nouvel Air Tunisie": "Nouvelair",
  "Aerolineas Galapagos (Aerogal)": "Avianca Ecuador",
  "SATA International": "Azores Airlines",
  "Cambodia Angkor Air (K6)": "Cambodia Angkor Air",
  Thomsonfly: "TUI Airways",
  "Air Malta": "KM Malta Airlines",
  "Air Pacific": "Fiji Airways",
  Arkefly: "TUI fly Netherlands",
  Corsairfly: "Corsair",
  Dragonair: "Cathay Pacific",
  "Grupo TACA": "Avianca",
  Hapagfly: "TUI fly",
  "Libyan Arab Airlines": "Libyan Airlines",
  "Malindo Air": "Batik Air Malaysia",
  "Olympic Airlines": "Olympic Air",
  "Rwandair Express": "RwandAir",
  TACV: "Cabo Verde Airlines",
  "TAM Mercosur": "LATAM Airlines",
  "Travel Service": "Smartwings",
  "Air Caledonie International": "Aircalin",
  "Nauru Air Corporation": "Nauru Airlines",
  "Gulf Air Bahrain": "Gulf Air",
};

/** The country's main airport where route counts from 2014 point elsewhere. */
const MAIN_OVERRIDES: Record<string, string> = {
  Turkey: "IST", Russia: "SVO", Iran: "IKA", Iraq: "BGW", Croatia: "ZAG", Sudan: "PZU", Yemen: "ADE",
};
/** Airports whose flights moved: Tripoli International has been closed since 2014; Mitiga serves the city. */
const AIRPORT_REMAP: Record<string, string> = { TIP: "MJI" };
/** Airports with no civil flights today: Khartoum (since 2023) and Sanaa. */
const CLOSED_AIRPORTS = new Set(["KRT", "SAH"]);
/** Countries that do not admit Israeli travelers or have no ticketable path from Israel: no trips to or from Israel. */
const ISRAEL_BLOCKED = new Set([
  "Iran", "Iraq", "Syria", "Lebanon", "Yemen", "Libya", "Kuwait", "Saudi Arabia", "Afghanistan", "Pakistan", "Algeria",
  "Bangladesh", "Brunei", "Malaysia",
]);
/** Current or common city names where the data has an old spelling or the airport's village. */
const CITY_NAMES: Record<string, string> = {
  ALG: "Algiers", ALA: "Almaty", LUX: "Luxembourg", KEF: "Reykjavik", MSQ: "Minsk", MRU: "Port Louis", GUM: "Hagatna",
  TLL: "Tallinn", NAN: "Nadi", SID: "Sal", GND: "St. George's", UVF: "Vieux Fort", NKC: "Nouakchott", GBE: "Gaborone",
  GOH: "Nuuk", PBM: "Paramaribo", ROR: "Koror", APW: "Apia", TBU: "Nuku'alofa", RUN: "Saint-Denis", FSP: "Saint-Pierre",
  POS: "Port of Spain", REP: "Siem Reap", VLI: "Port Vila", PTP: "Pointe-a-Pitre", FDF: "Fort-de-France",
  PAP: "Port-au-Prince", ULN: "Ulaanbaatar", ASB: "Ashgabat", DAR: "Dar es Salaam", NDJ: "N'Djamena",
  IOM: "Isle of Man", SKB: "Basseterre", IKA: "Tehran", BGW: "Baghdad", ZAG: "Zagreb", IST: "Istanbul", SVO: "Moscow",
};
/** No civil flights today. */
const CLOSED_COUNTRIES = new Set(["Ukraine"]);
/** Airspace closed between Russia or Belarus and these countries since 2022. */
const RU_BY = new Set(["Russia", "Belarus"]);
const RU_BY_BANNED = new Set([
  "Austria", "Belgium", "Bulgaria", "Croatia", "Cyprus", "Czech Republic", "Denmark", "Estonia", "Finland", "France",
  "Germany", "Greece", "Hungary", "Ireland", "Italy", "Latvia", "Lithuania", "Luxembourg", "Malta", "Netherlands",
  "Poland", "Portugal", "Romania", "Slovakia", "Slovenia", "Spain", "Sweden", "United Kingdom", "Norway", "Switzerland",
  "Iceland", "United States", "Canada", "Moldova", "Jersey", "Guernsey", "Isle of Man", "Gibraltar", "Faroe Islands",
  "Greenland", "Ukraine",
]);

/** Low-cost carriers: no business cabin and no checked bag in the fare. */
const GENERATED_LOW_COST = [
  "Ryanair", "easyJet", "Wizz Air", "Vueling", "Transavia", "Norwegian", "Southwest Airlines", "Spirit Airlines",
  "Frontier Airlines", "Allegiant Air", "Pegasus Airlines", "AirAsia", "AirAsia X", "Thai AirAsia",
  "Indonesia AirAsia", "Philippines AirAsia", "Cebu Pacific", "IndiGo", "SpiceJet", "Jetstar", "Jetstar Asia",
  "Scoot", "Peach", "Spring Airlines", "Lion Air", "VietJet Air", "Volaris", "VivaAerobus", "Air Arabia",
  "flynas", "Jazeera Airways", "Jet2", "Eurowings", "Volotea", "Blue Air", "GOL",
];

/** IATA aircraft type codes → names. Unknown codes fall back to a type that fits the distance. */
const AIRCRAFT: Record<string, string> = {
  "318": "Airbus A318", "319": "Airbus A319", "320": "Airbus A320", "321": "Airbus A321", "32S": "Airbus A320",
  "32A": "Airbus A320", "32B": "Airbus A321", "310": "Airbus A310", "313": "Airbus A310", "330": "Airbus A330",
  "332": "Airbus A330-200", "333": "Airbus A330-300", "340": "Airbus A340", "342": "Airbus A340-200",
  "343": "Airbus A340-300", "346": "Airbus A340-600", "359": "Airbus A350-900", "388": "Airbus A380-800",
  "380": "Airbus A380-800", "AB6": "Airbus A300-600", "733": "Boeing 737-300", "734": "Boeing 737-400",
  "735": "Boeing 737-500", "736": "Boeing 737-600", "737": "Boeing 737", "738": "Boeing 737-800",
  "739": "Boeing 737-900", "73C": "Boeing 737-300", "73G": "Boeing 737-700", "73H": "Boeing 737-800",
  "73J": "Boeing 737-900", "73W": "Boeing 737-700", "744": "Boeing 747-400", "747": "Boeing 747",
  "752": "Boeing 757-200", "753": "Boeing 757-300", "757": "Boeing 757", "75W": "Boeing 757-200",
  "763": "Boeing 767-300ER", "764": "Boeing 767-400ER", "767": "Boeing 767", "76W": "Boeing 767-300ER",
  "772": "Boeing 777-200", "773": "Boeing 777-300", "777": "Boeing 777", "77L": "Boeing 777-200LR",
  "77W": "Boeing 777-300ER", "787": "Boeing 787", "788": "Boeing 787-8", "789": "Boeing 787-9",
  "717": "Boeing 717", "M80": "McDonnell Douglas MD-80", "M82": "McDonnell Douglas MD-82",
  "M83": "McDonnell Douglas MD-83", "M88": "McDonnell Douglas MD-88", "M90": "McDonnell Douglas MD-90",
  "E70": "Embraer 170", "E75": "Embraer 175", "E90": "Embraer 190", "E95": "Embraer 195", "ERJ": "Embraer ERJ",
  "ER4": "Embraer ERJ-145", "ERD": "Embraer ERJ-140", "EM2": "Embraer 120", "EMJ": "Embraer E-Jet",
  "CRJ": "Bombardier CRJ", "CR2": "Bombardier CRJ200", "CR7": "Bombardier CRJ700", "CR9": "Bombardier CRJ900",
  "CRK": "Bombardier CRJ1000", "DH4": "De Havilland Dash 8-400", "DH8": "De Havilland Dash 8",
  "DH1": "De Havilland Dash 8-100", "DH2": "De Havilland Dash 8-200", "DH3": "De Havilland Dash 8-300",
  "DHT": "De Havilland Twin Otter", "AT7": "ATR 72", "AT4": "ATR 42", "AT5": "ATR 42-500", "ATR": "ATR 72",
  "100": "Fokker 100", "F50": "Fokker 50", "SF3": "Saab 340", "S20": "Saab 2000", "AR1": "Avro RJ100",
  "J41": "BAe Jetstream 41", "J32": "BAe Jetstream 32", "BEH": "Beechcraft 1900", "BE1": "Beechcraft 1900",
  "SWM": "Fairchild Metro", "L4T": "Let L-410", "AN4": "Antonov An-24", "CNC": "Cessna Caravan",
  "CNA": "Cessna", "BNI": "Britten-Norman Islander", "BH2": "Bell helicopter",
};
const aircraftFor = (codes: string[], km: number) => {
  for (const code of codes) if (AIRCRAFT[code]) return AIRCRAFT[code];
  return km > 6000 ? "Boeing 777-300ER" : km > 2500 ? "Airbus A321neo" : km > 700 ? "Airbus A320" : "ATR 72";
};

// --- Data ------------------------------------------------------------------------------------------

type Airport = { code: string; name: string; city: string; country: string; lat: number; lon: number; tz: string };
type Route = { airline: string; from: string; to: string; equipment: string[] };

async function download(name: keyof typeof FILES): Promise<string> {
  const res = await fetch(`https://raw.githubusercontent.com/jpatokal/openflights/${COMMIT}/data/${name}`);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  const text = await res.text();
  const sha = createHash("sha256").update(text).digest("hex");
  if (sha !== FILES[name]) throw new Error(`${name}: checksum ${sha} differs from the pinned one`);
  return text;
}
const csv = (line: string) => line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((s) => s.replace(/^"|"$/g, ""));
const lines = (text: string) => text.split("\n").filter((l) => l.trim() !== "");

/** FNV-1a: the same input always gives the same schedule. */
const hash = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h;
};
const round5 = (n: number) => Math.round(n / 5) * 5;
const hhmm = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** UTC offset in minutes in January (the catalog's winter time). */
const offsetCache = new Map<string, number>();
function winterOffset(tz: string): number {
  if (!offsetCache.has(tz)) {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" })
      .formatToParts(new Date("2027-01-15T12:00:00Z"))
      .find((p) => p.type === "timeZoneName")!.value; // "GMT+05:30" or "GMT"
    const m = name.match(/GMT([+-])(\d{2}):(\d{2})/);
    offsetCache.set(tz, m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0);
  }
  return offsetCache.get(tz)!;
}

function distanceKm(a: Airport, b: Airport): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}
const legMinutes = (km: number) => round5((km / 800) * 60 + 30);

async function main() {
  const [airportsText, routesText, airlinesText] = await Promise.all([
    download("airports.dat"),
    download("routes.dat"),
    download("airlines.dat"),
  ]);

  const airports = new Map<string, Airport>();
  const rows = lines(airportsText).map(csv).filter((c) => c[4] && c[4] !== "\\N");
  // A few airports lack a time zone (e.g. the new Istanbul Airport, IST): use another airport of the same city.
  const cityZone = new Map<string, string>();
  for (const c of rows) if (c[11] && c[11] !== "\\N") cityZone.set(`${c[2]}|${c[3]}`, c[11]);
  for (const c of rows) {
    const tz = c[11] && c[11] !== "\\N" ? c[11] : cityZone.get(`${c[2]}|${c[3]}`);
    if (!tz) continue;
    airports.set(c[4]!, { code: c[4]!, name: c[1]!, city: c[2]!, country: c[3]!, lat: Number(c[6]), lon: Number(c[7]), tz });
  }

  // The airline of a route: the record its airline id names, when that record is active and has the
  // route's code; otherwise the active airline of the code. Some active records are stale, which the
  // name lists above correct.
  const airlineById = new Map<string, { name: string; code: string; active: boolean }>();
  const airlineName = new Map<string, string>();
  for (const c of lines(airlinesText).map(csv)) {
    airlineById.set(c[0]!, { name: c[1]!, code: c[3]!, active: c[7] === "Y" });
    const code = c[3];
    if (!code || code === "\\N" || code === "-" || c[7] !== "Y") continue;
    if (!airlineName.has(code)) airlineName.set(code, c[1]!);
  }
  const carrier = (code: string, id: string): { code: string; name: string } | undefined => {
    if (DEFUNCT.has(code)) return undefined;
    if (RENAMED[code]) return RENAMED[code];
    const record = airlineById.get(id);
    const raw = NAMES[code] ?? (record?.active && record.code === code ? record.name : airlineName.get(code));
    if (!raw || DROPPED_AIRLINES.has(raw)) return undefined;
    return { code, name: RENAMED_AIRLINES[raw] ?? raw };
  };
  const country = (code: string) => airports.get(code)!.country;
  const flyable = (from: string, to: string) => {
    const a = country(from);
    const b = country(to);
    if (CLOSED_AIRPORTS.has(from) || CLOSED_AIRPORTS.has(to)) return false;
    if (CLOSED_COUNTRIES.has(a) || CLOSED_COUNTRIES.has(b)) return false;
    return !((RU_BY.has(a) && RU_BY_BANNED.has(b)) || (RU_BY.has(b) && RU_BY_BANNED.has(a)));
  };
  /** A trip with one end in Israel and the other end, or the hub, in a country Israelis cannot travel to. */
  const israelBlocked = (from: string, to: string, hub?: string) => {
    const ends = [country(from), country(to)];
    if (!ends.includes("Israel")) return false;
    return ends.some((c) => ISRAEL_BLOCKED.has(c)) || (hub !== undefined && ISRAEL_BLOCKED.has(country(hub)));
  };

  const routes: Route[] = [];
  for (const c of lines(routesText).map((l) => l.split(","))) {
    const [code, airlineId, rawFrom, , rawTo, , codeshare, stops, equipment] = c;
    const from = AIRPORT_REMAP[rawFrom!] ?? rawFrom!;
    const to = AIRPORT_REMAP[rawTo!] ?? rawTo!;
    if (stops !== "0" || codeshare === "Y" || !airports.has(from) || !airports.has(to) || from === to) continue;
    if (!flyable(from, to)) continue;
    const airline = code && carrier(code, airlineId!);
    if (!airline) continue;
    routes.push({ airline: `${airline.code}|${airline.name}`, from, to, equipment: (equipment ?? "").trim().split(" ").filter(Boolean) });
  }

  // --- Cities: the eleven hand-written ones, then the busiest airport of every other country ----
  const handCodes = new Set(HAND_CITIES.map((c) => c.code));
  const handCountries = new Set(["Israel", "United Kingdom", "United States", "France", "Germany", "Netherlands", "United Arab Emirates", "Italy", "Spain"]);
  const departures = new Map<string, number>();
  for (const r of routes) departures.set(r.from, (departures.get(r.from) ?? 0) + 1);
  const mainByCountry = new Map<string, string>();
  for (const [code, count] of departures) {
    const country = airports.get(code)!.country;
    if (handCountries.has(country) || CLOSED_COUNTRIES.has(country)) continue;
    const current = mainByCountry.get(country);
    if (!current || departures.get(current)! < count || (departures.get(current) === count && code < current)) {
      mainByCountry.set(country, code);
    }
  }
  for (const [country, code] of Object.entries(MAIN_OVERRIDES)) {
    if (!departures.has(code)) throw new Error(`Override ${country} → ${code} has no departures`);
    mainByCountry.set(country, code);
  }
  const mainCodes = [...mainByCountry.values()].sort((a, b) => departures.get(b)! - departures.get(a)! || a.localeCompare(b));
  const served = new Set([...handCodes, ...mainCodes]);

  // Names are compared as the search compares them (normalizeName). City names must be unique: a
  // clash keeps the country in the name. A city name may read like another city's airport code
  // ("Sal" and SAL); the search tells them apart (three capitals are a code).
  const baseName = (a: Airport) => CITY_NAMES[a.code] ?? a.city;
  const nameCount = new Map<string, number>();
  for (const code of mainCodes) {
    const key = normalizeName(baseName(airports.get(code)!));
    nameCount.set(key, (nameCount.get(key) ?? 0) + 1);
  }
  const handKeys = new Set(HAND_CITIES.flatMap((c) => [c.city, c.code, ...c.aliases].map(normalizeName)));
  const cityName = (a: Airport) => {
    const key = normalizeName(baseName(a));
    return nameCount.get(key)! > 1 || handKeys.has(key) ? `${baseName(a)}, ${a.country}` : baseName(a);
  };

  // Aliases: the country, the data's own city name when it was corrected, and the other airports of
  // the same city; an alias that would match two cities, or any city's name or code, is dropped.
  const aliasOwners = new Map<string, Set<string>>();
  const proposed = new Map<string, string[]>();
  for (const code of mainCodes) {
    const a = airports.get(code)!;
    const others = [...airports.values()].filter((o) => o.city === a.city && o.country === a.country && o.code !== code).map((o) => o.code);
    const list = [a.country, ...(CITY_NAMES[code] && CITY_NAMES[code] !== a.city ? [a.city] : []), ...others];
    proposed.set(code, list);
    for (const alias of list) {
      const key = normalizeName(alias);
      if (!aliasOwners.has(key)) aliasOwners.set(key, new Set());
      aliasOwners.get(key)!.add(code);
    }
  }
  const takenKeys = new Set([
    ...handKeys,
    ...mainCodes.map((c) => normalizeName(cityName(airports.get(c)!))),
    ...mainCodes.map((c) => normalizeName(c)),
  ]);
  const cities = mainCodes.map((code) => {
    const a = airports.get(code)!;
    const aliases = proposed.get(code)!.filter((alias) => aliasOwners.get(normalizeName(alias))!.size === 1 && !takenKeys.has(normalizeName(alias)));
    return { city: cityName(a), code, aliases };
  });

  // Self-check: every name, code and alias belongs to one city (a name equal to another's code aside).
  const allCities = [...HAND_CITIES, ...cities];
  const owner = new Map<string, string>();
  const claim = (key: string, city: string, what: string) => {
    if (owner.has(key) && owner.get(key) !== city) throw new Error(`${what} "${key}" belongs to ${owner.get(key)} and ${city}`);
    owner.set(key, city);
  };
  for (const c of allCities) claim(`name:${normalizeName(c.city)}`, c.city, "City name");
  for (const c of allCities) claim(`code:${c.code}`, c.city, "Code");
  for (const c of allCities) {
    for (const alias of c.aliases) {
      const key = normalizeName(alias);
      if (owner.has(`name:${key}`) && owner.get(`name:${key}`) !== c.city) throw new Error(`Alias "${alias}" of ${c.city} is the name of ${owner.get(`name:${key}`)}`);
      claim(`alias:${key}`, c.city, "Alias");
    }
  }

  // --- Flights ---------------------------------------------------------------------------------
  const handPairs = new Set(handFlights.map((f) => `${f.originCode}-${f.destinationCode}`));
  const generatedPair = (from: string, to: string) => !(handCodes.has(from) && handCodes.has(to)) && !handPairs.has(`${from}-${to}`);
  const lowCost = new Set([...HAND_LOW_COST, ...GENERATED_LOW_COST]);
  const usedNumbers = new Set(handFlights.map((f) => f.flightNumber));
  const flightNumber = (code: string, seed: string) => {
    let n = 100 + (hash(seed) % 8900);
    while (usedNumbers.has(`${code}${n}`)) n = n >= 8999 ? 100 : n + 1;
    usedNumbers.add(`${code}${n}`);
    return `${code}${n}`;
  };

  type Template = {
    airline: string; flightNumber: string; originCode: string; destinationCode: string; departure: string;
    arrival: string; arrivalDayOffset: 0 | 1; durationMinutes: number; via: [string, number][]; aircraft: string;
    days?: number[]; basePrice: number;
  };

  /** A departure time whose arrival lands on the same or the next day, preferring 05:00–23:30. */
  function schedule(seed: string, from: Airport, to: Airport, duration: number) {
    const shift = winterOffset(to.tz) - winterOffset(from.tz);
    const start = hash(seed) % 288;
    let fallback: { departure: number; arrival: number } | undefined;
    for (let i = 0; i < 288; i++) {
      const departure = ((start + i) % 288) * 5;
      const arrival = departure + duration + shift;
      if (arrival < 0 || arrival >= 2880) continue;
      if (departure >= 300 && departure <= 1410) return { departure, arrival };
      fallback ??= { departure, arrival };
    }
    if (!fallback) throw new Error(`No valid schedule for ${seed}`);
    return fallback;
  }
  const WEEK_PATTERNS = [[1, 3, 5, 7], [2, 4, 6], [1, 2, 4, 5, 7], [1, 3, 4, 6, 7], [2, 3, 5, 6]];

  function template(airline: string, from: Airport, to: Airport, via: [string, number][], duration: number, km: number, equipment: string[], daily: boolean): Template {
    const [code, name] = airline.split("|") as [string, string];
    const seed = `${code}:${from.code}-${to.code}:${via.map((v) => v[0]).join("")}`;
    const { departure, arrival } = schedule(seed, from, to, duration);
    const spread = 0.92 + (hash(`${seed}:price`) % 17) / 100; // 0.92–1.08
    const base = (50 + 0.09 * km) * (via.length ? 0.85 : 1) * (lowCost.has(name) ? 0.6 : 1) * spread;
    const t: Template = {
      airline: name,
      flightNumber: flightNumber(code, seed),
      originCode: from.code,
      destinationCode: to.code,
      departure: hhmm(departure),
      arrival: hhmm(arrival % 1440),
      arrivalDayOffset: arrival >= 1440 ? 1 : 0,
      durationMinutes: duration,
      via,
      aircraft: aircraftFor(equipment, km),
      basePrice: Math.max(40, round5(base)),
    };
    if (!daily) t.days = WEEK_PATTERNS[hash(`${seed}:days`) % WEEK_PATTERNS.length]!;
    return t;
  }

  const flights: Template[] = [];
  const nonstopPairs = new Set<string>();

  // Nonstop: the real carriers of the route, a full-service one first; the first flies daily.
  const byPair = new Map<string, Route[]>();
  for (const r of routes) {
    if (!served.has(r.from) || !served.has(r.to) || !generatedPair(r.from, r.to) || israelBlocked(r.from, r.to)) continue;
    const key = `${r.from}-${r.to}`;
    if (!byPair.has(key)) byPair.set(key, []);
    if (!byPair.get(key)!.some((x) => x.airline === r.airline)) byPair.get(key)!.push(r);
  }
  for (const [key, list] of [...byPair].sort(([a], [b]) => a.localeCompare(b))) {
    const [fromCode, toCode] = key.split("-") as [string, string];
    const from = airports.get(fromCode)!;
    const to = airports.get(toCode)!;
    const km = distanceKm(from, to);
    const chosen = list
      .sort((a, b) => Number(lowCost.has(a.airline.split("|")[1]!)) - Number(lowCost.has(b.airline.split("|")[1]!)) || a.airline.localeCompare(b.airline))
      .slice(0, MAX_NONSTOP_CARRIERS);
    chosen.forEach((r, i) => flights.push(template(r.airline, from, to, [], legMinutes(km), km, r.equipment, i === 0)));
    nonstopPairs.add(key);
  }

  // One stop: the same airline on both legs through any airport, shortest first.
  const legs = new Map<string, Route>(); // "airline|from|to"
  const outByAirline = new Map<string, string[]>(); // "airline|from" → hubs
  for (const r of routes) {
    legs.set(`${r.airline}|${r.from}|${r.to}`, r);
    const key = `${r.airline}|${r.from}`;
    if (!outByAirline.has(key)) outByAirline.set(key, []);
    outByAirline.get(key)!.push(r.to);
  }
  const airlinesFrom = new Map<string, Set<string>>();
  for (const r of routes) {
    if (!airlinesFrom.has(r.from)) airlinesFrom.set(r.from, new Set());
    airlinesFrom.get(r.from)!.add(r.airline);
  }
  const servedList = [...served].filter((c) => airports.has(c)).sort();
  for (const fromCode of servedList) {
    const from = airports.get(fromCode)!;
    for (const toCode of servedList) {
      if (fromCode === toCode || nonstopPairs.has(`${fromCode}-${toCode}`) || !generatedPair(fromCode, toCode)) continue;
      const to = airports.get(toCode)!;
      const direct = distanceKm(from, to);
      const options: { airline: string; hub: Airport; km1: number; km2: number; eq: string[] }[] = [];
      for (const airline of airlinesFrom.get(fromCode) ?? []) {
        for (const hubCode of outByAirline.get(`${airline}|${fromCode}`) ?? []) {
          if (hubCode === toCode || hubCode === fromCode) continue;
          const second = legs.get(`${airline}|${hubCode}|${toCode}`);
          if (!second) continue;
          const hub = airports.get(hubCode)!;
          const km1 = distanceKm(from, hub);
          const km2 = distanceKm(hub, to);
          if (km1 + km2 > MAX_DETOUR * direct || israelBlocked(fromCode, toCode, hubCode)) continue;
          options.push({ airline, hub, km1, km2, eq: second.equipment });
        }
      }
      if (options.length === 0) continue;
      const picked = options
        .sort((a, b) => a.km1 + a.km2 - (b.km1 + b.km2) || a.airline.localeCompare(b.airline) || a.hub.code.localeCompare(b.hub.code))
        .filter((o, i, all) => all.findIndex((x) => x.airline === o.airline) === i)
        .slice(0, MAX_CONNECTIONS)
        // The daily one is full-service where possible, so business can be searched any day.
        .sort((a, b) => Number(lowCost.has(a.airline.split("|")[1]!)) - Number(lowCost.has(b.airline.split("|")[1]!)));
      picked.forEach((o, i) => {
        const layover = 60 + (hash(`${o.airline}:${fromCode}-${toCode}:layover`) % 25) * 5;
        const duration = legMinutes(o.km1) + layover + legMinutes(o.km2);
        flights.push(template(o.airline, from, to, [[o.hub.code, layover]], duration, o.km1 + o.km2, o.eq, i === 0));
      });
    }
  }

  // Connection airports that are not cities.
  const cityCodes = new Set([...handCodes, ...mainCodes]);
  const layoverAirports: Record<string, string> = {};
  for (const f of flights) for (const [code] of f.via) if (!cityCodes.has(code) && !HAND_LAYOVERS[code]) layoverAirports[code] = airports.get(code)!.city;

  // --- Self-checks -------------------------------------------------------------------------------
  const numbers = new Set<string>();
  for (const f of flights) {
    if (numbers.has(f.flightNumber)) throw new Error(`Duplicate flight number ${f.flightNumber}`);
    numbers.add(f.flightNumber);
    const from = airports.get(f.originCode)!;
    const to = airports.get(f.destinationCode)!;
    const [dh, dm] = f.departure.split(":").map(Number) as [number, number];
    const [ah, am] = f.arrival.split(":").map(Number) as [number, number];
    const elapsed = ah * 60 + am + 1440 * f.arrivalDayOffset - (dh * 60 + dm) + winterOffset(from.tz) - winterOffset(to.tz);
    if (elapsed !== f.durationMinutes) throw new Error(`${f.flightNumber}: duration ${f.durationMinutes} != ${elapsed}`);
    if (f.via.reduce((s, [, m]) => s + m, 0) >= f.durationMinutes) throw new Error(`${f.flightNumber}: layover too long`);
  }
  const usedLowCost = [...new Set(flights.map((f) => f.airline))].filter((n) => lowCost.has(n) && !HAND_LOW_COST.has(n)).sort();

  const data = {
    source: `OpenFlights (https://openflights.org/data), commit ${COMMIT}; route data as of June 2014`,
    license: "Open Database License (ODbL) 1.0, https://opendatacommons.org/licenses/odbl/1-0/",
    note:
      "Routes and carriers from OpenFlights; schedules, durations and prices are synthetic and deterministic. " +
      "Times use each airport's UTC offset on 15 January (northern winter; daylight time in the southern hemisphere).",
    // Time zones come from Node's ICU data: the same versions regenerate the same file.
    generatedWith: { node: process.versions.node, tz: process.versions.tz ?? "unknown" },
    cities,
    layoverAirports: Object.fromEntries(Object.entries(layoverAirports).sort()),
    lowCost: usedLowCost,
    flights,
  };
  // One flight per line keeps the diff of a regeneration readable.
  const body = [
    "{",
    `"source":${JSON.stringify(data.source)},`,
    `"license":${JSON.stringify(data.license)},`,
    `"note":${JSON.stringify(data.note)},`,
    `"generatedWith":${JSON.stringify(data.generatedWith)},`,
    `"cities":[\n${data.cities.map((c) => JSON.stringify(c)).join(",\n")}\n],`,
    `"layoverAirports":${JSON.stringify(data.layoverAirports)},`,
    `"lowCost":${JSON.stringify(data.lowCost)},`,
    `"flights":[\n${data.flights.map((f) => JSON.stringify(f)).join(",\n")}\n]`,
    "}",
    "",
  ].join("\n");
  writeFileSync(OUTPUT, body);
  if (process.argv.includes("--carriers")) {
    const counts = new Map<string, number>();
    for (const f of flights) counts.set(f.airline, (counts.get(f.airline) ?? 0) + 1);
    for (const [name, count] of [...counts].sort((a, b) => a[0].localeCompare(b[0]))) console.log(`${count}\t${name}`);
  }
  const nonstop = flights.filter((f) => f.via.length === 0).length;
  console.log(
    JSON.stringify({
      cities: HAND_CITIES.length + cities.length,
      generatedCities: cities.length,
      flights: flights.length,
      nonstop,
      oneStop: flights.length - nonstop,
      routes: new Set(flights.map((f) => `${f.originCode}-${f.destinationCode}`)).size,
      layoverAirports: Object.keys(layoverAirports).length,
      bytes: Buffer.byteLength(body),
    }),
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
