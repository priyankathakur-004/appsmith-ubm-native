export default {
	// Demo scope: internal only, on the UBM Demo customer. The customer list
	// query holds the same id, so widen both together.
	defaultCustomer: 76013,

	// Rows kept with each answer, for the table and its CSV download. The
	// database side caps at 500, so this keeps the whole result.
	maxShownRows: 500,

	// The chat widget is the only consumer of this page's queries, and Appsmith
	// does not run on-load queries for a custom widget's model, so the small
	// on-mount init widget calls this.
	async initPage() {
		// Chat state is kept for this visit only (not persisted), so every load
		// starts clean.
		await storeValue('aiMessages', [], false);
		await storeValue('aiBusy', '', false);
		await storeValue('aiSavedData', {}, false);
		await storeValue('aiSavedRows', [], false);
		await storeValue('aiSavedLoading', false, false);
		await storeValue('aiHistory', {}, false);
		await storeValue('aiHistoryData', {}, false);
		// Fall back to the default when the remembered customer is no longer
		// offered in the dropdown.
		const offered = ((await ai_customers.run()) || []).map(c => Number(c.id));
		if (!offered.includes(Number(appsmith.store.aiCustomer))) await storeValue('aiCustomer', this.defaultCustomer);
		await this.loadFacts();
		await this._moveBrowserSaves();
		await this.loadSavedList();
	},

	// The customer's data range and utilities: shown in the header and given to
	// the AI so it knows which values exist. Kept in the store because this
	// object also runs the query (it cannot read the query's result reactively).
	async loadFacts() {
		await storeValue('aiFacts', {}, false);
		if (!Number(appsmith.store.aiCustomer)) return;
		const rows = await ai_customer_facts.run();
		await storeValue('aiFacts', (rows || [])[0] || {}, false);
	},

	// tab: the widget tab showing ("chat", "saved" or "history"); true still
	// means the Saved tab.
	async pickCustomer(picked, tab) {
		await storeValue('aiCustomer', Number(picked) || 0);
		await storeValue('aiMessages', [], false);
		await storeValue('aiSavedData', {}, false);
		await storeValue('aiHistoryData', {}, false);
		await this.loadFacts();
		if (tab === true || tab === 'saved') await this.loadSaved();
		else await this.loadSavedList();
		if (tab === 'history') await this.loadHistory({});
	},

	// ---- saved charts (ubm_app.ask_ubm_saved_charts on UBM_Appsmith_DB) -------
	// Shared by everyone who views the customer. A saved chart keeps the
	// question, its SQL and the chart settings, never the numbers: the Saved tab
	// re-runs the SQL, so it always shows the latest data and needs no AI call.
	// aiSavedRows holds the picked customer's list; aiSavedData the rows each
	// saved chart loaded. Neither is persisted.

	// Text goes into SQL by literal substitution (prepared statements are off),
	// so it travels as one JSON value with its single quotes doubled here; the
	// query reads the fields back with ->>.
	_payload(obj) {
		return JSON.stringify(obj).split("'").join("''");
	},

	_savedFromRow(r) {
		let chart = r.chart;
		if (typeof chart === 'string') {
			try { chart = JSON.parse(chart); } catch (e) { chart = null; }
		}
		return {
			id: String(r.id), cust: Number(r.cust), title: r.title, question: r.question, sql: r.sql,
			chart: chart || null, savedBy: r.created_by || '', savedAt: String(r.created_at || ''),
			// For the audit under the chart: the tables and fields its SQL reads.
			sources: this._sources(r.sql)
		};
	},

	// The picked customer's saved charts, without loading their data: enough for
	// the Saved tab count and the Save / Saved state of each answer.
	async loadSavedList() {
		const cust = Number(appsmith.store.aiCustomer) || 0;
		try {
			const rows = cust ? await ai_saved_list.run({ cust }) : [];
			if ((Number(appsmith.store.aiCustomer) || 0) !== cust) return [];
			const list = (Array.isArray(rows) ? rows : []).map(r => this._savedFromRow(r));
			await storeValue('aiSavedRows', list, false);
			return list;
		} catch (e) {
			await storeValue('aiSavedRows', [], false);
			return [];
		}
	},

	async saveAnswer(index) {
		const msgs = appsmith.store.aiMessages || [];
		const i = Number(index);
		const m = msgs[i];
		if (!m || m.role !== 'assistant' || !m.sql) return;
		const cust = Number(appsmith.store.aiCustomer) || 0;
		if ((appsmith.store.aiSavedRows || []).some(x => x.sql === m.sql)) return;
		const question = (msgs[i - 1] || {}).text || '';
		try {
			const added = await ai_saved_add.run({ payload: this._payload({
				cust, title: (m.chart && m.chart.title) || question.slice(0, 120) || 'Saved answer',
				question, sql: m.sql, chart: m.chart || null, by: appsmith.user.email || 'unknown'
			}) });
			const id = ((added || [])[0] || {}).id;
			// Show it straight away with the rows already on screen.
			if (id) {
				const data = Object.assign({}, appsmith.store.aiSavedData || {});
				data[String(id)] = { rows: m.rows, columns: m.columns, rowCount: m.rowCount, refreshedAt: (m.audit && m.audit.askedAt) || new Date().toISOString() };
				await storeValue('aiSavedData', data, false);
			}
			await this.loadSavedList();
		} catch (e) {
			showAlert('Could not save this chart. ' + this._friendly(e), 'error');
		}
	},

	async removeSaved(id) {
		const cust = Number(appsmith.store.aiCustomer) || 0;
		try {
			await ai_saved_remove.run({ id: Number(id) || 0, cust });
			await this.loadSavedList();
		} catch (e) {
			showAlert('Could not remove this chart. ' + this._friendly(e), 'error');
		}
	},

	// "My Charts" under a chart: hands the answer to the My Charts page, which
	// opens it there as a new report that can be restyled, combined with other
	// charts and saved. The customer, question, SQL, chart settings and the rows
	// already on screen travel through the store (taken once by that page);
	// the My Charts customer is set to this one so both show the same data.
	async openInStudio(key) {
		const k = String(key || '');
		const cust = Number(appsmith.store.aiCustomer) || 0;
		let item = null;
		if (k[0] === 'm') {
			const msgs = appsmith.store.aiMessages || [];
			const i = Number(k.slice(1));
			const m = msgs[i];
			if (m && m.role === 'assistant' && m.sql) {
				item = { question: (msgs[i - 1] || {}).text || '', sql: m.sql, chart: m.chart || null, columns: m.columns || [], rows: m.rows || [] };
			}
		} else if (k[0] === 'h') {
			const id = k.slice(1);
			const h = ((appsmith.store.aiHistory || {}).rows || []).find(x => x.id === id);
			const data = (appsmith.store.aiHistoryData || {})[id] || {};
			if (h && Array.isArray(data.rows)) {
				item = { question: h.question, sql: h.sql, chart: (h.audit || {}).chart || null, columns: data.columns || [], rows: data.rows };
			}
		} else if (k[0] === 's') {
			const id = k.slice(1);
			const saved = (appsmith.store.aiSavedRows || []).find(x => String(x.id) === id);
			const data = (appsmith.store.aiSavedData || {})[id] || {};
			if (saved && Array.isArray(data.rows)) {
				item = { question: saved.question || '', sql: saved.sql, chart: saved.chart || null, columns: data.columns || [], rows: data.rows };
			}
		}
		if (!cust || !item || !item.rows.length) {
			showAlert('This answer has no data to open in My Charts.', 'warning');
			return;
		}
		await storeValue('selectedCustomerId', cust);
		await storeValue('agImport', Object.assign({ cust, at: Date.now() }, item));
		navigateTo('My Charts', {}, 'SAME_WINDOW');
	},

	// Reload every saved chart of the picked customer with the latest data, one
	// query at a time, showing each as it arrives.
	async loadSaved() {
		if (appsmith.store.aiSavedLoading) return;
		const cust = Number(appsmith.store.aiCustomer) || 0;
		await storeValue('aiSavedLoading', true, false);
		const list = await this.loadSavedList();
		const data = {};
		list.forEach(x => { data[x.id] = { loading: true }; });
		await storeValue('aiSavedData', Object.assign({}, data), false);
		for (const x of list) {
			if ((Number(appsmith.store.aiCustomer) || 0) !== cust) break;
			try {
				// Saved SQL comes from a shared table, so it is checked again before it runs.
				this._checkSql(x.sql);
				const rows = await this._runSql(x.sql, cust);
				const r = Array.isArray(rows) ? rows : [];
				data[x.id] = { rows: r.slice(0, this.maxShownRows), columns: r.length ? Object.keys(r[0]) : [], rowCount: r.length, refreshedAt: new Date().toISOString() };
			} catch (e) {
				data[x.id] = { error: 'Could not load this chart. ' + this._friendly(e) };
			}
			await storeValue('aiSavedData', Object.assign({}, data), false);
		}
		await storeValue('aiSavedLoading', false, false);
	},

	// ---- question history (ubm_app.ask_ubm_question_log) ----------------------
	// The History tab lists the picked customer's logged questions with the audit
	// each was logged with. aiHistory holds the filters and the list; aiHistoryData
	// the rows of any logged query re-run from the tab. Neither is persisted.

	_historyFromRow(r) {
		let audit = r.audit;
		if (typeof audit === 'string') {
			try { audit = JSON.parse(audit); } catch (e) { audit = null; }
		}
		return {
			id: String(r.id), askedAt: String(r.asked_at || ''), askedBy: r.asked_by || '', status: r.status || '',
			question: r.question || '', answer: r.answer || '', sql: r.sql || '', rowCount: Number(r.row_count) || 0,
			ms: Number(r.duration_ms) || 0, error: r.error || '', audit: audit || {}
		};
	},

	// filters: any of mine (only this user's questions), status and q (text in
	// the question); the rest stay as they were.
	async loadHistory(filters) {
		const cust = Number(appsmith.store.aiCustomer) || 0;
		const before = appsmith.store.aiHistory || {};
		const f = Object.assign({ mine: true, status: '', q: '' }, before.filters);
		Object.keys(filters || {}).forEach(k => { if (filters[k] !== undefined && k in f) f[k] = filters[k]; });
		f.mine = f.mine !== false;
		f.q = String(f.q || '').trim().slice(0, 200);
		// Only the latest request may write the list: filters can change while an
		// earlier one is still running.
		const token = Date.now() + Math.random();
		await storeValue('aiHistory', { filters: f, rows: before.rows || [], loading: true, token }, false);
		let next;
		try {
			const rows = cust ? await ai_log_list.run({ payload: this._payload({
				cust, by: f.mine ? (appsmith.user.email || 'unknown') : '', status: String(f.status || ''), q: f.q
			}) }) : [];
			next = { filters: f, rows: (Array.isArray(rows) ? rows : []).map(r => this._historyFromRow(r)), loading: false };
		} catch (e) {
			next = { filters: f, rows: [], loading: false, error: 'Could not load the question history. ' + this._friendly(e) };
		}
		if ((appsmith.store.aiHistory || {}).token !== token || (Number(appsmith.store.aiCustomer) || 0) !== cust) return;
		await storeValue('aiHistory', next, false);
	},

	// Re-runs a logged query on today's data. Logged SQL comes from a shared
	// table, so it is checked again before it runs.
	async openHistory(id) {
		const k = String(id || '');
		const cust = Number(appsmith.store.aiCustomer) || 0;
		const h = ((appsmith.store.aiHistory || {}).rows || []).find(x => x.id === k);
		if (!cust || !h || !h.sql) return;
		const put = async v => {
			if ((Number(appsmith.store.aiCustomer) || 0) !== cust) return;
			await storeValue('aiHistoryData', Object.assign({}, appsmith.store.aiHistoryData || {}, { [k]: v }), false);
		};
		await put({ loading: true });
		try {
			this._checkSql(h.sql);
			const rows = await this._runSql(h.sql, cust);
			const r = Array.isArray(rows) ? rows : [];
			await put({ rows: r.slice(0, this.maxShownRows), columns: r.length ? Object.keys(r[0]) : [], rowCount: r.length, refreshedAt: new Date().toISOString() });
		} catch (e) {
			await put({ error: 'Could not run this query. ' + this._friendly(e) });
		}
	},

	// One-off move of charts saved in this browser (the earlier version) into the
	// shared table. Anything that fails stays in the browser for the next load.
	async _moveBrowserSaves() {
		const old = appsmith.store.aiSaved;
		if (!Array.isArray(old) || !old.length) return;
		const left = [];
		for (const x of old) {
			try {
				await ai_saved_add.run({ payload: this._payload({
					cust: Number(x.cust) || 0,
					title: (x.chart && x.chart.title) || String(x.question || '').slice(0, 120) || 'Saved answer',
					question: x.question || '', sql: x.sql, chart: x.chart || null,
					by: appsmith.user.email || 'unknown'
				}) });
			} catch (e) {
				left.push(x);
			}
		}
		await storeValue('aiSaved', left);
	},

	async clearChat() {
		await storeValue('aiMessages', [], false);
	},

	// One question: the AI writes a SELECT on monthly_usage, we check it and run
	// it (one retry with the error if it fails), then the AI explains the rows.
	// If only the explaining step fails, the rows are still shown. Every reply
	// carries an audit (see _audit) and every question is logged.
	async ask(question) {
		const q = String(question || '').trim();
		if (!q || appsmith.store.aiBusy) return;
		// The customer is fixed for the whole question and passed to the query.
		const cust = Number(appsmith.store.aiCustomer) || 0;
		const started = Date.now();
		const before = appsmith.store.aiMessages || [];
		const history = before.filter(m => m.role === 'user').slice(-3).map(m => m.text);
		const msgs = before.concat([{ role: 'user', text: q }]);
		await storeValue('aiMessages', msgs, false);

		const reply = { role: 'assistant', text: '', sql: '', columns: [], rows: [], rowCount: 0, chart: null, error: '', audit: null };
		// What happened on the way to the answer, in order, for the audit.
		const steps = [];
		let rows = null;
		let method = null;
		let status = 'answered';
		try {
			if (typeof AI_API === 'undefined') {
				throw new Error('The AI query (AI_API) is not set up on this page yet.');
			}
			await storeValue('aiBusy', 'Writing the query…', false);
			// Asked right after a page load or customer switch, the facts may still be
			// loading, and without them the AI gets no default period or billed-month
			// rules. If they cannot be loaded, the question still goes ahead.
			if (Number((appsmith.store.aiFacts || {}).cust) !== cust) {
				try { await this.loadFacts(); } catch (e) { steps.push({ step: 'The customer details could not be loaded, so the default 12 months may not be applied.', error: this._short(e) }); }
			}
			let sql = this._cleanSql(await this._ai(this._sqlPrompt(q, history)));
			// Kept on the reply even if running it fails, so a failure can be traced.
			reply.sql = sql;
			steps.push({ step: 'written', sql });
			try {
				this._checkSql(sql);
				await storeValue('aiBusy', 'Running it on the data…', false);
				rows = await this._runSql(sql, cust);
			} catch (first) {
				// A timeout is the data's size, not a mistake the AI can fix: re-running
				// a rewrite only doubles the wait.
				if (/timed out|statement timeout|canceling statement|could not connect to our servers/i.test(this._msg(first))) throw first;
				steps.push({ step: 'failed', error: this._short(first) });
				await storeValue('aiBusy', 'Fixing the query…', false);
				sql = this._cleanSql(await this._ai(this._fixPrompt(q, sql, this._msg(first))));
				reply.sql = sql;
				steps.push({ step: 'rewritten', sql });
				this._checkSql(sql);
				await storeValue('aiBusy', 'Running it on the data…', false);
				rows = await this._runSql(sql, cust);
			}
			rows = Array.isArray(rows) ? rows : [];
			// No rows usually means a filter value that does not exist (a unit or name
			// spelled differently): give the AI one chance to recheck its filters.
			if (!rows.length) {
				steps.push({ step: 'empty' });
				try {
					await storeValue('aiBusy', 'Checking the filters…', false);
					const retry = this._cleanSql(await this._ai(this._fixPrompt(q, sql,
						'it ran but returned no rows. Check every filter value (spelling, upper or lower case, units, date range) against what this company\'s data holds; if the question genuinely has no data, return the same query unchanged.')));
					if (retry && retry !== sql) {
						this._checkSql(retry);
						await storeValue('aiBusy', 'Running it on the data…', false);
						const again = await this._runSql(retry, cust);
						const used = Array.isArray(again) && again.length > 0;
						steps.push({ step: 'rechecked', sql: retry, rows: used ? again.length : 0, used });
						if (used) { rows = again; sql = retry; }
					} else {
						steps.push({ step: 'unchanged' });
					}
				} catch (e) {
					// Keep the empty result.
					steps.push({ step: 'recheckFailed', error: this._short(e) });
				}
			}
			reply.sql = sql;
			if (rows.length === 1 && /not available/i.test(String(rows[0].answer || ''))) {
				// The AI's "cannot answer" row: say so plainly, with no table or summary.
				status = 'not_available';
				reply.text = "That isn't in the data I can see. I can answer questions about your monthly usage and cost, the charges on your bills (including late fees), the rate each account is on and what other rates would cost, late bills and bill errors, by location, vendor, utility, account or meter.";
			} else {
				if (!rows.length) status = 'no_data';
				reply.rowCount = rows.length;
				reply.columns = rows.length ? Object.keys(rows[0]) : [];
				reply.rows = rows.slice(0, this.maxShownRows);

				await storeValue('aiBusy', 'Writing the answer…', false);
				const out = this._parseAnswer(await this._ai(this._explainPrompt(q, sql, rows)));
				reply.text = out.answer || 'Here are the results.';
				reply.chart = this._checkChart(out.chart, reply.columns, reply.rows);
				method = out.method;
			}
		} catch (e) {
			if (rows) {
				reply.text = 'Here are the results. (The AI could not write a summary just now.)';
			} else {
				status = 'error';
				reply.text = "Sorry, I couldn't answer that one.";
				reply.error = this._friendly(e);
				steps.push({ step: 'failed', error: this._short(e) });
			}
		}
		reply.audit = this._audit({ cust, started, steps, sql: reply.sql, method, rowCount: reply.rowCount, kept: reply.rows.length, status });
		await storeValue('aiBusy', '', false);
		// Customer changed while answering: that chat was cleared, so the reply is
		// dropped from the screen, but the question is still logged.
		const shown = (Number(appsmith.store.aiCustomer) || 0) === cust;
		if (shown) await storeValue('aiMessages', msgs.concat([reply]), false);
		const ref = await this._log(q, reply);
		if (ref && shown) {
			// The log id goes on the reply as its audit reference, if it is still
			// the reply on screen.
			const now = (appsmith.store.aiMessages || []).slice();
			const m = now[msgs.length];
			if (m && m.audit && m.audit.askedAt === reply.audit.askedAt) {
				now[msgs.length] = Object.assign({}, m, { audit: Object.assign({}, m.audit, { ref }) });
				await storeValue('aiMessages', now, false);
			}
		}
	},

	// ---- audit trail ------------------------------------------------------------
	// Each reply keeps how it was produced, shown under the answer as "How this
	// was calculated" and written to ubm_app.ask_ubm_question_log. The data used
	// (tables, fields, the rules each table applies) is read from the SQL that
	// ran, not from the AI; only method (the filters and calculation in plain
	// words) is the AI's description of that SQL.
	_audit(x) {
		return {
			askedAt: new Date(x.started).toISOString(),
			askedBy: appsmith.user.email || '',
			cust: x.cust,
			ms: Date.now() - x.started,
			status: x.status,
			steps: x.steps,
			sources: this._sources(x.sql),
			method: x.method || null,
			rowCount: x.rowCount,
			kept: x.kept,
			ref: ''
		};
	},

	// The Ask UBM tables a query reads, with the fields it names in each.
	_sources(sql) {
		// Quoted values are left out, so a filter such as 'Retail' never reads as
		// a table or field name.
		const s = String(sql || '').toLowerCase().replace(/'(?:[^']|'')*'/g, "''");
		if (!s) return [];
		const tables = this._tables();
		// "All fields" only when * reads the table itself: a * over the query's own
		// WITH steps (SELECT * FROM acct) says nothing about the table's fields.
		const star = t => new RegExp('select\\s+(distinct\\s+)?\\*\\s+from\\s+"?' + t + '"?(\\s|\\)|,|$)').test(s);
		const word = w => new RegExp('\\b' + w + '\\b').test(s);
		return Object.keys(tables)
			.filter(t => new RegExp('\\b(from|join)\\s+"?' + t + '"?(\\s|\\)|,|$)').test(s))
			.map(t => ({
				table: t,
				label: tables[t].label,
				from: tables[t].source,
				rules: tables[t].rules,
				fields: star(t) ? ['all fields'] : tables[t].cols.map(c => c[0]).filter(word)
			}));
	},

	// Writes one question to the log table. Returns its id, or '' when the log
	// is not available (the table not set up yet, say): logging never stops an
	// answer.
	async _log(question, reply) {
		const a = reply.audit || {};
		try {
			const res = await ai_log_add.run({ payload: this._payload({
				cust: a.cust || 0, question, status: a.status || '', answer: reply.text || '',
				sql: reply.sql || '', rows: Number(reply.rowCount) || 0, error: reply.error || '',
				ms: Number(a.ms) || 0, by: a.askedBy || 'unknown',
				audit: { steps: a.steps, sources: a.sources, method: a.method, chart: reply.chart, columns: reply.columns, kept: a.kept }
			}) });
			return String(((res || [])[0] || {}).id || '');
		} catch (e) {
			return '';
		}
	},

	// An error's own message, short enough for the audit.
	_short(e) {
		return String((e && e.message) || this._msg(e)).slice(0, 300);
	},

	// One AI call, retried when the service is busy (503/529 "overloaded" or a
	// 429 rate limit for a moment). Returns the reply text.
	async _ai(prompt) {
		const waits = [3000, 8000, 15000];
		for (let attempt = 0; ; attempt++) {
			try {
				return this._text(await AI_API.run({ prompt }));
			} catch (e) {
				const busy = /\b(503|529|429)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded|rate_limit/i.test(this._msg(e));
				if (!busy || attempt >= waits.length) throw e;
				await storeValue('aiBusy', 'The AI is busy, trying again…', false);
				await new Promise(r => setTimeout(r, waits[attempt]));
			}
		}
	},

	// A plain message for the chat instead of the raw provider error.
	_friendly(e) {
		const m = this._msg(e);
		if (/\b(503|529)\b|UNAVAILABLE|high demand|overloaded/i.test(m)) return 'The AI service is busy right now. Please try again in a minute.';
		if (/\b429\b|RESOURCE_EXHAUSTED|quota|rate_limit/i.test(m)) return 'The AI usage limit has been reached for now. Please try again in a minute.';
		if (/not allowed|may only read|SELECT query|one statement|Comments/i.test(m)) return 'The AI wrote a query this page does not allow. Try rephrasing the question.';
		if (/\b404\b|NOT_FOUND|not found for API version|is not supported|unknown model|invalid model/i.test(m)) return 'This AI model is not available on our API key. Pick another model in the AI_API query.';
		if (/credit balance|billing/i.test(m)) return 'The AI account has run out of credit. Top it up or switch the AI_API query to another provider.';
		if (/\b(401|403)\b|PERMISSION_DENIED|API key not valid|UNAUTHENTICATED/i.test(m)) return 'The AI API key was rejected. Check the AI datasource.';
		// Appsmith's server drops a request after about a minute and reports it
		// as a lost connection, so that is a timeout too.
		if (/timed out|statement timeout|canceling statement|could not connect to our servers/i.test(m)) return 'That question took too long to answer. Try narrowing it, for example to one year, one utility or one location.';
		if (/not set up/i.test(m)) return m;
		// Anything else: show the real error (shortened) so it can be fixed.
		return 'Something went wrong: ' + m.slice(0, 300);
	},

	// The tables the AI may query. run_ai_sql builds each one, already limited
	// to the picked customer, from UBM's reporting tables. label, source and
	// rules are for the audit under each answer (what the table is built from
	// and what it already does to the data); the AI sees about, cols and notes.
	// notes are the business rules from the topic notes in ask-ubm-reference/
	// (change them there first).
	_tables() {
		return {
			monthly_usage: {
				label: 'Monthly usage and cost',
				source: ['bill_management_v2.reports_customer_monthly_usage', 'bill_management_v2.locations (site details)'],
				rules: [
					'Usage is prorated to calendar months.',
					'Third-party supply: a Supply Only row shows 0 usage when the same location, utility and month has a delivery bill, so usage is counted once. Its cost is always counted.',
					'Peak kW is the highest metered demand on the bills for the month; a blank means no reading.',
					'A month counts as fully billed for an account once the account also has usage in an earlier and a later month.',
					"A supplier's usage is marked unreliable when it is under 80% of the electricity delivered to the same account that month."
				],
				about: 'Monthly usage and cost, prorated to calendar months. One row per location + account + meter + utility + month. Use it for usage, total cost, peak demand, load factor, supply price, trends, per-square-foot and weather questions.',
				cols: [
					['month', 'date', 'first day of the calendar month'],
					['utility', 'text', 'utility type in capitals, e.g. ELECTRIC, NATURALGAS, WATER'],
					['bill_type', 'text', 'e.g. Full Service, Distribution Only, Supply Only'],
					['location_id', 'integer', 'site id'],
					['location_name', 'text', 'site name'],
					['city', 'text', ''],
					['state', 'text', 'two-letter US state'],
					['building_type', 'text', 'e.g. Office, Retail, Warehouse'],
					['square_feet', 'numeric', 'site floor area'],
					['account', 'text', 'utility account number'],
					['meter', 'text', 'meter serial number'],
					['vendor', 'text', 'utility company name'],
					['consumption', 'numeric', "usage for the month, in consumption_unit, counted once: a Supply Only row shows 0 when the same location's delivery bill already carries that usage, but its cost is still in cost. So SUM(cost) / SUM(consumption) is the all-in rate"],
					['consumption_unit', 'text', 'unit of consumption, e.g. kWh, therms, gallons'],
					['supply_consumption', 'numeric', 'usage the supplier billed for, in consumption_unit; filled only on Supply Only rows. It is the same energy as consumption, so never add the two'],
					['supply_usage_ok', 'boolean', "filled only on Supply Only rows: false when the supplier's bill shows far less usage than was delivered, so cost over supply_consumption would overstate the price"],
					['full_month', 'boolean', 'true when the month is fully billed for this account; false for its first and newest months, which usually hold only part of the usage'],
					['peak_kw', 'numeric', 'highest metered electric demand for the month in kW; empty when there is no reading (and on Supply Only rows)'],
					['cost', 'numeric', 'total charges in US dollars'],
					['cdd', 'numeric', 'cooling degree days for the month'],
					['hdd', 'numeric', 'heating degree days for the month']
				],
				notes: [
					'Usage means SUM(consumption) grouped by utility and consumption_unit; cost, spend or "how much we paid" means SUM(cost).',
					'A rate ($ per kWh, per therm, all-in rate) is a ratio of totals, ROUND(SUM(cost) / NULLIF(SUM(consumption), 0), 4) per utility and unit, never an average of row rates.',
					"A rate by vendor is all-in only for Full Service bills: with third-party supply the supplier (Supply Only) has the supply cost and the delivery company (Distribution Only) only the delivery cost. For rates by vendor, group by vendor and bill_type too and return the cost and usage beside the rate; on Supply Only rows divide by supply_consumption (supply_usage_ok rows only), not consumption. An all-in rate across suppliers is by location, utility or overall.",
					"Supply price (supply cost per kWh, what the supplier charges) is SUM(cost) / NULLIF(SUM(supply_consumption), 0) over rows with bill_type = 'Supply Only' AND supply_usage_ok. Write it in two steps: WITH p AS (SELECT the groups, SUM(cost) FILTER (WHERE supply_usage_ok) AS supply_cost, SUM(supply_consumption) FILTER (WHERE supply_usage_ok) AS supply_kwh FROM monthly_usage WHERE bill_type = 'Supply Only' AND the utility AND the months (always a month range: the one asked for, else the default 12 months for prices given below) GROUP BY the groups), then SELECT from p WHERE supply_kwh > 0 the groups, both sums, the price and (SELECT COUNT(*) FROM p WHERE COALESCE(supply_kwh, 0) <= 0) AS no_reliable_price_count. Full Service bills do not separate supply, so they have no supply price: leave them out and never use their all-in rate in its place.",
					'Total cost includes every utility on the bills (electric, gas, water, sewer, waste and any other); leave none out unless the question names utilities.',
					'Electricity usage is energy (kWh); demand is peak_kw (kW). Give demand only when the question asks for demand, kW, peak or load factor. Demand is a peak: take MAX(peak_kw), never SUM or AVG across months, meters or bill types. A site can have several accounts, each with its own peak, so show demand per account (location_name and account) unless the question asks for site totals; a highest reading for a site is the highest of its accounts, not their sum.',
					"Load factor is per account and month: SUM(consumption) / NULLIF(MAX(peak_kw) * 24 * days in the month, 0), as a percentage, with days in the month = EXTRACT(DAY FROM (month + INTERVAL '1 month' - INTERVAL '1 day')). Return the kWh and peak kW beside it. Leave out months with no peak_kw and rows where full_month is false: part of a month's usage against a whole month's hours gives a falsely low load factor.",
					'Degree days (cdd, hdd) describe a site and month, and every meter row repeats them: take one value per location and month (MAX), never a SUM across meters or accounts; across several sites, average those site values.',
					'"Electricity" or "power" is UPPER(utility) = \'ELECTRIC\'; "gas" is UPPER(utility) = \'NATURALGAS\'. Site, building, facility, store or property means location; utility company, provider or supplier means vendor; delivery vs supply means bill_type.'
				]
			},
			line_items: {
				label: 'Bill line items',
				source: ['bill_management_v2.analytics_billing_line_items'],
				rules: [
					'Processed bills only (bills still in the workflow are left out).',
					"Historical (back-loaded) bills are left out: they repeat charges already on other bills.",
					'Not every bill has its lines broken out, so totals here can be lower than total cost.'
				],
				about: 'Every line on every processed bill. One row per bill line. Use it for kinds of charges (supply, delivery, demand, taxes, fees, late fees, penalties), individual bills, rates and invoice dates. Dated by invoice, so its months do not match monthly_usage month by month. Not every bill has its lines broken out (older bills especially), so never use it for total cost; use it to split costs into kinds of charge (the written answer mentions that only bills with line detail are covered; do not add a note column for it).',
				cols: [
					['bill_id', 'integer', 'UBM bill id'],
					['invoice_date', 'timestamp', 'bill statement date (midnight)'],
					['invoice_month', 'date', 'first day of the invoice month'],
					['utility', 'text', 'utility type in capitals, e.g. ELECTRIC'],
					['vendor', 'text', 'utility company name'],
					['location_id', 'integer', 'site id'],
					['location_name', 'text', 'site name'],
					['account', 'text', 'utility account number'],
					['category', 'text', "charge group; 'Usage Information' lines are meter readings (e.g. demand kW) with charge 0"],
					['charge_code', 'text', "standard code, e.g. LATEFEE (late fee; a negative charge is a refunded late fee), OTH_PENALTY (penalty)"],
					['description', 'text', 'line name as printed on the bill'],
					['quantity', 'numeric', 'billed quantity, in unit (may be empty)'],
					['unit', 'text', 'unit of quantity, e.g. KWH, KW, THERM'],
					['charge', 'numeric', 'amount in US dollars']
				],
				notes: [
					"Supply, delivery, distribution, taxes, fees and other kinds of charge are the bill's own categories: group or filter by category, matched case-insensitively against the company's categories listed below, not by charge_code.",
					"Usage Information lines are readings, not charges (charge 0): leave them out of dollar totals. Peak demand comes from peak_kw in monthly_usage. Only when the question asks for demand as printed on particular bills, or by invoice date, read lines with UPPER(unit) = 'KW' here, meter readings first: COALESCE(MAX(quantity) FILTER (WHERE UPPER(category) = 'USAGE INFORMATION'), MAX(quantity)) per account or location (and month if asked). Charge lines' kW can be mis-keyed (millions of kW), so they count only where a location has no readings; never filter the category in WHERE. Demand charges are dollar lines in a demand category.",
					"Late fees are charge_code = 'LATEFEE' only, refunds (negative charges) netted off. Penalties (charge_code = 'OTH_PENALTY') are separate: include them only when the question asks about penalties.",
					'Never add quantities across different units (kWh and kW are different things).'
				]
			},
			late_bills: {
				label: 'Late bills',
				source: ['bill_management_v2.reports_new_virtual_accounts', 'latest bill per service from analytics_bills_items, bill_metas, bill_items and bill_records', 'bill_management_v2.locations (building type)'],
				rules: [
					'Open or Unknown services that have a billing account.',
					'Days late = business days (Mon–Fri) since the expected bill date.',
					"Late = the expected date has passed and the latest bill is from the last 6 months (UBM's Late Bills rule)."
				],
				about: "Bills still to arrive, the same data as UBM's Late Bills report. One row per open service (account + meter + utility) with its latest bill and when the next one was expected. Count DISTINCT billing_account WHERE is_late for the number of late accounts, as the report does.",
				cols: [
					['billing_account', 'text', 'utility billing account number'],
					['service_account', 'text', 'service account id'],
					['meter', 'text', 'meter id'],
					['utility', 'text', 'utility type in capitals'],
					['vendor', 'text', 'utility company name'],
					['location_id', 'integer', 'site id'],
					['location_name', 'text', 'site name'],
					['building_type', 'text', ''],
					['account_status', 'text', 'Open or Unknown'],
					['last_bill_date', 'date', 'statement date of the latest bill received'],
					['last_bill_type', 'text', 'live, historical, setup or special'],
					['last_due_date', 'date', 'due date of the latest bill'],
					['days_of_service', 'integer', 'days covered by the latest bill'],
					['expected_bill_date', 'date', 'when the next bill was expected'],
					['days_late', 'integer', 'business days since the expected date; 0 or less when not yet due'],
					['is_late', 'boolean', "late by UBM's rule: expected date reached and latest bill within the last 6 months"]
				],
				notes: [
					"Late, overdue or missing bills means WHERE is_late. Services with status Open and Unknown both count, as in UBM's Late Bills report.",
					'An account with several meters has several rows: the number of late accounts is COUNT(DISTINCT billing_account), not a row count.',
					'days_late is business days once overdue, not calendar days.',
					"A service with no bill for more than 6 months has stopped billing and is not late. For \"stopped billing\" questions use last_bill_date < CURRENT_DATE - INTERVAL '6 months', one row per billing_account, and sort the longest-stopped first.",
					'Due soon or expected next week: a range on expected_bill_date with NOT is_late.'
				]
			},
			bill_errors: {
				label: 'Bill errors',
				source: ['bill_management_v2.bill_errors', 'bill_records', 'bill_validation_definitions (error names)', 'providers_pretty_name and customers_vendors_pretty_name (vendor names)'],
				rules: [
					'Errors raised in the last 24 months.',
					'Current bills only: errors on deleted or replaced bills are left out.'
				],
				about: "Validation errors UBM raised on this company's current bills in the last 2 years (the Error Explorer's data; errors on deleted or replaced bills are left out). One row per error; a bill can have many. Use it for bill errors: which accounts or vendors have most, common error types, open vs resolved. An error type is code + error_name (one code can mean different checks). Count errors with COUNT(*) and affected bills with COUNT(DISTINCT bill_ref). It is large: always aggregate and filter dates with ranges on raised_at. For bill ids or locations, join error_bills ON error_bills.bill_ref = bill_errors.bill_ref.",
				cols: [
					['error_id', 'integer', 'error id'],
					['code', 'integer', 'validation check code, e.g. 3004'],
					['error_name', 'text', 'what the check found, e.g. Duplicate bill'],
					['category', 'text', 'the component that raised it, e.g. Bill Validator, Bill Analyser'],
					['severity', 'integer', '10 to 80, higher is more serious; there are no official labels, show the number'],
					['stage', 'text', 'processing stage the check belongs to, e.g. integrity_check, data_audit_1'],
					['status', 'text', 'open or resolved'],
					['raised_at', 'timestamp', 'when the error was raised'],
					['bill_ref', 'integer', 'bill the error is on; count affected bills with it, join error_bills with it'],
					['invoice_date', 'timestamp', 'statement date of the bill'],
					['vendor', 'text', 'utility company name'],
					['account', 'text', 'utility account number'],
					['utility', 'text', 'utility type in capitals (may be empty)'],
					['meter', 'text', 'meter serial (may be empty)'],
					['message', 'text', 'the error message, with specifics such as amounts or day counts']
				],
				notes: [
					"\"How many errors\" counts open and resolved errors together, and also returns how many are open (COUNT(*) FILTER (WHERE LOWER(status) = 'open')) in its own column. Open, unresolved or outstanding means status open; fixed, cleared or resolved means status resolved.",
					'Show severity as its number (higher is more serious); never invent labels such as "critical". For "serious" or "high severity" use a severity threshold and say which.',
					"Show a stage in plain words: COALESCE(INITCAP(REPLACE(stage, '_', ' ')), 'Not recorded'), e.g. Data Audit 1.",
					'An error type is code and error_name together: group by both.',
					'The table already holds only the last 24 months: add a raised_at filter only when the question names a period, never one for the 24 months themselves. Errors older than that are not in the table: say so instead of answering for them.'
				]
			},
			error_bills: {
				label: 'Bills with errors',
				source: ['bills in Bill errors', 'bill_metas_bill_records (UBM bill id)', 'bill_items_virtual_accounts and locations (location)'],
				rules: [
					"Each bill's location is the first one its lines map to, so location totals are close but not exact."
				],
				about: 'One row per bill that has errors in bill_errors, with its UBM bill id and location. Join to bill_errors on bill_ref; use it only when the question needs bill ids or locations. Each bill has one location (the first its lines map to), so location totals are close but not exact. To rank individual bills, group by bill_ref (always filled) and show bill_id beside it.',
				cols: [
					['bill_ref', 'integer', 'matches bill_errors.bill_ref'],
					['bill_id', 'integer', 'UBM bill id'],
					['location_id', 'integer', 'site id (may be empty)'],
					['location_name', 'text', 'site name (may be empty)']
				]
			},
			account_rates: {
				label: 'Rates on bills',
				source: ['bill_management_v2.bill_items (rate code)', 'bill_metas, bill_records', 'bill_items_virtual_accounts and locations (location)', 'providers_pretty_name and customers_vendors_pretty_name (vendor names)'],
				rules: [
					'The rate is the one printed on each bill; punctuation is evened out so spellings of one rate group together.',
					"Long rate names are cut short on many bills, so one rate can still appear under two names.",
					"Suppliers' bills carry the supplier's name, not a rate."
				],
				about: "The utility rate (rate class, tariff, schedule) printed on each bill. One row per bill + service + location. Use it for which rate an account is on, how many accounts are on each rate, and accounts whose rate changed. It has no usage, cost or tariff prices: what another rate would cost comes from rate_options.",
				cols: [
					['bill_id', 'integer', 'UBM bill id'],
					['invoice_date', 'timestamp', 'bill statement date (midnight)'],
					['invoice_month', 'date', 'first day of the invoice month'],
					['utility', 'text', 'utility type in capitals, e.g. ELECTRIC'],
					['bill_type', 'text', 'Full Service, Distribution Only or Supply Only'],
					['vendor', 'text', 'utility company name'],
					['location_id', 'integer', 'site id (may be empty)'],
					['location_name', 'text', 'site name (may be empty)'],
					['account', 'text', 'utility account number, the same as monthly_usage.account'],
					['meter', 'text', 'meter serial (may be empty)'],
					['rate', 'text', 'rate name in capitals with punctuation replaced by spaces, e.g. GENERAL SERVICE SCHEDULE G; group and filter by this'],
					['rate_code', 'text', 'the rate exactly as printed, for display']
				],
				notes: [
					"Leave out supplier rows (bill_type = 'Supply Only', written bill_type IS DISTINCT FROM 'Supply Only' so empty ones stay) unless the question is about suppliers: there rate holds the supplier's name.",
					"The same rate name at two utilities is two different rates: always group by vendor and rate together.",
					"Names are often cut at about 32 characters: match a rate the question names with a short distinctive part (rate ILIKE '%LARGE GENERAL SERVICE%'), not the whole name. Never merge or guess rates beyond that.",
					'An account\'s current rate is the one on its newest bill: SELECT DISTINCT ON (account, location_id, utility) ... ORDER BY account, location_id, utility, invoice_date DESC, rate, over rows where rate is filled. Never add meter to it unless the question asks about meters: an account with two meters would be counted and its usage added twice. Count accounts with COUNT(DISTINCT account).',
					'To put usage, cost or demand beside a rate, first reduce account_rates to one row per account, location_id and utility in a WITH step (the current rate) and join it to monthly_usage on all three, without meter. Never join the tables row by row: every bill would repeat the usage. Do not join on vendor, which is spelled differently in the two tables.',
					'Cost per kWh by rate is the all-in rate: for the accounts on the rate, SUM(cost) / NULLIF(SUM(consumption), 0) over ALL their monthly_usage rows. Never filter monthly_usage by bill_type here: delivery and supply are separate rows of the same account, and consumption already counts the usage once. The rule about rates by vendor does not apply, because the cost is grouped by account, not by the vendor of each bill.'
				]
			},
			rate_options: {
				label: 'Rate prices from Rate Class Analysis',
				source: ['ubm_app.rate_options (saved by each Rate Class Analysis run, priced with Arcadia tariffs)'],
				rules: [
					"Each account's own billed months (up to 12) are priced on every rate its utility publishes, using the account's monthly kWh and peak kW.",
					'Per account it keeps the 10 cheapest rates that can be compared with the bill, plus the utility\'s standard offer.',
					'comparable is false where the standard rate prices under 0.4 or over 2.5 times the bill: the two cover different charges, as Rate Class Analysis warns.',
					'Only accounts that have been run on the Rate Class Analysis page are included, priced as of that run.'
				],
				about: "What each electric account would have cost on other utility rates (tariffs), from Arcadia tariff prices worked out on the Rate Class Analysis page. One row per account + rate. Use it for which rate would be cheaper, savings from switching rate, and what an account would pay on a named rate. Only accounts run on that page are here.",
				cols: [
					['location_name', 'text', 'site name, as in monthly_usage'],
					['account', 'text', 'utility account number as printed'],
					['account_key', 'text', 'the account number with only its digits; join to other tables on REGEXP_REPLACE(account, \'[^0-9]\', \'\', \'g\') = account_key'],
					['vendor', 'text', 'utility that bills the account'],
					['bill_types', 'text', 'bill types the account has, e.g. Distribution Only, Supply Only'],
					['has_supply', 'boolean', 'true when a supplier bills the energy separately'],
					['period_from', 'date', 'first billed month priced'],
					['period_to', 'date', 'last billed month priced'],
					['months', 'integer', 'number of billed months priced'],
					['annual_kwh', 'numeric', 'kWh over those months'],
					['peak_kw', 'numeric', 'highest monthly kW over those months'],
					['billed_cost', 'numeric', 'what the account was actually billed over those months, $'],
					['run_status', 'text', 'result for the account: OK, No saving, Utility supply, Demand data unreliable or No comparable rate'],
					['demand_suspect', 'boolean', 'true when kW readings are missing or implausible, so demand charges and savings are unreliable'],
					['utility', 'text', 'utility that publishes the rate'],
					['tariff_code', 'text', 'rate code, e.g. GL'],
					['tariff_name', 'text', 'rate name, e.g. General Service - Large'],
					['is_tou', 'boolean', 'time-of-use rate'],
					['is_estimate', 'boolean', 'time-of-use or hourly rate priced on a standard daily profile, so an estimate'],
					['modeled_cost', 'numeric', 'what the same months would have cost on this rate, $'],
					['modeled_energy', 'numeric', 'the energy (kWh) part of modeled_cost, $'],
					['modeled_demand', 'numeric', 'the demand (kW) part of modeled_cost, $'],
					['modeled_other', 'numeric', 'fixed and other charges in modeled_cost, $'],
					['saving', 'numeric', 'billed_cost - modeled_cost, $; positive means the rate is cheaper'],
					['saving_pct', 'numeric', 'saving as a % of billed_cost'],
					['rate_rank', 'integer', '1 = the cheapest rate for the account'],
					['is_best', 'boolean', 'the recommended rate: cheapest, cheaper than the bill, and demand data reliable'],
					['is_standard_offer', 'boolean', "the utility's standard rate for the account, the usual comparison basis"],
					['priced_at', 'date', 'when the prices were worked out'],
					['comparable', 'boolean', 'false when the bill and the rates cover different charges (e.g. a delivery-only bill against rates that include the energy), so no saving can be given for the account']
				],
				notes: [
					'Use only rows where comparable is true for savings, cheapest or recommended rates and totals. When a named site or account has only rows where it is false, return those rows with comparable so the answer can say why no saving is given; never present their saving as a real saving or loss.',
					'The cheapest rate for an account is rate_rank = 1; the recommended switch is is_best. Never add savings of different rates of one account: an account can only be on one rate.',
					"A portfolio saving adds one rate per account (its is_best row), and leaves out accounts where demand_suspect is true.",
					'Match a rate the question names on tariff_code or tariff_name with ILIKE, e.g. tariff_name ILIKE \'%large%\' or UPPER(tariff_code) = \'GL\'.',
					'To show the rate an account is on now beside these prices, reduce account_rates to the current rate (see its rules) and join on REGEXP_REPLACE(account_rates.account, \'[^0-9]\', \'\', \'g\') = rate_options.account_key; usage, cost and demand already sit on rate_options, so it rarely needs monthly_usage.',
					'Always return billed_cost, modeled_cost and saving with tariff_name, and is_estimate when a time-of-use rate is shown.'
				]
			}
		};
	},

	_sqlPrompt(question, history) {
		const f = appsmith.store.aiFacts || {};
		const tables = this._tables();
		const described = Object.keys(tables).map(name =>
			`${name}: ${tables[name].about}\n` +
			tables[name].cols.map(c => `- ${c[0]} (${c[1]})${c[2] ? ': ' + c[2] : ''}`).join('\n') +
			((tables[name].notes || []).length ? `\nRules for ${name}:\n` + tables[name].notes.map(n => '* ' + n).join('\n') : '')
		).join('\n\n');
		const earlier = (history || []).length
			? `Earlier questions in this chat (the new question may follow on from them):\n${history.map(h => '- ' + h).join('\n')}\n\n`
			: '';
		// Newest fully billed month, and the first of the 12 months ending there.
		const full = /^\d{4}-\d{2}$/.test(f.last_full_month || '') ? f.last_full_month : '';
		const yearStart = full ? new Date(Date.UTC(Number(full.slice(0, 4)), Number(full.slice(5)) - 12, 1)).toISOString().slice(0, 10) : '';
		// An account with no bill in the 6 months to then is taken as closed.
		const activeFrom = full ? new Date(Date.UTC(Number(full.slice(0, 4)), Number(full.slice(5)) - 6, 1)).toISOString().slice(0, 10) : '';
		const fullRule = full
			? `\nThe latest fully billed month is ${full}; later months are still being billed. "Latest month", "latest full month", "last month with data" and "current" usage or demand mean month = '${full}-01'. Any price or rate in dollars per unit (supply price, all-in rate, cost per kWh, by site, vendor or rate) when the question names no period MUST be limited to month >= '${yearStart}' AND month <= '${full}-01', never all months; a load factor question that names no period covers month = '${full}-01'. Which accounts are on a rate now, and how many, counts only accounts whose newest bill in account_rates has invoice_date >= '${activeFrom}'; older ones are closed or no longer billed.`
			: '';
		return `You write one PostgreSQL query that answers a question about one company's utility bills.

There are exactly ${Object.keys(tables).length} tables, each already limited to this company:

${described}

What this company's data holds: months ${f.first_month || '?'} to ${f.last_month || '?'}, ${f.locations || '?'} locations, utilities (with units): ${f.utility_units || 'unknown'}. Charge categories on its bills: ${f.charge_categories || 'unknown'}.
Today is ${new Date().toISOString().slice(0, 10)}. "This year" and "last year" mean calendar years. "Last 12 months" means the 12 full months before the current month, leaving out the current, part-billed month. A fiscal year is taken as the calendar year unless the question says which month it starts.${fullRule}
The user is this company: "my", "our", "we" and "us" in the question mean this company's data.

Rules:
- Return only the SQL, with no explanation and no markdown.
- One statement: SELECT, or WITH ... SELECT. Read only the tables above; they can be joined on location_id (bill_errors to error_bills on bill_ref; account_rates to monthly_usage on account, location_id and utility, after reducing it to one row per account). No semicolon, no comments.
- Pick the table that fits the question. Total cost, usage, peak demand, load factor and supply price come from monthly_usage; which rate or tariff an account is on comes from account_rates; what another rate would cost, and savings from switching rate, come from rate_options; breakdowns of a bill's charges come from line_items; late or missing bills come from late_bills; bill errors and validation problems come from bill_errors.
- Compare text values case-insensitively (UPPER(col) = 'KWH'): units, utilities, names and categories vary in case and spelling.
- A full name of a site, vendor or account in the question (Site 95, account A410603u731) is matched whole: UPPER(location_name) = UPPER('Site 95'), never ILIKE '%site 95%', which also finds Site 950. Use ILIKE '%...%' only for part of a name (ILIKE '%cherry creek%').
- A site named by a number (store 331, location 331, site 95) may be stored as the whole phrase or as the number alone, so match both: UPPER(location_name) IN (UPPER('Store 331'), '331'). Never compare a site number to location_id, which is an internal id the user never sees.
- Never add consumption or quantities across different utilities or units: group by the utility and unit whenever you sum them. Dollars can be added across utilities.
- For anything per square foot, use only sites with square_feet of at least 500 (smaller values are placeholders), and return how many sites were left out in a separate column.
- Filter dates with ranges, e.g. invoice_date >= '2025-01-01' AND invoice_date < '2026-01-01', never EXTRACT or a cast on the column inside WHERE; it keeps the query fast on large customers.
- Round dollars to 2 decimals and consumption to whole numbers. Divide with NULLIF(..., 0) so an empty total gives an empty value, not an error.
- Each row of the result is one kind of thing: never mix, for example, vendor totals and account rows in one result.
- Name every output column in readable snake_case.
- Sort the result sensibly and return at most 100 rows (LIMIT 100), except a result with one row per month (a monthly trend): it ends with LIMIT 200, never LIMIT 100, so no month is cut off. When the question asks for a top N, return exactly N rows. When sorting by a number, add NULLS LAST, and for a top or bottom N leave out rows where that number is empty.
- Results by month or year are sorted oldest first (ORDER BY month).
- A list that is not a top N and could run past 100 rows also returns COUNT(*) OVER () AS total_count, so the answer can say how many there are in all.
- Give a grouping value that can be empty a label: COALESCE(vendor, 'Not recorded').
- If the tables cannot answer the question, return exactly: SELECT 'not available in this data' AS answer

${earlier}Question: ${question}`;
	},

	_fixPrompt(question, sql, error) {
		return `${this._sqlPrompt(question, [])}

Your previous query was:
${sql}

It failed with: ${error}
Return a corrected query only.`;
	},

	// The summary step also picks the chart and describes the method for the
	// audit, so neither costs an extra AI call. The chart is drawn from the
	// database rows; the AI only names the columns.
	_explainPrompt(question, sql, rows) {
		const sample = JSON.stringify(rows.slice(0, 200));
		const cols = rows.length ? Object.keys(rows[0]).join(', ') : '(none)';
		// A period that runs past the company's data (the last 12 months when
		// bills stop in February, say) must not read as a full period.
		const f = appsmith.store.aiFacts || {};
		const monthName = ym => {
			const d = new Date(String(ym).slice(0, 7) + '-01T00:00:00Z');
			return isNaN(d) ? String(ym) : d.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
		};
		const coverage = f.first_month && f.last_month
			? `This company's monthly usage and cost data covers ${monthName(f.first_month)} to ${monthName(f.last_month)}. If the SQL reads monthly_usage and the period asked about starts before or ends after those months, say which months the figures actually cover (for example "your data runs to ${monthName(f.last_month)}, so this covers <first month asked> to ${monthName(f.last_month)}") instead of naming the whole period as if it were complete.`
			: '';
		const billing = f.last_full_month && f.last_full_month < f.last_month
			? ` Months after ${monthName(f.last_full_month)} are still being billed: if the SQL reads monthly_usage and its usage or cost totals include any of them, say those months are not complete yet.`
			: '';
		// Demo data that stops months ago makes every account look stopped.
		const ended = f.last_month ? new Date(String(f.last_month).slice(0, 7) + '-01T00:00:00Z') : null;
		const stale = ended && !isNaN(ended) && (Date.now() - ended) / 864e5 > 183
			? ` This company's bill data ends in ${monthName(f.last_month)}, more than 6 months ago. If the SQL reads late_bills about stopped or missing bills, say that the bill data itself ends around then, so the result may reflect the data ending rather than accounts that stopped.`
			: '';
		return `You are a utility-billing analyst. Reply with JSON only (no markdown), in this shape:
{"answer": "...", "chart": null, "method": {"filters": ["..."], "calculation": "..."}}
or
{"answer": "...", "chart": {"type": "bar", "x": "column", "y": ["column"], "series": null, "title": "...", "y_label": "..."}, "method": {"filters": ["..."], "calculation": "..."}}

answer: 1 to 3 short sentences answering the question, using only the result below. The user is the company the data belongs to: speak to them about their own data ("your cost", "your locations"), never "this customer" or "the company". State units and use $ for costs. Write months and dates in words, for example "February 2026" or "1 October 2025", never 2026-02. Do not invent numbers. If the result is empty, say no matching data was found. The result is shown to the user as a table and chart under your answer, so do not mention rows, queries, SQL or how much of the result you were given. If the SQL reads line_items, end with a short note that the figures cover bills with line-item detail, which may not include every bill. If the question asks about a fiscal year without saying which month it starts, say the figures use calendar years. If the result has a total_count column larger than the rows given, say how many there are in all and describe only what the rows show, not the whole set. If the answer is a price, a rate in dollars per unit or a load factor, say which months it covers. If the result has a no_reliable_price_count above 0, say that many were left out because their supplier bills do not show all the usage. If the SQL reads rate_options: the costs are for the billed months priced (say which months), for a row where comparable is false say the bill and the rates cover different charges (for example a delivery-only bill against rates that include the energy) so no saving can be given, and do not quote its saving, a time-of-use rate (is_estimate true) is an estimate, and if the result is empty say that no rate prices have been worked out for these accounts yet and that running them on the Rate Class Analysis page adds them. ${coverage}${billing}${stale}

chart: how to plot the result, or null when a chart adds nothing (one row, a single value, text answers).
- Use only these result columns: ${cols}
- type "bar" for rankings and comparisons between categories; "line" for trends over time (x is the month or date column).
- x: the category or month column. y: one or more numeric columns measured in the same unit; never put dollars and usage on one chart, pick the one the question is about.
- series: when the result is long form (for example month, utility, value), the column whose values become separate bars or lines, with exactly one y column. Otherwise null.
- title: a short chart title that describes exactly what the result holds (say "top 10" only if it has 10 rows). y_label: the unit, for example "$", "kWh" or "therms".
- Each x value (each x and series pair when there is a series) must appear in only one row. If the result mixes groupings, for example vendor totals and account rows, use chart null.

method: how the SQL below produced the result, for someone checking the numbers by hand. Describe only what the SQL does, in plain words, without SQL syntax or table names.
- filters: every condition that limits the rows, one per item, with its exact values and dates, for example "Utility is ELECTRIC" or "Invoice date from 2025-01-01 up to, not including, 2026-01-01". Leave out the company limit (applied automatically). Use [] when there are none.
- calculation: one or two sentences on what is added up, counted, averaged or divided, what it is grouped by, how it is sorted and how many rows are kept.

Question: ${question}
SQL that was run: ${sql}
Result (${rows.length} rows${rows.length > 100 ? ', first 100 given here' : ''}): ${sample}`;
	},

	// The summary reply is JSON; fall back to treating it all as the answer.
	_parseAnswer(text) {
		const t = String(text || '').replace(/```(?:json)?/gi, '').trim();
		const start = t.indexOf('{');
		const end = t.lastIndexOf('}');
		if (start >= 0 && end > start) {
			try {
				const o = JSON.parse(t.slice(start, end + 1));
				if (o && typeof o.answer === 'string') return { answer: o.answer.trim(), chart: o.chart || null, method: this._checkMethod(o.method) };
			} catch (e) { /* not JSON: use the text as it is */ }
		}
		return { answer: t, chart: null, method: null };
	},

	// Keep the method only as short plain text: it is shown and logged as is.
	_checkMethod(m) {
		if (!m || typeof m !== 'object') return null;
		const filters = (Array.isArray(m.filters) ? m.filters : [])
			.filter(f => typeof f === 'string' && f.trim())
			.slice(0, 15)
			.map(f => f.trim().slice(0, 200));
		const calculation = typeof m.calculation === 'string' ? m.calculation.trim().slice(0, 600) : '';
		return filters.length || calculation ? { filters, calculation } : null;
	},

	// Keep the chart only if it names real columns with numbers in them.
	_checkChart(chart, columns, rows) {
		if (!chart || typeof chart !== 'object' || rows.length < 2) return null;
		const has = c => columns.includes(c);
		const numeric = c => rows.slice(0, 20).some(r => r[c] != null && r[c] !== '' && !isNaN(Number(r[c])));
		const type = chart.type === 'line' ? 'line' : 'bar';
		const y = (Array.isArray(chart.y) ? chart.y : [chart.y]).filter(c => has(c) && numeric(c));
		const series = chart.series && has(chart.series) && chart.series !== chart.x ? chart.series : null;
		if (!has(chart.x) || !y.length) return null;
		// A label on more than one row (vendor totals next to account rows, say)
		// has no single value to draw: neither the last row nor the sum is safe.
		const seen = new Set();
		for (const r of rows) {
			const k = String(r[chart.x]) + '\u0000' + (series ? String(r[series]) : '');
			if (seen.has(k)) return null;
			seen.add(k);
		}
		return {
			type, x: chart.x, y: series ? [y[0]] : y, series,
			title: String(chart.title || '').slice(0, 120),
			y_label: String(chart.y_label || '').slice(0, 30)
		};
	},

	// The AI datasource's response shape differs by provider and version, so
	// pull the text out of whichever shape comes back. Walks the response with a
	// local stack: a method calling itself reads as a cycle to Appsmith.
	_text(res) {
		const out = [];
		const stack = [res];
		while (stack.length) {
			const r = stack.pop();
			if (r == null) continue;
			if (typeof r === 'string') { out.push(r); continue; }
			if (typeof r !== 'object') continue;
			if (Array.isArray(r)) { for (let i = r.length - 1; i >= 0; i--) stack.push(r[i]); continue; }
			const c = r.candidates && r.candidates[0] && r.candidates[0].content;
			if (c && Array.isArray(c.parts)) { out.push(c.parts.map(p => p.text || '').join('')); continue; }
			const ch = r.choices && r.choices[0];
			if (ch) { out.push((ch.message && ch.message.content) || ch.text || ''); continue; }
			const k = ['response', 'text', 'content', 'output', 'data', 'parts', 'message'].find(x => r[x] != null);
			if (k) stack.push(r[k]);
		}
		return out.join('');
	},

	// Drop any prose before the SQL, keeping opening brackets that belong to it:
	// "(SELECT ... LIMIT 10) UNION ALL (SELECT ...)" must keep its first "(".
	_cleanSql(text) {
		let s = String(text || '').replace(/```(?:sql)?/gi, '').trim();
		const m = s.match(/[(\s]*\b(with|select)\b/i);
		if (m && m.index > 0) s = s.slice(m.index);
		return s.replace(/;\s*$/, '').trim();
	},

	// Runs a checked query. rate_options lives in the app database, not the UBM
	// one the query runs on, so when the query reads it the customer's saved
	// rate prices are loaded and passed in as JSON (single quotes doubled, as the
	// query places them inside a quoted literal).
	async _runSql(sql, cust) {
		const bare = String(sql || '').toLowerCase().replace(/'(?:[^']|'')*'/g, "''");
		let rates = '[]';
		if (/\brate_options\b/.test(bare)) {
			const got = await ai_rate_options.run({ cust });
			const v = ((Array.isArray(got) ? got : [])[0] || {}).rates;
			rates = typeof v === 'string' ? v : JSON.stringify(v || []);
		}
		return run_ai_sql.run({ sql, cust, rates: rates.split("'").join("''") });
	},

	// The guard for AI-written SQL. The database login is read-only and the
	// tables are pre-filtered to the customer; this keeps the query to those
	// tables and to a single read statement.
	_checkSql(sql) {
		const s = String(sql || '').toLowerCase();
		if (!/^[(\s]*(select|with)\b/.test(s)) throw new Error('The AI did not return a SELECT query.');
		// Text that could hide part of the query from the checks below:
		// backslashes, E'' and U&'' strings, and dollar quoting.
		if (s.includes('\\')) throw new Error('Dollar quoting, E\'\' strings and backslashes are not allowed in the query.');
		let inQuote = false;
		for (let i = 0; i < s.length; i++) {
			if (s[i] !== "'") continue;
			if (inQuote && s[i + 1] === "'") { i++; continue; }
			if (!inQuote && /(^|[^\w])(e|u&)$/.test(s.slice(0, i))) throw new Error('Dollar quoting, E\'\' strings and backslashes are not allowed in the query.');
			inQuote = !inQuote;
		}
		// The rest is checked with quoted values blanked, so a filter such as
		// ILIKE '%set up%' is not read as SQL.
		const bare = s.replace(/'(?:[^']|'')*'/g, "''");
		if (bare.includes('$')) throw new Error('Dollar quoting, E\'\' strings and backslashes are not allowed in the query.');
		// Brackets must balance: the query is wrapped in a subquery, and a stray
		// ")" ends that early.
		let depth = 0;
		for (const ch of bare) {
			if (ch === '(') depth++;
			else if (ch === ')' && --depth < 0) break;
		}
		if (depth !== 0) throw new Error('The query has unbalanced brackets.');
		if (bare.includes(';')) throw new Error('Only one statement is allowed.');
		if (/--|\/\*|\{\{|\}\}/.test(s)) throw new Error('Comments are not allowed in the query.');
		// Writes, settings, and functions that read other tables or run SQL given
		// as text.
		const banned = bare.match(/\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|copy|call|do|execute|prepare|listen|notify|vacuum|lock|into|set|reset|table|only)\b|pg_|dblink|lo_\w+|current_setting|set_config|_to_xml|xmlschema|regclass|regproc|regnamespace|regtype/);
		if (banned) throw new Error(`"${banned[0]}" is not allowed in the query.`);
		const tables = this._tables();
		const allowed = new Set(Object.keys(tables).concat(['lateral']));
		// Column names too: EXTRACT(YEAR FROM month) and the like read as FROM.
		Object.keys(tables).forEach(t => tables[t].cols.forEach(c => allowed.add(c[0])));
		// The query's own WITH steps, with or without a column list.
		for (const m of bare.matchAll(/(\w+)\s*(?:\([\w\s,]*\))?\s+as\s+(?:not\s+)?(?:materialized\s+)?\(/g)) allowed.add(m[1]);
		const functions = new Set(['unnest', 'generate_series']);
		const check = (name, call) => {
			const t = name.replace(/"/g, '');
			if (t === 'lateral' || /^\d+$/.test(t)) return;
			if (call ? !functions.has(t) : !allowed.has(t)) throw new Error(`The query may only read the Ask UBM tables, not "${t}".`);
		};
		for (const m of bare.matchAll(/\bjoin\s+(?:lateral\s+)?("?[\w.]+"?)\s*(\()?/g)) check(m[1], m[2]);
		// Every item of every FROM list, so a comma join (FROM a, b) is checked
		// like a JOIN. Nested brackets are skipped here: their own FROMs are
		// found by this same loop.
		for (const m of bare.matchAll(/\bfrom\b/g)) {
			if (/\bdistinct\s+$/.test(bare.slice(0, m.index))) continue;
			let list = '';
			let level = 0;
			for (const ch of bare.slice(m.index + 4)) {
				if (ch === '(') { if (level++ === 0) list += '('; }
				else if (ch === ')') { if (--level < 0) break; if (level === 0) list += ')'; }
				else if (level === 0) list += ch;
			}
			list = list.split(/\b(?:where|group|order|limit|offset|having|union|intersect|except|window|fetch|for|on|using|join|inner|left|right|full|cross|natural)\b/)[0];
			for (const item of list.split(',')) {
				const t = item.trim().match(/^(?:lateral\s+)?("?[\w.]+"?)\s*(\()?/);
				if (t) check(t[1], t[2]);
			}
		}
	},

	// Everything the failed call says about itself: Appsmith may put the
	// provider's error in the message, the response data or nested fields.
	_msg(e) {
		if (e == null) return 'Unknown error';
		if (typeof e !== 'object') return String(e);
		const parts = [e.message, e.responseMeta && e.responseMeta.error && e.responseMeta.error.message];
		try { parts.push(JSON.stringify(e)); } catch (x) { /* circular: skip */ }
		return parts.filter(Boolean).join(' | ') || 'Unknown error';
	}
}
