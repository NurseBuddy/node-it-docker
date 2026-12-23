'use strict';

const assert = require('node:assert/strict');
const mysql = require('mysql');
const Docker = require('dockerode');
const { NodeItDocker } = require('../node-it-docker');
const { createTableRestorer } = require('../table-restorer');

const itContainerName = `node-it-restore-smoke-${process.pid}`;
const docker = new Docker({ socketPath: '/var/run/docker.sock' });

function open(params) {
  const connection = mysql.createConnection(params);
  connection.on('error', () => {});
  const query = sql => new Promise((resolve, reject) => {
    connection.query(sql, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
  return { query, end: () => new Promise(resolve => connection.end(resolve)) };
}

async function withConnection(params, callback) {
  const connection = open(params);
  try {
    return await callback(connection.query);
  } finally {
    await connection.end();
  }
}

const describeDatabase = params => withConnection(params, async query => {
  await query('SET SESSION information_schema_stats_expiry = 0');
  const tables = await query(`SELECT table_name AS name, COALESCE(auto_increment, 1) AS autoIncrement
    FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY 1`);
  const checksums = await query(`CHECKSUM TABLE ${tables.map(({ name }) => `\`${name}\``)}`);
  const triggers = await query(`SELECT trigger_name, event_object_table, event_manipulation, action_timing,
    action_order, action_statement, definer, sql_mode,
    character_set_client, collation_connection, database_collation FROM information_schema.triggers
    WHERE trigger_schema = DATABASE() ORDER BY 1`);
  const statistics = await query(`SELECT table_name AS name, table_rows AS estimatedRows
    FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('TimeType', 'User') ORDER BY 1`);
  return JSON.parse(JSON.stringify({ tables, checksums, triggers, statistics }));
});

const startedAt = async () => (await docker.getContainer(itContainerName).inspect()).State.StartedAt;

async function rootParams(params) {
  const { Config } = await docker.getContainer(itContainerName).inspect();
  const password = Config.Env.find(entry => entry.startsWith('MYSQL_ROOT_PASSWORD=')).split('=')[1];
  return { ...params, user: 'root', password };
}

// Runs last: the new restorer replaces the baseline copy of the first one.
async function withNewBaseline(params, setup, callback) {
  const root = await rootParams(params);
  const run = statements => withConnection({ ...root, charset: 'utf8mb4' }, async query => {
    let rows;
    for (const sql of statements) rows = await query(sql);
    return rows;
  });
  await run(setup);
  const restorer = await createTableRestorer({ mysqlClient: mysql, params: root, dbUsername: params.user, logger: console });
  try {
    await callback({ root, run, restorer });
  } finally {
    restorer.close();
  }
}

const UPDATE_USER = "UPDATE User SET firstnames = 'Changed' ORDER BY id LIMIT 1";
const createTrigger = (name, text) => `CREATE TRIGGER ${name} BEFORE UPDATE ON User FOR EACH ROW SET @smoke = '${text}'`;

const REFUSED = {
  'changed database collation': { changes: ['ALTER DATABASE COLLATE utf8mb4_bin', UPDATE_USER] },
  'latin1 trigger': {
    setup: ['SET SESSION character_set_client = latin1', createTrigger('smoke_latin1', 'é')],
    changes: [UPDATE_USER],
  },
  'created trigger': { changes: [createTrigger('smoke_created', 'x')] },
  'dropped trigger': { setup: [createTrigger('smoke_dropped', 'x')], changes: ['DROP TRIGGER smoke_dropped'] },
};

const CHANGES = {
  'no writes': [],
  'insert, update and delete': [
    "UPDATE User SET firstnames = 'Changed' ORDER BY id LIMIT 3",
    "UPDATE Client SET firstnames = 'Changed' ORDER BY id LIMIT 3",
    'DELETE FROM TimeType ORDER BY id DESC LIMIT 5',
  ],
  'multi-table delete': ['DELETE t.* FROM TimeType t'],
  'insert that was deleted again': [
    "INSERT INTO form_templates (TENANT_ID, name, form_specification, use_case, created_by, modified_by) VALUES (1, 'x', '{}', 'CARE_PLAN', 1, 1)",
    "DELETE FROM form_templates WHERE name = 'x'",
  ],
  truncate: ['SET foreign_key_checks = 0', 'TRUNCATE TABLE TimeType'],
};

(async function main() {
  const nodeItDocker = NodeItDocker({ dynamicPort: true, itContainerName, restoreChangedTables: true });

  try {
    const params = await nodeItDocker.start();
    const baseline = await describeDatabase(params);
    const firstStart = await startedAt();

    const cascades = await withConnection(params, query => query(`SELECT DISTINCT referenced_table_name AS parent
      FROM information_schema.referential_constraints
      WHERE constraint_schema = DATABASE() AND delete_rule IN ('CASCADE', 'SET NULL')`));
    CHANGES['cascading deletes'] = cascades.map(({ parent }) => `DELETE IGNORE FROM \`${parent}\` LIMIT 20`);

    for (const [name, statements] of Object.entries(CHANGES)) {
      await withConnection(params, async query => {
        for (const sql of statements) await query(sql);
      });
      if (statements.length > 0) {
        assert.notDeepEqual(await describeDatabase(params), baseline, `${name}: nothing changed`);
      }
      const start = performance.now();
      await nodeItDocker.restoreChangedTables();
      console.log(`${name}: restored in ${Math.round(performance.now() - start)} ms`);
      assert.deepEqual(await describeDatabase(params), baseline, name);
    }

    const leaked = open(params);
    await leaked.query('START TRANSACTION');
    await leaked.query("UPDATE User SET firstnames = 'Uncommitted'");
    await nodeItDocker.restoreChangedTables();
    assert.deepEqual(await describeDatabase(params), baseline, 'leaked transaction');
    assert.equal(await startedAt(), firstStart, 'the container was restarted');

    await withConnection(params, query => query('CREATE TABLE smoke_extra (id INT)'));
    const restarted = await nodeItDocker.restoreChangedTables();
    assert.notEqual(await startedAt(), firstStart, 'a created table should cause a restart');
    assert.deepEqual(await describeDatabase(restarted), baseline, 'restart');

    for (const [name, { setup = [], changes }] of Object.entries(REFUSED)) {
      await withNewBaseline(await nodeItDocker.restart(), setup, async ({ run, restorer }) => {
        await run(changes);
        await assert.rejects(() => restorer.restore(), /triggers differ/, name);
      });
    }

    const setup = [
      createTrigger('smoke_emoji', '😀'),
      'CREATE TABLE smoke_text (a VARCHAR(9), b VARCHAR(9))',
      "INSERT INTO smoke_text VALUES ('ab', 'c')",
    ];
    await withNewBaseline(await nodeItDocker.restart(), setup, async ({ root, run, restorer }) => {
      await run(["UPDATE smoke_text SET a = 'a', b = 'bc'", UPDATE_USER]);
      await restorer.restore();
      const [{ a, b }] = await run(['SELECT a, b FROM smoke_text']);
      assert.deepEqual([a, b], ['ab', 'c'], 'text moved between columns');
      const [trigger] = await run(['SHOW CREATE TRIGGER smoke_emoji']);
      assert.match(trigger['SQL Original Statement'], /😀/, 'emoji in a trigger');

      await withConnection(root, async query => {
        await query('START TRANSACTION');
        await query('SELECT * FROM smoke_text');
        await run(['DELETE FROM smoke_text']);
        await assert.rejects(() => restorer.restore(), { code: 'ER_LOCK_WAIT_TIMEOUT' }, 'transaction of another user');
      });
    });
    console.log('restore smoke passed');
  } finally {
    await nodeItDocker.stop();
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
