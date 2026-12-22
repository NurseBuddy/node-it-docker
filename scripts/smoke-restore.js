'use strict';

const assert = require('node:assert/strict');
const mysql = require('mysql');
const Docker = require('dockerode');
const { NodeItDocker } = require('../node-it-docker');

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
    character_set_client, collation_connection FROM information_schema.triggers
    WHERE trigger_schema = DATABASE() ORDER BY 1`);
  const statistics = await query(`SELECT table_name AS name, table_rows AS estimatedRows
    FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('TimeType', 'User') ORDER BY 1`);
  return JSON.parse(JSON.stringify({ tables, checksums, triggers, statistics }));
});

const startedAt = async () => (await docker.getContainer(itContainerName).inspect()).State.StartedAt;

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
    console.log('restore smoke passed');
  } finally {
    await nodeItDocker.stop();
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
