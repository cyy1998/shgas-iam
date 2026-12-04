import { runWorker } from "@backend/surfaces/worker/bootstrap";

await runWorker(import.meta.path);
