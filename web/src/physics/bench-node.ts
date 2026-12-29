// The workbench on the computer Forge runs on, started by Forge for one headset (src/forge/api/physics.py):
// orders come in on stdin, news go out on stdout, a line each.
// @ts-expect-error The headset's own types know nothing of Node.
import { cpus } from 'node:os';
import { host, type Order } from './bench';
import { decoder } from './wire';

declare const process: { stdin: { on(event: string, f: (piece: Uint8Array) => void): void }; stdout: { write(text: string): boolean; writableLength: number }; exit(code?: number): never };
const take = decoder((order) => bench(order as Order));
const bench = host((news) => process.stdout.write(JSON.stringify(news) + '\n'), () => process.stdout.writableLength < 65536);
process.stdin.on('data', take);
process.stdin.on('end', () => process.exit());
process.stdout.write(JSON.stringify({ ready: true, cpu: cpus()[0]?.model }) + '\n');
