import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const read = (flag) => args[args.indexOf(flag) + 1];
const side = read('--side');
const { input, parameters } = JSON.parse(readFileSync(read('--scenario'), 'utf8'));
if (parameters !== side || read('--target') !== `${side}-test`)
  throw new Error('Wrong replay target or side parameters');
if (input.mode === 'failed' && side === 'old') process.exit(7);
const downstreamCalls = [{ service: 'ledger', trace: side }];
if (input.mode === 'duplicate' && side === 'new' && !existsSync('repaired.txt'))
  downstreamCalls.push({ service: 'ledger', trace: 'duplicate' });
writeFileSync(
  read('--out'),
  JSON.stringify({
    response: { serial: side, amount: side === 'new' ? (input.mode === 'response' ? 15 : 10.5) : 10 },
    downstreamCalls,
    build: `${side}-build`,
  }),
);
