import { readFileSync } from "node:fs";
import { checkRecord } from "@quire/server";

/** Check a signed record from the command line. Returns 0 only if everything asked about holds. */
export function verifyRecord(recordPath, documentPath, expectedKey, say = console.log) {
  const document = documentPath?.startsWith("--") ? undefined : documentPath;
  if (!recordPath || recordPath.startsWith("--") || expectedKey === undefined) {
    say("Usage: quire --verify <record.json> [document.md] [--key <fingerprint>]");
    return 2;
  }
  let signed;
  let text;
  try {
    signed = JSON.parse(readFileSync(recordPath, "utf8"));
    if (document) text = readFileSync(document, "utf8");
  } catch (error) {
    say(`Could not read the file: ${error.message}`);
    return 2;
  }
  const check = checkRecord(signed, text);
  if (check.signature !== "valid") {
    say("NOT VALID. The record was changed after it was signed, or is not a Quire record.");
    return 1;
  }
  const { record } = signed;
  const clean = (value) => String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  const percent = (share) => `${Math.round(share * 100)}%`;
  say(`Signature   valid, made with key ${check.fingerprint}`);
  let good = true;
  if (expectedKey) {
    good = expectedKey.toLowerCase().replace(/[^0-9a-f]/g, "") === check.fingerprint.replaceAll("-", "");
    say(`Key         ${good ? "the one you expected" : "NOT the one you expected"}`);
  } else say("Key         ask whoever sent this for their key, and compare it with the one above");
  if (check.document === "same") say("Document    exactly the text this record is about");
  else if (check.document === "different") { good = false; say("Document    DIFFERENT from the text this record is about"); }
  else say("Document    not checked, because no document was given");
  say(`About       ${clean(record.document.path)}, ${clean(record.madeAt)}`);
  say(`Written     ${percent(record.authorship.humanShare)} by people, ${percent(record.authorship.agentShare)} by agents, ${percent(record.authorship.unattributedShare)} unknown`);
  for (const s of record.signoffs) say(`Approved    ${clean(s.name)}, ${clean(s.at)}, for ${clean(s.covers)}${s.note ? `: ${clean(s.note)}` : ""}`);
  if (record.signoffs.length === 0) say("Approved    by nobody");
  say("");
  say("This shows the record is from whoever holds that key and has not been altered. Names, times and");
  say("shares are what that Quire host recorded. They are not proof of who someone is.");
  return good ? 0 : 1;
}
