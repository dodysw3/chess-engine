import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtures, admitted, entrySpec } from './qualification.ts';
import { newEvent, extendSeason4 } from './formats.ts';
import { spawnSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomInt } from 'node:crypto';

test('qualification field and color balance', () => {
  assert.equal(fixtures.length, 30);
  for (const opponent of ['random', 'greedy', 'minimax']) {
    const games = fixtures.filter(x => x.opponent === opponent);
    assert.equal(games.length, 10);
    assert.equal(games.filter(x => x.color === 'white').length, 5);
    assert.equal(games.filter(x => x.opening === 'italian').length, 5);
    assert.equal(new Set(games.map(x => x.color + x.opening)).size, 4);
  }
  const m = newEvent('season-4');
  assert.deepEqual(m.engines, []);
  assert.equal(m.placement_games, 10);
  extendSeason4(m, ['a']);
  assert.equal(Object.keys(m.tasks).length, 0);
  extendSeason4(m, ['a','b']);
  assert.equal(Object.keys(m.tasks).length, 2);
  const task = Object.values(m.tasks)[0];
  task.status = 'done';
  extendSeason4(m, ['a','b','c']);
  assert.equal(Object.keys(m.tasks).length, 2);
  assert.equal(Object.values(m.tasks)[0], task);
  assert.equal(extendSeason4(m, ['a','b','c']),false);
});

test('real worker protocol, failure attribution, build gate and isolation', {timeout:30000}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'qualify-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const dir of ['ts','engines','tools','openapi','records/season-4/passes']) mkdirSync(join(root,dir), {recursive:true});
  for (const file of ['server.ts','qualification.ts','verify.ts','formats.ts','store.ts','score.ts','piece-square.json','elo.ts','glicko.ts','sessions.ts','lock.ts','registry.ts'].map(x => 'ts/'+x).concat(['openapi/openapi.json','watch.html','leaderboard.html']))
    copyFileSync(join(import.meta.dirname, '..', file), join(root, file));
  writeFileSync(join(root,'external.json'), '{"engines":{}}');
  // Hermetic workers make knight shuffles until repetition, from both openings.
  writeFileSync(join(root,'engines/py_worker.py'), `import sys,json,time
name=sys.argv[1]
for line in sys.stdin:
    req=json.loads(line)
    if name=='silent': time.sleep(2)
    if name=='malformed': print('invalid',flush=True)
    if name=='crash': sys.exit(1)
    san=next(m for m in ['Nb1','Nb8','Nc3','Nc6'] if m in req['legal_moves'])
    print(json.dumps({'type':'move','san':'e5' if name=='illegal' else san}),flush=True)
`);
  const state = join(root, 'records/season-4/games.json');
  const env = {...process.env, CHESS_STATE_FILE:state};
  writeFileSync(join(root,'tools/season4-sandbox'), '#!/bin/sh\nexec python3 engines/py_worker.py "${2##*/}"\n', {mode:0o755});
  const dir = join(root, 'records/season-4/passes');
  const qualify = (name:string) => {
    mkdirSync(join(root,entrySpec(name).dir), {recursive:true});
    writeFileSync(join(root,entrySpec(name).dir,'engine.py'), '# fixture');
    const result = spawnSync(process.execPath, ['ts/server.ts','--qualify-entry',name], {cwd:root,env,encoding:'utf8',timeout:15000});
    assert.ok(result.stdout, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, report.passed ? 0 : 1);
    if (report.passed) assert.match(result.stderr, /game 30\/30 vs /);
    return report;
  };
  for (const [name,reason] of Object.entries({illegal:'illegal move',silent:'timeout',malformed:'protocol or engine error',crash:'protocol or engine error'})) {
    assert.equal(qualify(name).failure.reason,reason);
    assert.equal(admitted(name, entrySpec(name), dir, root),false);
  }
  for (const name of ['one','two']) {
    const report = qualify(name);
    assert.equal(report.completed,30);
    assert.equal(report.passed,true);
    assert.equal(admitted(name,entrySpec(name),dir,root),true);
  }
  assert.equal(existsSync(state),false);
  const port = randomInt(31000,39000);
  const server = fork(join(root,'ts/server.ts'),[String(port)],{cwd:root,env,silent:true});
  try {
    await once(server.stdout!, 'data');
    const battle = (black:string) => fetch(`http://127.0.0.1:${port}/battles`, {method:'POST',body:JSON.stringify({white:'one',black})});
    assert.equal((await battle('illegal')).status,403);
    assert.equal((await battle('two')).status,201);
    writeFileSync(join(root,entrySpec('two').dir,'engine.py'), '# changed');
    assert.equal((await battle('two')).status,403);
  } finally {
    if (server.exitCode === null) { server.kill(); await once(server,'exit'); }
  }
});
