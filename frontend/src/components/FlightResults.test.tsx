import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BA164, londonSearch, LY315, LY316 } from "../test-fixtures";
import type { TravelSnapshot } from "../types/travel";
import { FlightResults } from "./FlightResults";

describe("FlightResults", () => {
  it("renders nothing before the first search", () => {
    const { container } = render(<FlightResults travel={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders one card per option with airline, times, duration, stops, aircraft, bag and price", () => {
    render(<FlightResults travel={londonSearch} />);

    expect(screen.getByRole("heading", { name: "Outbound" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Return" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(2);

    const card = within(screen.getByRole("article", { name: "El Al LY315" }));
    for (const text of [
      "El Al",
      "LY315",
      "08:10",
      "11:40",
      "TLV",
      "LHR",
      "5h 30m",
      "Direct",
      "Boeing 787-8",
      "Checked bag included",
      "$420",
    ]) {
      expect(card.getByText(text)).toBeInTheDocument();
    }
    expect(card.queryByText("Business")).not.toBeInTheDocument();
  });

  it("names the layover airports and flags a fare without a checked bag", () => {
    const connecting: TravelSnapshot = {
      ...londonSearch,
      outbound: [
        LY315,
        {
          ...BA164,
          stops: 2,
          layovers: [
            { city: "Warsaw", code: "WAW", minutes: 125 },
            { city: "Chicago", code: "ORD", minutes: 115 },
          ],
          checkedBag: false,
        },
      ],
    };
    render(<FlightResults travel={connecting} />);

    const card = within(screen.getByRole("article", { name: "British Airways BA164" }));
    expect(card.getByText("2 stops via WAW, ORD")).toBeInTheDocument();
    expect(card.getByText("No checked bag")).toBeInTheDocument();
  });

  it("labels a business fare", () => {
    const business: TravelSnapshot = {
      ...londonSearch,
      context: { ...londonSearch.context, cabin: "business" },
      outbound: [
        { ...LY315, cabin: "business", price: 1255 },
        { ...BA164, cabin: "business", price: 1435 },
      ],
    };
    render(<FlightResults travel={business} />);

    const card = within(screen.getByRole("article", { name: "El Al LY315" }));
    expect(card.getByText("Business")).toBeInTheDocument();
    expect(card.getByText("$1,255")).toBeInTheDocument();
  });

  it("marks the cheapest and the fastest option", () => {
    render(<FlightResults travel={londonSearch} />);

    const cheapest = within(screen.getByRole("article", { name: "El Al LY315" }));
    expect(cheapest.getByText("Cheapest")).toBeInTheDocument();
    expect(cheapest.queryByText("Fastest")).not.toBeInTheDocument();

    const fastest = within(screen.getByRole("article", { name: "British Airways BA164" }));
    expect(fastest.getByText("Fastest")).toBeInTheDocument();
    // Both options are direct, so "Fewest stops" would say nothing.
    expect(screen.queryByText("Fewest stops")).not.toBeInTheDocument();
  });

  it("groups a round trip as Outbound and Return", () => {
    const roundTrip: TravelSnapshot = {
      ...londonSearch,
      context: { ...londonSearch.context, returnDate: "2026-12-14" },
      inbound: [LY316],
    };
    render(<FlightResults travel={roundTrip} />);

    const outbound = within(screen.getByRole("region", { name: "Outbound" }));
    expect(outbound.getAllByRole("article")).toHaveLength(2);
    const inbound = within(screen.getByRole("region", { name: "Return" }));
    expect(inbound.getByRole("article", { name: "El Al LY316" })).toBeInTheDocument();
    // A single option has nothing to be compared with.
    expect(inbound.queryByText("Cheapest")).not.toBeInTheDocument();
  });

  it("says so when a round trip has no return flight within the filters", () => {
    const roundTrip: TravelSnapshot = {
      ...londonSearch,
      context: { ...londonSearch.context, returnDate: "2026-12-14" },
    };
    render(<FlightResults travel={roundTrip} />);

    const inbound = within(screen.getByRole("region", { name: "Return" }));
    expect(inbound.getByText("No return flights match these filters.")).toBeInTheDocument();
  });

  it("shows the day offset of an overnight arrival", () => {
    const overnight: TravelSnapshot = {
      ...londonSearch,
      outbound: [{ ...LY315, departureTime: "2026-12-07T23:30", arrivalTime: "2026-12-08T04:45" }, BA164],
    };
    render(<FlightResults travel={overnight} />);

    expect(within(screen.getByRole("article", { name: "El Al LY315" })).getByText("+1")).toBeInTheDocument();
    expect(within(screen.getByRole("article", { name: "British Airways BA164" })).queryByText("+1")).not.toBeInTheDocument();
  });

  it("shows the empty state of a search with no results, with the cheapest available price", () => {
    render(
      <FlightResults travel={{ ...londonSearch, status: "no_results", outbound: [], cheapestAvailablePrice: 310 }} />,
    );

    expect(screen.getByText("No flights match these filters.")).toBeInTheDocument();
    expect(screen.getByText("Cheapest available: $310")).toBeInTheDocument();
    expect(screen.queryByRole("article")).not.toBeInTheDocument();
  });

  it("shows the empty state of an unsupported route, with the supported cities", () => {
    render(
      <FlightResults
        travel={{
          ...londonSearch,
          context: { ...londonSearch.context, origin: "Tokyo" },
          status: "unsupported_route",
          outbound: [],
          supportedCities: ["Tel Aviv", "London", "New York"],
        }}
      />,
    );

    expect(screen.getByText("This route is not available.")).toBeInTheDocument();
    expect(screen.getByText("Supported cities: Tel Aviv, London, New York")).toBeInTheDocument();
    expect(screen.queryByRole("article")).not.toBeInTheDocument();
  });

  it("shows the cities flown to from the origin of a route that is not served", () => {
    render(
      <FlightResults
        travel={{
          ...londonSearch,
          context: { ...londonSearch.context, origin: "Rome", destination: "San Francisco" },
          status: "unsupported_route",
          outbound: [],
          supportedCities: ["Tel Aviv", "London", "New York"],
          destinationsFromOrigin: ["Tel Aviv", "Paris"],
        }}
      />,
    );

    expect(screen.getByText("This route is not available.")).toBeInTheDocument();
    expect(screen.getByText("Flights from Rome go to: Tel Aviv, Paris")).toBeInTheDocument();
    expect(screen.queryByText(/Supported cities/)).not.toBeInTheDocument();
  });

  it("shortens a long list of cities to the first twelve and a count", () => {
    const cities = Array.from({ length: 20 }, (_, i) => `City ${i + 1}`);
    render(
      <FlightResults
        travel={{
          ...londonSearch,
          context: { ...londonSearch.context, origin: "Atlantis" },
          status: "unsupported_route",
          outbound: [],
          supportedCities: cities,
        }}
      />,
    );

    expect(screen.getByText(`Supported cities: ${cities.slice(0, 12).join(", ")} and 8 more`)).toBeInTheDocument();
  });
});
