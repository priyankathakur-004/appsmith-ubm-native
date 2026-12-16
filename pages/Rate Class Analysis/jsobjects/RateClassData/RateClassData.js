export default {
	// =====================================================================
	// Rate Class Analysis: what the widgets call. Dropdowns, the account list, the
	// run, and the getters the results widget reads.
	//
	// Pick a customer and the page lists every electric account it has, with the
	// usage that would be priced. Nothing reaches the tariff API until the user
	// asks for it: Run prices one account, Run all prices the whole portfolio.
	// Listing the accounts is a single UBM query and returns in about a second,
	// where pricing them takes minutes, so which accounts are worth minutes is the
	// user's call, not the page's.
	//
	// The rest of the page's code:
	//   TariffApi     the Arcadia calls
	//   RateEntries   figures entered by hand for months with no bill
	//   RateAccounts  billing rows to accounts
	//   RatePricing   pricing and ranking one account
	// The Excel report is its own object and reads from this one. Calls only ever
	// go one way between objects: a loop stops the page evaluating.
	// =====================================================================

	// ---- Multi-account ("Run all") runs ----
	// Accounts analysed concurrently. Each one runs up to _PORTFOLIO_CALC_CONCURRENCY
	// calc calls, so in-flight Genability requests peak at the product of the two.
	_LOC_CONCURRENCY: 2,
	_PORTFOLIO_CALC_CONCURRENCY: 6,

	// Accounts are run in BATCHES, not capped. An earlier build stopped at 40
	// accounts, which quietly changed the answer for a large customer: the totals
	// covered a subset while reading as the whole portfolio. Batching keeps the tab
	// responsive and the API within its limits without dropping anything — every
	// eligible account is priced, however many there are.
	_BATCH_SIZE: 6,

	// A breather between batches so the tab can paint its progress and Genability
	// isn't hit in one unbroken stream.
	_BATCH_PAUSE_MS: 250,

	// =====================================================================
	// Dropdown option getters
	// =====================================================================
	// Reads from the store, never from the customer query's own result property.
	// Same reason as locationOptions: an object that both triggers a query and
	// reads back its result raises Appsmith's "Reactive dependency misuse" error,
	// which breaks evaluation of every function here, not just this one. The
	// initPage handler captures the run's RETURN value into the store instead.
	customerOptions() {
		const arr = appsmith.store.rc_customer_opts;
		const list = Array.isArray(arr) ? arr : [];
		return list.map(c => ({ label: c.name, value: c.id }));
	},

	// Reads from the store rather than from the location query's own result
	// property: onCustomerChange triggers that query, and one entity both
	// triggering a query and reading it back is the "Reactive dependency misuse"
	// case that breaks evaluation of the whole object.
	// Leads with "All locations" because the dropdown narrows the account table
	// rather than choosing what to analyse — without a way back to everything, a
	// user who picks a location is stuck looking at part of the portfolio.
	locationOptions() {
		const arr = appsmith.store.rc_location_opts;
		const list = Array.isArray(arr) ? arr : [];
		return [{ label: "All locations", value: "" }]
			.concat(list.map(l => ({ label: l.name, value: l.id })));
	},

	// =====================================================================
	// Selection handlers
	// =====================================================================
	// Picking a customer loads the ACCOUNT INVENTORY and nothing else. This is the
	// whole point of the flow: one UBM query, about a second, and the user can see
	// every electric account with the usage that would be priced before deciding
	// what is worth spending minutes of tariff API time on. No pricing runs here.
	async onCustomerChange() {
		// The loading flag goes up FIRST, before anything is cleared. Clearing the
		// previous customer's accounts empties the table, and the locations query
		// that follows takes a second or two — the flag is what keeps the results
		// section on screen through that, so it can show it is working. Without it
		// the section unmounts and the page goes blank between the click and the
		// first row, which reads as though the click never registered.
		await storeValue("rc_inv_loading", true);
		await RateClassData._clearRun();
		await storeValue("rc_inventory", [], false);
		await storeValue("rc_f_site", "", false);
		await storeValue("rc_f_vendor", "", false);
		await storeValue("rc_f_location", "", false);
		await storeValue("rc_screen", 4);
		// Set after _clearRun, which resets the progress line.
		await storeValue("rc_progress", "Loading this customer's accounts…");
		const res = await RC_fetchLocations.run();
		const arr = Array.isArray(res) ? res : ((res && (res.data || res.body)) || []);
		await storeValue("rc_location_opts", Array.isArray(arr) ? arr : []);
		await RateClassData.loadInventory();
	},

	// The location dropdown narrows the account list. It used to launch the
	// analysis, which is exactly the behaviour this flow removes: selecting
	// something should never start a run that takes minutes.
	async onLocationChange() {
		const id = (typeof RC_LocationSelect !== "undefined") ? RC_LocationSelect.selectedOptionValue : "";
		return storeValue("rc_f_location", id == null ? "" : String(id));
	},

	// Changing the term changes which months would be priced, so the inventory has
	// to be rebuilt on the new window — otherwise the table shows a 12-month figure
	// while the run would price 24.
	async onTermChange() {
		const t = (typeof RC_TermSelect !== "undefined") ? RC_TermSelect.selectedOptionValue : 12;
		await storeValue("rc_term", t);
		if ((appsmith.store.rc_inventory || []).length) await RateClassData.loadInventory();
	},

	// Everything a completed run wrote. Kept in one place so selecting a customer,
	// starting a run and resetting cannot drift apart and leave one customer's
	// results sitting under another customer's account list.
	//
	// Written non-persistently (the third argument): a portfolio run holds every
	// priced rate and its charge lines for every account, which is far more than
	// localStorage will take, and a persisted copy would also serve a stale result
	// back after a code change.
	// Each write makes the page work out every widget again, which on a large
	// customer is long enough to notice, so a value that is already empty is left
	// alone. Before, clearing took several seconds of a single Run.
	async _clearRun() {
		const empty = v => v == null || v === "" ||
			(Array.isArray(v) ? !v.length : (typeof v === "object" && !Object.keys(v).length));
		const clear = [
			["rc_results", []], ["rc_usage", []], ["rc_all_tariffs", []], ["rc_meta", {}],
			["rc_lineitems", null], ["rc_portfolio", []], ["rc_portfolio_meta", {}],
			["rc_portfolio_lineitems", {}], ["rc_rates_by_acct", {}], ["rc_accounts", {}],
			["rc_single_account", ""]
		];
		for (const [k, v] of clear) {
			if (!empty(appsmith.store[k])) await storeValue(k, v, false);
		}
		if (!empty(appsmith.store.rc_status)) await storeValue("rc_status", "");
		if (!empty(appsmith.store.rc_progress)) await storeValue("rc_progress", "");
	},

	// =====================================================================
	// Result getters for the widgets
	// =====================================================================
	resultsRows() {
		const arr = appsmith.store.rc_results;
		const list = Array.isArray(arr) ? arr : [];
		return list.map(r => ({
			rank: r.rank || "",
			best: r.isBest ? "★" : "",
			utility: r.lseName,
			tariff: r.tariffName,
			code: r.tariffCode,
			tou: !!r.isTOU,
			da: !!r.isDA,
			rtp: !!r.isRTP,
			modeled_annual: r.modeledAnnualCost == null ? null : Number(r.modeledAnnualCost.toFixed(2)),
			modeled_energy: r.modeledEnergy == null ? null : Number(r.modeledEnergy.toFixed(2)),
			modeled_demand: r.modeledDemand == null ? null : Number(r.modeledDemand.toFixed(2)),
			actual_annual: r.actualAnnualCost == null ? null : Number(r.actualAnnualCost.toFixed(2)),
			// Suppress savings for non-comparable rates — the numbers are real but not
			// comparable (a near-zero supplemental bill, or a TX delivery-only tariff
			// missing its competitive energy component, isn't a switchable full bill).
			annual_savings: (r.nonService || r.deliveryOnly || r.demandIncomplete || r.annualSavings == null) ? null : Number(r.annualSavings.toFixed(2)),
			savings_pct: (r.nonService || r.deliveryOnly || r.demandIncomplete || r.savingsPct == null) ? null : Number(r.savingsPct.toFixed(1)),
			status: r.error ? "Error" : (r.deliveryOnly ? "Delivery only" : (r.nonService ? "Not full-service" : (r.demandIncomplete ? "No demand charge" : "OK"))),
			masterTariffId: r.masterTariffId
		}));
	},

	bestRecommendation() {
		const arr = appsmith.store.rc_results;
		const list = Array.isArray(arr) ? arr : [];
		return list.find(r => r.isBest) || null;
	},

	usageRows() {
		const arr = appsmith.store.rc_usage;
		return Array.isArray(arr) ? arr : [];
	},

	// Every tariff Arcadia returned for the location, tagged by type and whether
	// it was modeled — feeds the "all tariffs returned" view.
	allTariffsRows() {
		const arr = appsmith.store.rc_all_tariffs;
		return Array.isArray(arr) ? arr : [];
	},

	analysisSummary() {
		const m = appsmith.store.rc_meta || {};
		if (!m.zip) return "";
		const best = RateClassData.bestRecommendation();
		const parts = [];
		parts.push(`${m.locationName || ""} (zip ${m.zip})`);
		const money = (v) => "$" + Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
		parts.push(`Actual ${m.monthCount}-mo cost: ${money(m.actualAnnual)}`);
		// "0/4 modeled" reads as a failure to price anything. All four priced; none
		// was comparable, which is a different statement and the one that matters.
		parts.push(m.modeledCount
			? `${m.tariffCount} rate class(es) priced, ${m.modeledCount} comparable`
			: `${m.tariffCount} rate class(es) priced, none comparable to a bundled bill`);
		if (best) {
			parts.push(`Best: ${best.tariffName} — save ${money(best.annualSavings)} (${best.savingsPct.toFixed(1)}%)`);
		} else if (m.demandSuspect) {
			parts.push("Recommendation withheld — demand (kW) data unreliable");
		} else {
			parts.push("No rate beats the current cost");
		}
		if (m.enteredMonths) parts.push(`${m.enteredMonths} of ${m.monthCount} month(s) use figures entered by hand`);
		if (m.nonServiceCount) parts.push(`${m.nonServiceCount} non-full-service rate(s) excluded`);
		if (m.deliveryOnlyCount) parts.push(`${m.deliveryOnlyCount} delivery-only (deregulated) rate(s) excluded`);
		if (m.demandIncompleteCount) parts.push(`${m.demandIncompleteCount} no-demand-charge rate(s) excluded (load is demand-metered)`);
		if (m.demandMissing) parts.push(`⚠ ${m.demandMissingMonths} month(s) show 0 kW despite significant usage — demand charges under-modeled, so modeled costs & savings are unreliable (informational only)`);
		if (m.demandSpikeMonths) parts.push(`⚠ ${m.demandSpikeMonths} month(s) show an impossibly high kW vs. usage (bad demand reading) — demand charges over-modeled, so modeled costs & savings are unreliable (informational only)`);
		if (m.demandUnderMonths) parts.push(`⚠ ${m.demandUnderMonths} month(s) show a kW far too low for the usage (load factor > 100%, bad reading) — demand charges under-modeled, so modeled costs & savings are unreliable (informational only)`);
		if (m.erroredCount) parts.push(`⚠ ${m.erroredCount} rate(s) could not be priced after retries and are excluded — the cheapest rate shown may not be the cheapest available`);
		if (m.utilityUnmatched) parts.push(`⚠ the bill names ${m.servingUtility} as the utility, which serves no tariffs in zip ${m.zip} — the rates priced belong to ${(m.lseNames || []).join(", ")} instead. In a deregulated market that is expected (the bill comes from a retail supplier, the tariffs from the wires company), but check the two describe the same service before quoting a figure`);
		if (m.tariffListIncomplete) parts.push("⚠ the tariff list came back incomplete — some rate classes may be missing");
		if (m.truncated) parts.push(`(capped at ${RatePricing._MAX_TARIFFS} tariffs)`);
		if (m.stale && m.dataThrough) parts.push(`⚠ usage data ends ${m.dataThrough} — stale, modeled on current rates`);
		return parts.join("  •  ");
	},

	// =====================================================================
	// Account inventory
	// =====================================================================
	// What the customer actually has, listed before any analysis runs. One UBM
	// query, about a second, against minutes to price every account against every
	// qualifying tariff. Showing the inventory first lets someone see the accounts,
	// spot missing or odd data, and choose what to run rather than committing to
	// the whole portfolio blind.
	//
	// The rows are built from the same grouping and the same window rule the run
	// uses, so the usage shown here is exactly the usage that would be priced. If
	// the table says 165,550 kWh over 12 months, that is what goes to Arcadia.
	async loadInventory() {
		const customerId = (typeof RC_CustomerSelect !== "undefined") ? RC_CustomerSelect.selectedOptionValue : null;
		if (!customerId) {
			// The caller may already have raised the flag; this is the one path that
			// does not reach the finally block below, so it clears it here or the
			// page spins for good.
			await storeValue("rc_inv_loading", false);
			await storeValue("rc_progress", "");
			return;
		}
		await storeValue("rc_inv_loading", true);
		await storeValue("rc_progress", "Loading accounts…");
		await storeValue("rc_inventory", [], false);
		try {
			const raw = await RateClassData._usageRows();
			const rows = Array.isArray(raw) ? raw : [];
			// The account list is still worth showing without the entered figures, so
			// this says they are missing and carries on. A run does not: see there.
			let entries = [];
			let entriesOk = true;
			try {
				entries = await RateEntries.load(customerId);
			} catch (e) {
				entriesOk = false;
				showAlert("The list shows billed data only: " + ((e && e.message) || e), "warning");
			}
			const billed = RateAccounts.groupByAccount(rows);
			const byAcct = RateAccounts.groupByAccount(RateEntries.merge(rows, entries));
			const inv = [];
			for (const [key, list] of byAcct.entries()) {
				const spec = RateAccounts._accountSpec(key, list);
				if (!spec) continue;
				// Filling months in cannot help an account Arcadia does not cover.
				// With the saved figures unread the form would show blanks over them.
				const canFill = entriesOk && RateAccounts.hasTariffArea(spec.zip, spec.country);
				const grid = canFill ? RateEntries.grid(key, billed.get(key) || list, entries, spec) : null;
				inv.push({
					account_key: key,
					site: spec.site,
					location_id: spec.locationId,
					account_code: spec.acctCode || String(key),
					virtual_accounts: spec.vaLabel,
					zip: spec.zip,
					utility: spec.vendor,
					supplier: spec.supplierLabel,
					account_status: spec.accountStatus,
					bill_types: spec.billTypes,
					months: spec.monthCount,
					period_from: spec.periodFrom,
					period_to: spec.periodTo,
					annual_kwh: Math.round(spec.annualKwh),
					peak_kw: spec.peakKw,
					actual_annual: Number(spec.actualAnnual.toFixed(2)),
					supply_annual: Number(spec.supplyAnnual.toFixed(2)),
					delivery_annual: Number(spec.deliveryAnnual.toFixed(2)),
					full_service_annual: Number(spec.fullServiceAnnual.toFixed(2)),
					has_supply: spec.hasSupply,
					// The reason an account cannot be priced, or a warning about the data it
					// would be priced on. Surfaced here so a gap is visible BEFORE anyone
					// spends minutes on an account whose inputs cannot support a comparison,
					// and so the count in the results is never unexplained.
					blocker: spec.blocker,
					issue: spec.blocker || spec.warning,
					runnable: !spec.blocker,
					// Only carried where there is something to fill in or already filled
					// in, so a large customer's list stays small.
					grid: (grid && (grid.missing || grid.entered || grid.later || spec.blocker)) ? grid : null
				});
			}
			inv.sort((a, b) => b.actual_annual - a.actual_annual);
			await storeValue("rc_inventory", inv, false);
			await storeValue("rc_inv_customer", customerId, false);
		} catch (e) {
			await storeValue("rc_status", "Could not load the account list: " + ((e && e.message) || e));
		} finally {
			await storeValue("rc_inv_loading", false);
			await storeValue("rc_progress", "");
		}
	},

	// The account table, narrowed by the location dropdown if one is set.
	inventoryRows() {
		const a = appsmith.store.rc_inventory;
		const rows = Array.isArray(a) ? a : [];
		const loc = appsmith.store.rc_f_location || "";
		return loc ? rows.filter(r => String(r.location_id) === String(loc)) : rows;
	},

	// Save from the entry form. The widget sends the months that changed. The form
	// closes when rc_entry_saved moves, so a failed save leaves the typing in place.
	// Results already on screen are kept: they may have taken many minutes, and they
	// say nothing about this account until it is run again.
	async saveEntries(accountKey, rows) {
		// The customer the list was loaded for, not whatever the dropdown says now.
		const customerId = appsmith.store.rc_inv_customer;
		if (!customerId || !accountKey || !Array.isArray(rows) || !rows.length) return;
		try {
			await RateEntries.save(customerId, accountKey, rows);
		} catch (e) {
			showAlert(RateEntries.saveError(e), "error");
			await storeValue("rc_entry_failed", Number(appsmith.store.rc_entry_failed || 0) + 1, false);
			return;
		}
		await storeValue("rc_entry_saved", Number(appsmith.store.rc_entry_saved || 0) + 1, false);
		showAlert("Saved. Run the account to use the new figures.", "success");
		await RateClassData.loadInventory();
	},

	// Run one account. Shares the whole pipeline with the all-accounts run so the
	// two can never produce different numbers for the same account.
	async runOneAccount(runKey) {
		// The key comes with the Run click; the widget model is only a fallback, as
		// Appsmith can reset it between the click and this call.
		const key = runKey || ((typeof Lst_RC_results !== "undefined" && Lst_RC_results.model)
			? Lst_RC_results.model.runKey : null);
		if (!key) {
			showAlert("Pick an account to run", "warning");
			await storeValue("rc_status", "No account was passed to Run. Please click Run again.");
			return;
		}
		return RateClassData.runCustomerAnalysis(String(key));
	},

	// Run every eligible account the table is currently showing. Wired to Run all.
	async runAllAccounts() {
		return RateClassData.runCustomerAnalysis(null);
	},

	// =====================================================================
	// The run
	// =====================================================================
	// One entry point for both buttons. `onlyKey` set = the Run button on a single
	// account row; null = Run all. They take the same path deliberately: an account
	// priced on its own and the same account inside a portfolio run must not be
	// able to disagree, and two code paths would eventually let them.
	//
	// Accounts that cannot be modeled are reported with a reason rather than
	// dropped, so the rollup is never quietly incomplete.
	async runCustomerAnalysis(onlyKey) {
		const customerId = (typeof RC_CustomerSelect !== "undefined") ? RC_CustomerSelect.selectedOptionValue : null;
		if (!customerId) {
			showAlert("Pick a customer first", "warning");
			return;
		}

		await storeValue("rc_loading", true);
		// Clear first, then set the progress line: _clearRun resets rc_progress, so
		// setting the message before it would leave the user staring at a blank
		// status line while the 24-month query runs.
		await RateClassData._clearRun();
		await storeValue("rc_progress", onlyKey ? "Loading this account's usage…" : "Loading usage for every account…");
		await storeValue("rc_screen", 1);

		try {
			// --- 1. One query, 24 months: every account, or only the one being run ---
			// Fetching only that account is what makes a single Run start quickly:
			// unpacking and rebuilding every account first took the best part of a
			// minute on a large customer. Its rows are the same either way.
			const raw = await RateClassData._usageRows(onlyKey);
			const rows = Array.isArray(raw) ? raw : [];
			// With one account asked for, an empty answer is reported below against
			// that account, with the reason the list gives.
			if (!rows.length && !onlyKey) {
				const msg = "No ELECTRIC usage is recorded for this customer in the last 24 months, so there is nothing to price.";
				showAlert("No electric usage found for this customer", "warning");
				await storeValue("rc_status", msg);
				await storeValue("rc_loading", false);
				await storeValue("rc_screen", 4);
				return;
			}

			// --- 2. Assemble physical accounts, each on its own window ---
			// Per-account rather than one customer-wide window: sites stop and start
			// billing at different times, so a shared window would model a closed site
			// against months it has no bills for and read as a huge fake saving.
			// Saved figures that cannot be read stop the run. Pricing without them would
			// give a different answer with nothing on the page to show why.
			const entries = await RateEntries.load(customerId);
			const byAcct = RateAccounts.groupByAccount(RateEntries.merge(rows, entries));

			const specs = [];
			const skipped = [];
			for (const [id, list] of byAcct.entries()) {
				const spec = RateAccounts._accountSpec(id, list);
				if (!spec) {
					skipped.push({ id, name: `Account ${id}`, zip: "", actualAnnual: 0,
						reason: "No bills in the last 24 months — nothing to price" });
					continue;
				}
				if (spec.blocker) {
					skipped.push({ id, name: spec.name, zip: spec.zip, actualAnnual: spec.actualAnnual,
						reason: spec.blocker });
					continue;
				}
				specs.push(spec);
			}

			// A single-account run takes the same path as the whole portfolio, so the
			// two cannot disagree about the same account. Filter in place only when a
			// key was given; assigning the unfiltered array to a second name and then
			// clearing it would empty both, since they are one array.
			let scopeLabel = "all accounts";
			if (onlyKey) {
				const only = specs.filter(sp => String(sp.id) === String(onlyKey));
				if (!only.length) {
					const why = (skipped.find(sp => String(sp.id) === String(onlyKey)) || {}).reason
						|| "not present in the usage data";
					showAlert("That account cannot be analysed — " + why, "warning");
					await storeValue("rc_status", "Account " + onlyKey + ": " + why);
					await storeValue("rc_loading", false);
					await storeValue("rc_screen", 4);
					return;
				}
				scopeLabel = only[0].name;
				specs.length = 0;
				for (const sp of only) specs.push(sp);
				// Only this account's exclusions are relevant to a single-account run;
				// carrying the rest would report the whole portfolio's skips under a
				// heading that says one account.
				skipped.length = 0;
			}

			// Highest actual spend first: that is where the money is, and it is the
			// order the user sees progress in.
			specs.sort((a, b) => b.actualAnnual - a.actualAnnual);

			if (!specs.length) {
				const msg = `Found ${byAcct.size} account(s) but none can be modeled. ${skipped.slice(0, 5).map(sp => sp.name + " — " + sp.reason).join("; ")}`;
				showAlert("No accounts could be modeled", "warning");
				await storeValue("rc_status", msg);
				await storeValue("rc_portfolio_meta", { locationsFound: byAcct.size, locationsRun: 0, skipped }, false);
				await storeValue("rc_loading", false);
				await storeValue("rc_screen", 4);
				return;
			}

			// --- 3. Price the accounts, in batches ---
			// No cap. The run works through every eligible account in batches of
			// _BATCH_SIZE, each batch running _LOC_CONCURRENCY accounts at a time, with
			// a pause between batches so the tab can paint its progress. A cap would be
			// faster and wrong: it silently changes which accounts the totals cover.
			const cache = { lses: {}, tariffs: {} };
			const total = specs.length;
			let doneAccts = 0;
			const analysed = [];
			const batches = Math.ceil(total / RateClassData._BATCH_SIZE);
			for (let b = 0; b < batches; b++) {
				const batch = specs.slice(b * RateClassData._BATCH_SIZE, (b + 1) * RateClassData._BATCH_SIZE);
				const part = await RatePricing._mapLimit(batch, RateClassData._LOC_CONCURRENCY, async (spec) => {
					await storeValue("rc_progress",
						`Analysing account ${Math.min(doneAccts + 1, total)} of ${total} — ${spec.name} (pricing every rate its utility publishes; this takes a minute or two per account)`);
					const out = await RatePricing._analyzeLocation(
						spec.months,
						{ zip: spec.zip, locationName: spec.name, servingUtility: spec.vendor,
						  actualAnnual: spec.actualAnnual, monthCount: spec.monthCount,
						  bundledActual: spec.bundledActual },
						cache,
						{ concurrency: RateClassData._PORTFOLIO_CALC_CONCURRENCY }
					);
					doneAccts += 1;
					await storeValue("rc_progress", `Analysed ${doneAccts} of ${total} account(s) — last: ${spec.name}`);
					return { spec, out };
				});
				for (const x of part) analysed.push(x);
				if (b < batches - 1) await new Promise(res => setTimeout(res, RateClassData._BATCH_PAUSE_MS));
			}

			// --- 4. Roll up ---
			await storeValue("rc_progress", "Building the comparison…");
			const portfolio = [];
			const forLineItems = [];
			// Every priced rate for every account, keyed by account. The results tabs
			// and the workbook both read it, so the rate list a user sees on screen is
			// the same one that exports.
			const ratesByAcct = {};
			const acctIndex = {};
			for (const a of analysed) {
				if (!a) continue;
				const sp = a.spec, out = a.out;
				const base = {
					location_id: sp.id,                 // account_key — the drill-down key
					location: sp.name,
					site: sp.site || "",
					account_code: sp.acctCode || "",
					virtual_accounts: sp.vaLabel || "",
					vendor: sp.vendor || "",
					supplier: sp.supplierLabel || "",
					supply_account_code: sp.supplyAcct || "",
					account_status: sp.accountStatus || "",
					bill_types: sp.billTypes || "",
					period_from: sp.periodFrom,
					period_to: sp.periodTo,
					supply_annual: Number((sp.supplyAnnual || 0).toFixed(2)),
					delivery_annual: Number((sp.deliveryAnnual || 0).toFixed(2)),
					full_service_annual: Number((sp.fullServiceAnnual || 0).toFixed(2)),
					has_supply: !!sp.hasSupply,
					zip: sp.zip,
					months: sp.monthCount,
					annual_kwh: Math.round(sp.annualKwh),
					peak_kw: Math.round(sp.peakKw),
					actual_annual: Number(sp.actualAnnual.toFixed(2)),
					warning: sp.warning || "",
					entered_months: sp.enteredMonths
				};
				// Month rows and charge categories ride along so the workbook can print
				// the billed history without re-querying.
				acctIndex[sp.id] = {
					id: sp.id, name: sp.name, site: sp.site, acctCode: sp.acctCode,
					vaLabel: sp.vaLabel, zip: sp.zip, vendor: sp.vendor,
					supplierLabel: sp.supplierLabel, accountStatus: sp.accountStatus,
					periodFrom: sp.periodFrom, periodTo: sp.periodTo,
					months: sp.months, monthCount: sp.monthCount,
					supplierChange: RateAccounts._supplierChange(sp),
					annualKwh: sp.annualKwh, peakKw: sp.peakKw,
					actualAnnual: sp.actualAnnual, supplyAnnual: sp.supplyAnnual,
					deliveryAnnual: sp.deliveryAnnual, fullServiceAnnual: sp.fullServiceAnnual,
					hasSupply: sp.hasSupply, chgTotals: sp.chgTotals, chgSupply: sp.chgSupply,
					warning: sp.warning
				};

				if (out.error) {
					ratesByAcct[sp.id] = [];
					portfolio.push(Object.assign(base, {
						utility: "", tariff: "", code: "",
						modeled_annual: null, savings: null, savings_pct: null,
						rates_modeled: 0, status: "Not modeled", note: out.error
					}));
					continue;
				}
				const ranked = out.ranked || [];
				ratesByAcct[sp.id] = ranked;
				const best = ranked.find(r => r.isBest) || null;
				const top = best || ranked.find(r => r.annualSavings != null && !r.nonService && !r.deliveryOnly && !r.demandIncomplete) || null;
				const m = out.meta || {};
				let status = "OK", note = "";
				if (!top) {
					status = "No comparable rate";
					note = "Every rate Arcadia returned was a rider, delivery-only, non-full-service or errored.";
				} else if (!best && m.demandSuspect) {
					// Ranked for reference but no pick: with demand missing or spurious the
					// top rate is under- or over-modeled and cannot be recommended.
					status = "Demand data unreliable";
					note = "Recommendation withheld — kW readings missing or implausible for this account, so modeled demand charges (and therefore savings) can't be trusted.";
				} else if (!sp.hasSupply) {
					status = "Utility supply";
					note = (sp.fullServiceAnnual > 0)
						? "Billed Full Service — the utility supplies and delivers on one invoice, so there is no competitive contract to compare against. The alternative-rate figure still applies: it is what a different utility rate would have cost."
						: "No supply invoice in this window, so there is no supply contract to compare against.";
				} else if (!best) {
					status = "No saving";
					note = "No rate class modeled cheaper than the current cost.";
				}
				// The data warning is appended rather than assigned: it survives
				// whichever status branch fired above. An earlier version assigned it
				// first and every branch then overwrote it, so a short-history or
				// bad-demand account was priced with the caveat silently dropped.
				if (sp.warning) note = note ? (note + " " + sp.warning) : sp.warning;
				portfolio.push(Object.assign(base, {
					utility: top ? top.lseName : (m.lseNames || [])[0] || "",
					tariff: top ? top.tariffName : "",
					code: top ? top.tariffCode : "",
					tou: top ? !!top.isTOU : false,
					da: top ? !!top.isDA : false,
					rtp: top ? !!top.isRTP : false,
					modeled_annual: top && top.modeledAnnualCost != null ? Number(top.modeledAnnualCost.toFixed(2)) : null,
					savings: (best && best.annualSavings != null) ? Number(best.annualSavings.toFixed(2)) : null,
					savings_pct: (best && best.savingsPct != null) ? Number(best.savingsPct.toFixed(1)) : null,
					demand_suspect: !!m.demandSuspect,
					peak_kw_suspect: !!(m.demandSpikeMonths || m.demandUnderMonths),
					rates_modeled: m.modeledCount || 0,
					rates_returned: m.totalReturned || 0,
					// The headline number for this engagement: what the account actually paid
					// versus what the utility rate would have cost over the same months.
					// Positive = the supply contract came in cheaper. Only meaningful where a
					// competitive contract exists; on utility supply this would be the utility
					// compared against itself, so it is withheld and the alternative-rate
					// column carries the useful number instead.
					utility_default: m.utilityDefaultName || "",
					utility_default_basis: m.utilityDefaultBasis || "",
					utility_default_code: m.utilityDefaultCode || "",
					utility_default_annual: m.utilityDefaultCost == null ? null : Number(m.utilityDefaultCost.toFixed(2)),
					// Withheld on the same terms as the recommendation. Where the kW readings
					// are missing or impossible the modeled demand charge is wrong, and it is
					// the largest component on a demand-metered account — one account with a
					// 354,048 kW spike against 2.4m kWh priced at $5.3m and single-handedly
					// turned a portfolio that was losing money into a $4.2m saving. A number
					// that wrong should not appear at all, let alone be summed into a total.
					contract_savings: (m.contractSavings == null || !sp.hasSupply || m.demandSuspect)
						? null : Number(m.contractSavings.toFixed(2)),
					// A percentage of a base this small is arithmetic noise: a $150 utility
					// figure against a $35,000 bill prints -2511%, which says nothing except
					// that the two are not comparable. Withhold it; the dollar column stands.
					contract_savings_pct: (m.contractSavingsPct == null || m.demandSuspect
						|| !sp.hasSupply || !(m.utilityDefaultCost > 100))
						? null : Number(m.contractSavingsPct.toFixed(1)),
					status,
					note
				}));
				// A comparison is only like-for-like when the rate covers the same
				// service the bill covers, and Arcadia does not say which of its rates
				// are delivery-only. Where the modeled price per kWh is wildly out of
				// line with what was actually paid, that is usually what has happened:
				// a bundled rate priced against a delivery-only bill, or the reverse.
				// Three delivery-only accounts in this portfolio are compared against
				// rates costing two to eight times what they pay, and one full-service
				// account against a rate a third of what it pays.
				//
				// This only marks the row. It changes no figure — the alternative is
				// guessing which rates are delivery-only, and a wrong guess would move
				// numbers rather than merely question them.
				const bRow = portfolio[portfolio.length - 1];
				if (bRow && bRow.utility_default_annual != null && bRow.actual_annual > 0 && bRow.annual_kwh > 0) {
					const ratio = bRow.utility_default_annual / bRow.actual_annual;
					if (ratio < 0.4 || ratio > 2.5) {
						bRow.basis_mismatch = true;
						bRow.note = (bRow.note ? bRow.note + " " : "")
							+ `⚠ the comparison rate prices at ${(bRow.utility_default_annual / bRow.annual_kwh * 100).toFixed(2)}¢/kWh against ${(bRow.actual_annual / bRow.annual_kwh * 100).toFixed(2)}¢/kWh actually paid — check the rate covers the same service as the bill (this account is billed ${bRow.has_supply ? "supply + delivery" : (bRow.full_service_annual > 0 ? "full service" : "delivery only")}).`;
					}
				}
				if (top) forLineItems.push({ locationId: sp.id, locationName: sp.name, months: sp.months,
					chgTotals: sp.chgTotals, actualAnnual: sp.actualAnnual, ranked });
			}
			portfolio.sort((a, b) => (b.savings || 0) - (a.savings || 0) || b.actual_annual - a.actual_annual);

			// --- 5. Actual charges vs. the picked rate's modeled charges ---
			await storeValue("rc_progress", "Comparing billed charges…");
			const liByLoc = await RatePricing._buildLineItemCompare(customerId, forLineItems);
			// Charges that were really billed but have no counterpart in the modeled
			// rate — most often taxes, and on some accounts a large "unclassified"
			// remainder. They would still be payable on the utility, so a saving is
			// overstated by roughly this much. One account in a live run showed a
			// $387,016 alternative-rate saving of which $262,919 was this gap. The
			// drill-down already said so; the table and the rollup did not, which is
			// where the number actually gets read.
			for (const r of portfolio) {
				const li = liByLoc[String(r.location_id)];
				r.structural_gap = li ? Number(li.structuralGap) || 0 : 0;
				r.saving_overstated = !!(r.savings > 0 && r.structural_gap > r.savings * 0.25);
			}

			const totalActual = portfolio.reduce((t, r) => t + (r.actual_annual || 0), 0);
			const totalSavings = portfolio.reduce((t, r) => t + (r.savings > 0 ? r.savings : 0), 0);
			// Contract-vs-utility rolls up over the accounts where a utility rate was
			// actually found and priced; accounts without one are counted separately so
			// the total is never quietly built from a subset. Same basis as the header
			// cards: only accounts holding a competitive supply contract, because
			// including Full Service accounts made the summary line contradict the cards
			// directly above it.
			const withDefault = portfolio.filter(r => r.contract_savings != null && r.has_supply && !r.demand_suspect);
			const totalUtilityDefault = withDefault.reduce((t, r) => t + (r.utility_default_annual || 0), 0);
			const totalActualWithDefault = withDefault.reduce((t, r) => t + (r.actual_annual || 0), 0);
			const totalContractSavings = withDefault.reduce((t, r) => t + (r.contract_savings || 0), 0);
			const pmeta = {
				customerId,
				customerName: (typeof RC_CustomerSelect !== "undefined" && RC_CustomerSelect.selectedOptionLabel) || "",
				scope: scopeLabel,
				term: RateAccounts.analysisTerm(),
				runAt: moment().format("YYYY-MM-DD HH:mm"),
				// A counter, not just the timestamp: two runs inside the same minute
				// would share a timestamp, and the results view uses this to tell a new
				// run from a re-render.
				runId: moment().format("YYYYMMDDHHmm") + "#" + (Number(appsmith.store.rc_run_seq || 0) + 1),
				locationsFound: onlyKey ? 1 : byAcct.size,
				locationsModeled: portfolio.filter(r => r.status === "OK" || r.savings != null).length,
				locationsRun: portfolio.length,
				withSaving: portfolio.filter(r => r.savings > 0).length,
				enteredAccounts: portfolio.filter(r => r.entered_months).length,
				demandSuspect: portfolio.filter(r => r.status === "Demand data unreliable").length,
				notModeled: portfolio.filter(r => r.status === "Not modeled").length,
				skipped,
				totalActual: Number(totalActual.toFixed(2)),
				totalSavings: Number(totalSavings.toFixed(2)),
				// Summed only over the accounts that actually show a saving, since
				// that is the figure it qualifies.
				totalStructuralGap: Number(portfolio.reduce((t, r) =>
					t + (r.savings > 0 ? (r.structural_gap || 0) : 0), 0).toFixed(2)),
				savingsOverstatedCount: portfolio.filter(r => r.saving_overstated).length,
				basisMismatchCount: portfolio.filter(r => r.basis_mismatch).length,
				totalSavingsPct: totalActual > 0 ? Number(((totalSavings / totalActual) * 100).toFixed(1)) : null,
				accountsWithDefault: withDefault.length,
				totalUtilityDefault: Number(totalUtilityDefault.toFixed(2)),
				totalActualWithDefault: Number(totalActualWithDefault.toFixed(2)),
				totalContractSavings: Number(totalContractSavings.toFixed(2)),
				totalContractSavingsPct: totalUtilityDefault > 0 ? Number(((totalContractSavings / totalUtilityDefault) * 100).toFixed(1)) : null
			};

			// Non-persistent: a portfolio run holds every priced rate and its charge
			// lines for every account, which is well past what localStorage will take,
			// and a persisted copy would serve a stale result after a code change.
			await storeValue("rc_run_seq", Number(appsmith.store.rc_run_seq || 0) + 1, false);
			await storeValue("rc_portfolio", portfolio, false);
			await storeValue("rc_portfolio_meta", pmeta, false);
			await storeValue("rc_portfolio_lineitems", liByLoc, false);
			await storeValue("rc_rates_by_acct", ratesByAcct, false);
			await storeValue("rc_accounts", acctIndex, false);
			await storeValue("rc_single_account", onlyKey ? String(onlyKey) : "", false);

			// Ask UBM answers rate-saving questions from the prices kept here.
			await storeValue("rc_progress", "Keeping the rate prices for Ask UBM…");
			// Only a run over every account knows which accounts the customer still has,
			// so only that one may clear prices kept under accounts that are gone. A
			// single Run fetches one account and would otherwise clear all the others.
			await RateClassData._saveRateOptions(customerId, analysed, portfolio,
				onlyKey ? [] : Array.from(byAcct.keys()));

			// On a single-account run the rate list is the point of the screen, so it
			// also goes where the Rates tab reads from.
			if (onlyKey && analysed.length && analysed[0]) {
				const a0 = analysed[0];
				await storeValue("rc_results", a0.out.ranked || [], false);
				await storeValue("rc_all_tariffs", a0.out.allTariffs || [], false);
				await storeValue("rc_usage", a0.spec.months.map(m => ({
					month: m.month, kwh: m.kwh, kw: m.kw, actual_charges: m.actual,
					supply_charges: m.supply, delivery_charges: m.delivery, entered: m.entered
				})), false);
				await storeValue("rc_meta", Object.assign({}, a0.out.meta || {}, { accountName: a0.spec.name, enteredMonths: a0.spec.enteredMonths }), false);
				await storeValue("rc_lineitems", liByLoc[String(a0.spec.id)] || null, false);
			}

			await storeValue("rc_status", "");
			await storeValue("rc_screen", 3);
		} catch (e) {
			const msg = "Analysis failed: " + ((e && e.message) || e);
			showAlert(msg, "error");
			await storeValue("rc_status", msg);
		} finally {
			await storeValue("rc_loading", false);
			await storeValue("rc_progress", "");
		}
	},

	// The usage query sends its rows compactly (the column names once, each row
	// as a list of values) to stay under Appsmith's 5 MB response limit; this
	// turns them back into named rows, as everything else here expects.
	// Given an account key, only that account's rows come back.
	async _usageRows(key) {
		const res = await RC_CustomerUsage.run({ key: key ? String(key).replace(/'/g, "''") : "" });
		const first = (Array.isArray(res) ? res : [])[0] || {};
		const parse = v => (typeof v === "string" ? JSON.parse(v) : v);
		const cols = parse(first.cols) || [];
		const rows = parse(first.rows) || [];
		return rows.map(vals => {
			const o = {};
			for (let i = 0; i < cols.length; i++) o[cols[i]] = vals[i];
			return o;
		});
	},

	// Keep each priced account's comparable rates in ubm_app.rate_options, where
	// Ask UBM reads them. Per account: the 10 cheapest comparable rates plus the
	// utility's standard offer, enough for "which rate is cheaper" and "what would
	// rate X cost" without storing every rider and errored schedule. An account
	// that could not be priced this time keeps its earlier prices, so a dropped
	// Arcadia call never wipes a good result. Prices kept under an account key the
	// customer no longer has are removed (allKeys is every account in this run's
	// usage data): when a supplier's account is joined to its delivery account, its
	// old half-priced rows would otherwise stay behind. A failure here only warns:
	// the run on screen is still complete.
	async _saveRateOptions(customerId, analysed, portfolio, allKeys) {
		const keep = 10;
		const num = (v, d) => (v == null || !isFinite(Number(v))) ? null : Number(Number(v).toFixed(d));
		const statusById = {};
		(portfolio || []).forEach(r => { statusById[String(r.location_id)] = r.status || ""; });
		const accounts = [];
		for (const a of (analysed || [])) {
			if (!a || !a.out || a.out.error) continue;
			const sp = a.spec;
			const ok = (a.out.ranked || []).filter(r => r.rank != null && r.modeledAnnualCost != null && r.masterTariffId != null);
			const picked = ok.slice(0, keep);
			const std = ok.find(r => r.isUtilityDefaultPick);
			if (std && picked.indexOf(std) < 0) picked.push(std);
			if (!picked.length) continue;
			const meta = a.out.meta || {};
			accounts.push({ key: String(sp.id), rows: picked.map(r => ({
				account_key: String(sp.id), master_tariff_id: Number(r.masterTariffId),
				account: sp.acctCode || "", location_name: sp.site || "", vendor: sp.vendor || "",
				bill_types: sp.billTypes || "", has_supply: !!sp.hasSupply,
				period_from: /^\d{4}-\d{2}$/.test(sp.periodFrom || "") ? sp.periodFrom + "-01" : null,
				period_to: /^\d{4}-\d{2}$/.test(sp.periodTo || "") ? sp.periodTo + "-01" : null,
				months: Number(sp.monthCount) || null, annual_kwh: num(sp.annualKwh, 0), peak_kw: num(sp.peakKw, 2),
				billed_cost: num(sp.actualAnnual, 2), run_status: statusById[String(sp.id)] || "",
				demand_suspect: !!meta.demandSuspect, utility: r.lseName || "", tariff_code: r.tariffCode || "",
				tariff_name: r.tariffName || "", is_tou: !!r.isTOU, is_estimate: !!(r.isTOU || r.isRTP),
				modeled_cost: num(r.modeledAnnualCost, 2), modeled_energy: num(r.modeledEnergy, 2),
				modeled_demand: num(r.modeledDemand, 2), modeled_other: num(r.modeledOther, 2),
				saving: num(r.annualSavings, 2), saving_pct: num(r.savingsPct, 1), rate_rank: r.rank,
				is_best: !!r.isBest, is_standard_offer: !!r.isUtilityDefaultPick
			})) });
		}
		const current = (allKeys || []).map(String);
		if (!accounts.length && !current.length) return;
		try {
			// A few accounts per call keeps each request small.
			// The current account list rides on the first call only.
			for (let i = 0; i === 0 || i < accounts.length; i += 15) {
				const part = accounts.slice(i, i + 15);
				const payload = JSON.stringify({ cust: Number(customerId), by: appsmith.user.email || "unknown",
					keys: part.map(x => x.key), rows: [].concat(...part.map(x => x.rows)),
					current: i === 0 ? current : [] });
				// The query receives this inside a quoted SQL literal.
				await RateEntries._ready(() => typeof RC_saveRateOptions.run === "function");
				await RC_saveRateOptions.run({ payload: payload.split("'").join("''") });
			}
		} catch (e) {
			const m = String((e && e.message) || e);
			showAlert(/rate_options.* does not exist|schema "ubm_app" does not exist/i.test(m)
				? "The rate prices were not kept for Ask UBM: the rate_options table is not set up yet in UBM_Appsmith_DB."
				: "The rate prices were not kept for Ask UBM: " + m.slice(0, 200), "warning");
		}
	},

	// =====================================================================
	// Store readers for the widgets (pure — never call .run(), never read .data)
	// =====================================================================
	portfolioRows() {
		const arr = appsmith.store.rc_portfolio;
		return Array.isArray(arr) ? arr : [];
	},

	portfolioMeta() {
		return appsmith.store.rc_portfolio_meta || {};
	},

	// Line-item comparison for the single-location screen.
	lineItemCompare() {
		return appsmith.store.rc_lineitems || null;
	},

	// Every account's comparison, keyed by location id. The portfolio widget holds
	// the whole map and switches between accounts client-side, so drilling into an
	// account is instant and needs no round-trip back through the store.
	lineItemsByLoc() {
		return appsmith.store.rc_portfolio_lineitems || {};
	},

	portfolioSummary() {
		const m = appsmith.store.rc_portfolio_meta || {};
		if (!m.locationsFound) return "";
		const parts = [];
		parts.push(`${m.locationsRun} of ${m.locationsFound} account(s) modeled`);
		parts.push(`Actual 12-mo cost: $${(m.totalActual || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}`);
		if (m.accountsWithDefault) {
			const v = m.totalContractSavings || 0;
			const money = `$${Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
			const pct = m.totalContractSavingsPct != null ? ` (${Math.abs(m.totalContractSavingsPct)}%)` : "";
			parts.push(v >= 0
				? `vs. staying with the utility: saved ${money}${pct} across ${m.accountsWithDefault} account(s)`
				: `vs. staying with the utility: paid ${money}${pct} MORE across ${m.accountsWithDefault} account(s)`);
		}
		if (m.totalSavings > 0) {
			parts.push(`Modeled saving across ${m.withSaving} account(s): $${m.totalSavings.toLocaleString(undefined, { maximumFractionDigits: 0 })}${m.totalSavingsPct != null ? ` (${m.totalSavingsPct}% of spend)` : ""}`);
			// Stated next to the saving, not buried in a drill-down: on some accounts
			// most of the "saving" is charges the modeled rate simply does not carry.
			if (m.totalStructuralGap > 0) {
				const net = m.totalSavings - m.totalStructuralGap;
				parts.push(`⚠ $${m.totalStructuralGap.toLocaleString(undefined, { maximumFractionDigits: 0 })} of that is billed charges the modeled rates carry no counterpart for (taxes and uncategorised cost, still payable on the utility) — the defensible figure is nearer $${Math.max(0, net).toLocaleString(undefined, { maximumFractionDigits: 0 })}${m.savingsOverstatedCount ? `, and ${m.savingsOverstatedCount} account(s) are overstated by more than a quarter` : ""}`);
			}
		} else {
			parts.push("No account modeled cheaper than its current cost");
		}
		if (m.enteredAccounts) parts.push(`${m.enteredAccounts} account(s) include figures entered by hand`);
		if (m.basisMismatchCount) parts.push(`⚠ ${m.basisMismatchCount} account(s) are compared against a rate priced far from what they actually pay — usually a rate covering different service from the bill; check those before quoting them`);
		if (m.demandSuspect) parts.push(`⚠ ${m.demandSuspect} account(s) have unreliable kW data — no recommendation made for those`);
		// Two different things were both called "not modeled": accounts that were
		// priced and got nothing back, and accounts that never reached the API. The
		// summary said "3 could not be modeled" beside a tab reading "Not modeled (1)",
		// so the two counts looked like a contradiction. They are separate outcomes
		// and are now named separately.
		if (m.notModeled) parts.push(`${m.notModeled} account(s) were priced but no rate came back`);
		const skippedCount = (m.skipped || []).length;
		if (skippedCount > 0) parts.push(`${skippedCount} account(s) excluded before pricing — see the Excluded tab for why`);
		return parts.join("  •  ");
	},

	// =====================================================================
	// Screen heading
	// =====================================================================
	// The heading and the line under it used to be two text widgets stacked on the
	// fixed grid above the results widget. Each held its rows open whether or not it
	// had anything to say, and the grid heights are recomputed on load, so the empty
	// band between the controls and the heading kept coming back however the rows
	// were set. They are drawn inside the results widget now; these two getters are
	// what it draws.
	screenTitle() {
		const ran = (appsmith.store.rc_portfolio || []).length > 0;
		if (!ran) return "Rate Class Analysis — Accounts";
		return appsmith.store.rc_single_account
			? "Rate Class Analysis — Account result"
			: "Rate Class Analysis — All accounts";
	},

	screenSummary() {
		if (appsmith.store.rc_inv_loading) return "Loading this customer's accounts…";
		if ((appsmith.store.rc_portfolio || []).length) {
			return appsmith.store.rc_single_account
				? RateClassData.analysisSummary()
				: RateClassData.portfolioSummary();
		}
		if ((appsmith.store.rc_inventory || []).length) {
			return "Nothing analysed yet. Press Run on any account to compare it against every rate its utility offers, or Run all to do the whole portfolio — allow a minute or two per account.";
		}
		return "Pick a customer above to see its electric accounts.";
	},

	skippedRows() {
		const m = appsmith.store.rc_portfolio_meta || {};
		const s = Array.isArray(m.skipped) ? m.skipped : [];
		return s.map(x => ({
			location: x.name,
			zip: x.zip || "—",
			actual_annual: x.actualAnnual == null ? null : Number(Number(x.actualAnnual).toFixed(2)),
			reason: x.reason
		}));
	},

	// =====================================================================
	// Summary cards for the portfolio header
	// =====================================================================
	// Deliberately excludes accounts that could not be modeled from the utility
	// and savings figures, while still counting their spend in the actual total —
	// so the cards never imply coverage the run does not have. Counts of what was
	// left out ride along so the header can say so.
	summaryCards() {
		const rows = RateClassData.portfolioRows();
		const m = appsmith.store.rc_portfolio_meta || {};
		if (!rows.length) return [];
		// Card and table must report the same quantity. Both use the utility figure
		// on the row (standard offer where one exists, otherwise the cheapest
		// qualifying rate) so the header cannot say one thing while the column
		// beneath it says another.
		// Only accounts with a competitive supply contract belong in a
		// contract-versus-utility figure. Full Service accounts are already on the
		// utility, so including them would compare the utility against itself.
		// The set behind every figure in this header: a competitive contract to
		// compare, a priced utility rate, and demand data sound enough to trust the
		// pricing. An account failing the last test can be off by an order of
		// magnitude, so it is reported on its own row and kept out of the totals.
		const modeled = rows.filter(r => r.utility_default_annual != null && r.has_supply && !r.demand_suspect);
		// An excluded account usually fails more than one of these tests at once, so
		// each is counted against its most fundamental cause only. Naming the shallow
		// one is worse than naming none: reporting a Texas account as "unsound kW"
		// invites someone to go and fix the meter data, when the rates priced for it
		// are delivery-only and it would still have nothing to compare against.
		const noRate = rows.filter(r => r.utility_default_annual == null).length;
		const noContract = rows.filter(r => r.utility_default_annual != null && !r.has_supply).length;
		const suspect = rows.filter(r => r.utility_default_annual != null && r.has_supply && r.demand_suspect).length;
		const cheapest = modeled.reduce((t, r) => t + (r.utility_default_annual || 0), 0);
		const actualAll = rows.reduce((t, r) => t + (r.actual_annual || 0), 0);
		const actualModeled = modeled.reduce((t, r) => t + (r.actual_annual || 0), 0);
		// Add up the column rather than recomputing the comparison, so the header
		// cannot disagree with the rows beneath it.
		const rowDiff = modeled.reduce((t, r) => t + (r.contract_savings || 0), 0);
		const kwh = rows.reduce((t, r) => t + (r.annual_kwh || 0), 0);
		// Take the peak from accounts whose demand readings are trustworthy. The
		// highest figure in a portfolio is exactly where a metering error surfaces,
		// so reporting the raw maximum reports the worst reading as fact.
		const sane = rows.filter(r => !r.peak_kw_suspect);
		const peak = (sane.length ? sane : rows).reduce((t, r) => Math.max(t, r.peak_kw || 0), 0);
		const suspectPeaks = rows.length - sane.length;
		const supply = rows.reduce((t, r) => t + (r.supply_annual || 0), 0);
		const delivery = rows.reduce((t, r) => t + (r.delivery_annual || 0), 0);
		const fullSvc = rows.reduce((t, r) => t + (r.full_service_annual || 0), 0);
		// Positive = the supply contracts came in under the utility.
		const diff = rowDiff;
		const card = (label, value, sub, tone) => ({ label, value, sub: sub || "", tone: tone || "" });
		const money = v => "$" + Math.round(v).toLocaleString();
		return [
			card("Accounts", String(rows.length), m.notModeled ? `${m.notModeled} returned no rate` : "all priced"),
			card("Total actual cost", money(actualAll),
				`supply ${money(supply)} · delivery ${money(delivery)}`
					+ (fullSvc > 0 ? ` · full service ${money(fullSvc)}` : "")),
			card("Utility cost", modeled.length ? money(cheapest) : "—",
				`${modeled.length} account(s) compared`
					+ (noRate ? ` · ${noRate} with no comparable rate` : "")
					+ (noContract ? ` · ${noContract} on utility supply` : "")
					+ (suspect ? ` · ${suspect} with unsound kW` : "")
					+ ((noRate || noContract || suspect) ? ", excluded" : "")),
			card("Contract vs utility", modeled.length ? (diff >= 0 ? "+" : "-") + money(Math.abs(diff)) : "—",
				// Only the accounts carrying a utility figure are in this comparison,
				// so say so rather than implying it covers the whole portfolio.
				modeled.length
					? (diff >= 0 ? "contract cost less" : "utility would have cost less")
						+ (modeled.length < rows.length ? ` · ${modeled.length} of ${rows.length}` : "")
					: "no account had a comparable utility rate",
				modeled.length ? (diff >= 0 ? "pos" : "neg") : ""),
			card("Difference %", (modeled.length && cheapest) ? ((diff / cheapest) * 100).toFixed(1) + "%" : "—",
				modeled.length && cheapest ? "of the utility cost" : "nothing to compare against",
				(modeled.length && cheapest) ? (diff >= 0 ? "pos" : "neg") : ""),
			card("Total consumption", Math.round(kwh).toLocaleString() + " kWh", `${rows.length} account(s)`),
			card("Peak demand", Math.round(peak).toLocaleString() + " kW",
				!sane.length
					? "⚠ no account has a sound kW reading — this is the highest of the unreliable ones"
					: (suspectPeaks ? `highest of ${sane.length} account(s) with sound kW data`
					                : "highest across accounts"),
				sane.length ? "" : "neg")
		];
	},

	// =====================================================================
	// Filters
	// =====================================================================
	// Applied to the portfolio AFTER the run rather than to the query, so changing
	// a filter never re-hits Genability — the expensive part is the modeling, and
	// the answer for an account doesn't change because a sibling was filtered out.
	filteredPortfolio() {
		const rows = RateClassData.portfolioRows();
		const site = appsmith.store.rc_f_site || "";
		const vendor = appsmith.store.rc_f_vendor || "";
		return rows.filter(r =>
			(!site || String(r.site) === site) &&
			(!vendor || String(r.vendor) === vendor));
	},

	// Analysis term. Each account is still anchored on its own most recent data —
	// this caps how far back the window may reach, so a user can ask for 12, 24 or
	// 36 months without the query changing.
	termOptions() {
		return [
			{ label: "Last 12 months", value: 12 },
			{ label: "Last 24 months", value: 24 },
			{ label: "Last 36 months", value: 36 }
		];
	},

	// The site and utility filters live inside the results widget now, next to the
	// table they narrow. They reach the store the same way the Run button reaches
	// the run: the widget writes the chosen values into its own model and fires
	// this, because triggerEvent carries no payload of its own.
	//
	// They stay in the store rather than staying inside the widget so the Excel
	// export sees the same rows the screen does — a workbook that quietly covered
	// accounts the user had filtered out would be worse than no filter at all.
	// Nothing re-runs: the expensive part is the pricing, and an account's answer
	// does not change because a sibling was filtered away.
	async onFilterChange() {
		const m = (typeof Lst_RC_results !== "undefined" && Lst_RC_results.model) || {};
		await storeValue("rc_f_site", m.filterSite == null ? "" : String(m.filterSite), false);
		await storeValue("rc_f_vendor", m.filterVendor == null ? "" : String(m.filterVendor), false);
	},

	// Run on page load (queries/RateClassData-initPage/metadata.json is AUTOMATIC).
	// Loads the customer list here and captures each run's RETURN value into the
	// store, never reading a query's result property back, so the option getters
	// stay pure store readers and avoid the reactive-dependency-misuse error.
	async initPage() {
		await storeValue("rc_inv_loading", true);
		await RateClassData._clearRun();
		await storeValue("rc_inventory", [], false);
		await storeValue("rc_screen", 1);
		await storeValue("rc_loading", false);
		await storeValue("rc_inv_loading", false);
		await storeValue("rc_f_site", "");
		await storeValue("rc_f_vendor", "");
		await storeValue("rc_f_location", "");
		// An earlier build cached completed analyses in the store, and because the
		// store persists across reloads a code change would keep serving the old
		// result shape. Results are session-only now; this clears anything a previous
		// build left behind in localStorage.
		await storeValue("rc_cache", null);
		await storeValue("rc_progress", "Loading customers…");
		const res = await RC_fetchCustomers.run();
		const arr = Array.isArray(res) ? res : ((res && (res.data || res.body)) || []);
		await storeValue("rc_customer_opts", Array.isArray(arr) ? arr : []);
		// RC_CustomerSelect carries a default customer, so load that customer's
		// locations and accounts up front — otherwise the page opens on an empty
		// table and reads as broken until someone re-picks the customer they can
		// already see selected.
		await storeValue("rc_progress", "Loading this customer's accounts…");
		const locRes = await RC_fetchLocations.run();
		const locArr = Array.isArray(locRes) ? locRes : ((locRes && (locRes.data || locRes.body)) || []);
		await storeValue("rc_location_opts", Array.isArray(locArr) ? locArr : []);
		await storeValue("rc_screen", 4);
		await RateClassData.loadInventory();
	},

	async resetAll() {
		await RateClassData._clearRun();
		await storeValue("rc_screen", (appsmith.store.rc_inventory || []).length ? 4 : 1);
	}
}
