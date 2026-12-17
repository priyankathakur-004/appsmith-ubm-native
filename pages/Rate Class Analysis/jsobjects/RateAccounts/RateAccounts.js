export default {
	// =====================================================================
	// Billing data to accounts: groups the monthly rows into physical accounts and
	// works out each one's window, totals, warnings and whether it can be priced.
	//
	// The grain is the PHYSICAL account, never the virtual account and never the
	// bill type. In a deregulated market UBM bills one meter twice, a Supply Only
	// invoice from the supplier and a Distribution Only invoice from the utility,
	// and the two must be one account before anything is priced, or each half is
	// compared against a bundled utility tariff it is not comparable to.
	// =====================================================================

	// The usage rows grouped into physical accounts, keyed by account_key. Grouping
	// on the virtual account or the bill type would list one meter twice, once as
	// Supply Only and once as Distribution Only, and neither half can be priced on
	// its own.
	groupByAccount(rows) {
		const byAcct = new Map();
		for (const r of rows) {
			const key = String(r.account_key != null ? r.account_key : r.location_id);
			if (!byAcct.has(key)) byAcct.set(key, []);
			byAcct.get(key).push(r);
		}
		return byAcct;
	},

	// =====================================================================
	// One account, assembled from its monthly rows
	// =====================================================================
	// The single place a physical account's identity, window and totals are worked
	// out. Both the inventory listing and the run call it, so the table can never
	// describe an account differently from the way it is priced \u2014 the earlier build
	// had two copies of this logic and they had already begun to drift (the run
	// checked country, the listing did not).
	//
	// Returns null only when the account has no months at all.
	_accountSpec(key, list) {
		if (!list || !list.length) return null;
		// Identity fields are read across the whole series rather than off list[0]:
		// several of them (a post-change supply account code, a supplier name) are
		// null for the earlier months, so depending on which row happens to arrive
		// first would silently drop them.
		const firstOf = (k) => {
			for (const row of list) { const v = TariffApi._pickStr(row, [k]); if (v) return v; }
			return "";
		};
		const term = RateAccounts.analysisTerm();
		let sorted = list.slice().sort((a, b) => (a.month < b.month ? 1 : -1));

		// The two invoices for one month do not arrive together. On an account billed
		// separately for supply and delivery, the supplier's bill and the utility's
		// land days or weeks apart, so the newest month routinely has one and not the
		// other. Pricing it compares a full month of usage against half a month of
		// cost — Marion's August 2026 came in with $36,367 of supply, no delivery at
		// all and 0 kW, understating the year by about $20,900 and adding a third
		// "no demand reading" month that was only a bill in transit.
		//
		// Trailing months only. A one-sided month in the middle of the window is a
		// real gap in the billing history and belongs in the picture; a one-sided
		// month at the end is almost always just the other bill not being here yet.
		//
		// At most two. A bill runs a few weeks late, not the better part of a year:
		// beyond two consecutive one-sided months this is how the account is billed,
		// not a delay, and that belongs in the picture. Without the cap the loop ran
		// until it found a month with both invoices and took everything newer with
		// it — one Pennsylvania account with ten months of history was cut to one and
		// dropped out of the run entirely.
		const twoStream = sorted.some(r => (Number(r.supply_charges) || 0) !== 0
			&& (Number(r.delivery_charges) || 0) !== 0);
		const MAX_IN_TRANSIT = 2;
		let incompleteDropped = 0;
		// A side someone typed in counts as arrived, even if they typed zero.
		const arrived = (r, f) => (Number(r[f + "_charges"]) || 0) !== 0 || (r.entered || []).indexOf(f) >= 0;
		if (twoStream) {
			while (sorted.length > 1 && incompleteDropped < MAX_IN_TRANSIT) {
				const m0 = sorted[0];
				if (arrived(m0, "supply") && arrived(m0, "delivery")) break;
				sorted = sorted.slice(1);
				incompleteDropped += 1;
			}
		}

		// Newest `term` months, then drop anything more than a month older than that
		// window: a data gap would otherwise build a multi-year /calculate window
		// Genability rejects, and every rate would come back errored.
		const desc = sorted.slice(0, term);
		const newest = moment(desc[0].month);
		const kept = desc.filter(r => newest.diff(moment(r.month), "months") <= term + 1);
		const months = kept.map(r => ({
			month: r.month,
			kwh: Number(r.kwh) || 0,
			kw: Number(r.kw) || 0,
			// Actual cost is both invoices together — that is what the site paid, and
			// the only figure comparable to a bundled utility tariff.
			actual: Number(r.actual_charges) || 0,
			supply: Number(r.supply_charges) || 0,
			delivery: Number(r.delivery_charges) || 0,
			supplyAcct: TariffApi._pickStr(r, ["supply_account_code"]),
			fullService: Number(r.full_service_charges) || 0,
			// Which of this month's figures were typed in rather than billed. Absent
			// on a month that is entirely UBM's.
			entered: r.entered,
			enteredUnsplit: Number(r.entered_unsplit) || 0,
			// UBM's own classification of the bill. This is the actual side of the
			// charge comparison — see _buildLineItemCompare for why the line-item table
			// cannot be used for it.
			chg: {
				consumption: Number(r.chg_consumption) || 0,
				generation:  Number(r.chg_generation)  || 0,
				commodity:   Number(r.chg_commodity)   || 0,
				demand:      Number(r.chg_demand)      || 0,
				customer:    Number(r.chg_customer)    || 0,
				taxes:       Number(r.chg_taxes)       || 0,
				other:       Number(r.chg_other)       || 0
			},
			// Same categories, supplier's invoice only. The delivery side is the
			// remainder, so only one of the two needs carrying.
			chgSup: {
				consumption: Number(r.chg_consumption_sup) || 0,
				generation:  Number(r.chg_generation_sup)  || 0,
				commodity:   Number(r.chg_commodity_sup)   || 0,
				demand:      Number(r.chg_demand_sup)      || 0,
				customer:    Number(r.chg_customer_sup)    || 0,
				taxes:       Number(r.chg_taxes_sup)       || 0,
				other:       Number(r.chg_other_sup)       || 0
			}
		}));

		const site = firstOf("location_name") || `Account ${key}`;
		const acctCode = firstOf("account_code") || firstOf("client_account") || String(key);
		const zip = firstOf("postcode");
		const country = firstOf("country");
		const state = firstOf("state");
		// The bill's vendor is the serving utility. Passing it into the run stops
		// co-op and muni schedules that merely overlap the ZIP from being priced as
		// switchable options — a co-op serves a defined membership territory.
		const vendor = firstOf("vendor_name");
		const supplyVa = firstOf("supply_va_ids");
		const deliveryVa = firstOf("delivery_va_ids");
		const supplyAcct = firstOf("supply_account_code");
		const supplier = firstOf("supplier_name");

		const sum = (f) => months.reduce((t, m) => t + f(m), 0);
		const actualAnnual = sum(m => m.actual);
		const supplyAnnual = sum(m => m.supply);
		const deliveryAnnual = sum(m => m.delivery);
		const fullServiceAnnual = sum(m => m.fullService);
		const annualKwh = sum(m => m.kwh);
		const peakKw = months.reduce((mx, m) => Math.max(mx, m.kw), 0);
		const CHG_KEYS = ["consumption","generation","commodity","demand","customer","taxes","other"];
		const chgTotals = {}, chgSupply = {};
		for (const k of CHG_KEYS) {
			chgTotals[k] = sum(m => m.chg[k]);
			chgSupply[k] = sum(m => m.chgSup[k]);
		}
		// Whatever the categories do not account for. Carried explicitly so the
		// comparison still totals to what was actually billed.
		chgTotals.unclassified = actualAnnual - CHG_KEYS.reduce((t, k) => t + chgTotals[k], 0);
		// The part of that which was typed in on an account whose bills give no way to
		// divide it. It is not billed cost UBM failed to classify, so the comparison
		// shows it separately.
		chgTotals.enteredUnsplit = sum(m => m.enteredUnsplit);
		chgSupply.unclassified = supplyAnnual - CHG_KEYS.reduce((t, k) => t + chgSupply[k], 0);
		// A competitive contract exists only where the supplier billed separately. A
		// Full Service invoice is the utility doing both, so there is no contract to
		// compare and reporting a saving against one would be inventing it.
		const hasSupply = supplyAnnual !== 0;
		const enteredMonths = months.filter(m => m.entered && m.entered.length).length;

		const vaLabel = [supplyVa ? supplyVa + " (supply)" : "", deliveryVa ? deliveryVa + " (delivery)" : ""]
			.filter(Boolean).join(" / ");
		// UBM records vendor_name as the utility on the supply invoice too, so the
		// competitive supplier's trading name usually isn't recoverable. Where it
		// isn't, the supply account number identifies the supplier instead.
		const supplierLabel = (supplier && RateAccounts._normUtility(supplier) !== RateAccounts._normUtility(vendor))
			? supplier
			: (supplyAcct
				// Often the supplier bills under the delivery account's own number, and
				// repeating that number in the Supplier column says nothing.
				? (supplyAcct.replace(/\D/g, "") === String(acctCode || "").replace(/\D/g, "")
					? "Supplier not named in UBM"
					: `Supplier not named (supply account ${supplyAcct})`)
				: (hasSupply ? "not distinguished in UBM" : ""));

		return {
			id: String(key), site, acctCode,
			// Label carries the account number: with several accounts per site the site
			// name alone doesn't identify a row.
			name: acctCode ? `${site} — ${acctCode}` : site,
			locationId: TariffApi._pickNum(list[0], ["location_id"]),
			zip, country, state, vendor,
			supplier, supplierLabel, supplyAcct,
			vaLabel, supplyVa, deliveryVa,
			accountStatus: firstOf("account_status"),
			billTypes: firstOf("bill_types"),
			uom: firstOf("uom") || "kWh",
			months, monthCount: months.length,
			periodFrom: months.length ? months[months.length - 1].month.slice(0, 7) : "",
			periodTo: months.length ? months[0].month.slice(0, 7) : "",
			annualKwh, peakKw,
			actualAnnual, supplyAnnual, deliveryAnnual, fullServiceAnnual, hasSupply,
			// Does the actual cost cover supply as well as delivery? A Distribution
			// Only account is billed for delivery alone — nobody sold it energy under
			// this account — so its actual IS a delivery figure and only a delivery
			// tariff is comparable to it. Everything downstream that assumes a bundled
			// bill has to know the difference.
			bundledActual: (supplyAnnual !== 0) || (fullServiceAnnual !== 0),
			chgTotals, chgSupply,
			incompleteDropped,
			enteredMonths,
			blocker: RateAccounts._blockingIssue(months, zip, country, state, vendor),
			warning: RateAccounts._dataWarning(months, vendor, firstOf("account_status"), incompleteDropped)
		};
	},

	// =====================================================================
	// Supply contract renewal
	// =====================================================================
	// A change of supplier opens a new virtual account under a supplier-assigned
	// number partway through the window. On the validated EnerNova workbook this
	// was the single largest driver of the twelve-month result — four of five
	// accounts moved in Nov/Dec 2025, adding about $209,700 between them — so a
	// comparison that does not surface it attributes to the utility a difference
	// that actually came from a renewal.
	//
	// Everything needed is already per month in RC_CustomerUsage: supply_account_code
	// is null until the change and carries the new number afterwards.
	//
	// Accounts that did NOT change are reported too, with their single rate. Their
	// absence would read as "not checked" rather than "nothing happened", which is
	// the more useful thing to know. Returns null only where there is no supply
	// stream at all — a full-service account has no supply rate to compare.
	_supplierChange(spec) {
		const months = (spec.months || []).slice().sort((a, b) => (a.month < b.month ? -1 : 1));
		if (!months.length || !spec.hasSupply) return null;

		const cents = (list) => {
			const kwh = list.reduce((t, m) => t + m.kwh, 0);
			const sup = list.reduce((t, m) => t + m.supply, 0);
			return kwh > 0 ? (sup / kwh) * 100 : null;
		};
		const totalKwh = months.reduce((t, m) => t + m.kwh, 0);
		const supplyAnnual = months.reduce((t, m) => t + m.supply, 0);
		const idx = months.findIndex(m => m.supplyAcct);
		const changed = idx > 0 && idx < months.length;

		// The month the change lands in carries bills from both suppliers, so it
		// belongs to neither rate — including it drags the new rate back towards the
		// old one and understates the increase. It stays in the totals, which are
		// what was actually paid; it is only left out of the two rates.
		const oldC = changed ? cents(months.slice(0, idx)) : cents(months);
		const after = months.slice(idx + 1);
		const newC = changed ? (after.length ? cents(after) : cents(months.slice(idx))) : oldC;
		if (oldC == null || newC == null) return null;

		// The whole account re-priced with the old supply rate held for all twelve
		// months: delivery is untouched, only the supply component moves. Comparing
		// supply alone would understate what the renewal cost the site as a whole.
		const atOldRate = (spec.actualAnnual - supplyAnnual) + totalKwh * (oldC / 100);
		return {
			account: spec.acctCode,
			site: spec.site,
			changed: changed,
			label: changed ? (spec.acctCode + " → " + months[idx].supplyAcct
				+ " (" + moment(months[idx].month).format("MMM YYYY") + ")") : "unchanged",
			changedAt: changed ? String(months[idx].month).slice(0, 7) : "",
			oldCents: Number(oldC.toFixed(2)),
			newCents: Number(newC.toFixed(2)),
			changePct: (changed && oldC) ? Number((((newC - oldC) / oldC) * 100).toFixed(1)) : 0,
			monthsBefore: changed ? idx : months.length,
			monthsAfter: changed ? Math.max(1, months.length - idx - 1) : 0,
			actualAnnual: Number(spec.actualAnnual.toFixed(2)),
			atOldRate: Number(atOldRate.toFixed(2)),
			extraCost: Number((spec.actualAnnual - atOldRate).toFixed(2))
		};
	},

	// Why this account cannot be priced at all. Anything returned here keeps the
	// account out of a run and onto the Not modeled list with this text as the
	// reason — never dropped silently, because a results count that doesn't match
	// the account count with no explanation is worse than no result.
	_blockingIssue(months, zip, country, state, vendor) {
		if (!months || !months.length) return "No bills in the last 24 months — nothing to price";
		// Arcadia/Genability only covers U.S. utilities. A non-U.S. postal code
		// collides with a five-digit U.S. ZIP and resolves to the wrong utility (a
		// Mexican CP 20355 → Pepco in Washington DC), producing a meaningless
		// comparison. Refuse rather than model it.
		if (country && !RateAccounts._isUSCountry(country)) {
			return `Outside the US (${country}${state ? ", " + state : ""}) — Arcadia covers U.S. utilities only`;
		}
		if (!zip || String(zip).trim().length < 3) return "No ZIP on file — cannot look up tariffs";
		// No consumption means there is nothing for a tariff to price against: every
		// rate returns its fixed charge only, and comparing that to a real bill is
		// meaningless. Seen on unmetered and standby accounts.
		const kwh = months.reduce((t, m) => t + (Number(m.kwh) || 0), 0);
		if (kwh <= 0) return `No consumption across ${months.length} month(s) — nothing for a rate to price`;
		const paid = months.reduce((t, m) => t + (Number(m.actual) || 0), 0);
		if (paid === 0) return "No billed cost recorded — nothing to compare a modeled cost against";
		return "";
	},

	// Problems that don't stop the run but change how much the answer is worth.
	// Phrased as what it means for the analysis rather than as a data-quality
	// verdict, because that is the decision the reader is making.
	// Every problem this account has, not just the first one found. These are
	// independent faults and an account can carry several: one in the list has six
	// months of history AND no demand reading in any of them, and reporting only
	// the short history hid the bigger of the two behind the smaller. This column
	// is what someone reads to decide whether an account is worth spending minutes
	// on, so it has to show the whole picture.
	_dataWarning(months, vendor, accountStatus, incompleteDropped) {
		const term = RateAccounts.analysisTerm();
		const out = [];
		// Said out loud because it moves the window: the reader is looking at an
		// older twelve months than the calendar suggests, and that is not something
		// to discover by noticing the end date.
		if (incompleteDropped) {
			out.push(incompleteDropped + " recent month(s) left out — only one of the two invoices had arrived");
		}
		// A closed account is still worth pricing — what it paid against what the
		// utility would have charged is a real historical figure, and dropping it
		// would quietly shrink the portfolio total. But nobody can move a closed
		// account onto a better rate, so the recommendation is reporting only, and
		// that has to be said before someone carries it into a renewal conversation.
		if (/closed/i.test(String(accountStatus || ""))) {
			out.push("Account is closed — the comparison is historical, there is no rate to move it to");
		}
		const entered = months.filter(m => m.entered && m.entered.length).length;
		if (entered) out.push(`${entered} month(s) use figures entered by hand`);
		if (!vendor) out.push("No utility on the bills — every utility serving the ZIP will be priced");
		if (months.length < term) out.push(`Only ${months.length} of ${term} months of data`);
		const kwIssues = RateAccounts.demandIssues(months);
		if (kwIssues.missing) out.push(`${kwIssues.missing} month(s) with usage but no demand reading — demand charges under-modeled`);
		if (kwIssues.spike) out.push(`${kwIssues.spike} month(s) with an implausibly high demand reading — demand charges over-modeled`);
		if (kwIssues.under) out.push(`${kwIssues.under} month(s) with a demand reading too low for the usage — demand charges under-modeled`);
		return out.join(" · ");
	},

	// How many months have a kW reading that cannot be right. The account list warns
	// on these and the pricing withholds its recommendation on them, so both read
	// the one set of rules.
	demandIssues(months) {
		const kwh = (m) => Number(m.kwh) || 0;
		const kw = (m) => Number(m.kw) || 0;
		// Detect a broken demand (kW) feed. A month with real consumption but
		// 0 kW is physically impossible (5,000 kWh/mo ⇒ ≥7 kW average), so it's
		// missing source data, not a genuinely demand-free month. When demand is
		// missing, demand charges are under-modeled: every rate looks cheaper
		// than it is (inflated savings) and — worse — with peakKw stuck near 0
		// the "no-demand-charge" exclusion can't fire, so a low-demand /
		// transmission-voltage rate wins as a bogus "best" (e.g. Ross Park Mall,
		// both months 0 kW → "General - Transmission" +49.5%). Small telecom-type
		// sites (a few hundred kWh, genuinely ~0 kW) stay under the floor.
		const missing = months.filter(m => kwh(m) >= 5000 && kw(m) <= 0).length;
		// Spurious HIGH demand: a kW reading so large the implied monthly load
		// factor is physically impossible. LF = kWh / (kW × ~730 h/mo); below ~2%
		// the peak is >50× the average, which is a metering error, not real load
		// (e.g. 842 Margery 3,808 kWh @ 3,450 kW = 0.15%). These inflate demand
		// charges wildly and make every rate's cost meaningless. Require kW > 50 so
		// genuinely tiny/peaky small sites aren't caught.
		const spike = months.filter(m => kw(m) > 50 && kwh(m) > 0
			&& (kwh(m) / (kw(m) * 730)) < 0.02).length;
		// Under-reported demand: a NONZERO kW so low the implied load factor exceeds
		// 100% — impossible, since average demand can't exceed the peak (e.g. La Plaza
		// 1,521,793 kWh @ 391 kW = 533% LF). The demand reading is undercounted, so
		// demand-based rates are under-modeled exactly like the 0-kW case. Using >1.0
		// (100%) makes this a zero-false-positive signal.
		const under = months.filter(m => kw(m) > 0
			&& (kwh(m) / (kw(m) * 730)) > 1.0).length;
		return { missing, spike, under };
	},

	analysisTerm() {
		const t = Number(appsmith.store.rc_term);
		return (t === 24 || t === 36) ? t : 12;
	},

	// Can tariffs be looked up for this account at all? Same two tests as the first
	// blockers above.
	hasTariffArea(zip, country) {
		return RateAccounts._isUSCountry(country) && String(zip || "").trim().length >= 3;
	},

	// Is this country value the United States? (Genability only covers U.S.)
	// Empty/unknown is treated as U.S. so we don't block legacy rows with no
	// country set. Normalizes "U.S.A.", "United States", etc.
	_isUSCountry(c) {
		const v = String(c || "").trim().toUpperCase().replace(/\./g, "").replace(/\s+/g, " ");
		if (!v) return true;
		return ["US", "USA", "U S", "U S A", "UNITED STATES", "UNITED STATES OF AMERICA", "AMERICA"].indexOf(v) >= 0;
	},

	// Utility names arrive in three dialects — the bill vendor ("Penelec"), the
	// Genability LSE name ("Pennsylvania Electric Co") and UBM's vendor list — so
	// matching needs both a normaliser and a small alias table for the cases where
	// the trading name shares no words with the legal name.
	_UTILITY_ALIASES: {
		"penelec": "pennsylvania electric",
		"met ed": "metropolitan edison",
		"metconstellation": "metropolitan edison",
		"ppl": "ppl electric",
		"west penn power": "west penn power",
		"ohio edison": "ohio edison",
		"aep ohio": "ohio power",
		"comed": "commonwealth edison",
		"com ed": "commonwealth edison",
		"jcpl": "jersey central power",
		"pseg": "public service electric",
		"ku energy": "kentucky util",
		"heco": "hawaiian electric",
		"hawaii electric light": "hawaiian electric light",
		"owen electric ky": "owen electric",
		"south central oh power": "south central power",
		"city williamstown util dept": "williamstown util",
		"bethel village util": "village bethel",
		"grgtwnutil": "village georgetown",
		"bge": "baltimore gas & electric",
		"pepco": "potomac electric power",
		"met-ed": "metropolitan edison",
		"peco-payment processing": "peco energy",
		"pse&g": "public service electric & gas",
		"dominion virginia power": "dominion energy",
		"dominion energy north carolina": "dominion energy",
		"duke energy progress": "duke energy (progress energy carolinas",
		"novec": "northern virginia electric",
		"southern md electric -smeco": "southern maryland electric",
		"anec-a&n electric": "a & n electric",
		"bvu authority": "bristol virginia util",
		"city dover util": "dover city",
		"city lumberton": "lumberton city",
		"city wilson": "wilson energy",
		"mayor & council middletown": "town middletown"
	},

	// Alias keys and values are written in the form this returns before the lookup.
	_normUtility(name) {
		const n = String(name || "").toLowerCase()
			.replace(/['’]/g, "")
			.replace(/[.,]/g, " ")
			// UBM puts its own vendor number after some names: "Duke Energy 1094",
			// "BGE (9701)", "... COOPERATIVE (SVEC 10683)".
			.replace(/\([^()]*\d{3,}[^()]*\)\s*$/, " ")
			.replace(/\s\d{3,}\s*$/, " ")
			// One kind of company, spelled several ways: "R E M C", "Rural EMC", "REMC".
			.replace(/\b(r ?e ?m ?c|rural e ?m ?c)\b/g, "remc")
			.replace(/\bco-?op(erative)?\b/g, " ")
			.replace(/\b(utility|utilities|utils?)\b/g, "util")
			.replace(/\belec\b/g, "electric")
			.replace(/\blt\b/g, "light")
			.replace(/\b(co|corp|inc|llc|lp|company|the|of|and)\b/g, " ")
			.replace(/\s+/g, " ").trim();
		return RateAccounts._UTILITY_ALIASES[n] || n;
	}
}
