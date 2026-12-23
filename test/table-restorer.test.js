'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTableRestorer } = require('../table-restorer');

function createMysqlStub(queryError) {
  const stub = { connections: 0, queries: [], destroyed: 0 };
  stub.createConnection = () => {
    stub.connections += 1;
    return {
      on() {},
      connect: callback => callback(null),
      query(sql, values, callback) {
        stub.queries.push(sql);
        callback(queryError);
      },
      destroy() { stub.destroyed += 1; },
    };
  };
  return stub;
}

const create = (mysqlClient, database) => createTableRestorer({
  mysqlClient,
  params: { database },
  dbUsername: 'ituser',
  logger: { warn() {} },
});

test('closes the connection when copying the baseline fails', async () => {
  const mysql = createMysqlStub(new Error('query failed'));

  await assert.rejects(() => create(mysql, 'nursebuddy'), /query failed/);

  assert.equal(mysql.queries.length, 1);
  assert.equal(mysql.destroyed, 1);
});

test('refuses to use the baseline schema as the database, before it runs any SQL', async () => {
  const mysql = createMysqlStub(null);

  await assert.rejects(() => create(mysql, 'node_it_docker_baseline'), /cannot be named/);

  assert.equal(mysql.connections, 0);
});
