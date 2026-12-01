import {
  getTableColumns,
  getTableName,
  type SQL,
  type Table,
} from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

// A small in-memory stand-in for the Drizzle `db` client, for tests that must
// not open a database connection. It does not mock behaviour: queries really
// filter and mutate rows. Conditions are rendered to SQL by Drizzle's own
// dialect and then evaluated, so a test fails if the code under test builds
// the wrong WHERE clause. It understands what Docket's account/session/token
// code uses: eq, ne, like, inArray and `and`. Anything else throws, so a new
// kind of query cannot silently match everything.

type Row = Record<string, unknown>;

const dialect = new PgDialect();

interface Column {
  name: string;
  table: Table;
}

function keyForColumn(table: Table, columnName: string): string {
  const entry = Object.entries(getTableColumns(table)).find(
    ([, column]) => column.name === columnName
  );
  if (!entry) {
    throw new Error(
      `fake-db: no column "${columnName}" on ${getTableName(table)}`
    );
  }
  return entry[0];
}

function likeToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/%/g, ".*").replace(/_/g, ".")}$`);
}

function toComparable(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value;
}

function compile(table: Table, condition: SQL | undefined) {
  if (!condition) {
    return () => true;
  }
  const { sql, params } = dialect.sqlToQuery(condition);
  const clauses = sql
    .replace(/^\(|\)$/g, "")
    .split(/\) and \(|\s+and\s+/)
    .map((clause) => clause.trim().replace(/^\(+|\)+$/g, ""));

  const tests = clauses.map((clause) => {
    const match = clause.match(/^"[^"]+"\."([^"]+)"\s+(=|<>|like|in)\s+(.+)$/);
    if (!match) {
      throw new Error(`fake-db: cannot evaluate clause: ${clause}`);
    }
    const key = keyForColumn(table, match[1]);
    const operator = match[2];
    const placeholders = [...match[3].matchAll(/\$(\d+)/g)].map(
      (m) => params[Number(m[1]) - 1]
    );
    if (operator === "=") {
      return (row: Row) =>
        toComparable(row[key]) === toComparable(placeholders[0]);
    }
    if (operator === "<>") {
      return (row: Row) =>
        toComparable(row[key]) !== toComparable(placeholders[0]);
    }
    if (operator === "like") {
      const regExp = likeToRegExp(String(placeholders[0]));
      return (row: Row) =>
        typeof row[key] === "string" && regExp.test(row[key]);
    }
    return (row: Row) =>
      placeholders.some((p) => toComparable(p) === toComparable(row[key]));
  });
  return (row: Row) => tests.every((test) => test(row));
}

/** Makes a query builder awaitable, like Drizzle's: the query runs only when awaited. */
function awaitable<B extends object>(builder: B, run: () => Row[]) {
  return Object.assign(builder, {
    // Intentionally a thenable: `await db.select()...` must work on the fake.
    // biome-ignore lint/suspicious/noThenProperty: mimics Drizzle's awaitable query builders.
    then<T>(
      resolve: (value: Row[]) => T,
      reject?: (reason: unknown) => T
    ): Promise<T> {
      return Promise.resolve().then(run).then(resolve, reject);
    },
  });
}

export function createFakeDb() {
  let store = new Map<string, Row[]>();

  const rowsOf = (table: Table): Row[] => {
    const name = getTableName(table);
    let rows = store.get(name);
    if (!rows) {
      rows = [];
      store.set(name, rows);
    }
    return rows;
  };

  function select(fields?: Record<string, Column>) {
    let table: Table | undefined;
    let condition: SQL | undefined;
    let max = Number.POSITIVE_INFINITY;
    const run = () => {
      if (!table) {
        throw new Error("fake-db: select() without from()");
      }
      const target = table;
      const matches = rowsOf(target)
        .filter(compile(target, condition))
        .slice(0, max);
      if (!fields) {
        return matches.map((row) => ({ ...row }));
      }
      return matches.map((row) =>
        Object.fromEntries(
          Object.entries(fields).map(([alias, column]) => [
            alias,
            row[keyForColumn(column.table, column.name)],
          ])
        )
      );
    };
    const builder = {
      from(t: Table) {
        table = t;
        return builder;
      },
      where(c: SQL | undefined) {
        condition = c;
        return builder;
      },
      limit(n: number) {
        max = n;
        return builder;
      },
    };
    return awaitable(builder, run);
  }

  function insert(table: Table) {
    let pending: Row[] = [];
    const run = () => {
      const inserted = pending;
      pending = [];
      rowsOf(table).push(...inserted);
      return inserted;
    };
    const builder = {
      values(values: Row | Row[]) {
        pending = (Array.isArray(values) ? values : [values]).map((v) => ({
          ...v,
        }));
        return builder;
      },
      returning() {
        return builder;
      },
    };
    return awaitable(builder, run);
  }

  function update(table: Table) {
    let changes: Row = {};
    let condition: SQL | undefined;
    const run = () => {
      const matches = rowsOf(table).filter(compile(table, condition));
      for (const row of matches) {
        Object.assign(row, changes);
      }
      return matches;
    };
    const builder = {
      set(values: Row) {
        changes = values;
        return builder;
      },
      where(c: SQL | undefined) {
        condition = c;
        return builder;
      },
      returning() {
        return builder;
      },
    };
    return awaitable(builder, run);
  }

  function remove(table: Table) {
    let condition: SQL | undefined;
    const run = () => {
      const test = compile(table, condition);
      const rows = rowsOf(table);
      const removed = rows.filter(test);
      store.set(
        getTableName(table),
        rows.filter((row) => !test(row))
      );
      return removed;
    };
    const builder = {
      where(c: SQL | undefined) {
        condition = c;
        return builder;
      },
      returning() {
        return builder;
      },
    };
    return awaitable(builder, run);
  }

  const db = {
    select,
    insert,
    update,
    delete: remove,
    // Rolls every table back if the callback throws, like a real transaction.
    async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const snapshot = structuredClone(store);
      try {
        return await fn(db);
      } catch (error) {
        store = snapshot;
        throw error;
      }
    },
    /** Test setup: put rows straight into a table. */
    seed(table: Table, rows: Row[]) {
      rowsOf(table).push(...rows.map((row) => ({ ...row })));
    },
    /** Test assertions: a copy of every row currently in a table. */
    rows(table: Table): Row[] {
      return rowsOf(table).map((row) => ({ ...row }));
    },
    reset() {
      store = new Map();
    },
  };
  return db;
}

export type FakeDb = ReturnType<typeof createFakeDb>;
