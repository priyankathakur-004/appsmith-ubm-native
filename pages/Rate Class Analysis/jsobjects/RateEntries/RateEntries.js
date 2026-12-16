export default {
	// =====================================================================
	// Figures entered by hand for months UBM has no bill, or only part of one.
	//
	// They live in ubm_app.rate_entered_months on UBM_Appsmith_DB and never go to
	// UBM. They are laid into the monthly rows before accounts are assembled, so
	// the account list, the pricing and the workbook all work from the same months.
	//
	// The one rule: an entered figure only fills a blank. Anything UBM billed wins,
	// including a bill that arrives after the figure was typed in.
	// =====================================================================

	// Field name here and in the widget -> column on the usage rows and the table.
	_FIELDS: {
		kwh: "kwh",
		kw: "kw",
		supply: "supply_charges",
		delivery: "delivery_charges",
		full: "full_service_charges"
	},

	_CATEGORIES: ["consumption", "generation", "commodity", "demand", "customer", "taxes", "other"],

	// The months the usage query loads. Nothing older is offered for entry, because
	// UBM may well have those bills and this page simply has not read them.
	_LOADED_MONTHS: 24,

	// =====================================================================
	// Database
	// =====================================================================
	// Wait until a query can be called. Appsmith takes the run function off every
	// query while it sends one, and puts it back the next time it works the page
	// out. An answer that arrives in between leaves the next query uncallable ("run
	// is not a function"), so any query called straight after another needs this.
	// Writing to the store is what makes Appsmith work the page out again.
	async _ready(check) {
		for (let i = 1; i <= 10 && !check(); i++) await storeValue("rc_tick", Date.now() + i, false);
	},

	// Entries for one customer. A missing table means the feature is not set up yet,
	// which is the same as having no entries; any other failure is thrown, because a
	// run that quietly ignored saved figures would give a different answer.
	async load(customerId) {
		try {
			await RateEntries._ready(() => typeof RC_fetchEntries.run === "function");
			const res = await RC_fetchEntries.run({ cust: Number(customerId) || 0 });
			return Array.isArray(res) ? res : [];
		} catch (e) {
			if (RateEntries._notSetUp(e)) return [];
			throw new Error("the figures entered by hand could not be loaded (" + ((e && e.message) || e) + ")");
		}
	},

	// rows: [{ month: "YYYY-MM", kwh, kw, supply, delivery, full }], null = blank.
	// A month with every field blank is removed.
	async save(customerId, accountKey, rows) {
		const num = (v) => (v == null || v === "" || !isFinite(Number(v))) ? null : Number(v);
		const clean = (Array.isArray(rows) ? rows : [])
			.filter(r => r && /^\d{4}-\d{2}$/.test(String(r.month)))
			.map(r => ({ month: r.month + "-01", kwh: num(r.kwh), kw: num(r.kw),
				supply: num(r.supply), delivery: num(r.delivery), full: num(r.full) }));
		if (!clean.length) return 0;
		const payload = JSON.stringify({ cust: Number(customerId), key: String(accountKey),
			by: appsmith.user.email || "unknown", rows: clean });
		// The query receives this inside a quoted SQL literal.
		const res = await RC_saveEntries.run({ payload: payload.split("'").join("''") });
		const out = (Array.isArray(res) ? res : [])[0] || {};
		return (Number(out.saved) || 0) + (Number(out.removed) || 0);
	},

	_notSetUp(e) {
		return /rate_entered_months.* does not exist|schema "ubm_app" does not exist/i.test(String((e && e.message) || e));
	},

	saveError(e) {
		const m = String((e && e.message) || e);
		if (RateEntries._notSetUp(e)) return "The table for entered figures is not set up yet in UBM_Appsmith_DB.";
		if (/permission denied/i.test(m)) return "The UBM_Appsmith_DB login may not write to the table for entered figures.";
		return "Could not save the figures: " + m;
	},

	// =====================================================================
	// What is blank
	// =====================================================================
	// The months figures can be entered for: as far back as bills are loaded, up to
	// last month. The current month is not over, so it only counts if it is billed.
	_range(list) {
		const now = moment().startOf("month");
		const newest = list.map(r => String(r.month).slice(0, 7)).sort().pop();
		const last = now.clone().subtract(1, "months").format("YYYY-MM");
		return {
			first: now.clone().subtract(RateEntries._LOADED_MONTHS, "months").format("YYYY-MM"),
			last: newest > last ? newest : last,
			newestBill: newest
		};
	},

	// Which charge columns this account is billed in. A supplier's invoice means
	// there is a utility invoice for the same meter, so supply always brings
	// delivery with it.
	_chargeFields(list) {
		const types = list.map(r => String(r.bill_types || "")).join(" ");
		const any = (c) => list.some(r => (Number(r[c]) || 0) !== 0);
		const out = [];
		if (/supply only/i.test(types) || any("supply_charges")) out.push("supply", "delivery");
		else if (/distribution only/i.test(types) || any("delivery_charges")) out.push("delivery");
		if (/full service/i.test(types) || any("full_service_charges") || !out.length) out.push("full");
		return out;
	},

	// The fields of one month a person may fill in: everything where there is no
	// bill, otherwise only what the bills left at zero.
	_openFields(row, cols) {
		if (!row) return ["kwh", "kw"].concat(cols);
		const has = (f) => (Number(row[RateEntries._FIELDS[f]]) || 0) !== 0;
		const open = [];
		if (!has("kwh")) open.push("kwh");
		if (!has("kw")) open.push("kw");
		// A month is billed either full service or as supply and delivery, not both.
		const split = has("supply") || has("delivery");
		for (const f of cols) {
			if (has(f)) continue;
			if (f === "full" ? !split : !has("full")) open.push(f);
		}
		return open;
	},

	// A month with no bill at all is only used once it has usage and its whole cost.
	// Usage alone would be priced against no cost, and cost alone against no usage;
	// either one shifts the saving.
	_completeMonth(entry, cols) {
		const has = (f) => entry[RateEntries._FIELDS[f]] != null && entry[RateEntries._FIELDS[f]] !== "";
		if (!has("kwh")) return false;
		if (cols.indexOf("full") >= 0 && has("full")) return true;
		const parts = cols.filter(f => f !== "full");
		return parts.length > 0 && parts.every(has);
	},

	// =====================================================================
	// Filling the gaps
	// =====================================================================
	// The usage rows with entered figures laid into the blanks. Rows that gained a
	// figure carry `entered`, the list of fields that were typed in. The input rows
	// are not changed.
	merge(rows, entries) {
		if (!entries || !entries.length) return rows;
		const byKey = new Map();
		for (const e of entries) {
			const k = String(e.account_key);
			if (!byKey.has(k)) byKey.set(k, []);
			byKey.get(k).push(e);
		}
		const out = [];
		for (const [key, list] of RateAccounts.groupByAccount(rows).entries()) {
			const mine = byKey.get(key);
			for (const r of (mine ? RateEntries._fill(list, mine) : list)) out.push(r);
		}
		return out;
	},

	_fill(list, entries) {
		const cols = RateEntries._chargeFields(list);
		const shares = RateEntries._categoryShares(list);
		const month = (r) => String(r.month).slice(0, 7);
		const billed = new Map(list.map(r => [month(r), r]));
		const range = RateEntries._range(list);
		const done = new Map(billed);
		for (const e of entries) {
			const mk = month(e);
			if (mk > range.last || mk < range.first) continue;
			const row = billed.get(mk) || null;
			if (!row && !RateEntries._completeMonth(e, cols)) continue;
			const fields = RateEntries._openFields(row, cols).filter(f => {
				const v = e[RateEntries._FIELDS[f]];
				return v != null && v !== "";
			});
			if (!fields.length) continue;
			const next = row ? Object.assign({}, row) : RateEntries._blankRow(list, mk);
			for (const f of fields) {
				const v = Number(e[RateEntries._FIELDS[f]]) || 0;
				next[RateEntries._FIELDS[f]] = v;
				if (f === "kwh" || f === "kw") continue;
				next.actual_charges = (Number(next.actual_charges) || 0) + v;
				RateEntries._spread(next, v, f === "supply", shares);
			}
			next.entered = fields;
			done.set(mk, next);
		}
		return Array.from(done.values()).sort((a, b) => (a.month < b.month ? 1 : -1));
	},

	// A month with no bill takes its identity (site, utility, account numbers) from
	// the closest earlier bill, or the earliest one if there is none before it.
	_blankRow(list, mk) {
		const asc = list.slice().sort((a, b) => (a.month < b.month ? -1 : 1));
		const before = asc.filter(r => String(r.month).slice(0, 7) < mk);
		const row = Object.assign({}, before.length ? before[before.length - 1] : asc[0]);
		for (const k of Object.keys(row)) {
			if (/^chg_/.test(k) || /_charges$/.test(k)) row[k] = 0;
		}
		row.kwh = 0;
		row.kw = 0;
		row.month = mk + "-01";
		return row;
	},

	// How this account's billed cost divides between UBM's charge categories, for
	// the supplier's invoice and for everything else. null where there is no billed
	// cost to go by, or where credits make the division meaningless.
	_categoryShares(list) {
		const sum = (f) => list.reduce((t, r) => t + (Number(f(r)) || 0), 0);
		const supTotal = sum(r => r.supply_charges);
		const restTotal = sum(r => r.actual_charges) - supTotal;
		const build = (total, pick) => {
			if (!(total > 0)) return null;
			const s = {};
			for (const c of RateEntries._CATEGORIES) {
				s[c] = pick(c) / total;
				if (s[c] < -0.5 || s[c] > 1.5) return null;
			}
			return s;
		};
		return {
			supply: build(supTotal, c => sum(r => r["chg_" + c + "_sup"])),
			rest: build(restTotal, c => sum(r => r["chg_" + c]) - sum(r => r["chg_" + c + "_sup"]))
		};
	},

	// An entered charge is one figure with no breakdown. Left unsplit it would land
	// in Unclassified and be reported as billed cost the rate has no answer to, so
	// it is divided the way the account's real bills divide.
	_spread(row, amount, isSupply, shares) {
		const s = isSupply ? shares.supply : shares.rest;
		if (!s) {
			row.entered_unsplit = (Number(row.entered_unsplit) || 0) + amount;
			return;
		}
		for (const c of RateEntries._CATEGORIES) {
			row["chg_" + c] = (Number(row["chg_" + c]) || 0) + amount * s[c];
			if (isSupply) row["chg_" + c + "_sup"] = (Number(row["chg_" + c + "_sup"]) || 0) + amount * s[c];
		}
	},

	// =====================================================================
	// The entry form
	// =====================================================================
	// One account's months for the form, newest first: what UBM billed, which fields
	// are open, what has been entered, and whether something is still missing.
	//   list    - the account's rows as billed
	//   entries - the customer's entries
	//   spec    - the account as assembled from the merged rows
	// It shows every month that can be entered. Only gaps inside the window that
	// would be priced count as missing: a bill that is not due yet, or anything after
	// an account closed, can be filled in but is not a fault.
	grid(key, list, entries, spec) {
		const month = (r) => String(r.month).slice(0, 7);
		const cols = RateEntries._chargeFields(list);
		const billed = new Map(list.map(r => [month(r), r]));
		const mine = new Map((entries || []).filter(e => String(e.account_key) === String(key)).map(e => [month(e), e]));
		const filled = new Map((mine.size ? RateEntries._fill(list, Array.from(mine.values())) : list).map(r => [month(r), r]));
		const range = RateEntries._range(list);
		const term = RateAccounts.analysisTerm();
		const windowEnd = spec.periodTo > range.newestBill ? spec.periodTo : range.newestBill;
		const windowStart = moment((spec.periodTo || range.newestBill) + "-01").subtract(term - 1, "months").format("YYYY-MM");
		const rows = [];
		for (let m = moment(range.last + "-01"); m.format("YYYY-MM") >= range.first; m = m.clone().subtract(1, "months")) {
			const mk = m.format("YYYY-MM");
			const row = billed.get(mk) || null;
			const e = mine.get(mk) || null;
			const open = RateEntries._openFields(row, cols);
			const out = { m: mk, billed: !!row, open: open, v: {}, e: {}, by: e ? (e.updated_by || "") : "" };
			for (const f of ["kwh", "kw"].concat(cols)) {
				const c = RateEntries._FIELDS[f];
				if (open.indexOf(f) < 0) out.v[f] = row ? Number(row[c]) || 0 : 0;
				else if (e && e[c] != null && e[c] !== "") out.e[f] = Number(e[c]);
			}
			out.missing = mk >= windowStart && mk <= windowEnd && RateEntries._stillMissing(filled.get(mk), cols);
			rows.push(out);
		}
		return { cols: cols, rows: rows, term: term, later: range.last > range.newestBill, missing: rows.filter(r => r.missing).length,
			entered: rows.filter(r => Object.keys(r.e).length).length };
	},

	// Small sites genuinely have no demand reading and an empty building genuinely
	// uses nothing, so a zero counts as missing only where it cannot be right.
	_stillMissing(row, cols) {
		if (!row) return true;
		if (RateAccounts.demandIssues([row]).missing) return true;
		const n = (c) => Number(row[c]) || 0;
		const typed = (f) => (row.entered || []).indexOf(f) >= 0;
		if (n("full_service_charges") !== 0) return false;
		if (cols.indexOf("supply") >= 0) {
			return (n("supply_charges") === 0 && !typed("supply")) || (n("delivery_charges") === 0 && !typed("delivery"));
		}
		return n("actual_charges") === 0 && n("kwh") > 0;
	}
}
