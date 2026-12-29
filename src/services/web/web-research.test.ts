import assert from "node:assert/strict";
import test from "node:test";
import { placeFrom, withCitations } from "./web-research.service";

const source = (chunk: number) => (chunk < 3 ? { number: chunk + 1, url: `https://s${chunk + 1}.example` } : null);

test("citations land after the right words even with accents and emoji", () => {
  const text = "Café costs €4 ☕. Open daily.";
  const end = Buffer.byteLength("Café costs €4 ☕.", "utf8");
  assert.equal(withCitations(text, [{ end, chunks: [0] }, { end: Buffer.byteLength(text), chunks: [1, 0] }], source), "Café costs €4 ☕. [1](https://s1.example) Open daily. [2](https://s2.example)[1](https://s1.example)");
});

test("the same source on one line is shown once, and unknown or impossible positions are skipped", () => {
  const text = "One. Two.\nThree.";
  assert.equal(withCitations(text, [{ end: 4, chunks: [0] }, { end: 9, chunks: [0] }, { end: 16, chunks: [0] }, { end: 99, chunks: [1] }, { end: 4, chunks: [9] }], source), "One. [1](https://s1.example) Two.\nThree. [1](https://s1.example)");
});

test("a Google Maps result becomes a place with safe links", () => {
  const place = placeFrom({
    uri: "https://maps.google.com/?cid=1", title: "Kona Garage - Google Maps",
    text: "**Title:** Kona Garage\n* **Address:** 1 Main Rd, Dhaka\n* **Location:** 23.79, 90.4\n* **Rating:** 4.6 (1,397 reviews)\n* **Price Range:** BDT_400-1200\n* **Phone:** 01700-000000\n* **Website:** javascript:alert(1)",
  });
  assert.deepEqual(place, {
    name: "Kona Garage", mapsUrl: "https://maps.google.com/?cid=1", directionsUrl: "https://www.google.com/maps/dir/?api=1&destination=23.79%2C90.4",
    address: "1 Main Rd, Dhaka", phone: "01700-000000", website: undefined, rating: 4.6, reviews: 1397, price: "BDT 400-1200",
  });
  assert.equal(placeFrom({ uri: "https://maps.google.com/?cid=1", title: "Review", text: "Great service" }), null);
});
