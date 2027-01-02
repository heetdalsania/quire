import { readFileSync } from "node:fs";
import { checkSpecLinks } from "@quire/server";

/** Look for the tests that documents name. Returns 0 only if there are some and all are as they should be. */
export async function checkTests(folder, resultsPath, say = console.log) {
  if (resultsPath === undefined) {
    say("Usage: quire --check-tests [folder] [--results <junit.xml>]");
    return 2;
  }
  let links;
  try {
    links = await checkSpecLinks(folder ?? ".", resultsPath === null ? undefined : readFileSync(resultsPath, "utf8"));
  } catch (error) {
    say(error.message);
    return 2;
  }
  const clean = (value) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  const broken = links.filter((link) => link.problem);
  for (const { doc, line, path, name, problem } of broken) say(`${clean(doc)}:${line}  ${clean(path)}: "${clean(name)}"  ${problem}`);
  if (links.length === 0) {
    say('No document here names a test. Write `path/to/file.test.ts`: "test name" beside what it proves.');
    return 1;
  }
  const good = resultsPath === null ? "there" : "passing";
  say(broken.length ? `${broken.length} of ${links.length} named tests ${broken.length === 1 ? "is" : "are"} not ${good}.` : `${links.length} named tests, all of them ${good}.`);
  return broken.length ? 1 : 0;
}
