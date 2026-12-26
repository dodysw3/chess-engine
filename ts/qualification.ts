// Organizer-only qualification. Never writes to a rated store.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OPENINGS, SEED } from './formats.ts';
import { writerLock } from './lock.ts';
import { verifyMove, IllegalMove } from './verify.ts';
import type { Game } from './store.ts';

const ROOT = join(import.meta.dirname, '..');
const DIR = join(ROOT, 'records', 'qualification');
export const passDir = join(ROOT, 'records', 'season-4', 'passes');
export function entrySpec(name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(name) || excluded.has(name)) throw Error('Invalid contestant');
  return {dir: `records/season-4/entries/${name}`, cmd: ['./engine'], sandbox: true, timeout: 1, clean: true};
}
const references = ['random', 'greedy', 'minimax'];
const excluded = new Set([...references, 'bad', 'dumbass_engine', 'sandbox_demo']);
export const fixtures = references.flatMap((opponent, index) => Array.from({length: 10}, (_, i) => ({
  opponent, seed: SEED + index * 10 + i, color: i % 2 ? 'black' : 'white', opening: (Math.floor(i / 2) + index + i % 2) % 2 ? 'italian' : 'standard',
})));

export function fingerprint(name: string, spec: any, root = ROOT) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name) || excluded.has(name)) throw Error('Invalid contestant: ' + name);
  const hash = createHash('sha256').update(JSON.stringify([1, name, spec, fixtures, OPENINGS.italian]));
  function visit(path: string) {
    for (const entry of readdirSync(join(root, path), {withFileTypes:true}).sort((a,b) => a.name.localeCompare(b.name))) {
      if (entry.name === '__pycache__' || entry.name === '.git') continue;
      const file = join(path, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() || entry.isSymbolicLink()) {
        const data = readFileSync(join(root, file));
        hash.update(JSON.stringify([file, data.length])).update(data);
      }
    }
  }
  if (!spec && !existsSync(join(root, 'engines', name, 'engine.py'))) throw Error('Unknown contestant: ' + name);
  visit(spec?.dir ?? join('engines', name));
  return hash.digest('hex');
}

export function admitted(name: string, spec: any, dir = DIR, root = ROOT) {
  try {
    const result = JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'));
    return result.engine === name && result.passed === true && result.completed === fixtures.length &&
      result.digest === fingerprint(name, spec, root);
  } catch { return false; }
}

export function entryNames() {
  return existsSync(passDir) ? readdirSync(passDir).filter(f => f.endsWith('.json')).map(f => f.slice(0,-5)).sort() : [];
}
export function qualifiedEntry(name: string) {
  return entryNames().includes(name) && admitted(name, entrySpec(name), passDir);
}
export function qualifiedField() {
  return entryNames().filter(name => admitted(name, entrySpec(name), passDir));
}

interface Harness {
  initialGame(limit: null, white: string, black: string): Game;
  applyMove(g: Game, result: ReturnType<typeof verifyMove>): void;
  sanList(g: Game): string[];
  makeEngine(name: string, strict: boolean, referenceSeed?: number): {
    choose(fen: string, turn: string, legal: string[], ply: number, error: null): Promise<Record<string, unknown>>;
    close(): void;
  };
}

export async function runChecks(name: string, h: Harness) {
  let completed = 0, moves = 0, total = 0, max = 0;
  const summary = () => ({engine:name, completed, moves, average_ms: Math.round(total / (moves || 1)), max_ms: Math.ceil(max)});
  for (const {opponent, color, opening, seed} of fixtures) {
    const g = h.initialGame(null, color === 'white' ? name : opponent, color === 'black' ? name : opponent);
    for (const san of OPENINGS[opening]) h.applyMove(g, verifyMove(g.board, g.turn, {san}, g.castling, g.ep));
    const candidate = h.makeEngine(name, true), reference = h.makeEngine(opponent, false, seed);
    try {
      while (!g.end_reason && g.plies < 400) {
        const ours = g.turn === color;
        const legal = h.sanList(g);
        let result: ReturnType<typeof verifyMove>;
        try {
          const start = performance.now();
          const move = await (ours ? candidate : reference).choose(g.fen, g.turn, legal, g.plies, null);
          if (ours) {
            const ms = performance.now() - start;
            moves++; total += ms; max = Math.max(max, ms);
            if (ms > 1000) throw Error('no move within 1s');
          }
          result = verifyMove(g.board, g.turn, move, g.castling, g.ep);
        } catch (err) {
          const reason = !ours ? 'reference failure' : err instanceof IllegalMove ? 'illegal move' :
            String(err).includes('no move within') ? 'timeout' : 'protocol or engine error';
          return {...summary(), passed:false, failure:{opponent, color, opening, ply:g.plies, reason, ...(ours && {fen:g.fen})}};
        }
        h.applyMove(g, result);
      }
      completed++; // The server's 400-ply cap is a normal terminal draw.
      // Progress goes to stderr; stdout carries only the final JSON report.
      process.stderr.write(`game ${completed}/${fixtures.length} vs ${opponent} (${color}, ${opening}): ${g.plies} plies, ${g.end_reason ?? g.status}\n`);
    } finally { candidate.close(); reference.close(); }
  }
  return {...summary(), passed:true};
}

export async function qualify(name: string, spec: any, h: Harness) {
  // Per name: qualifications of different entrants may run side by side on separate lanes.
  const release = writerLock(join(DIR, `run-${name}.lock`));
  try {
    const digest = fingerprint(name, spec);
    const file = join(spec?.clean ? passDir : DIR, name + '.json');
    rmSync(file, {force:true}); // Interrupted or failed reruns cannot leave a pass behind.
    const result = await runChecks(name, h);
    if (digest !== fingerprint(name, spec)) throw Error('Build changed during qualification');
    writeFileSync(file + '.tmp', JSON.stringify({...result, digest, date:new Date().toISOString()}, null, 2));
    renameSync(file + '.tmp', file);
    console.log(JSON.stringify(result, null, 2));
    return result.passed ? 0 : 1;
  } finally { release(); }
}
