// Runs the Correction Rules page against real Postgres (PGlite, Postgres 16 in
// WebAssembly): the real RuleActions JSObject and the real query bodies from the
// page's git files, with {{ }} filled in the way Appsmith does when prepared
// statements are off. Covers the rule SQL, the dropdown values query and saved
// rules (ubm_app.correction_rules_saved). Run through run.sh, which installs
// PGlite next to this file's copy and sets REPO.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');
const REPO = process.env.REPO || assert.fail('set REPO to the repo root');
const PAGE = path.join(REPO, 'pages/Correction Rules');

let n = 0;
const ok = name => { n++; console.log('ok', name); };
const QUERIES = ['cr_saved_list', 'cr_saved_add', 'cr_saved_update', 'cr_saved_remove', 'fetch_cr_values', 'run_cr_rule'];

const meta = q => JSON.parse(fs.readFileSync(path.join(PAGE, 'queries', q, 'metadata.json'), 'utf8')).unpublishedAction;
const body = q => meta(q).actionConfiguration.body;
QUERIES.forEach(q => {
  assert.strictEqual(fs.readFileSync(path.join(PAGE, 'queries', q, q + '.txt'), 'utf8'), body(q), q + ' .txt and metadata differ');
  const md = meta(q);
  assert(md.name === q && md.pageId === 'Correction Rules', q + ' name/page');
  if (q.startsWith('cr_saved')) assert(md.datasource.name === 'UBM_Appsmith_DB' && md.runBehaviour === 'MANUAL', q + ' datasource');
});

// Appsmith-style literal substitution of {{ expr }}
const fill = (sql, params) => sql.replace(/\{\{([\s\S]*?)\}\}/g, (m, expr) => {
  const v = new Function('params', 'appsmith', 'CustomerSelect', 'return (' + expr.replace(/this\.params/g, 'params') + ')')(params || {}, global.appsmith, global.CustomerSelect);
  return v == null ? '' : String(v);
});

// The one-time setup run on UBM_Appsmith_DB (kept here so the test uses the same SQL).
const DDL = `
CREATE TABLE IF NOT EXISTS ubm_app.correction_rules_saved (
    id          bigserial PRIMARY KEY,
    name        text        NOT NULL,
    rule_key    text        NOT NULL,
    state       jsonb       NOT NULL,
    customer_id int,
    created_by  text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_by  text,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    deleted_by  text,
    deleted_at  timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS correction_rules_saved_name_live
    ON ubm_app.correction_rules_saved (lower(btrim(name)))
    WHERE deleted_at IS NULL;`;

(async () => {
  const db = new PGlite();
  const run = async (q, params) => {
    const r = await db.exec(fill(body(q), params));
    return r[r.length - 1].rows;
  };

  await db.exec(`
    CREATE SCHEMA bill_management_v2; CREATE SCHEMA ubm_app;
    CREATE TABLE bill_management_v2.analytics_billing_line_items (
      customer_id int, bill_id int, bill_type text, workflow_state text, statement_date timestamp,
      commodity text, vendor_name text, account_code text, location_description text,
      code text, uom text, usage numeric, charge numeric, category text, description text);`);
  await db.exec(DDL);
  await db.exec(DDL);
  ok('table setup runs, and runs again safely');

  // seed bills for customer 93224
  const L = [];
  const line = (bill, date, vendor, code, desc, usage, extra) => L.push(Object.assign({ customer_id: 93224, bill_id: bill, bill_type: 'live',
    workflow_state: 'processed', statement_date: date, commodity: 'electric', vendor_name: vendor, account_code: 'AC' + bill,
    location_description: 'Store ' + bill, code, uom: 'KWH', usage, charge: 10, category: 'Usage', description: desc }, extra || {}));
  line(1, '2025-03-01', 'Duke Energy', 'GEN_USE', 'Generation (U)', 100);
  line(1, '2025-03-01', 'Duke Energy', 'GEN_USE', 'Generation (UC)', 100);
  line(2, '2025-04-01', 'Constellation NewEnergy', 'GEN_USE', 'Generation (U)', 2674);
  line(2, '2025-04-01', 'Constellation NewEnergy', 'GEN_USE', 'Generation (UC)', -2674);
  line(3, '2025-05-01', 'Duke Energy', 'BILLEDUSE_USE', 'Use (U)', 50);
  line(4, '2025-05-01', 'Duke Energy', 'BILLEDUSE_USE', 'Use (U)', 50);
  line(4, '2025-05-01', 'Duke Energy', 'USE_USE', 'Use', 50);
  line(5, '2025-06-01', "O'Neil Power", 'DEM_USE', 'Demand', 12);
  line(5, '2025-06-01', "O'Neil Power", 'INFO_DEMAND', 'Demand - Info (UC)', 12, { uom: 'KW' });
  line(6, '2025-02-01', 'Duke Energy', 'USE_ONPEAK', 'Use - On Peak (U)', 30);
  line(6, '2025-02-01', 'Duke Energy', 'USE_OFFPEAK', 'Use - Off Peak (U)', 70);
  line(7, '2025-03-01', 'Duke Energy', 'GEN_USE', 'Generation (U)', 9, { bill_type: 'historical' });
  line(7, '2025-03-01', 'Duke Energy', 'GEN_USE', 'Generation (UC)', 9, { bill_type: 'historical' });
  line(8, '2025-03-01', 'Duke Energy', 'GEN_USE', 'Generation (U)', 5, { workflow_state: 'data_audit_1' });
  line(9, '2025-03-01', 'Other', 'GEN_USE', 'Generation (U)', 1, { customer_id: 1 });
  for (const r of L) {
    const cols = Object.keys(r);
    await db.query('INSERT INTO bill_management_v2.analytics_billing_line_items (' + cols.join(',') + ') VALUES (' + cols.map((c, i) => '$' + (i + 1)).join(',') + ')', cols.map(c => r[c]));
  }

  // the real JSObject, with Appsmith globals stubbed
  const store = {};
  global.appsmith = { user: { email: 'tester@example.com' }, store };
  global.storeValue = async (k, v) => { store[k] = v; };
  global.showAlert = m => { throw new Error('alert: ' + m); };
  global.CustomerSelect = { selectedOptionValue: '93224' };
  QUERIES.forEach(q => { global[q] = { run: async params => run(q, params) }; });
  global.getCustomers = { run: async () => [] };
  const m = { exports: {} };
  new Function('module', fs.readFileSync(path.join(PAGE, 'jsobjects/RuleActions/RuleActions.js'), 'utf8').replace('export default', 'module.exports ='))(m);
  const R = m.exports;
  Object.keys(R).forEach(k => { if (typeof R[k] === 'function') R[k] = R[k].bind(R); });

  // dropdown values from the generated query
  const vals = await R.loadValues();
  const byField = {};
  vals.forEach(v => { (byField[v.field] = byField[v.field] || []).push(v.value); });
  assert.deepStrictEqual(Object.keys(byField).sort(), ['category', 'code', 'description', 'uom', 'utility', 'vendor']);
  assert(byField.code.includes('GEN_USE') && byField.utility.includes('ELECTRIC') && byField.vendor.includes("O'Neil Power"), JSON.stringify(byField));
  assert(!byField.vendor.includes('Other'), 'other customer left out');
  assert.strictEqual(vals.find(v => v.field === 'code' && v.value === 'GEN_USE').n, 4, 'historical and unprocessed lines left out');
  assert.strictEqual((await run('fetch_cr_values', {})).length, 0, 'no params runs the empty query');
  ok('dropdown value lists from the generated query');

  // rule SQL runs and finds the right bills
  const D = { dateFrom: '2025-01-01', dateTo: '2025-12-31' };
  const c = (field, op, value, extra) => Object.assign({ field, op, value, mode: 'value', valueField: '' }, extra || {});
  const lines = async rule => {
    const built = R._compile(Object.assign({ match: 'ALL', conditions: [], cross: [], changes: [] }, D, rule), 93224, 500);
    const bills = await run('run_cr_rule', { sql: built.sql });
    const out = { bills: bills.map(b => b.bill_id).sort(), lines: {} };
    for (const t of built.targets) out.lines[t] = await run('run_cr_rule', { sql: built.obs[t] });
    return out;
  };
  const gen = L => c(L + '.description', 'eq', 'Generation (' + (L === 'A' ? 'U' : 'UC') + ')');
  const pair = [{ name: 'A', mode: 'exists', match: 'ALL', conditions: [gen('A')] }, { name: 'B', mode: 'exists', match: 'ALL', conditions: [gen('B')] }];
  let r = await lines({ aliases: pair, cross: [c('A.usage', 'eq', '', { mode: 'field', valueField: 'B.usage' })], changes: [{ target: 'A', action: 'remove' }] });
  assert.deepStrictEqual(r.bills, [1], 'dup gen equal pair only on bill 1');
  assert(r.lines.A.length === 1 && Number(r.lines.A[0].usage) === 100 && Number(r.lines.A[0].total_bills) === 1);
  r = await lines({ conditions: [c('bill.vendor', 'contains', 'Constellation')], aliases: pair,
    cross: [c('A.usage', 'neq', '', { mode: 'field', valueField: 'B.usage' })], changes: [{ target: 'B', action: 'set', field: 'description', value: 'Adjustment (UC)' }] });
  assert.deepStrictEqual(r.bills, [2], 'constellation');
  assert(r.lines.B.length === 1 && Number(r.lines.B[0].usage) === -2674);
  r = await lines({ aliases: [{ name: 'A', mode: 'exists', match: 'ALL', conditions: [c('A.code', 'eq', 'BILLEDUSE_USE')] }, { name: 'B', mode: 'not_exists', match: 'ALL', conditions: [c('B.code', 'eq', 'USE_USE')] }] });
  assert.deepStrictEqual(r.bills, [3], 'missing consumption');
  r = await lines({ aliases: [{ name: 'A', mode: 'exists', match: 'ALL', conditions: [c('A.code', 'in', ['DEM_USE', 'INFO_DEMAND']), c('A.uom', 'eq', 'KWH')] }], listAll: true });
  assert.deepStrictEqual(r.bills, [5], 'demand units');
  assert(r.lines.A.length === 1 && r.lines.A[0].code === 'DEM_USE' && r.lines.A[0].vendor === "O'Neil Power");
  r = await lines({ aliases: [{ name: 'A', mode: 'exists', match: 'ALL', conditions: [c('A.code', 'eq', 'USE_ONPEAK')] }, { name: 'B', mode: 'exists', match: 'ALL', conditions: [c('B.code', 'eq', 'USE_OFFPEAK')] }], listAll: true });
  assert.deepStrictEqual(r.bills, [6], 'peak');
  assert(r.lines.A.length === 1 && r.lines.B.length === 1);
  r = await lines({ match: 'ANY', conditions: [c('bill.vendor', 'eq', "O'Neil Power"), { match: 'ALL', conditions: [c('bill.line_count', 'gte', '2'), c('bill.statement_date', 'between', ['2025-02-01', '2025-02-28'])] }] });
  assert.deepStrictEqual(r.bills, [5, 6], 'nested groups, apostrophe value, dates');
  r = await lines({ conditions: [c('bill.total_charges', 'eq', '', { mode: 'field', valueField: 'bill.line_count' })] });
  assert.deepStrictEqual(r.bills, [], 'field = field');
  r = await lines({ aliases: [{ name: 'A', mode: 'exists', match: 'ALL', conditions: [c('A.description', 'contains', '50%_\\'), c('A.charge', 'gt', '0', { mode: 'field', valueField: 'bill.total_charges' })] }] });
  assert.deepStrictEqual(r.bills, [], 'escaped LIKE text and a bill field inside a line');
  ok('rule SQL runs on Postgres and finds the right bills');

  await R.run(Object.assign({ key: 'custom', match: 'ALL', conditions: [c('bill.vendor', 'contains', 'duke')], aliases: [], cross: [], changes: [] }, D));
  assert(!store.crResult.error && store.crResult.total === 4, JSON.stringify(store.crResult));
  await R.runSet({ key: 'peak', rules: [{ id: 'r1', rule: Object.assign({ match: 'ALL', conditions: [], cross: [], changes: [], listAll: true,
    aliases: [{ name: 'A', mode: 'exists', match: 'ALL', conditions: [c('A.code', 'eq', 'USE_ONPEAK')] }] }, D) }] });
  assert(store.crResult.parts.r1.lines.A.total === 1 && store.crResult.parts.r1.lines.A.bills === 1, JSON.stringify(store.crResult));
  ok('run and runSet store results');

  // saved rules
  const reply = () => store.crSaveResult;
  await R.loadSaved();
  assert.deepStrictEqual(store.crSaved, []);
  assert.strictEqual(store.crSavedError, '');
  const st1 = { params: { A: { id: 'n1', field: 'A.description', op: 'eq', value: "it's \"quoted\" \\ back" }, r1: { op: 'eq' } } };
  await R.saveRule({ token: 't1', mode: 'new', name: "  O'Brien’s dup gen  ", key: 'dupgen', state: st1 });
  assert(reply().token === 't1' && reply().row, JSON.stringify(reply()));
  const saved1 = reply().row;
  assert(saved1.name === "O'Brien’s dup gen" && saved1.key === 'dupgen' && saved1.version, JSON.stringify(saved1));
  assert.deepStrictEqual(saved1.state, st1, 'settings come back exactly (quotes, backslash, unicode)');
  assert(store.crSaved.length === 1 && store.crSaved[0].id === saved1.id && store.crSaved[0].by === 'tester@example.com');
  const dbRow = (await db.query('SELECT customer_id, created_by, rule_key FROM ubm_app.correction_rules_saved')).rows[0];
  assert(dbRow.customer_id === 93224 && dbRow.created_by === 'tester@example.com' && dbRow.rule_key === 'dupgen');
  ok('save a new rule; settings and name round-trip exactly');

  await R.saveRule({ token: 't2', mode: 'new', name: "o'brien’s DUP GEN", key: 'peak', state: { params: {} } });
  assert(/already called/.test(reply().error) && reply().token === 't2', JSON.stringify(reply()));
  ok('duplicate name (other case, other page) refused by the unique index');

  await R.saveRule({ token: 't3', mode: 'update', id: saved1.id, seen: saved1.version, key: 'dupgen', state: { params: { r1: { op: 'gt' } } } });
  assert(reply().row && reply().row.state.params.r1.op === 'gt' && reply().row.version !== saved1.version && reply().row.name === saved1.name, JSON.stringify(reply()));
  const v2 = reply().row.version;
  ok('save over the open rule; version changes, name kept');

  await R.saveRule({ token: 't4', mode: 'update', id: saved1.id, seen: saved1.version, key: 'dupgen', state: { params: {} } });
  assert(/saved this rule after you opened it/.test(reply().error), JSON.stringify(reply()));
  assert.strictEqual(store.crSaved[0].state.params.r1.op, 'gt', 'stale save did not overwrite');
  await R.saveRule({ token: 't5', mode: 'update', id: saved1.id, seen: v2, key: 'peak', state: { params: {} } });
  assert(reply().error, 'update cannot move a rule to another page');
  ok('stale save refused and names who saved; wrong page refused');

  await R.saveRule({ token: 't6', mode: 'new', name: 'Late fees', key: 'custom', state: { rule: { match: 'ALL', conditions: [], aliases: [], cross: [], changes: [] }, advanced: true } });
  const saved2 = reply().row;
  assert(saved2 && store.crSaved.length === 2 && store.crSaved[0].id === saved2.id, 'newest first');
  ok('second rule listed first');

  await R.saveRule({ token: 't7', mode: 'new', name: '   ', key: 'custom', state: { rule: {} } });
  assert(/name/.test(reply().error));
  await R.saveRule({ token: 't8', mode: 'new', name: 'x'.repeat(81), key: 'custom', state: { rule: {} } });
  assert(/80/.test(reply().error));
  await R.saveRule({ token: 't9', mode: 'new', name: 'bad', key: "custom'; DROP TABLE x; --", state: { rule: {} } });
  assert(/Unknown rule page/.test(reply().error));
  await R.saveRule({ token: 't10', mode: 'new', name: "x'); DROP TABLE ubm_app.correction_rules_saved; --", key: 'custom', state: { rule: {} } });
  assert(reply().row && reply().row.name.startsWith("x'); DROP"), 'injection text saved as a plain name');
  assert.strictEqual((await db.query('SELECT count(*)::int AS n FROM ubm_app.correction_rules_saved')).rows[0].n, 3);
  ok('empty, long, bad page and SQL-injection names handled');

  await R.deleteRule({ token: 'd1', id: saved1.id });
  assert(reply().ok && reply().token === 'd1');
  assert(!store.crSaved.some(s => s.id === saved1.id) && store.crSaved.length === 2);
  const del = (await db.query('SELECT deleted_by, deleted_at FROM ubm_app.correction_rules_saved WHERE id = $1', [Number(saved1.id)])).rows[0];
  assert(del.deleted_by === 'tester@example.com' && del.deleted_at, 'row kept, only marked');
  await R.saveRule({ token: 't11', mode: 'update', id: saved1.id, seen: v2, key: 'dupgen', state: { params: {} } });
  assert(/deleted by someone else/.test(reply().error), JSON.stringify(reply()));
  await R.saveRule({ token: 't12', mode: 'new', name: "O'Brien’s dup gen", key: 'dupgen', state: { params: {} } });
  assert(reply().row, 'a deleted rule frees its name');
  ok('delete marks the row, hides it, frees the name; saving a deleted rule says so');

  const realList = global.cr_saved_list;
  global.cr_saved_list = { run: async () => { throw new Error('relation "ubm_app.correction_rules_saved" does not exist'); } };
  await R.loadSaved();
  assert(/could not be loaded/.test(store.crSavedError), store.crSavedError);
  global.cr_saved_list = realList;
  ok('a missing table shows "Saved rules could not be loaded" instead of breaking the page');

  console.log(n + ' database tests passed');
})().catch(e => { console.error(e); process.exit(1); });
