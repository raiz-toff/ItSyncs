import { HttpAdminClient } from "./data/http.js";
import { start } from "./start.js";

// The folder this page is in, so it works under any path behind a proxy.
start(new HttpAdminClient(new URL(".", location.href.split("#")[0]).href));
