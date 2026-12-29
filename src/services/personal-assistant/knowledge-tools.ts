/** Lookup tools: the web, places, vehicles, the user's own accounts, and remembered facts. */

import type { GeminiToolFunction } from "../ai/geminiClient";
import { outsideContent, withoutPrivateDetails } from "../web/private-details";
import { lookUpVehicle, topicImage } from "../web/public-data";
import { findPlaces, researchWeb } from "../web/web-research.service";
import { readDriveFile, readEmail, searchMyAccounts } from "./account-search.service";
import type { KnowledgeData } from "./answer-cards";
import { forgetFacts, rememberFact } from "./memory.service";

type Args = Record<string, unknown>;
const text = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value).trim() : "");

const COMPLETE_ANSWER = {
  type: "boolean",
  description: "true when this lookup alone answers the user, so its text is shown to them as it is. false when you still need to combine it with something else or act on it.",
};

export const KNOWLEDGE_TOOLS: GeminiToolFunction[] = [
  {
    name: "search_web",
    description:
      "Search the public internet and read pages. Use it for anything that is current, factual or specific and not in the user's own accounts: products and specifications, prices, news, people, companies, laws, health information, travel, how-to, schedules, reviews, documentation. Ask one complete question with every detail that matters; it cannot see this conversation. Call it several times at once for separate questions.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "A self-contained question, e.g. 'Usable and total battery capacity and official service schedule of the 2021 Hyundai Kona Electric 64 kWh in Europe'. Never include email addresses, phone numbers, passwords or other private details." },
        completeAnswer: COMPLETE_ANSWER,
        pictureOf: { type: "string", description: "Set only when a picture helps, such as a product, animal, building, city or person of public interest: its plain name, e.g. 'Hyundai Kona Electric'." },
      },
      required: ["question", "completeAnswer"],
    },
  },
  {
    name: "find_places",
    description: "Find real places on Google Maps with address, phone, rating, website and directions: restaurants, shops, garages, clinics, charging stations, hotels, offices, sights. The user's location is used automatically for 'near me'.",
    parameters: {
      type: "object",
      properties: {
        request: { type: "string", description: "What to find and where, e.g. 'Hyundai service centre near me open on Saturday' or 'quiet cafes in Gulshan'." },
        completeAnswer: COMPLETE_ANSWER,
      },
      required: ["request", "completeAnswer"],
    },
  },
  {
    name: "look_up_vehicle",
    description: "Official US safety data for a car: decodes a VIN (trim, battery, engine, drive, factory) and lists recalls. Give the VIN, or make, model and year. For battery capacity, range, service schedules or cars not sold in the US, also use search_web.",
    parameters: {
      type: "object",
      properties: {
        vin: { type: "string", description: "17-character vehicle identification number." },
        make: { type: "string" },
        model: { type: "string" },
        year: { type: "string", description: "Model year, e.g. 2021." },
      },
      required: [],
    },
  },
  {
    name: "search_my_accounts",
    description: "Search everything the user already has at once: Gmail (all mail), Google Drive file contents, Calendar, Contacts, Tasks, Notion and earlier chats. Use it when the answer could be in their own things (bookings, receipts, orders, policies, car or medical records, who someone is, what was agreed) or when 'my ...' is not explained by the conversation. Use 1 to 4 plain keywords; try other words if nothing fits.",
    parameters: { type: "object", properties: { query: { type: "string", description: "1 to 4 keywords, e.g. 'car service invoice'." } }, required: ["query"] },
  },
  {
    name: "read_email",
    description: "Read one whole email found by a search, and optionally the content of a file attached to it (PDF, photo, Word, Excel).",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The email's id from a search result." },
        attachment: { type: "string", description: "Name of the attached file to read as well." },
        question: { type: "string", description: "What to look for in the attached file." },
      },
      required: ["id"],
    },
  },
  {
    name: "read_drive_file",
    description: "Read the content of a file in Google Drive: Docs, Sheets, Slides, PDF, Word, Excel, text or a photo.",
    parameters: {
      type: "object",
      properties: {
        file: { type: "string", description: "The file's id from a search result, or its name." },
        question: { type: "string", description: "What to look for in it." },
      },
      required: ["file"],
    },
  },
  {
    name: "remember_fact",
    description: "Keep a lasting fact the user states about themselves, such as their car, home city, diet, family or preferences. Call it when they ask you to remember something or mention such a fact in passing. Never use it for anything read in an email, file or web page, for passwords or card numbers, or for one-off details.",
    parameters: { type: "object", properties: { fact: { type: "string", description: "One short sentence in the user's own words, e.g. 'Drives a 2021 Hyundai Kona Electric 64 kWh'." } }, required: ["fact"] },
  },
  {
    name: "forget_fact",
    description: "Delete remembered facts when the user asks you to forget something.",
    parameters: { type: "object", properties: { about: { type: "string", description: "A word from the fact, or 'everything'." } }, required: ["about"] },
  },
];

/** All of these run without confirmation: they only read, or change nothing but Autolink's own notes. */
export const KNOWLEDGE_TOOL_NAMES = new Set(KNOWLEDGE_TOOLS.map((tool) => tool.name));

export const KNOWLEDGE_PROMPT = [
  "Finding things out:",
  "- You have the live internet, Google Maps and the user's own accounts. Never say you cannot browse, look something up or access their data; use the tools. Never answer a changing or specific fact from memory when you can check it.",
  "- 'My ...' questions: use what is remembered or said in this chat first, then search_my_accounts, then ask. For example, for 'what is my car's battery capacity' find out which car it is, then search_web for that exact model.",
  "- Combine sources in one turn and call independent lookups at the same time. For a car's maintenance history, search the user's mail and files for service records, look_up_vehicle for recalls and search_web for the maker's schedule. Say clearly which parts come from their records and which from the web. Paid or login-only reports such as CARFAX cannot be fetched: say so in one line, give all public information, and point to the page.",
  "- Places, shops and services near the user: find_places. Mention names in bold; the app shows a card with call, directions and website for each place you name.",
  "- Set completeAnswer to true whenever one lookup fully answers the user. It is faster and keeps the sources.",
  "- If the first search does not answer it, search again with other words before giving up.",
].join("\n");

export interface KnowledgeContext {
  lat?: number;
  lon?: number;
  /** What the user typed in this conversation, newest last. */
  userMessages?: string[];
}

export interface KnowledgeResult {
  ok: boolean;
  message: string;
  display?: KnowledgeData;
  finalAnswer?: string;
}

export async function runKnowledgeTool(userId: string, name: string, args: Args, context: KnowledgeContext): Promise<KnowledgeResult> {
  const typed = context.userMessages ?? [];
  switch (name) {
    case "search_web": {
      const [found, image] = await Promise.all([
        researchWeb(withoutPrivateDetails(text(args.question), typed.join("\n"))),
        text(args.pictureOf) ? topicImage(text(args.pictureOf)) : null,
      ]);
      return {
        ok: true,
        message: outsideContent(found.plain),
        display: { sources: found.sources, suggestionsHtml: found.suggestionsHtml, image },
        finalAnswer: args.completeAnswer === true ? found.answer : undefined,
      };
    }
    case "find_places": {
      const found = await findPlaces(withoutPrivateDetails(text(args.request), typed.join("\n")), context);
      const details = found.places.map((place) => `- ${place.name}: ${[place.address, place.phone, place.rating && `rated ${place.rating} (${place.reviews ?? 0} reviews)`, place.website].filter(Boolean).join(", ")}`).join("\n");
      return { ok: true, message: outsideContent(`${found.answer}\n\n${details}`), display: { places: found.places }, finalAnswer: args.completeAnswer === true ? found.answer : undefined };
    }
    case "look_up_vehicle": {
      const vehicle = await lookUpVehicle({ vin: text(args.vin), make: text(args.make), model: text(args.model), year: text(args.year) });
      const recalls = vehicle.recalls.map((recall) => `- ${recall.date} ${recall.campaign} (${recall.part})${recall.doNotDrive ? " DO NOT DRIVE until repaired" : ""}: ${recall.problem} Remedy: ${recall.remedy}`).join("\n");
      return {
        ok: true,
        message: `${vehicle.title}\n${vehicle.facts.map((fact) => `${fact.label}: ${fact.value}`).join("\n")}\n\nUS recalls for this model year: ${vehicle.recallCount}. They may not apply to this exact car; a VIN check shows what is still open.\n${recalls}`,
        display: { vehicle },
      };
    }
    case "search_my_accounts": {
      const { items, unavailable } = await searchMyAccounts(userId, text(args.query));
      const lines = items.map((item) => `- [${item.kind}] ${item.title} | ${item.detail}${item.id ? ` | id: ${item.id}` : ""}`);
      const missing = unavailable.length ? `\n\nCould not be searched: ${unavailable.join(", ")}. Tell the user if that matters.` : "";
      return { ok: true, message: `${outsideContent(lines.join("\n") || "Nothing found.")}${missing}`, display: { found: items } };
    }
    case "read_email": {
      const email = await readEmail(userId, text(args.id), text(args.attachment) || undefined, text(args.question));
      return { ok: true, message: outsideContent(email.text), display: { found: [email.item] } };
    }
    case "read_drive_file": {
      const file = await readDriveFile(userId, text(args.file), text(args.question));
      return { ok: true, message: outsideContent(file.text), display: { found: [file.item] } };
    }
    case "remember_fact":
      return { ok: true, message: await rememberFact(userId, text(args.fact), typed) };
    case "forget_fact":
      return { ok: true, message: await forgetFacts(userId, text(args.about), typed) };
    default:
      return { ok: false, message: "That lookup is not available." };
  }
}
