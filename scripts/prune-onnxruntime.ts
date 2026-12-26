import { resolve } from "node:path";
import { pruneOnnxruntime } from "../tools/packaging/prune-onnxruntime.ts";

const arch = process.argv[2] ?? process.env.TARGETARCH ?? "";
await pruneOnnxruntime(resolve("node_modules/onnxruntime-node"), arch);
process.stdout.write(`Kept ONNX Runtime CPU binaries for linux/${arch}\n`);
