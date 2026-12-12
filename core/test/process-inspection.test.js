'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { parseStat, readStat, processStarttime, activeStarttime, aliveNonZombie, processIdentity,
  collectProcesses, isDescendantOf, listeningInodes, holdsSocket } = require('../src/runtime/process-inspection');

test('process names with whitespace and parentheses cannot shift the identity columns', () => {
  const fields = ['S', 20, 21, 22, 23, -1, ...Array.from({ length: 13 }, () => 0), '9007199254740993', 100];
  assert.deepEqual(parseStat(`42 (test ) worker)  ${fields.join(' ')}\n`), {
    state: 'S', ppid: 20, pgrp: 21, tpgid: -1, starttime: '9007199254740993',
  });
  for (const value of ['malformed', '42 (worker) R 2', '42 (worker)']) assert.equal(parseStat(value), null);
  for (const pid of [0, -1, 'not-a-process', null, [], '../self']) {
    assert.equal(readStat(pid), null);
    assert.equal(processIdentity(pid, '12'), 'unknown');
    assert.equal(aliveNonZombie(pid, '12'), false);
  }
  assert.equal(processIdentity(process.pid, ''), 'unknown');
  const loop = new Map([[50, { ppid: 51 }], [51, { ppid: 50 }]]);
  assert.equal(isDescendantOf(50, 64, loop), false);
});

test('the live listener stays with its owner and a stopped identity is never reused',
  { skip: process.platform !== 'linux', timeout: 15000 }, async t => {
    const parent = net.createServer();
    parent.listen(0, '127.0.0.1');
    await once(parent, 'listening');
    t.after(() => new Promise(resolve => parent.close(resolve)));
    const child = spawn(process.execPath, ['-e', "process.send('ready');process.on('message',()=>process.exit(0))"],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    t.after(() => { if (child.exitCode == null && !child.signalCode) child.kill(); });
    await once(child, 'message');
    const pid = child.pid;
    const before = processStarttime(pid);
    assert.match(before, /^\d+$/);
    assert.equal(activeStarttime(pid), before);
    assert.equal(processIdentity(pid, before), 'alive');
    assert.equal(processIdentity(pid, `${before}0`), 'gone');
    assert.equal(isDescendantOf(pid, process.pid, collectProcesses()), true);
    const inodes = listeningInodes(parent.address().port);
    assert.equal(holdsSocket(process.pid, inodes), true);
    assert.equal(holdsSocket(pid, inodes), false);
    const exited = once(child, 'close');
    child.send('exit');
    await exited;
    assert.equal(processIdentity(pid, before), 'gone');
    assert.equal(aliveNonZombie(pid, before), false);
  });
