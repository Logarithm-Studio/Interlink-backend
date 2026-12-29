/** Visual cards shown under an answer. They are built from tool data only, never from model text. */

import type { ToolRead } from "../ai/agentLoop";
import type { Place, WebSource } from "../web/web-research.service";
import type { TopicImage, VehicleRecord } from "../web/public-data";
import type { FoundItem } from "./account-search.service";

export type AnswerCard =
  | { type: "image"; image: TopicImage }
  | { type: "places"; places: Place[] }
  | { type: "facts"; title: string; rows: { label: string; value: string }[]; link?: { label: string; url: string } }
  | { type: "found"; items: FoundItem[] }
  | { type: "sources"; sources: WebSource[]; suggestionsHtml?: string };

/** What the lookups in knowledge-tools.ts return as `display`. */
export interface KnowledgeData {
  sources?: WebSource[];
  suggestionsHtml?: string;
  image?: TopicImage | null;
  places?: Place[];
  vehicle?: VehicleRecord;
  found?: FoundItem[];
}

const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function cardsFor(reads: ToolRead[], answer: string): AnswerCard[] {
  const data = reads.map((read) => (read.display ?? {}) as KnowledgeData);
  const said = plain(answer);
  const mentioned = (title: string) => { const words = plain(title).slice(0, 40); return words.length > 2 && said.includes(words); };
  const unique = <T>(items: T[], key: (item: T) => string) => items.filter((item, index) => items.findIndex((other) => key(other) === key(item)) === index);
  const cards: AnswerCard[] = [];

  const image = data.find((item) => item.image)?.image;
  if (image) cards.push({ type: "image", image });

  const places = unique(data.flatMap((item) => item.places ?? []), (place) => place.mapsUrl).filter((place) => mentioned(place.name));
  if (places.length) cards.push({ type: "places", places: places.slice(0, 5) });

  for (const { vehicle } of data) {
    if (!vehicle) continue;
    cards.push({
      type: "facts",
      title: vehicle.title,
      rows: [...vehicle.facts, { label: "US recalls", value: vehicle.recallCount ? `${vehicle.recallCount} on record for this model year` : "None on record" }],
      link: { label: "Check open recalls by VIN", url: "https://www.nhtsa.gov/recalls" },
    });
  }

  // Only what the answer talks about: a search also returns near misses.
  const found = unique(data.flatMap((item) => item.found ?? []), (item) => item.url ?? item.title).filter((item) => item.url && mentioned(item.title));
  if (found.length) cards.push({ type: "found", items: found.slice(0, 5).map((item) => ({ ...item, detail: item.detail.split(" | ").slice(0, 2).join(", ").slice(0, 120) })) });

  const sources = unique(data.flatMap((item) => item.sources ?? []), (source) => source.title);
  const suggestionsHtml = data.find((item) => item.suggestionsHtml)?.suggestionsHtml;
  if (sources.length || suggestionsHtml) cards.push({ type: "sources", sources: sources.slice(0, 10), suggestionsHtml });
  return cards;
}
