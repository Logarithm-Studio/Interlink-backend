/** Free public data services: vehicle facts and recalls (US NHTSA) and topic pictures (Wikipedia). */

import { AppError } from "../../utils/errors";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getJson(url: string): Promise<any> {
  const response = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "personal-assistant/1.0" }, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new AppError(`The public data service answered with error ${response.status}.`, 502);
  return response.json();
}

export interface Recall {
  campaign: string;
  date: string;
  part: string;
  problem: string;
  remedy: string;
  doNotDrive: boolean;
}

export interface VehicleRecord {
  title: string;
  vin?: string;
  facts: { label: string; value: string }[];
  recalls: Recall[];
  recallCount: number;
}

const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;

const FACTS: [string, (v: Record<string, string>) => string | undefined][] = [
  ["Trim", (v) => [v.Trim, v.Series].filter(Boolean).join(" ")],
  ["Body", (v) => v.BodyClass],
  ["Power", (v) => [v.FuelTypePrimary, v.ElectrificationLevel].filter(Boolean).join(", ")],
  ["Battery", (v) => v.BatteryKWh && `${v.BatteryKWh} kWh`],
  ["Battery type", (v) => v.BatteryType],
  ["Engine", (v) => [v.DisplacementL && `${Number(v.DisplacementL).toFixed(1)} L`, v.EngineCylinders && `${v.EngineCylinders} cylinders`].filter(Boolean).join(", ")],
  ["Drive", (v) => v.DriveType],
  ["Built in", (v) => [v.PlantCity, v.PlantCountry].filter(Boolean).join(", ")],
];

/** Decodes a VIN, or uses make, model and year, then adds the recalls on record for that car. */
export async function lookUpVehicle(input: { vin?: string; make?: string; model?: string; year?: string }): Promise<VehicleRecord> {
  let { make = "", model = "", year = "" } = input;
  const vin = (input.vin ?? "").replace(/[\s-]/g, "").toUpperCase();
  let facts: VehicleRecord["facts"] = [];
  if (vin) {
    if (!VIN.test(vin)) throw new AppError("That is not a valid VIN. It has 17 letters and digits, without I, O or Q.", 400);
    const decoded: Record<string, string> = (await getJson(`https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/${vin}?format=json`)).Results?.[0] ?? {};
    make = decoded.Make || make;
    model = decoded.Model || model;
    year = decoded.ModelYear || year;
    facts = FACTS.map(([label, read]) => ({ label, value: String(read(decoded) ?? "").trim() })).filter((fact) => fact.value);
  }
  if (!make || !model || !/^\d{4}$/.test(year)) {
    throw new AppError(vin ? "That VIN could not be decoded. Give the make, model and year instead." : "Give the VIN, or the make, model and year.", 400);
  }
  const found = await getJson(`https://api.nhtsa.gov/recalls/recallsByVehicle?${new URLSearchParams({ make, model, modelYear: year })}`).catch(() => null);
  const time = (value: string) => value.split("/").reverse().join("-");
  const recalls: Recall[] = ((found?.results ?? []) as Record<string, unknown>[])
    .map((row) => ({
      campaign: String(row.NHTSACampaignNumber ?? ""),
      date: time(String(row.ReportReceivedDate ?? "")),
      part: String(row.Component ?? "").split(":").slice(0, 2).join(", ").toLowerCase(),
      problem: String(row.Summary ?? "").slice(0, 600),
      remedy: String(row.Remedy ?? "").slice(0, 400),
      doNotDrive: row.parkIt === true,
    }))
    .sort((a, b) => b.date.localeCompare(a.date));
  const words = (value: string) => value.toLowerCase().replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  return {
    title: `${year} ${words(make)} ${/^[A-Z0-9 -]+$/.test(model) && model.length > 4 ? words(model) : model}`,
    vin: vin || undefined,
    facts,
    recalls: recalls.slice(0, 12),
    recallCount: recalls.length,
  };
}

export interface TopicImage {
  url: string;
  title: string;
  pageUrl: string;
}

/** The lead picture of the best matching Wikipedia article. A missing picture is never an error. */
export async function topicImage(subject: string): Promise<TopicImage | null> {
  try {
    const params = new URLSearchParams({ action: "query", generator: "search", gsrsearch: subject.slice(0, 200), gsrlimit: "1", prop: "pageimages|info", piprop: "thumbnail", pithumbsize: "800", inprop: "url", format: "json" });
    const pages = Object.values((await getJson(`https://en.wikipedia.org/w/api.php?${params}`)).query?.pages ?? {}) as { title?: string; fullurl?: string; thumbnail?: { source?: string } }[];
    const url = pages[0]?.thumbnail?.source;
    if (!url || !/^https:\/\/[a-z]+\.wikimedia\.org\//.test(url)) return null;
    return { url, title: pages[0].title ?? subject, pageUrl: pages[0].fullurl ?? "https://en.wikipedia.org" };
  } catch {
    return null;
  }
}
