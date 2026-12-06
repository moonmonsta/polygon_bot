import dotenv from 'dotenv';
import { readFileSync } from 'fs';
import { formatSummary, summarize } from '../src/measure/summary';
import { OpportunityRecord } from '../src/measure/types';

dotenv.config();

const logPath = process.argv[2] || process.env.LOG_PATH || 'logs/opportunities.jsonl';
const text = readFileSync(logPath, 'utf8');
const records = text
  .split('\n')
  .filter((line) => line.trim().length > 0)
  .map((line) => JSON.parse(line) as OpportunityRecord);

console.log(formatSummary(summarize(records)));
