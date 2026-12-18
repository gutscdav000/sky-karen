import { describe, expect, test } from "vitest";
import { render } from "svelte/server";
import CreditList from "../src/features/flight-mode/CreditList.svelte";
import { credits } from "../src/features/flight-mode/view.ts";

/** The text a reader sees: tags and Svelte's hydration comments removed. */
const text = (html: string) => html.replace(/<[^>]*>/g, "");

describe("CreditList", () => {
  test("separates names with ` · ` and puts a space before the license", () => {
    const { body } = render(CreditList, {
      props: { list: credits(["OpenSky Network"], ["ADSB.lol", "Someone"]) },
    });
    expect(text(body)).toBe("OpenSky Network · ADSB.lol (ODbL) · Someone");
    expect(body).toContain('href="https://opendatacommons.org/licenses/odbl/1-0/"');
  });

  test("renders a single licensed credit", () => {
    const { body } = render(CreditList, {
      props: { list: credits(["ADSB.lol"]) },
    });
    expect(text(body)).toBe("ADSB.lol (ODbL)");
  });
});
