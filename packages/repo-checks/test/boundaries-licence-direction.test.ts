import { test } from "node:test";
import { checkLicenceDirection } from "#src/boundaries/licence-direction.js";
import { assertFails, assertPasses, materialise } from "./helpers.js";

const run = (name: string) =>
  checkLicenceDirection(materialise("boundaries", "licence-direction", name));

test("a correct MIT and AGPL layout passes B1 to B4, including a package's own testing folder", () => {
  assertPasses(run("pass"));
});

test("B1 rejects a licence other than MIT or AGPL-3.0-only", () => {
  assertFails(run("fail-b1-wrong-licence"), ["B1"], "GPL-3.0-only");
});

test("B1 rejects a missing licence", () => {
  assertFails(run("fail-b1-missing-licence"), ["B1"], "undefined");
});

test("B1 rejects AGPL-3.0-or-later, which the owner did not decide", () => {
  assertFails(run("fail-b1-or-later"), ["B1"], "AGPL-3.0-or-later");
});

test("B2 rejects an MIT package that names an AGPL package", () => {
  assertFails(run("fail-b2-direct"), ["B2"], "@fx/server-core");
});

test("B2 rejects an AGPL package reached transitively", () => {
  assertFails(
    run("fail-b2-transitive"),
    ["B2"],
    "@fx/device-core -> @fx/helper -> @fx/server-core",
  );
});

test("B3 rejects a relative import that leaves the package directory", () => {
  assertFails(run("fail-b3-relative-import"), ["B3"], "leaves the package directory");
});

test("B4 rejects production source that imports a testing entry point", () => {
  assertFails(run("fail-b4-testing-import"), ["B4"], "@fx/protocol/testing");
});

test("B4 rejects the same in a server package, which may use Node modules", () => {
  assertFails(run("fail-b4-server-testing-import"), ["B4"], "@fx/server-core/testing");
});
