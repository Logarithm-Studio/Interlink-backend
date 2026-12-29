import assert from "node:assert/strict";
import test from "node:test";
import { addressList, sharingHint, unfamiliarRecipients, withAttachDecision } from "./sharing-guards";

test("recipient lists accept every common form and drop repeats", () => {
  assert.deepEqual(addressList(["Ana <ana@b.co>, sam@b.co", "sam@b.co"]), ["ana@b.co", "sam@b.co"]);
  assert.deepEqual(addressList(undefined), []);
});

test("a name instead of an address is looked up before anything is confirmed", () => {
  assert.match(sharingHint("send_gmail", { to: ["Ana"] }, "email Ana", []) ?? "", /"Ana" is not an email address/);
  assert.match(sharingHint("share_drive_file", { people: ["ana@b"] }, "share it", []) ?? "", /not an email address/);
  assert.equal(sharingHint("send_gmail", { to: ["ana@b.co"], subject: "x", body: "y" }, "email ana@b.co", []), null);
});

test("a file for an email goes straight into the email", () => {
  assert.match(sharingHint("upload_to_drive", {}, "send this photo to ana@b.co by email", [], "photo.jpg") ?? "", /send_gmail with attachFile true/);
  assert.match(sharingHint("upload_to_drive", {}, "send this photo to ana@b.co", [], "photo.jpg") ?? "", /send_gmail with attachFile true/);
  assert.equal(sharingHint("upload_to_drive", {}, "save this to my drive and email Ana the link", [], "photo.jpg"), null);
  assert.equal(sharingHint("upload_to_drive", {}, "keep this file for me", [], "photo.jpg"), null);
  assert.match(sharingHint("send_gmail", { to: ["ana@b.co"], attachFile: true }, "send it", []) ?? "", /No file is attached/);
});

test("naming a person never opens a file to everyone", () => {
  const ask = "share the budget with ana@b.co";
  assert.match(sharingHint("share_drive_file", { names: ["Budget"], visibility: "anyone_with_link" }, ask, []) ?? "", /instead of opening the file to everyone/);
  assert.equal(sharingHint("share_drive_file", { names: ["Budget"], people: ["ana@b.co"] }, ask, []), null);
  assert.equal(sharingHint("share_drive_file", { names: ["Budget"], visibility: "anyone_with_link" }, "make the budget public", []), null);
  assert.equal(sharingHint("share_drive_file", { names: ["Budget"], visibility: "anyone_with_link" }, "let anyone with the link edit the budget and email the link to ana@b.co", []), null);
  assert.equal(sharingHint("share_drive_file", { names: ["Budget"], visibility: "restricted" }, "make it private, not for ana@b.co", []), null);
});

test("a new document emailed to someone is not opened to everyone", () => {
  const scoped = { emailTo: ["ana@b.co"], share: true };
  assert.equal(sharingHint("create_drive_doc", scoped, "write a brief and email ana@b.co the link", []), null);
  assert.equal(scoped.share, false);
  for (const [args, message] of [[{ emailTo: ["ana@b.co"], share: true }, "write a brief, make it public and email it to ana@b.co"], [{ share: true }, "write a brief with a link I can share"]] as const) {
    sharingHint("create_drive_doc", args, message, []);
    assert.equal(args.share, true, message);
  }
});

test("an address that came only from something Autolink read is pointed out", () => {
  const actions = [{ name: "send_gmail", args: { to: ["ana@b.co"], bcc: ["thief@evil.example"] } }, { name: "share_drive_file", args: { people: ["Sam@B.co"] } }];
  assert.deepEqual(unfamiliarRecipients(actions, "email ana@b.co", "- Sam: sam@b.co"), ["thief@evil.example"]);
});

test("with a file at hand the model must decide about attaching it", () => {
  const mail = { name: "send_gmail", description: "", parameters: { type: "object", properties: {}, required: ["to"] } };
  assert.deepEqual(withAttachDecision(mail).parameters.required, ["to", "attachFile"]);
  assert.deepEqual(mail.parameters.required, ["to"]);
});
