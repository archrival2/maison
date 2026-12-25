// A thread that reads a finished job's output and test reports (runner.ts): a big or odd one can take long, and the
// worker's own thread has signs of life to send and other jobs to serve meanwhile.
import { parentPort, workerData } from "node:worker_threads";
import { summarize } from "@maison/shared/testparse";

parentPort!.postMessage(summarize(workerData));
