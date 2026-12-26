import { resolve } from "node:path";
import { fetchModels } from "../tools/packaging/fetch-models.ts";

const dir = resolve(process.argv[2] ?? (process.env.MYNETWORK_MODEL_DIR?.trim() || "./models"));
await fetchModels(dir);
process.stdout.write(`Verified face models in ${dir}\n`);
