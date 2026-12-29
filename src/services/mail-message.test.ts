import assert from "node:assert/strict";
import test from "node:test";
import { buildMimeMessage } from "./googleApi.service";

test("a mail carries its files, copies and unusual file names intact", () => {
  const bytes = Buffer.from("fixture ".repeat(40));
  const mime = buildMimeMessage({ from: "me@b.co", to: "ana@b.co", cc: "sam@b.co", bcc: "boss@b.co", subject: "Plan é", body: "Hi", attachments: [{ filename: 'Rapport "é"\r\nX: 1.pdf', mimeType: "application/pdf\r\nX: 1", base64: bytes.toString("base64") }] });
  const [head, ...parts] = mime.split(/--=_Interlink_\w+/);
  assert.match(head, /Cc: sam@b\.co\r\nBcc: boss@b\.co/);
  assert.match(head, /multipart\/mixed/);
  assert.equal(/^X: 1/m.test(mime), false, "a file name or type cannot add a header");
  const file = parts[1];
  assert.match(file, /Content-Type: application\/octet-stream/);
  assert.match(file, /filename\*=UTF-8''/);
  assert.ok(file.split("\r\n").every((line) => line.length <= 400));
  assert.equal(Buffer.from(file.split("\r\n\r\n")[1], "base64").equals(bytes), true);
});
