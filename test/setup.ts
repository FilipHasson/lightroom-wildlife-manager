import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Every test process gets a throwaway settings/labels folder, so nothing
// reads the real settings or writes to the real labels.
process.env.LBM_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), "lbm-test-home-"));
