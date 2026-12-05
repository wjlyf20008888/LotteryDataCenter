import { readFile } from 'node:fs/promises';
import { Collector } from './collector.js';
import { parseCollectorJob } from './task.js';
import { JsonFileCollectorStore } from './storage/file-store.js';

const inputPath = process.argv[2];
const stateOptionIndex = process.argv.indexOf('--state');
const statePath = stateOptionIndex >= 0 ? process.argv[stateOptionIndex + 1] : undefined;
if (!inputPath) {
  console.error('Usage: npm start -- path/to/task.json [--state path/to/state.collector-state.json]');
  process.exitCode = 2;
} else {
  try {
    const raw = JSON.parse(await readFile(inputPath, 'utf8')) as unknown;
    const job = parseCollectorJob(raw);
    const store = statePath ? await JsonFileCollectorStore.open(statePath) : undefined;
    const result = await new Collector({ store }).run(job);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === 'failed' ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
