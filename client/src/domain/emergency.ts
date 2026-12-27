// F-22: the transponder codes (squawks) that mean an emergency. A code is what
// the transponder reports, not a confirmed incident: pilots also select one by
// mistake.

export type EmergencyCode = "7500" | "7600" | "7700";

export const EMERGENCIES: Readonly<
  Record<EmergencyCode, { name: string; explanation: string }>
> = {
  "7500": {
    name: "Unlawful interference",
    explanation: "The code for a hijacking or other unlawful interference.",
  },
  "7600": {
    name: "Radio communication failure",
    explanation: "The code for an aircraft that lost its radio contact.",
  },
  "7700": {
    name: "General emergency",
    explanation:
      "The code for any emergency, for example technical or medical.",
  },
};

/** Said wherever a code shows. */
export const REPORTED_ONLY =
  "Reported by the transponder. Not a confirmed incident.";

/** The colour of everything that marks an emergency aircraft. */
export const EMERGENCY_COLOR = "#ff4d4d";

/** The emergency code of a squawk, or undefined for any other one. */
export function emergencyOf(
  squawk: string | null | undefined,
): EmergencyCode | undefined {
  return squawk === "7700" || squawk === "7600" || squawk === "7500"
    ? squawk
    : undefined;
}
