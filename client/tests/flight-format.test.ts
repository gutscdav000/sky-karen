import { describe, expect, test } from "vitest";
import {
  DASH,
  altitudeFt,
  flightLevel,
  knots,
  motionLabel,
  peekStats,
  routeCodes,
  sourcesLine,
  text,
  verticalRate,
} from "../src/features/flight-details/format.ts";

describe("flight card formatting", () => {
  test("formats altitude in feet and as a flight level", () => {
    expect(altitudeFt(35000)).toBe("35,000");
    expect(altitudeFt(10999.6)).toBe("11,000");
    expect(flightLevel(35000)).toBe("FL350");
    expect(flightLevel(11030)).toBe("FL110");
    expect(flightLevel(4949)).toBe("FL049");
    expect(flightLevel(-120)).toBe("FL000");
  });

  test("formats speed and vertical rate with a sign", () => {
    expect(knots(450.4)).toBe("450");
    expect(verticalRate(1535)).toBe("+1,550");
    expect(verticalRate(-1279.5)).toBe("−1,300");
    expect(verticalRate(10)).toBe("0");
  });

  test("shows a dash for every missing or invalid value", () => {
    for (const f of [altitudeFt, flightLevel, knots, verticalRate]) {
      expect(f(undefined)).toBe(DASH);
      expect(f(NaN)).toBe(DASH);
      expect(f(Infinity)).toBe(DASH);
    }
    expect(text(undefined)).toBe(DASH);
    expect(text("  ")).toBe(DASH);
    expect(text(" DLH4AB ")).toBe("DLH4AB");
    expect(motionLabel(undefined)).toBe(DASH);
    expect(sourcesLine([])).toBe(DASH);
    expect(routeCodes(null)).toBe("");
  });

  test("names the motion state and joins sources", () => {
    expect(motionLabel("interpolated")).toBe("Tracked");
    expect(motionLabel("predicted")).toBe("Predicted");
    expect(motionLabel("stale")).toBe("Stale");
    expect(sourcesLine(["OpenSky Network", "ADSB.lol"])).toBe(
      "OpenSky Network · ADSB.lol",
    );
    const port = (code: string) => ({
      code,
      city: code,
      point: [0, 0] as [number, number],
    });
    expect(routeCodes({ from: port("FRA"), to: port("MAD") })).toBe(
      "FRA → MAD",
    );
  });

  test("the peek line shows the flight level and speed it has", () => {
    expect(peekStats(35000, 450.4)).toBe("FL350 · 450 kt");
    expect(peekStats(undefined, 450)).toBe("450 kt");
    expect(peekStats(35000, NaN)).toBe("FL350");
    expect(peekStats(undefined, 3, "Ground")).toBe("Ground · 3 kt");
    expect(peekStats(undefined, undefined)).toBe("");
  });
});
