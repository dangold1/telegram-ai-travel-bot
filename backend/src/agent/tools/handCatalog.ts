/**
 * The hand-written part of the flight catalog: eleven cities and the flights between them, with
 * the Tel Aviv to London reference scenario. It imports nothing generated, so the world-catalog
 * generator (`backend/scripts/generate-world-flights.ts`) can always run from it.
 *
 * Times are local to each airport, in the northern winter (December to March). Prices are per
 * flight, in USD.
 */

export type City = { city: string; code: string; aliases: string[] };

/** ISO weekday: 1 is Monday, 7 is Sunday. */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type FlightTemplate = {
  airline: string;
  flightNumber: string;
  originCode: string;
  destinationCode: string;
  departure: string; // HH:MM, local
  arrival: string; // HH:MM, local
  arrivalDayOffset: 0 | 1;
  durationMinutes: number; // layovers included
  via: [code: string, layoverMinutes: number][];
  aircraft: string;
  days?: Weekday[]; // daily when absent
  basePrice: number; // economy, before the weekday and lead-time factors
};

/** Lowercase, without accents, with `-_.,` read as spaces: "Tel-Aviv" and "tel aviv" are the same. */
export const normalizeName = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[-_.,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// The country names find the one hand-written city of each country (New York and Frankfurt for
// the two countries with two cities).
const HAND_CITIES: City[] = [
  { city: "Tel Aviv", code: "TLV", aliases: ["Tel Aviv Yafo", "Ben Gurion", "תל אביב", "Israel"] },
  {
    city: "London",
    code: "LHR",
    aliases: ["LON", "Heathrow", "LGW", "Gatwick", "STN", "Stansted", "LTN", "Luton", "לונדון", "United Kingdom", "UK", "England", "Britain"],
  },
  {
    city: "New York",
    code: "JFK",
    aliases: ["NYC", "New York City", "Kennedy", "EWR", "Newark", "LGA", "LaGuardia", "ניו יורק", "United States", "USA", "US", "America"],
  },
  { city: "Paris", code: "CDG", aliases: ["PAR", "Charles de Gaulle", "ORY", "Orly", "פריז", "France"] },
  { city: "Frankfurt", code: "FRA", aliases: ["Frankfurt am Main", "פרנקפורט", "Germany"] },
  { city: "Amsterdam", code: "AMS", aliases: ["Schiphol", "אמסטרדם", "Netherlands", "Holland"] },
  { city: "Berlin", code: "BER", aliases: ["Berlin Brandenburg", "ברלין"] },
  { city: "Dubai", code: "DXB", aliases: ["DWC", "דובאי", "United Arab Emirates", "UAE"] },
  { city: "Rome", code: "FCO", aliases: ["ROM", "Roma", "Fiumicino", "CIA", "Ciampino", "רומא", "Italy"] },
  { city: "Barcelona", code: "BCN", aliases: ["El Prat", "ברצלונה", "Spain"] },
  { city: "San Francisco", code: "SFO", aliases: ["SF", "סן פרנסיסקו"] },
];

/** Connection airports that are not cities of the catalog. */
const HAND_LAYOVERS: Record<string, string> = {
  IST: "Istanbul",
  ATH: "Athens",
  VIE: "Vienna",
  MAD: "Madrid",
  WAW: "Warsaw",
  ORD: "Chicago",
};

/** No business cabin and no checked bag in the fare. */
const HAND_LOW_COST = new Set(["Wizz Air", "easyJet", "Vueling", "Transavia"]);

const flight = (
  airline: string,
  flightNumber: string,
  route: `${string}-${string}`,
  departure: string,
  arrival: string, // ends with +1 when the flight lands the next day
  durationMinutes: number,
  aircraft: string,
  basePrice: number,
  via: FlightTemplate["via"] = [],
  days?: Weekday[],
): FlightTemplate => {
  const [originCode, destinationCode] = route.split("-") as [string, string];
  const arrivalDayOffset = arrival.endsWith("+1") ? 1 : 0;
  return {
    airline,
    flightNumber,
    originCode,
    destinationCode,
    departure,
    arrival: arrival.slice(0, 5),
    arrivalDayOffset,
    durationMinutes,
    via,
    aircraft,
    days,
    basePrice,
  };
};

const handFlights: FlightTemplate[] = [
  // Tel Aviv to London: the reference scenario.
  flight("El Al", "LY315", "TLV-LHR", "08:10", "11:40", 330, "Boeing 787-8", 380),
  flight("British Airways", "BA164", "TLV-LHR", "16:25", "19:50", 325, "Airbus A321neo", 435),
  flight("Virgin Atlantic", "VS454", "TLV-LHR", "13:00", "16:35", 335, "Airbus A330-900", 510),
  flight("El Al", "LY317", "TLV-LHR", "17:00", "20:30", 330, "Boeing 737-900", 400, [], [2, 4, 7]),
  flight("Turkish Airlines", "TK787", "TLV-LHR", "06:00", "11:45", 465, "Airbus A321neo", 330, [["IST", 90]]),
  flight("Lufthansa", "LH691", "TLV-LHR", "12:10", "17:55", 465, "Airbus A321", 560, [["FRA", 75]]),
  flight("Aegean Airlines", "A3929", "TLV-LHR", "07:05", "12:35", 450, "Airbus A320neo", 600, [["ATH", 95]]),

  flight("El Al", "LY316", "LHR-TLV", "13:30", "20:25", 295, "Boeing 787-8", 370),
  flight("British Airways", "BA165", "LHR-TLV", "08:30", "15:35", 305, "Airbus A321neo", 425),
  flight("Virgin Atlantic", "VS453", "LHR-TLV", "21:30", "04:30+1", 300, "Airbus A330-900", 495),
  flight("Turkish Airlines", "TK1980", "LHR-TLV", "11:25", "21:00", 455, "Airbus A321neo", 320, [["IST", 105]]),

  flight("El Al", "LY001", "TLV-JFK", "23:30", "04:45+1", 735, "Boeing 787-9", 820),
  flight("Delta Air Lines", "DL235", "TLV-JFK", "11:40", "17:00", 740, "Airbus A330-900", 860),
  flight("El Al", "LY007", "TLV-JFK", "16:45", "22:05", 740, "Boeing 787-9", 790, [], [2, 4, 6]),
  flight("Turkish Airlines", "TK789", "TLV-JFK", "06:15", "13:55", 880, "Boeing 777-300ER", 640, [["IST", 100]]),

  flight("El Al", "LY002", "JFK-TLV", "19:00", "12:30+1", 630, "Boeing 787-9", 800),
  flight("Delta Air Lines", "DL234", "JFK-TLV", "17:15", "10:40+1", 625, "Airbus A330-900", 845),
  flight("Turkish Airlines", "TK2", "JFK-TLV", "23:55", "20:35+1", 820, "Boeing 777-300ER", 620, [["IST", 110]]),

  flight("Air France", "AF1621", "TLV-CDG", "06:10", "10:05", 295, "Airbus A320", 340),
  flight("El Al", "LY323", "TLV-CDG", "10:25", "14:15", 290, "Boeing 737-900", 330),
  flight("El Al", "LY325", "TLV-CDG", "17:30", "21:20", 290, "Boeing 737-900", 360, [], [2, 5, 7]),

  flight("Air France", "AF1620", "CDG-TLV", "10:55", "16:20", 265, "Airbus A320", 335),
  flight("El Al", "LY324", "CDG-TLV", "16:40", "22:05", 265, "Boeing 737-900", 325),
  flight("El Al", "LY326", "CDG-TLV", "22:30", "03:50+1", 260, "Boeing 737-900", 350, [], [2, 5, 7]),

  flight("Lufthansa", "LH687", "TLV-FRA", "05:30", "09:15", 285, "Airbus A321", 360),
  flight("El Al", "LY357", "TLV-FRA", "08:45", "12:35", 290, "Boeing 737-800", 340),
  flight("Lufthansa", "LH689", "TLV-FRA", "15:40", "19:25", 285, "Airbus A321neo", 390, [], [1, 3, 5, 7]),

  flight("Lufthansa", "LH686", "FRA-TLV", "10:20", "15:35", 255, "Airbus A321", 355),
  flight("El Al", "LY358", "FRA-TLV", "13:55", "19:15", 260, "Boeing 737-800", 335),
  flight("Lufthansa", "LH690", "FRA-TLV", "22:05", "03:15+1", 250, "Airbus A321neo", 380, [], [2, 4, 6, 7]),

  flight("El Al", "LY335", "TLV-AMS", "06:30", "10:30", 300, "Boeing 737-900", 350),
  flight("KLM", "KL462", "TLV-AMS", "15:30", "19:35", 305, "Boeing 737-800", 370),
  flight("Transavia", "HV6702", "TLV-AMS", "11:10", "15:15", 305, "Boeing 737-800", 230, [], [2, 5, 7]),

  flight("KLM", "KL461", "AMS-TLV", "09:10", "14:50", 280, "Boeing 737-800", 365),
  flight("El Al", "LY336", "AMS-TLV", "12:00", "17:35", 275, "Boeing 737-900", 345),
  flight("Transavia", "HV6701", "AMS-TLV", "17:05", "22:40", 275, "Boeing 737-800", 225, [], [1, 4, 6]),

  flight("El Al", "LY371", "TLV-BER", "07:00", "10:25", 265, "Boeing 737-800", 320),
  flight("easyJet", "U25332", "TLV-BER", "12:20", "15:45", 265, "Airbus A320neo", 190),
  flight("Austrian Airlines", "OS858", "TLV-BER", "06:00", "11:10", 370, "Airbus A320", 300, [["VIE", 70]]),

  flight("El Al", "LY372", "BER-TLV", "11:25", "16:25", 240, "Boeing 737-800", 315),
  flight("easyJet", "U25333", "BER-TLV", "16:30", "21:30", 240, "Airbus A320neo", 185, [], [1, 3, 5, 6, 7]),
  flight("Austrian Airlines", "OS859", "BER-TLV", "07:00", "14:10", 370, "Airbus A320", 295, [["VIE", 85]]),

  flight("Emirates", "EK932", "TLV-DXB", "13:05", "18:25", 200, "Boeing 777-300ER", 410),
  flight("flydubai", "FZ1162", "TLV-DXB", "11:45", "17:00", 195, "Boeing 737 MAX 8", 330),
  flight("El Al", "LY971", "TLV-DXB", "23:15", "04:30+1", 195, "Boeing 737-900", 390, [], [1, 4, 7]),

  flight("Emirates", "EK931", "DXB-TLV", "09:10", "10:50", 220, "Boeing 777-300ER", 405),
  flight("flydubai", "FZ1161", "DXB-TLV", "06:20", "07:55", 215, "Boeing 737 MAX 8", 325),
  flight("El Al", "LY972", "DXB-TLV", "07:05", "08:45", 220, "Boeing 737-900", 385, [], [1, 2, 5]),

  flight("ITA Airways", "AZ809", "TLV-FCO", "16:15", "19:05", 230, "Airbus A320neo", 300),
  flight("El Al", "LY381", "TLV-FCO", "08:00", "10:55", 235, "Boeing 737-800", 310),
  flight("Wizz Air", "W64428", "TLV-FCO", "21:00", "23:55", 235, "Airbus A321neo", 170, [], [2, 4, 6, 7]),

  flight("ITA Airways", "AZ808", "FCO-TLV", "10:40", "15:10", 210, "Airbus A320neo", 295),
  flight("El Al", "LY382", "FCO-TLV", "12:30", "16:55", 205, "Boeing 737-800", 305),
  flight("Wizz Air", "W64429", "FCO-TLV", "06:30", "11:00", 210, "Airbus A321neo", 165, [], [1, 3, 5, 7]),

  flight("El Al", "LY395", "TLV-BCN", "09:30", "13:20", 290, "Boeing 737-800", 360),
  flight("Vueling", "VY7853", "TLV-BCN", "13:45", "17:40", 295, "Airbus A320", 220),
  flight("Iberia", "IB3507", "TLV-BCN", "05:15", "12:20", 485, "Airbus A321neo", 340, [["MAD", 90]], [1, 2, 3, 4, 5]),

  flight("El Al", "LY396", "BCN-TLV", "14:40", "20:05", 265, "Boeing 737-800", 355),
  flight("Vueling", "VY7852", "BCN-TLV", "07:20", "12:50", 270, "Airbus A320", 215),
  flight("Iberia", "IB3508", "BCN-TLV", "08:00", "16:40", 460, "Airbus A321neo", 335, [["MAD", 100]], [1, 2, 3, 4, 5]),

  flight("United Airlines", "UA955", "TLV-SFO", "00:40", "06:35", 955, "Boeing 787-10", 1120),
  flight("El Al", "LY005", "TLV-SFO", "14:30", "20:35", 965, "Boeing 787-9", 1080, [], [1, 3, 5, 7]),
  flight("Turkish Airlines", "TK785", "TLV-SFO", "08:30", "16:40", 1090, "Boeing 777-300ER", 890, [["IST", 140]]),
  flight("LOT Polish Airlines", "LO152", "TLV-SFO", "05:20", "18:05", 1365, "Boeing 787-8", 780, [["WAW", 125], ["ORD", 115]], [2, 4, 6]),

  flight("United Airlines", "UA954", "SFO-TLV", "21:50", "22:10+1", 860, "Boeing 787-10", 1100),
  flight("El Al", "LY006", "SFO-TLV", "23:30", "23:35+1", 845, "Boeing 787-9", 1060, [], [1, 3, 5, 7]),
  flight("Turkish Airlines", "TK80", "SFO-TLV", "13:20", "15:45+1", 985, "Boeing 777-300ER", 870, [["IST", 105]]),
  flight("LOT Polish Airlines", "LO153", "SFO-TLV", "07:00", "14:20+1", 1280, "Boeing 787-8", 770, [["ORD", 120], ["WAW", 130]], [1, 3, 5]),

  // Between the other cities.
  flight("British Airways", "BA117", "LHR-JFK", "08:25", "11:20", 475, "Boeing 777-300ER", 520),
  flight("Virgin Atlantic", "VS003", "LHR-JFK", "11:30", "14:35", 485, "Airbus A350-1000", 490),
  flight("American Airlines", "AA101", "LHR-JFK", "17:45", "20:45", 480, "Boeing 777-300ER", 505, [], [1, 2, 3, 4, 5]),

  flight("Virgin Atlantic", "VS004", "JFK-LHR", "20:00", "08:10+1", 430, "Airbus A350-1000", 480),
  flight("British Airways", "BA112", "JFK-LHR", "18:30", "06:30+1", 420, "Boeing 777-300ER", 510),
  flight("American Airlines", "AA100", "JFK-LHR", "18:15", "06:10+1", 415, "Boeing 777-300ER", 495, [], [1, 2, 3, 4, 5]),

  flight("Air France", "AF1081", "LHR-CDG", "07:15", "09:30", 75, "Airbus A220-300", 140),
  flight("British Airways", "BA304", "LHR-CDG", "12:10", "14:25", 75, "Airbus A320", 150),
  flight("Air France", "AF1180", "CDG-LHR", "08:40", "09:00", 80, "Airbus A220-300", 135),
  flight("British Airways", "BA305", "CDG-LHR", "15:05", "15:25", 80, "Airbus A320", 145),

  flight("Lufthansa", "LH901", "LHR-FRA", "06:40", "09:15", 95, "Airbus A321", 165),
  flight("British Airways", "BA902", "LHR-FRA", "10:35", "13:10", 95, "Airbus A320neo", 175),
  flight("Lufthansa", "LH900", "FRA-LHR", "09:40", "10:20", 100, "Airbus A321", 160),
  flight("British Airways", "BA903", "FRA-LHR", "14:20", "15:00", 100, "Airbus A320neo", 170),

  flight("Emirates", "EK2", "LHR-DXB", "14:30", "01:20+1", 410, "Airbus A380-800", 610),
  flight("British Airways", "BA107", "LHR-DXB", "21:15", "08:00+1", 405, "Boeing 777-300ER", 590),
  flight("Emirates", "EK1", "DXB-LHR", "07:45", "11:25", 460, "Airbus A380-800", 600),
  flight("British Airways", "BA106", "DXB-LHR", "09:50", "13:25", 455, "Boeing 777-300ER", 585),

  flight("British Airways", "BA287", "LHR-SFO", "11:20", "14:30", 670, "Airbus A380-800", 780),
  flight("United Airlines", "UA901", "LHR-SFO", "09:50", "13:05", 675, "Boeing 787-10", 760),
  flight("Virgin Atlantic", "VS19", "LHR-SFO", "16:15", "19:30", 675, "Airbus A350-1000", 740, [], [1, 3, 5, 7]),
  flight("British Airways", "BA286", "SFO-LHR", "19:40", "13:40+1", 600, "Airbus A380-800", 770),
  flight("United Airlines", "UA900", "SFO-LHR", "16:30", "10:40+1", 610, "Boeing 787-10", 755),

  flight("Air France", "AF23", "JFK-CDG", "19:30", "08:45+1", 435, "Boeing 777-300ER", 560),
  flight("Delta Air Lines", "DL264", "JFK-CDG", "22:00", "11:10+1", 430, "Airbus A330-900", 545),
  flight("Air France", "AF22", "CDG-JFK", "10:30", "13:00", 510, "Boeing 777-300ER", 550),
  flight("Delta Air Lines", "DL265", "CDG-JFK", "13:35", "16:15", 520, "Airbus A330-900", 535),

  flight("JetBlue", "B6415", "JFK-SFO", "07:00", "10:35", 395, "Airbus A321neo", 320),
  flight("American Airlines", "AA177", "JFK-SFO", "17:00", "20:30", 390, "Airbus A321neo", 340),
  flight("Delta Air Lines", "DL434", "JFK-SFO", "12:15", "15:40", 385, "Boeing 767-300ER", 330, [], [1, 2, 3, 4, 5]),
  flight("JetBlue", "B6416", "SFO-JFK", "22:30", "06:55+1", 325, "Airbus A321neo", 300),
  flight("American Airlines", "AA16", "SFO-JFK", "08:00", "16:30", 330, "Airbus A321neo", 335),

  flight("Emirates", "EK202", "JFK-DXB", "11:00", "08:15+1", 735, "Airbus A380-800", 980),
  flight("Emirates", "EK204", "JFK-DXB", "22:20", "19:30+1", 730, "Airbus A380-800", 960),
  flight("Emirates", "EK201", "DXB-JFK", "02:40", "07:40", 840, "Airbus A380-800", 950),
  flight("Emirates", "EK203", "DXB-JFK", "08:30", "13:35", 845, "Airbus A380-800", 940),

  flight("Air France", "AF1104", "CDG-FCO", "07:30", "09:35", 125, "Airbus A220-300", 150),
  flight("ITA Airways", "AZ317", "CDG-FCO", "13:15", "15:20", 125, "Airbus A320neo", 140),
  flight("Air France", "AF1105", "FCO-CDG", "10:20", "12:35", 135, "Airbus A220-300", 145),
  flight("ITA Airways", "AZ318", "FCO-CDG", "17:05", "19:20", 135, "Airbus A320neo", 135),

  flight("KLM", "KL1775", "AMS-BER", "09:25", "10:45", 80, "Embraer 175", 120),
  flight("KLM", "KL1779", "AMS-BER", "15:10", "16:30", 80, "Embraer 175", 130),
  flight("easyJet", "U24642", "AMS-BER", "18:40", "20:00", 80, "Airbus A320", 70, [], [1, 3, 5, 7]),
  flight("KLM", "KL1776", "BER-AMS", "11:30", "12:55", 85, "Embraer 175", 115),
  flight("KLM", "KL1780", "BER-AMS", "17:20", "18:45", 85, "Embraer 175", 125),
  flight("easyJet", "U24643", "BER-AMS", "06:50", "08:15", 85, "Airbus A320", 65, [], [2, 4, 6]),
];

/** The hand-written catalog alone: the generator's input, and the rows the tests pin. */
export const handCatalog = { cities: HAND_CITIES, layoverAirports: HAND_LAYOVERS, lowCost: HAND_LOW_COST, flights: handFlights };
