import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Game} from '../server/game.js';
import {contextAction} from '../shared/context-action.js';
import {makeWorld, placementError, RECIPES, supportsWallLumen} from '../shared/world.js';
import {loadWorld, saveWorld} from '../server/persistence.js';
import {acceptSnapshotBaseline, applySnapshotDelta, createSnapshotDelta} from '../server/snapshot-delta.js';

const support = (type, open) => ({id: `support-${type}-${open}`, type, x: 9, z: 0, rotation: 0, owner: 'builder', ...(open === undefined ? {} : {open})});
const lumen = () => ({id: 'lumen', type: 'lamp', x: 9, z: 0, rotation: 0, owner: 'builder', on: true});

function supportedGame(type, open) {
  const game = new Game();
  const player = game.join('builder', 'Builder');
  Object.assign(player, {x: 9, z: 2});
  game.world.resources = [];
  game.world.creatures = [];
  game.world.structures = [support(type, open), lumen()];
  player.inventory.meat = 60;
  return {game, player};
}

test('authorized reclaim rejects every occupied Wall lumen support before capacity or mutation', () => {
  for (const [type, open] of [
    ['wall'], ['windowedBulkhead'], ['perimeter'], ['door', false], ['door', true], ['airlock', false], ['airlock', true],
  ]) {
    const {game, player} = supportedGame(type, open);
    const before = structuredClone(game.world);
    assert.deepEqual(game.action(player.id, {type: 'dismantle', id: game.world.structures[0].id}), {ok: false, message: 'Remove the wall light first.'});
    assert.deepEqual(game.world, before);
    assert.equal(game.cooldowns.has(player.id), false);
  }
});

test('support authorization remains the first dependency disclosure gate', () => {
  const {game} = supportedGame('door', false);
  const outsider = game.join('outsider', 'Outsider');
  Object.assign(outsider, {x: 9, z: 2});
  const before = structuredClone(game.world);
  assert.deepEqual(game.action(outsider.id, {type: 'dismantle', id: 'support-door-false'}), {ok: false, message: 'Only its builder or an authorized collaborator can dismantle this piece.'});
  assert.deepEqual(game.world, before);
});

test('Reclaim mode targets an attached Wall lumen before every accepted support', () => {
  for (const type of ['wall', 'windowedBulkhead', 'perimeter', 'door', 'airlock']) {
    const {game, player} = supportedGame(type, false);
    player.inventory.meat = 0;
    assert.equal(contextAction(game.snapshot(player.id), player, {reclaimMode: true}).message.id, 'lumen');
  }
});

test('Reclaim mode preserves distance ordering for unrelated targets', () => {
  const {game, player} = supportedGame('door', false);
  game.world.structures.unshift({id: 'nearby', type: 'floor', x: 9, z: 1.9, rotation: 0, owner: player.id});
  assert.equal(contextAction(game.snapshot(player.id), player, {reclaimMode: true}).message.id, 'nearby');
});

test('support reclaim fails closed on malformed attached Wall lumen state', () => {
  for (const malformed of [
    {...lumen(), on: 'yes'},
    new Proxy(lumen(), {}),
    Object.defineProperty(lumen(), 'on', {enumerable: true, get() {throw new Error('read');}}),
  ]) {
    const {game, player} = supportedGame('door', false);
    game.world.structures[1] = malformed;
    const structures = game.world.structures;
    const inventory = structuredClone(player.inventory);
    let result;
    assert.doesNotThrow(() => {result = game.action(player.id, {type: 'dismantle', id: game.world.structures[0].id});});
    assert.deepEqual(result, {ok: false, message: 'Invalid Wall lumen state.'});
    assert.equal(game.world.structures, structures);
    assert.equal(game.world.structures[1], malformed);
    assert.deepEqual(player.inventory, inventory);
    assert.equal(game.cooldowns.has(player.id), false);
  }
});

test('placement and the shared predicate preserve exactly the five Wall lumen supports', () => {
  const accepted = ['wall', 'windowedBulkhead', 'perimeter', 'door', 'airlock'];
  const rejected = ['doorway', 'campGate', 'railing', 'deckGate'];
  assert.deepEqual([...accepted, ...rejected].filter(supportsWallLumen), accepted);
  for (const type of accepted) {
    const world = makeWorld();
    world.structures = [support(type, false)];
    assert.equal(placementError(world, {x: 9, z: 2}, {type: 'lamp', x: 9, z: 0, rotation: 0}), '');
  }
  for (const type of rejected) {
    const world = makeWorld();
    world.structures = [support(type, false)];
    assert.equal(placementError(world, {x: 9, z: 2}, {type: 'lamp', x: 9, z: 0, rotation: 0}), 'A wall is required on this edge.');
  }
});

test('version-one save, snapshot delta, and reconnect retain support integrity', () => {
  const {game} = supportedGame('airlock', true);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-lumen-support-'));
  const file = path.join(directory, 'world.json');
  try {
    saveWorld(file, game.world);
    const reconnected = new Game(loadWorld(file, game.world.seed));
    const player = reconnected.join('builder', 'Builder');
    assert.equal(reconnected.world.version, 1);
    const before = reconnected.snapshot(player.id);
    assert.deepEqual(before.structures.map(({id, type, open}) => ({id, type, ...(open === undefined ? {} : {open})})), [
      {id: 'support-airlock-true', type: 'airlock', open: true}, {id: 'lumen', type: 'lamp'},
    ]);
    assert.equal(reconnected.action(player.id, {type: 'dismantle', id: 'support-airlock-true'}).message, 'Remove the wall light first.');
    player.inventory.meat = 0;
    assert.equal(reconnected.action(player.id, {type: 'dismantle', id: 'lumen'}).ok, true);
    const after = reconnected.snapshot(player.id);
    const accepted = acceptSnapshotBaseline(before, 0);
    assert.deepEqual(applySnapshotDelta(accepted, createSnapshotDelta(before, after, 0, 1), 0).structures.map(s => s.id), ['support-airlock-true']);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('ordered lumen then support reclaim refunds each existing recipe exactly once', () => {
  for (const type of ['wall', 'windowedBulkhead', 'perimeter', 'door', 'airlock']) {
    const {game, player} = supportedGame(type, false);
    player.inventory.meat = 0;
    assert.equal(game.action(player.id, {type: 'dismantle', id: 'lumen'}).ok, true);
    assert.deepEqual({ferrite: player.inventory.ferrite, crystal: player.inventory.crystal}, {ferrite: 1, crystal: 1});
    const afterLumen = structuredClone(player.inventory);
    assert.equal(game.action(player.id, {type: 'dismantle', id: 'lumen'}).ok, false);
    assert.deepEqual(player.inventory, afterLumen);
    game.world.time = .2;
    assert.equal(game.action(player.id, {type: 'dismantle', id: `support-${type}-false`}).ok, true);
    const expected = structuredClone(afterLumen);
    for (const [item, amount] of Object.entries(RECIPES[type].cost)) expected[item] += amount;
    assert.deepEqual(player.inventory, expected);
    game.world.time = .4;
    assert.equal(game.action(player.id, {type: 'dismantle', id: `support-${type}-false`}).ok, false);
    assert.deepEqual(player.inventory, expected);
    assert.deepEqual(game.world.structures, []);
  }
});
