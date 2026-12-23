'use strict';

const { isDeepStrictEqual } = require('node:util');

const BASELINE_SCHEMA = 'node_it_docker_baseline';
const DISCONNECT_TIMEOUT_MS = 5000;
const LOCK_WAIT_TIMEOUT_S = 5;

const id = name => `\`${name.replace(/`/g, '``')}\``;

function connect(mysqlClient, params, logger) {
  return new Promise((resolve, reject) => {
    const connection = mysqlClient.createConnection({ ...params, charset: 'utf8mb4', multipleStatements: true });
    connection.on('error', err => logger.warn('Table restorer connection error:', err));
    connection.connect(err => (err ? reject(err) : resolve(connection)));
  });
}

/**
 * Keeps a copy of every table's baseline rows and puts back only the tables
 * whose rows or auto-increment value have changed.
 *
 * The performance_schema write counters would be cheaper, but they miss
 * cascading foreign keys and multi-table deletes (`DELETE t.* FROM t`).
 */
async function createTableRestorer({ mysqlClient, params, dbUsername, logger }) {
  if (params.database === BASELINE_SCHEMA) {
    throw new Error(`The database cannot be named ${BASELINE_SCHEMA}.`);
  }

  const connection = await connect(mysqlClient, params, logger);
  const dbName = params.database;
  const query = (sql, values) => new Promise((resolve, reject) => {
    connection.query(sql, values, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

  const listTables = () => query(
    `SELECT table_name AS name, CAST(COALESCE(auto_increment, 1) AS CHAR) AS autoIncrement FROM information_schema.tables
     WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY table_name`,
    [dbName],
  );

  const listTextColumns = () => query(
    `SELECT table_name AS tableName, column_name AS name FROM information_schema.columns
     WHERE table_schema = ? AND generation_expression = ''
       AND (data_type IN ('varchar', 'varbinary', 'json') OR data_type LIKE '%text' OR data_type LIKE '%blob')
     ORDER BY table_name, ordinal_position`,
    [dbName],
  );

  // CHECKSUM TABLE joins a row's text values without their lengths, so it gives
  // ('ab', 'c') and ('a', 'bc') the same checksum.
  async function readTextDigests(tableNames) {
    const columns = new Map();
    for (const { tableName, name } of await listTextColumns()) {
      columns.set(tableName, [...(columns.get(tableName) || []), `CRC32(${id(name)})`]);
    }
    const names = tableNames.filter(name => columns.has(name) && columns.get(name).length > 1);
    if (names.length === 0) return new Map();
    const digests = await query(names.map((name, i) => (
      `SELECT ${i} AS i, CAST(SUM(CRC32(CONCAT_WS(',', ${columns.get(name)}))) AS CHAR) AS digest FROM ${id(name)}`
    )).join(' UNION ALL '));
    return new Map(digests.map(({ i, digest }) => [names[i], digest]));
  }

  async function readTableStates() {
    const names = (await listTables()).map(({ name }) => name);
    const checksums = await query(`CHECKSUM TABLE ${names.map(id)}`);
    // MySQL reports the correct auto-increment value only after a table has
    // been opened, which the checksum does.
    const tables = await listTables();
    const digests = await readTextDigests(names.filter((name, i) => checksums[i].Checksum !== 0));
    return new Map(tables.map(({ name, autoIncrement }, i) => [
      name,
      { autoIncrement, checksum: checksums[i].Checksum, digest: digests.get(name) },
    ]));
  }

  const readTriggers = () => query(
    `SELECT trigger_name AS name, event_object_table AS tableName, event_manipulation AS event,
       action_timing AS timing, action_order AS position, action_statement AS body, definer,
       sql_mode AS sqlMode, character_set_client AS charset, collation_connection AS collation,
       database_collation AS databaseCollation
     FROM information_schema.triggers WHERE trigger_schema = ? ORDER BY action_order, trigger_name`,
    [dbName],
  );

  async function readTriggerSql(triggers) {
    const createSql = new Map();
    for (const { name } of triggers) {
      const [definition] = await query(`SHOW CREATE TRIGGER ${id(dbName)}.${id(name)}`);
      createSql.set(name, definition['SQL Original Statement']);
    }
    return createSql;
  }

  // MySQL stores these three with a trigger, and they affect how it runs.
  const setTriggerContext = ({ sqlMode, charset, collation }) => query(
    'SET SESSION sql_mode = ?, character_set_client = ?, collation_connection = ?',
    [sqlMode, charset, collation],
  );

  async function takeBaseline() {
    await query(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_TIMEOUT_S}, information_schema_stats_expiry = 0, foreign_key_checks = 0,
      unique_checks = 0, sql_log_bin = 0, sql_mode = 'NO_AUTO_VALUE_ON_ZERO'`);
    const [ownContext] = await query(
      'SELECT @@sql_mode AS sqlMode, @@character_set_client AS charset, @@collation_connection AS collation',
    );

    const tables = await readTableStates();
    tables.forEach(table => { table.columns = []; });

    const columns = await query(
      `SELECT table_name AS tableName, column_name AS name FROM information_schema.columns
       WHERE table_schema = ? AND generation_expression = '' ORDER BY table_name, ordinal_position`,
      [dbName],
    );
    for (const column of columns) {
      const table = tables.get(column.tableName);
      if (table) table.columns.push(id(column.name));
    }

    await query(`DROP DATABASE IF EXISTS ${BASELINE_SCHEMA}; CREATE DATABASE ${BASELINE_SCHEMA}`);
    for (const [name, table] of tables) {
      const [{ hasRows }] = await query(`SELECT EXISTS(SELECT 1 FROM ${id(name)}) AS hasRows`);
      table.hasRows = Boolean(hasRows);
      if (table.hasRows) {
        await query(`CREATE TABLE ${BASELINE_SCHEMA}.${id(name)} AS SELECT ${table.columns} FROM ${id(name)}`);
      }
    }

    const triggers = await readTriggers();
    return { tables, triggers, triggerSql: await readTriggerSql(triggers), ownContext };
  }

  // A connection a test left open could hold locks or keep writing, and a
  // container restart would have dropped it too.
  async function disconnectTestClients() {
    const deadline = Date.now() + DISCONNECT_TIMEOUT_MS;
    for (;;) {
      const clients = await query('SELECT id FROM information_schema.processlist WHERE user = ? AND id <> CONNECTION_ID()', [dbUsername]);
      if (clients.length === 0) return;
      if (Date.now() > deadline) throw new Error('Test database connections did not close.');
      for (const client of clients) {
        await query('KILL ?', [client.id]).catch(err => {
          if (err.code !== 'ER_NO_SUCH_THREAD') throw err;
        });
      }
    }
  }

  async function findChangedTables(tables) {
    const current = await readTableStates();
    if (current.size !== tables.size || [...current.keys()].some(name => !tables.has(name))) {
      throw new Error('Tables were created or dropped since the baseline.');
    }
    return [...tables.keys()].filter(name => {
      const { autoIncrement, checksum, digest } = current.get(name);
      const original = tables.get(name);
      return autoIncrement !== original.autoIncrement || checksum !== original.checksum || digest !== original.digest;
    });
  }

  async function restoreTable(name, { autoIncrement, columns, hasRows }) {
    await query(`TRUNCATE TABLE ${id(name)}`);
    if (hasRows) {
      await query(`INSERT INTO ${id(name)} (${columns}) SELECT ${columns} FROM ${BASELINE_SCHEMA}.${id(name)}`);
    }
    if (autoIncrement !== '1') {
      await query(`ALTER TABLE ${id(name)} AUTO_INCREMENT = ${autoIncrement}`);
    }
  }

  let baseline;
  try {
    baseline = await takeBaseline();
  } catch (err) {
    connection.destroy();
    throw err;
  }

  return {
    async restore() {
      const { tables, triggers, triggerSql, ownContext } = baseline;
      await disconnectTestClients();
      const changed = await findChangedTables(tables);

      // Triggers would rewrite the restored rows, e.g. give users new UUIDs.
      const disabledTriggers = triggers.filter(({ tableName }) => changed.includes(tableName));
      for (const { name } of disabledTriggers) await query(`DROP TRIGGER ${id(name)}`);
      for (const name of changed) await restoreTable(name, tables.get(name));
      // Without fresh statistics MySQL takes the tables for empty, and queries
      // without ORDER BY can return rows in a different order than at start.
      if (changed.length > 0) await query(`ANALYZE TABLE ${changed.map(id)}`);
      for (const trigger of disabledTriggers) {
        await setTriggerContext(trigger);
        await query(triggerSql.get(trigger.name));
      }
      if (disabledTriggers.length > 0) await setTriggerContext(ownContext);
      // A test can create or drop triggers. A recreated one can also differ: the
      // driver always sends UTF-8, and it takes the database's current collation.
      if (!isDeepStrictEqual(await readTriggers(), triggers)) {
        throw new Error('The triggers differ from the baseline.');
      }
      return changed;
    },
    close() {
      connection.destroy();
    },
  };
}

module.exports = { createTableRestorer };
