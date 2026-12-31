import { isMainThread } from "node:worker_threads";
import { startupPhase } from "../../../src/server/startup.ts";

// The CLI's first statement runs only after Node has loaded its static dependencies.
if (isMainThread) startupPhase("loading CLI modules");
