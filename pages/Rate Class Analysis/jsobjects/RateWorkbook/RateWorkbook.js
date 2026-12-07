export default {
	// =====================================================================
	// The Excel report, built from the results of the last run.
	// =====================================================================
	// The deliverable is the workbook, not the screen. It carries more than the
	// page shows on purpose: the recipients read it away from the app, and a
	// figure without the months and the rate list behind it can't be checked.
	//
	// Laid out sheet for sheet like the validated EnerNova workbook, so a result
	// produced here can be put side by side with that one.
	//
	// Two output paths. The XLSX library gives a real .xlsx where it is reachable;
	// where it isn't — its nested helpers are not reliably exposed inside the
	// Appsmith JS sandbox — the same sheets are written as SpreadsheetML 2003 XML,
	// which Excel, Numbers and LibreOffice all open with the tabs intact. The
	// fallback is never silent: the alert says which one was produced.
	_xlsxAvailable() {
		try {
			return typeof XLSX !== "undefined" && XLSX && XLSX.utils
				&& typeof XLSX.utils.aoa_to_sheet === "function"
				&& typeof XLSX.utils.book_new === "function"
				&& typeof XLSX.utils.book_append_sheet === "function"
				&& typeof XLSX.write === "function";
		} catch (e) { return false; }
	},

	_xmlEsc(v) {
		return String(v == null ? "" : v)
			.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			// Control characters are not legal in XML 1.0 at all, and one stray
			// character off a bill description would make the file unopenable.
			.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
			// Everything above plain ASCII becomes a numeric character reference, so
			// the document is 7-bit throughout and no encoding step can damage it.
			// It could: the browser wrote this file a byte per character, so an em
			// dash (U+2014) left the app as 0x14 and a middle dot (U+00B7) as 0xB7 —
			// 1,314 illegal control bytes in one export, and Excel would not open it.
			// A reference survives that untouched, being ASCII to begin with, and
			// Excel renders it back to the right character.
			.replace(/[^\x09\x0A\x0D\x20-\x7E]/g, (c) => "&#" + c.charCodeAt(0) + ";");
	},

	// SpreadsheetML 2003. One <Worksheet> per sheet, numbers typed as Number so
	// Excel sums the columns instead of treating them as text.
	_toSpreadsheetXml(sheets) {
		const esc = RateWorkbook._xmlEsc;
		const parts = ['<?xml version="1.0"?>',
			'<?mso-application progid="Excel.Sheet"?>',
			'<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"',
			' xmlns:o="urn:schemas-microsoft-com:office:office"',
			' xmlns:x="urn:schemas-microsoft-com:office:excel"',
			' xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">'];
		for (const sh of sheets) {
			// Excel refuses a sheet name over 31 characters or carrying [ ] : * ? / \
			const name = esc(String(sh.name).replace(/[\[\]:\*\?\/\\]/g, " ").slice(0, 31));
			parts.push('<Worksheet ss:Name="' + name + '"><Table>');
			for (const row of sh.rows) {
				const r = Array.isArray(row) ? row : [];
				parts.push("<Row>");
				for (const cell of r) {
					if (cell == null || cell === "") { parts.push("<Cell/>"); continue; }
					const isNum = (typeof cell === "number") && isFinite(cell);
					parts.push('<Cell><Data ss:Type="' + (isNum ? "Number" : "String") + '">'
						+ esc(isNum ? cell : String(cell)) + "</Data></Cell>");
				}
				parts.push("</Row>");
			}
			parts.push("</Table></Worksheet>");
		}
		parts.push("</Workbook>");
		return parts.join("");
	},

	// Numbers stay numbers throughout the sheet builders so the workbook arrives
	// sortable and summable rather than as text that merely looks like money.
	_money(v) { return v == null ? "" : Number(Number(v).toFixed(2)); },

	_cents(cost, kwh) { return (kwh > 0 && cost != null) ? Number(((cost / kwh) * 100).toFixed(2)) : ""; },

	// Every rate priced for one account, in the order the screen ranks them:
	// comparable ones cheapest first, then flagged, then errored. Nothing hidden.
	_ratesFor(acctId) {
		const map = appsmith.store.rc_rates_by_acct || {};
		const list = map[String(acctId)];
		return Array.isArray(list) ? list : [];
	},

	buildWorkbook() {
		const pm = RateClassData.portfolioMeta();
		const rows = RateClassData.filteredPortfolio();
		const accounts = appsmith.store.rc_accounts || {};
		const customer = pm.customerName
			|| ((typeof RC_CustomerSelect !== "undefined" && RC_CustomerSelect.selectedOptionLabel) || "Customer");
		const term = pm.term || RateAccounts.analysisTerm();
		const money = RateWorkbook._money, cents = RateWorkbook._cents;
		const froms = rows.map(r => r.period_from).filter(Boolean).sort();
		const tos = rows.map(r => r.period_to).filter(Boolean).sort();
		const windowLabel = froms.length ? (froms[0] + " to " + tos[tos.length - 1]) : "";
		const sheets = [];

		// ---- Executive Summary ------------------------------------------------
		// A row per account PER RATE, not one row per account: the question the
		// workbook answers is what each utility rate would have cost, and the
		// account's own figures repeat down its block so any single row can be read
		// on its own, filtered or pivoted without losing its context.
		const exec = [[customer + " — " + term + "-month tariff comparison  ·  " + windowLabel],
			["Actual = what was billed (competitive supply + utility delivery, or a single full-service invoice). Modeled = the same months priced on each utility rate through Arcadia. Difference positive = the utility rate would have cost MORE, i.e. the current arrangement is the cheaper one."],
			["Customer", "Site", "Account", "Virtual accounts", "ZIP", "Utility", "Current supplier",
			 "Account status", "Period start", "Period end", "Months", term + "-mo kWh", "Peak kW",
			 "Supply $", "Delivery $", "Full service $", "ACTUAL TOTAL $", "Actual ¢/kWh",
			 "Utility rate", "Code", "Rate class", "MODELED $", "Modeled ¢/kWh",
			 "SAVINGS / DIFFERENCE $", "SAVINGS / DIFFERENCE %", "Notes"]];
		for (const r of rows) {
			const kwh = r.annual_kwh || 0;
			// The exact peak, not the rounded figure the table shows: this is the
			// input the pricing used, and a reader checking a demand charge against
			// it needs the number that went to the API.
			const acct0 = accounts[String(r.location_id)];
			const peak = acct0 ? Number(acct0.peakKw.toFixed(2)) : r.peak_kw;
			const head = [customer, r.site, r.account_code, r.virtual_accounts, r.zip, r.vendor,
				r.supplier || "not distinguished in UBM", r.account_status,
				r.period_from, r.period_to, r.months, kwh, peak,
				money(r.supply_annual), money(r.delivery_annual), money(r.full_service_annual),
				money(r.actual_annual), cents(r.actual_annual, kwh)];
			const rates = RateWorkbook._ratesFor(r.location_id).filter(x => x.modeledAnnualCost != null);
			if (!rates.length) {
				// An account that ran but priced nothing still gets a row. Dropping it
				// would make the sheet disagree with the account count on screen.
				exec.push(head.concat(["—", "", "", "", "", "", "",
					r.note || "No rate could be priced for this account"]));
				continue;
			}
			// The screen withholds a difference where the kW feed cannot be trusted,
			// because the modeled demand charge is the largest component on a
			// demand-metered account and a bad reading moves it by orders of
			// magnitude. This sheet did not, and it is the one that gets sent on.
			// M and M Fort Worth 531337 reports a 354,048 kW peak against 2.35m kWh;
			// its cheapest qualifying rate priced at $5,334,168 against $272,137
			// actually paid, and that single row put +$5,062,030 into a portfolio
			// whose other 46 comparisons come to -$1,423,355. The workbook has to be
			// at least as careful as the screen, not less.
			const demandUnsound = !!r.demand_suspect;
			for (const t of rates) {
				const diff = (r.actual_annual == null || demandUnsound)
					? null : (t.modeledAnnualCost - r.actual_annual);
				const notes = [];
				if (t.isTOU) notes.push("TOU — default load shape, estimate");
				if (t.isRTP) notes.push("Hourly / real-time — default load shape, estimate");
				if (t.isDA) notes.push("Direct Access — needs a competitive supplier, not just a rate change");
				if (t.isUtilityDefaultPick) notes.push("comparison basis for this account");
				if (t.nonService) notes.push("not full-requirements service — not comparable");
				if (t.deliveryOnly) notes.push("delivery-only utility — not comparable to a bundled bill");
				if (t.demandIncomplete) notes.push("bills no demand charge on a demand-metered load");
				if (t.error) notes.push("errored: " + String(t.error).slice(0, 120));
				// The not-like-for-like flag lives on the row, and the row's note only
				// reached this sheet for accounts that priced nothing — so on exactly
				// the accounts carrying the flag it was invisible in the workbook,
				// which is the artefact that leaves the app. It belongs on the row
				// that IS the basis, since that is the comparison being questioned.
				if (r.basis_mismatch && t.isUtilityDefaultPick) {
					notes.push(`⚠ prices at ${cents(t.modeledAnnualCost, kwh)}¢/kWh against ${cents(r.actual_annual, kwh)}¢/kWh actually paid — check this rate covers the same service as the bill (billed ${r.has_supply ? "supply + delivery" : (r.full_service_annual > 0 ? "full service" : "delivery only")})`);
				}
				if (demandUnsound) notes.push("difference withheld — the kW readings for this account are unusable, so the modeled demand charge and every figure built on it are unreliable");
				if (r.warning) notes.push(r.warning);
				exec.push(head.concat([t.tariffName, t.tariffCode, "GENERAL (commercial)",
					money(t.modeledAnnualCost), cents(t.modeledAnnualCost, kwh),
					money(diff),
						(diff == null || !r.actual_annual) ? "" : Number(((diff / r.actual_annual) * 100).toFixed(1)),
					notes.join("; ")]));
			}
		}
		sheets.push({ name: "Executive Summary", rows: exec });

		// ---- Location Summary -------------------------------------------------
		const bySite = new Map();
		for (const r of rows) {
			const k = r.site || "(no site)";
			if (!bySite.has(k)) bySite.set(k, []);
			bySite.get(k).push(r);
		}
		const loc = [["Location summary"],
			["Each account measured against the utility rate used as its comparison basis. An account that returned no priced rate leaves the utility column blank rather than contributing a zero."],
			["Site", "Accounts", term + "-mo kWh", "Actual $", "Utility $", "Savings / difference $", "Savings / difference %"]];
		for (const entry of bySite.entries()) {
			const site = entry[0], list = entry[1];
			// Same exclusion as the header cards and the Executive Summary: an account
			// whose demand cannot be trusted must not carry a utility figure into a
			// site total either.
			const priced = list.filter(r => r.utility_default_annual != null && !r.demand_suspect);
			const a = list.reduce((t, r) => t + (r.actual_annual || 0), 0);
			const k = list.reduce((t, r) => t + (r.annual_kwh || 0), 0);
			const u = priced.reduce((t, r) => t + (r.utility_default_annual || 0), 0);
			const aP = priced.reduce((t, r) => t + (r.actual_annual || 0), 0);
			loc.push([site, list.length, k, money(a),
				priced.length ? money(u) : "",
				priced.length ? money(u - aP) : "",
				(priced.length && aP) ? Number((((u - aP) / aP) * 100).toFixed(1)) : ""]);
		}
		const priced = rows.filter(r => r.utility_default_annual != null && !r.demand_suspect);
		const totActual = rows.reduce((t, r) => t + (r.actual_annual || 0), 0);
		const totKwh = rows.reduce((t, r) => t + (r.annual_kwh || 0), 0);
		const totUtil = priced.reduce((t, r) => t + (r.utility_default_annual || 0), 0);
		const totActualPriced = priced.reduce((t, r) => t + (r.actual_annual || 0), 0);
		loc.push(["TOTAL", rows.length, totKwh, money(totActual),
			priced.length ? money(totUtil) : "",
			priced.length ? money(totUtil - totActualPriced) : "",
			(priced.length && totActualPriced) ? Number((((totUtil - totActualPriced) / totActualPriced) * 100).toFixed(1)) : ""]);
		loc.push([]);
		// Said explicitly because the two columns cover different sets whenever an
		// account failed to price, and a reader subtracting them would be wrong.
		const unsound = rows.filter(r => r.demand_suspect).length;
		loc.push(["The utility and difference columns cover the " + priced.length
			+ " account(s) that returned a priced rate on demand data sound enough to trust"
			+ (unsound ? " (" + unsound + " excluded for unusable kW readings)" : "")
			+ "; the actual column covers all " + rows.length + "."]);
		sheets.push({ name: "Location Summary", rows: loc });

		// ---- Supplier Change --------------------------------------------------
		// Only accounts that actually changed supplier inside the window. On a
		// portfolio where none did, the sheet says so rather than being omitted —
		// its absence would otherwise read as "we did not check".
		const changes = rows.map(r => (accounts[String(r.location_id)] || {}).supplierChange)
			.filter(Boolean);
		const moved = changes.filter(c => c.changed);
		const sc = [["Supply contract renewal"],
			["What each account paid per kWh for supply, and where it moved to a new supply account inside the window, either side of the move. The at-old-rate column re-prices the whole account with the earlier supply rate held for the full window — delivery untouched — so the extra cost is what the renewal added, isolated from anything the utility comparison says. Full-service accounts are absent: they buy no supply separately, so there is no rate to compare."],
			["Site", "Account", "Supply account change", "Months before / after",
			 "Old ¢/kWh", "New ¢/kWh", "Change %", "Actual $ over window",
			 "At old supply rate $", "Extra cost $"]];
		for (const c of changes) {
			sc.push([c.site, c.account, c.label,
				c.monthsBefore + " / " + c.monthsAfter,
				c.oldCents, c.newCents, c.changePct,
				c.actualAnnual, c.atOldRate, c.extraCost]);
		}
		if (moved.length) {
			const totActual = moved.reduce((t, c) => t + c.actualAnnual, 0);
			const totOld = moved.reduce((t, c) => t + c.atOldRate, 0);
			sc.push(["TOTAL", moved.length + " account(s) changed supplier", "", "", "", "", "",
				Number(totActual.toFixed(2)), Number(totOld.toFixed(2)),
				Number((totActual - totOld).toFixed(2))]);
			sc.push([]);
			sc.push(["Had the previous supply rate held for the whole window, those "
				+ moved.length + " account(s) would have cost about $"
				+ Math.abs(Math.round(totActual - totOld)).toLocaleString()
				+ (totActual >= totOld ? " less" : " more") + " in total."]);
		} else {
			sc.push([]);
			sc.push(["No account moved to a new supply account inside this window."]);
		}
		sheets.push({ name: "Supplier Change", rows: sc });

		// ---- Account Detail ---------------------------------------------------
		const det = [["Account detail — monthly history"],
			["Supply and delivery are separate invoices against the same meter. Consumption is the metered volume, counted once — never the sum of the two, which would double the kWh. The last column names any figure that was entered by hand because UBM had no bill for it."],
			["Site", "Account", "Virtual accounts", "Month", "kWh", "Peak kW",
			 "Supply $", "Delivery $", "Full service $", "Total $", "¢/kWh", "Entered by hand"]];
		const ENTERED = { kwh: "kWh", kw: "kW", supply: "supply $", delivery: "delivery $", full: "full service $" };
		for (const r of rows) {
			const a = accounts[String(r.location_id)];
			if (!a) continue;
			const ms = (a.months || []).slice().sort((x, y) => (x.month < y.month ? -1 : 1));
			for (const m of ms) {
				det.push([r.site, r.account_code, r.virtual_accounts, String(m.month).slice(0, 7),
					Number((m.kwh || 0).toFixed(2)), Number((m.kw || 0).toFixed(2)),
					money(m.supply), money(m.delivery), money(m.fullService), money(m.actual),
					cents(m.actual, m.kwh), (m.entered || []).map(f => ENTERED[f]).join(", ")]);
			}
			det.push(["", "", "", "account total", Math.round(a.annualKwh), Math.round(a.peakKw),
				money(a.supplyAnnual), money(a.deliveryAnnual), money(a.fullServiceAnnual),
				money(a.actualAnnual), cents(a.actualAnnual, a.annualKwh)]);
		}
		sheets.push({ name: "Account Detail", rows: det });

		// ---- Tariff Results ---------------------------------------------------
		const tar = [["Tariff results — every utility rate priced"],
			["Restricted to currently effective, non-closed, commercial (GENERAL) rate classes published by the serving utility. Riders, surcharges, residential, unmetered, EV and special-use schedules are excluded before pricing; the Status column says why a rate that WAS priced is still not comparable."],
			["Site", "Account", "Utility", "ZIP", "Rate", "Code", "TOU", "Std offer (comparison basis)",
			 "kWh in", "Peak kW in", "Modeled $", "Energy $", "Demand $", "Other $", "¢/kWh", "Status"]];
		// Same reason as the Executive Summary: report the demand figure that was
		// actually sent to the tariff API, not the rounded one on screen.
		const tarPeak = (r) => {
			const a = accounts[String(r.location_id)];
			return a ? Number(a.peakKw.toFixed(2)) : r.peak_kw;
		};
		for (const r of rows) {
			for (const t of RateWorkbook._ratesFor(r.location_id)) {
				const status = t.error ? ("Errored — " + String(t.error).slice(0, 140))
					: (t.deliveryOnly ? "Delivery-only utility — not comparable to a bundled bill"
					: (t.nonService ? "Not full-requirements service — not comparable"
					: (t.demandIncomplete ? "Bills no demand charge on a demand-metered load"
					: ((r.basis_mismatch && t.isUtilityDefaultPick)
						? "Comparable, but priced far from the bill — check it covers the same service"
						: "Comparable"))));
				tar.push([r.site, r.account_code, t.lseName, r.zip, t.tariffName, t.tariffCode,
					t.isTOU ? "Yes" : "No", t.isUtilityDefaultPick ? "Yes" : "No",
					r.annual_kwh, tarPeak(r),
					money(t.modeledAnnualCost), money(t.modeledEnergy), money(t.modeledDemand),
					money(t.modeledOther), cents(t.modeledAnnualCost, r.annual_kwh), status]);
			}
		}
		sheets.push({ name: "Tariff Results", rows: tar });

		// ---- Actual vs Modeled ------------------------------------------------
		// Compared by charge GROUP rather than line by line. A utility reuses one
		// label for structurally different charges (three rows all called
		// "Distribution Charges", one of them the demand charge) and the bills word
		// the same charge differently again, so a line-for-line match is not
		// available. Group differences sum exactly to the total, which is the part
		// worth trusting.
		const avm = [["Actual vs modeled — charge by charge, for every rate"],
			["What was actually billed against what each utility rate would have charged for the same months. The actual side comes from UBM's charge categories on the monthly feed, which reconcile to the billed total; the billing line-item table is deliberately not used — see the Data & Methodology sheet."],
			["Site", "Account", "Utility rate", "Code", "Charge group", "Actual $", "Modeled $",
			 "Difference $", "Basis / caveat"]];
		for (const r of rows) {
			const a = accounts[String(r.location_id)];
			if (!a) continue;
			const acct = { locationId: a.id, locationName: a.name, months: a.months,
				chgTotals: a.chgTotals, actualAnnual: a.actualAnnual };
			for (const t of RateWorkbook._ratesFor(r.location_id)) {
				if (t.modeledAnnualCost == null) continue;
				const cmp = RatePricing._compareForRate(acct, t);
				for (const g of cmp.groups) {
					avm.push([r.site, r.account_code, t.tariffName, t.tariffCode, g.group,
						g.actual, g.modeled, g.delta,
						g.basis + (g.oneSided ? "  |  one side only — the other side has no counterpart charge" : "")]);
				}
				avm.push([r.site, r.account_code, t.tariffName, t.tariffCode, "TOTAL",
					cmp.actualTotal, cmp.modeledTotal,
					Number((cmp.modeledTotal - cmp.actualTotal).toFixed(2)),
					cmp.varianceHigh
						? ("charge categories total " + cmp.actualTotal + " against a billed total of "
							+ cmp.baselineTotal + " (" + cmp.variancePct + "%) — investigate before relying on the split")
						: "categories reconcile to the billed total"]);
			}
		}
		sheets.push({ name: "Actual vs Modeled", rows: avm });

		// ---- Actual Charge Detail ---------------------------------------------
		const acd = [["Actual billed charges by category"],
			["From UBM, split by invoice, plus any charges entered by hand (see Account Detail). This is the actual side of the comparison, shown once per account rather than repeated against every rate. Unclassified is billed cost UBM assigns to no category; it is carried explicitly rather than spread across the others so the total stays exact."],
			["Site", "Account", "Stream", "Consumption", "Generation", "Commodity", "Demand",
			 "Customer", "Taxes", "Other", "Unclassified", "TOTAL"]];
		const CHG = ["consumption", "generation", "commodity", "demand", "customer", "taxes", "other", "unclassified"];
		for (const r of rows) {
			const a = accounts[String(r.location_id)];
			if (!a) continue;
			const c = a.chgTotals || {}, sup = a.chgSupply || {};
			const del = {};
			for (const k of CHG) del[k] = (Number(c[k]) || 0) - (Number(sup[k]) || 0);
			if (a.supplyAnnual) {
				acd.push([r.site, r.account_code, "SUPPLY"].concat(
					CHG.map(k => money(sup[k])), [money(a.supplyAnnual)]));
			}
			acd.push([r.site, r.account_code, a.supplyAnnual ? "DELIVERY / OTHER" : "ALL INVOICES"].concat(
				CHG.map(k => money(del[k])), [money(a.actualAnnual - a.supplyAnnual)]));
			acd.push([r.site, r.account_code, "ACCOUNT TOTAL"].concat(
				CHG.map(k => money(c[k])), [money(a.actualAnnual)]));
		}
		sheets.push({ name: "Actual Charge Detail", rows: acd });

		// ---- Line Item Comparison ---------------------------------------------
		const li = [["Line item comparison"],
			["The modeled charge components behind each rate's total. The actual side is billed as invoices (supply / delivery) rather than as tariff components, so the totals compare but the components do not map one to one."],
			["Site", "Account", "Rate", "Code", "Charge component", "Quantity", "Unit", "Unit rate", "Modeled $"]];
		for (const r of rows) {
			for (const t of RateWorkbook._ratesFor(r.location_id)) {
				for (const x of (t.lines || [])) {
					li.push([r.site, r.account_code, t.tariffName, t.tariffCode, x.name,
						Number((Number(x.qty) || 0).toFixed(2)), x.qty_unit || "",
						Number((Number(x.rate) || 0).toFixed(5)), money(x.cost)]);
				}
			}
		}
		sheets.push({ name: "Line Item Comparison", rows: li });

		// ---- Not Modeled ------------------------------------------------------
		// The sheet that makes the account count reconcile. Without it a reader
		// comparing the app's account list against the results has no way to tell
		// whether an account is missing on purpose.
		const skipped = RateClassData.skippedRows();
		const nm = [["Accounts not modeled"],
			["Excluded from every figure in this workbook, and listed here with the reason so the account count in the results can always be reconciled against the account count in the app."],
			["Account / location", "ZIP", "Actual $ over the window", "Why it was not modeled"]];
		for (const x of skipped) nm.push([x.location, x.zip, money(x.actual_annual), x.reason]);
		if (!skipped.length) nm.push(["—", "", "", "Every eligible account was modeled."]);
		sheets.push({ name: "Not Modeled", rows: nm });

		sheets.push({ name: "Data & Methodology",
			rows: RateWorkbook._methodologyRows(customer, pm, rows, term, windowLabel) });
		return sheets;
	},

	// The workbook is read away from the app, so what was done and what it cannot
	// answer are written into it rather than left to be inferred from the numbers.
	_methodologyRows(customer, pm, rows, term, windowLabel) {
		const R = [];
		const p = (t) => R.push([t]);
		p(customer + " — tariff comparison: data & methodology");
		p("");
		p("Scope");
		p("UBM customer " + (pm.customerId || "") + ". "
			+ (pm.scope === "all accounts" ? "All eligible electric accounts." : "One account: " + pm.scope + ".")
			+ " " + rows.length + " account(s) modeled out of " + (pm.locationsFound || rows.length)
			+ " found; " + ((pm.skipped || []).length) + " not modeled, each named with a reason on the Not Modeled sheet.");
		p("The grain is the physical account, not the site. Two accounts at one site can differ by orders of magnitude in consumption and qualify for different rate classes, so rolling them together would model a load profile that does not exist.");
		p("");
		p("Analysis period");
		p("Each account is anchored on its OWN most recent " + term + " months (" + windowLabel
			+ " across the portfolio). A shared window would price a closed account against months it has no bills for, which reads as a large fake saving. Months more than one month older than an account's own window are dropped, so a data gap cannot build a multi-year request the tariff API rejects.");
		p("");
		p("Actual cost");
		p("In a deregulated market the same meter is billed twice: a Supply Only invoice from the competitive supplier and a Distribution Only invoice from the utility. Actual cost is the two together. A supplier change opens a new virtual account under a supplier-assigned number; those are chained back together by virtual account group, and the supply and delivery chains are joined by the utility's account number, which both begin under. Nothing is double-counted: consumption is taken from the delivery bill, which is the metered volume, and falls back to the supply bill's generation figure only for a month where the supplier alone billed.");
		p("A third bill type, Full Service, is the utility supplying and delivering on one invoice. Those accounts hold no competitive contract, so no contract-versus-utility figure is reported for them; the alternative-rate comparison still applies and is what to read.");
		const typed = rows.filter(r => r.entered_months);
		if (typed.length) {
			p("Figures entered by hand: " + typed.length + " account(s) include months where UBM had no bill, or only part of one, and someone filled in the missing usage, demand or charges on the page. They only ever fill blanks; a figure UBM billed is never replaced. The Account Detail sheet names each one. An entered charge is a single amount, so it is divided between charge categories in the proportions of the account's own billed months. Affected: "
				+ typed.map(r => r.account_code + " (" + r.entered_months + " month(s))").join(", ") + ".");
		}
		p("");
		p("Utility comparison");
		p("Every currently effective, non-closed, commercial (GENERAL customer class) rate class published by the serving utility was priced on the account's own monthly consumption and demand readings through the Arcadia/Genability tariff API, as one annual calculation per rate. These are bundled utility rates — delivery plus default generation — which is what the account would have paid had it never gone to a competitive supplier, so they are comparable to supply and delivery combined.");
		p("The serving utility is taken from the vendor on the bill. A ZIP is rarely served by one utility: the lookup also returns co-ops and munis whose territory merely overlaps it, and a site cannot join a co-op, so pricing their schedules would produce a cheapest rate the customer could never buy. Where the bill's vendor cannot be matched to any utility in the ZIP, every utility there is priced and the account is flagged rather than silently narrowed to none.");
		p("Excluded before pricing: riders and surcharges (a rider alone is one line, sometimes a credit, and models as a meaningless bill), closed and grandfathered schedules, residential and special-use classes, unmetered schedules and EV-charging schedules. Economically identical net-metering and fuel-mix variants of the same rate are collapsed to one so they do not crowd out distinct rates.");
		p("Difference = modeled utility cost minus actual cost. Positive means the utility rate would have cost more, i.e. the current arrangement is the cheaper one.");
		p("");
		p("Data quality protections");
		p("An account is not modeled at all when it has no bills in the window, no ZIP, a non-U.S. location (the tariff database covers U.S. utilities only, and a non-U.S. postcode collides with a five-digit U.S. ZIP and resolves to the wrong utility), no consumption, or no billed cost. Every such account is named on the Not Modeled sheet with the reason.");
		p("Where demand readings are missing (real usage against 0 kW), impossibly high (implied load factor under 2%) or impossibly low (implied load factor over 100%), the modeled demand charge is wrong — and on a demand-metered account that is the largest component of the bill. Those accounts are priced and shown, but no recommendation is made for them and their figures are kept out of the portfolio totals.");
		p("Rates that model below roughly 2 cents/kWh are not full-requirements service (parallel generation, standby, incremental-load pricing) and are excluded from the ranking. Texas delivery-only wires utilities are excluded on the same grounds: their published tariffs carry no energy component, so their modeled bill is not comparable to a bundled actual bill.");
		p("");
		p("Limitations");
		p("1. Time-of-use and hourly-priced rates are modeled on a default load shape because interval data is not available. They are flagged in the Notes column and should be read as directional.");
		p("2. Rate eligibility comes from each tariff's published applicability limits, not from service voltage or contract terms. Some rates listed would not genuinely be offered to the account. Read the comparison basis and the cheapest applicable rate, not the full range.");
		p("3. Where the utility publishes no schedule typed as its standard offer — usual on commercial accounts, where every rate comes back as an alternative — the cheapest applicable rate is used as the comparison basis instead, and the basis used is stated per account. Before a figure goes to a client the applicable rate should be confirmed against the utility's published Price to Compare.");
		p("4. UBM often records vendor_name as the utility on the supply invoice too, so the competitive supplier's trading name is not always recoverable. Where it is not, the supplier is identified by its supply account number instead.");
		p("5. Where UBM books no separate demand charge and carries the whole amount as consumption, energy and demand are shown combined on the actual side. Splitting them would produce a large negative on one and an equal positive on the other that cancel out and mean nothing.");
		p("6. The Actual vs Modeled sheet compares at charge-group level, not line by line, for the reasons given on that sheet. Group differences sum exactly to the total.");
		p("7. UBM's billing line-item table was tested as the source for the actual side and rejected: on the accounts checked it held only 25-60% of what was actually billed, which would have understated actual cost by roughly a third to a half and made every contract look better than it was. The actual side therefore comes from the monthly usage table's charge-category columns, the same source as the totals; whatever those categories do not account for is carried as an explicit Unclassified line so the totals stay exact.");
		p("8. Charges the modeled rate produces no counterpart for — most often taxes, which the tariff API does not carry — would still be payable on the utility rate. Where that happens the account's difference is overstated by roughly that amount, and the app flags it on screen.");
		p("9. Tariffs are priced against today's published schedules. Genability versions tariffs internally and resolves the correct version per billing period, but a rate that changed mid-window is worth spot-checking before a figure is quoted externally.");
		p("");
		p("Reproducibility");
		p("Run " + (pm.runAt || "") + " from the Rate Class Analysis page. Modeled costs come from the Arcadia/Genability tariff API; actual costs from UBM's monthly usage reporting. A failed tariff call is retried three times with backoff and, if it still fails, counted and reported rather than dropped — an errored rate could have been the cheapest one.");
		return R;
	},

	// Wired to the export button.
	async exportWorkbook() {
		const rows = RateClassData.filteredPortfolio();
		if (!rows.length) {
			showAlert("Run an analysis first", "warning");
			return;
		}
		await storeValue("rc_loading", true);
		await storeValue("rc_progress", "Generating the report…");
		try {
			const sheets = RateWorkbook.buildWorkbook();
			const pm = RateClassData.portfolioMeta();
			const who = pm.customerName
				|| ((typeof RC_CustomerSelect !== "undefined" && RC_CustomerSelect.selectedOptionLabel) || "customer");
			const slug = (v) => String(v).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
			// A single-account run named only after the customer produces a file that
			// reads as the whole portfolio and holds one account of fifty-eight. The
			// account goes in the name so the two cannot be confused on disk, where
			// the sheet that explains the scope is not visible.
			const single = rows.length === 1 && appsmith.store.rc_single_account
				? "-" + slug(rows[0].account_code || rows[0].site || "account")
				: "";
			const stem = "rate-class-analysis-" + slug(who) + single
				+ "-" + moment().format("YYYYMMDD");

			if (RateWorkbook._xlsxAvailable()) {
				const wb = XLSX.utils.book_new();
				for (const sh of sheets) {
					XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sh.rows),
						String(sh.name).slice(0, 31));
				}
				const b64 = XLSX.write(wb, { bookType: "xlsx", type: "base64" });
				await download("data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64," + b64,
					stem + ".xlsx");
				showAlert("Workbook downloaded — " + sheets.length + " sheets, " + rows.length + " account(s)", "success");
				return;
			}
			// Fallback: SpreadsheetML 2003. Excel opens it with the tabs intact and
			// warns once that the format differs from the extension. Say so, rather
			// than leaving someone to wonder whether the file is broken.
			await download(RateWorkbook._toSpreadsheetXml(sheets), stem + ".xls", "application/vnd.ms-excel");
			showAlert("Workbook downloaded as Excel XML — " + sheets.length
				+ " sheets. Excel may warn once that the format differs from the .xls extension; open it anyway.", "success");
		} catch (e) {
			showAlert("Could not build the workbook: " + ((e && e.message) || e), "error");
		} finally {
			await storeValue("rc_loading", false);
			await storeValue("rc_progress", "");
		}
	}
}
