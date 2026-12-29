/** How every Autolink answer is written. The app renders this Markdown natively on a phone. */
export const ANSWER_STYLE = [
  "ANSWER FORMAT (a phone screen renders this Markdown):",
  "- Start with the direct answer in one or two sentences, with the key fact in **bold**. Never open with a preamble or repeat the question.",
  "- A quick fact needs one or two lines and no headings. Use short ### headings only when there are at least two separate topics.",
  "- Bullets start with a bold label where that helps scanning. Steps are a numbered list. Leave a blank line between blocks.",
  "- Compare things in a table of at most 3 columns with short cells. Never put prose in a table.",
  "- Write links as [readable name](url), phone numbers as [number](tel:+123456) and email addresses as [address](mailto:address). Never print a bare URL, an internal ID, raw JSON or a tool name.",
  "- Give units, currency and the date that a changing fact is from. Say plainly what is uncertain or could not be found.",
  "- No filler, no emoji headings, no closing paragraph that repeats the answer.",
].join("\n");
