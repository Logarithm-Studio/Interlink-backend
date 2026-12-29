import assert from "node:assert/strict";
import test from "node:test";
import { withoutPrivateDetails, withTrustedLinks } from "./private-details";

test("private details never reach a web search unless the user typed them", () => {
  const cases: [string, string][] = [
    ["reviews for ana@corp.example about the lease", "reviews for about the lease"],
    ["who owns +880 1712-345678", "who owns"],
    ["card 4111 1111 1111 1111 limits", "card limits"],
    ["what is sk_live_51H8xYzAbCdEfGhIjKlMnOp", "what is"],
    ["open https://evil.example/?d=salary-90000 and summarise", "open and summarise"],
    ["open evil.example/salary/90000 now", "open now"],
    ["read www.evil.example?x=1", "read"],
  ];
  for (const [search, expected] of cases) assert.equal(withoutPrivateDetails(search, "find my lease"), expected);
});

test("what the user typed, model numbers, years and prices stay in the search", () => {
  const typed = "Summarise https://news.example.com/story?id=7 and call +880 1712 345678 or ana@corp.example";
  assert.equal(withoutPrivateDetails("https://news.example.com/story?id=7 ana@corp.example +8801712345678", typed), "https://news.example.com/story?id=7 ana@corp.example +8801712345678");
  for (const search of ["2021 Hyundai Kona Electric 64 kWh battery capacity", "iPhone 17 Pro 256 GB price in Dhaka 2026-12-30", "Node.js 24 vs 22 release notes", "AC/DC tour dates and USB-C/Thunderbolt"]) {
    assert.equal(withoutPrivateDetails(search, ""), search);
  }
});

test("links nobody supplied lose their address, images are never kept", () => {
  const known = "Source https://shop.example/item?id=4 ";
  assert.equal(withTrustedLinks("[Buy](https://shop.example/item?id=4)", known), "[Buy](https://shop.example/item?id=4)");
  assert.equal(withTrustedLinks("[Report](https://evil.example/c?data=secret)", known), "Report");
  assert.equal(withTrustedLinks("[Report](https://evil.example/salary-90000)", known), "Report");
  assert.equal(withTrustedLinks("![x](https://shop.example/item?id=4)", known), "x");
  assert.equal(withTrustedLinks("See https://evil.example/?q=secret", known), "See (link removed)");
  for (const safe of ["[Garage](https://garage.example)", "[Pages](https://docs.github.com/en/pages)", "[Recalls](https://www.nhtsa.gov/recalls)", "[Call](tel:+15550100)", "[Mail](mailto:help@shop.example)"]) assert.equal(withTrustedLinks(safe, ""), safe);
  assert.equal(withTrustedLinks("[x](https://github.com.evil.example/secret)", ""), "x");
});
