// Invoke the same deterministic M3 engine used by the browser runtime.
import { evaluateScheme } from '../runtime/eligibility_engine.js';
import { readFileSync } from 'node:fs';

const { scheme, profile } = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(evaluateScheme(scheme, profile)));
