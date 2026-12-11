export default {
	// =====================================================================
	// Pricing one account: pick the rate classes it could take, price its months on
	// each, rank them, and compare the modeled charges with what was billed.
	// Nothing here writes to the store.
	// =====================================================================

	// Cap the number of tariffs modeled for ONE account so a zip with hundreds of
	// tariffs can't lock up the browser. If we hit the cap we say so.
	_MAX_TARIFFS: 80,

	// How many Genability calc calls run concurrently for a single account.
	_CALC_CONCURRENCY: 6,

	// =====================================================================
	// Shared per-location pipeline (steps 2-5)
	// =====================================================================
	// Takes ONE location's 12-month profile and returns the ranked rate list +
	// meta, or { error } — it never writes to the store, so the single-location
	// screen and the portfolio run can share it without fighting over rc_*.
	//
	//   months  – newest-first [{ month, kwh, kw, actual }]
	//   ctx     – { zip, locationName, actualAnnual, monthCount }
	//   cache   – per-run { lses: {}, tariffs: {} }; a customer whose sites share
	//             a utility then pays for the LSE/tariff lookup only once
	//   opts    – { concurrency, onProgress, onNote }
	async _analyzeLocation(months, ctx, cache, opts) {
		const zip = ctx.zip;
		const locationName = ctx.locationName;
		const actualAnnual = ctx.actualAnnual;
		const monthCount = ctx.monthCount;
		const o = opts || {};
		const concurrency = o.concurrency || RatePricing._CALC_CONCURRENCY;
		const report = async (m) => { if (o.onProgress) await o.onProgress(m); };
		const note = async (m) => { if (o.onNote) await o.onNote(m); };
		// --- 2. Look up serving utilities (LSEs) for the zip ---
		await report("Finding utilities for zip " + zip + "…");
		let lses = await TariffApi._cachedLses(zip, cache);
		// /lses returns more than utilities: state incentive programmes are carried
		// as pseudo-LSEs in the same list ("State of Texas Incentives" came back
		// alongside CenterPoint for 77049). They publish no retail service, so
		// pricing them is meaningless, and naming them in the unmatched-utility
		// warning made it read as though two companies served the site.
		lses = lses.filter(l => !/\bincentive/i.test(String(l && l.name || "")));
		// A ZIP is almost never served by one utility: Genability also returns the
		// rural co-ops and munis whose territory overlaps it, plus state incentive
		// "LSEs". A site cannot switch to a co-op — co-ops serve a defined membership
		// territory — so pricing their schedules alongside the incumbent's produces a
		// cheapest-rate winner the customer could never buy. When the caller knows who
		// actually serves the account (the vendor on the bill), keep only that LSE.
		if (ctx.servingUtility) {
			const want = RateAccounts._normUtility(ctx.servingUtility);
			const hit = lses.filter(l => {
				const have = RateAccounts._normUtility(l.name);
				return have === want || have.indexOf(want) >= 0 || want.indexOf(have) >= 0;
			});
			// Only narrow on a match. An unrecognised vendor name must not silently
			// empty the list — better to model every LSE and say so than to model none.
			if (hit.length) lses = hit;
		}
		if (!lses.length) {
			const fe = appsmith.store.rc_last_fetch_err;
			const msg = `Step 2: Genability /lses returned no utilities for zip ${zip}. ${fe ? "Fetch error: " + fe : "(If this is a CORS/network block, the Genability API may not be reachable from the browser.)"}`;
			return { error: msg, alert: "No utilities found for zip " + zip };
		}
		await note(`Step 2 OK: ${lses.length} utility/utilities for zip ${zip}.`);

		// --- 3. Pull every electric tariff across those LSEs, dedupe ---
		await report("Loading tariffs…");
		const tariffLists = await Promise.all(
			lses.map(lse => TariffApi._cachedTariffs(lse.lseId, zip, cache))
		);
		const byMtid = {};
		for (const list of tariffLists) {
			for (const t of list) {
				if (t && t.masterTariffId != null) byMtid[t.masterTariffId] = t;
			}
		}
		const allTariffs = Object.values(byMtid);

		// Genability's /tariffs returns EVERY record for the LSE: real rate
		// schedules AND riders/surcharges/add-ons (TCJA credit, smart-meter
		// rider, transmission service charge, etc.). Modeling a rider alone is
		// meaningless (it's one line, sometimes a credit → negative "bill"),
		// so keep only actual rate classes: DEFAULT (the standard rate) and
		// ALTERNATIVE (optional schedules a customer could switch to — these
		// are the commercial / General Power / large-power rates). NOTE:
		// Genability spells it "ALTERNATIVE", not "ALTERNATE"; matching the
		// wrong spelling silently drops every commercial rate and leaves only
		// the single Residential DEFAULT. RIDER / OPTIONAL_EXTRA are surcharges.
		const rateClasses = allTariffs.filter(t => {
			const tt = String(t && t.tariffType || "").toUpperCase();
			if (tt !== "DEFAULT" && tt !== "ALTERNATIVE" && tt !== "ALTERNATE") return false;
			// Drop rates not open to new enrollment — not options a customer could
			// switch to. Large IOUs carry hundreds of legacy "(Closed)" rates, and
			// "Grandfathered" rates are only kept by existing customers.
			const nm = String(t && t.tariffName || "").toLowerCase();
			if (nm.indexOf("closed") >= 0 || nm.indexOf("grandfathered") >= 0) return false;
			// Drop special-purpose EV-charging-infrastructure rates. These come
			// back GENERAL-classed (so the customerClass filter misses them) but a
			// hospital/office/plant can't take a "Public Electric Vehicle Charging"
			// rate — it models cheap (no demand) and would win as a bogus "best".
			// Utilities name these several ways: "Public Electric Vehicle Charging",
			// "EV Public Charging", "EV Level 3 DC Fast Charger", etc. Match the "EV"
			// abbreviation only as a whole word AND alongside a charging context, so
			// legitimate rates ("Level"/"Development") aren't caught by accident.
			// Unmetered schedules exist for street lighting, signage and similar fixed
			// loads billed on assumed usage. They model cheap because they carry no
			// demand component, so on a metered account they win as a bogus "best" —
			// seen taking the top slot on 5,980 kWh and 71,700 kWh accounts alike.
			// A site with a meter reading cannot take one.
			if (/\bunmeter(ed)?\b/.test(nm)) return false;
			// Supplemental service: standby, buyback, parallel generation and
			// incremental-load schedules price only the part of the load the customer
			// does NOT self-supply, so running a whole facility's usage through one
			// returns a fraction of a real bill. The effective-rate floor below was
			// meant to catch these but is a blunt instrument and let two through on a
			// live run — "Large General - Standby" priced 678,173 kWh at $14,741 and
			// produced a -623% contract-versus-utility figure. Excluding them by name
			// is exact where the floor is approximate.
			if (/\bstandby\b|\bback-?up\b|\bbuy-?back\b|parallel generation|supplemental|incremental load/.test(nm)) return false;
			// Dedicated-load schedules. An electric-heat, space-heat or water-heat rate
			// prices a heating circuit, a separately-metered rate prices a sub-meter,
			// and a signal rate prices a traffic signal — none of them price a whole
			// facility, so running a full year of plant usage through one returns a
			// figure that is cheap for a reason that has nothing to do with the
			// customer's rate. "General - Electric Heat, Separately Metered, North
			// System" came back as the comparison basis for a full-service account at
			// 4.66 c/kWh against 8.27 c/kWh actually paid. Eleven such schedules were
			// priced across this portfolio.
			//
			// Deliberately narrow: "Commercial and General - Heat Pump" is a real
			// whole-premises rate and stays, as does anything merely "Primary Metered".
			if (/\bseparately metered\b|\belectric heat\b|\bspace heat|\bwater heat|\bsignal\b/.test(nm)) return false;
			const isEvCharging = nm.indexOf("electric vehicle") >= 0
				|| nm.indexOf("vehicle charging") >= 0
				|| (/\bev\b/.test(nm) && (/charg/.test(nm) || /\bdc fast\b/.test(nm) || /fast charger/.test(nm)));
			if (isEvCharging) return false;
			if (t && t.isActive === false) return false;
			return true;
		});
		const ridersDropped = allTariffs.length - rateClasses.length;

		// Collapse economically-identical variants of the same rate: net-metering
		// (NEM 2.0/3.0, "Net Metering") and fuel-mix labels ("Renewable and
		// Non-Renewable Resources"/-RNR). Without on-site generation these model
		// the same, so they're duplicate rows that burn calc calls and crowd out
		// distinct rates under the cap. Key = tariff name with those qualifier
		// phrases stripped (keeps "Direct Access", "Time of Use", voltage tiers,
		// etc. distinct — those genuinely change the cost).
		const seenNorm = {};
		const dedupedClasses = [];
		for (const t of rateClasses) {
			const norm = String(t && t.tariffName || "")
				.replace(/\bnet metering\b/gi, "")
				.replace(/\brenewable and non-?renewable resources\b/gi, "")
				.replace(/\(?\s*NEM\s*\d?(?:\.\d)?\s*\)?/gi, "")
				.replace(/[,\-]\s*(?:RNR|NEM)\b/gi, "")
				.replace(/[\s,\-]+$/g, "")
				.replace(/\s+/g, " ").trim().toLowerCase();
			if (seenNorm[norm]) continue;
			seenNorm[norm] = true;
			dedupedClasses.push(t);
		}

		// Then keep only those whose applicability ranges fit this location's
		// typical monthly usage (drops e.g. large-demand-only rates).
		let tariffs = RatePricing._filterApplicable(dedupedClasses, months);
		// Sort by customerCount (how many customers are actually on the rate)
		// so when we cap we model the MAINSTREAM rates, not an arbitrary first-N.
		// Big IOUs can still have >80 applicable rate classes after filtering.
		tariffs.sort((a, b) => (Number(b.customerCount) || 0) - (Number(a.customerCount) || 0));
		let truncated = false;
		if (tariffs.length > RatePricing._MAX_TARIFFS) {
			truncated = true;
			tariffs = tariffs.slice(0, RatePricing._MAX_TARIFFS);
		}
		if (!tariffs.length) {
			const msg = `Step 3: pulled ${allTariffs.length} tariff record(s); ${rateClasses.length} were rate classes (dropped ${ridersDropped} riders/surcharges) but 0 matched this usage profile after applicability filtering. ${rateClasses.length === 0 ? "(No DEFAULT/ALTERNATE rate schedules found for this LSE/zip.)" : "Try relaxing the applicability filter."}`;
			return { error: msg, alert: "No applicable electric rate classes for this usage profile" };
		}
		await note(`Step 3 OK: ${tariffs.length} rate class(es) to model (dropped ${ridersDropped} riders/surcharges/closed & off-class rates).`);

		// Tag the FULL returned set for the "all tariffs" view (Sunny wants to
		// see everything Arcadia returned, not just what we model). Ranking
		// still uses only the modeled rate classes; this list is display-only.
		const modeledIds = {};
		for (const t of tariffs) modeledIds[t.masterTariffId] = true;
		const allTariffsTagged = allTariffs.map(t => {
			const tt = String(t && t.tariffType || "").toUpperCase();
			const isRateClass = (tt === "DEFAULT" || tt === "ALTERNATIVE" || tt === "ALTERNATE");
			return {
				utility: t.lseName || "",
				code: t.tariffCode || "",
				name: t.tariffName || "",
				type: t.tariffType || "",
				category: isRateClass ? "Rate Class" : (tt === "RIDER" ? "Rider/Surcharge" : (t.tariffType || "Other")),
				customerClass: t.customerClass || "",
				tou: !!t.hasTimeOfUseRates,
				da: /direct access/i.test(String(t.tariffName || "")),
				rtp: /hourly pricing|real[\s-]?time|day[\s-]?ahead|\brtp\b/i.test(String(t.tariffName || "")),
				modeled: !!modeledIds[t.masterTariffId]
			};
		}).sort((a, b) => {
			// Rate classes first, modeled ones at the very top, then by name.
			const rank = (r) => (r.category === "Rate Class" ? (r.modeled ? 0 : 1) : 2);
			const d = rank(a) - rank(b);
			return d !== 0 ? d : String(a.name).localeCompare(String(b.name));
		});
		// Returned rather than stored: the portfolio run holds one of these per
		// location, so only the single-location screen writes it to the store.

		// --- 4. Model an annual bill for each tariff (1 call each, throttled) ---
		let done = 0;
		const total = tariffs.length;
		const modelOne = async (t) => {
			const body = TariffApi._buildAnnualBody(months);
			const block = await TariffApi._calcTariff(t, body);
			done += 1;
			if (done % concurrency === 0 || done === total) {
				await report(`Modeling rates… ${done}/${total}`);
			}
			const modeled = block.error ? null : Number(block.adjustedTotalCost || 0);
			const savings = (modeled == null) ? null : (actualAnnual - modeled);
			return {
				masterTariffId: t.masterTariffId,
				tariffCode: t.tariffCode || "",
				tariffName: t.tariffName || "",
				lseName: t.lseName || "",
				// The utility's standard-offer schedule: what this site would be billed on
				// had it never signed a competitive supply contract. This is the baseline
				// the "what did the contract save us" number is measured against — NOT the
				// cheapest rate on the list.
				isUtilityDefault: String(t.tariffType || "").toUpperCase() === "DEFAULT",
				customerCount: Number(t.customerCount) || 0,
				serviceType: TariffApi._serviceLabel(t.serviceType),
				isTOU: !!t.hasTimeOfUseRates,
				isDA: /direct access/i.test(String(t.tariffName || "")),
				// Hourly / real-time / day-ahead pricing: like TOU, savings depend on
				// shifting load to cheap hours and are modeled on a default profile —
				// even more profile-sensitive than TOU, so flag it as an estimate. Some
				// utilities name it only "Hourly" (BGE: "Large General - Secondary, Hourly").
				isRTP: /\bhourly\b|real[\s-]?time|day[\s-]?ahead|\brtp\b/i.test(String(t.tariffName || "")),
				modeledAnnualCost: modeled,
				modeledEnergy: block.error ? null : Number(block.energyCost || 0),
				modeledDemand: block.error ? null : Number(block.demandCost || 0),
				modeledOther: block.error ? null : Number(block.otherCost || 0),
				actualAnnualCost: actualAnnual,
				annualSavings: savings,
				savingsPct: (savings == null || actualAnnual === 0) ? null : (savings / actualAnnual) * 100,
				lines: block.lines || [],
				error: block.error || null
			};
		};

		const results = await RatePricing._mapLimit(tariffs, concurrency, modelOne);

		// --- 5. Rank by savings (highest first); flag the best positive saver ---
		// First weed out "rates" that aren't full-requirements service. Some
		// GENERAL-class schedules are supplemental — Parallel Generation (for
		// on-site generators), Hourly Pricing for Incremental Load (prices only
		// load above a baseline), standby/buyback — and model a whole facility's
		// usage at a near-zero bill, producing fake 90–100% "savings". A real
		// full-service rate must bill a credible $/kWh; below this floor it's
		// structurally not comparable. (~$0.02/kWh is well under any real all-in
		// retail rate, so this only catches the degenerate ones.)
		const annualKwh = months.reduce((s, m) => s + m.kwh, 0);
		const peakKw = months.reduce((mx, m) => Math.max(mx, m.kw), 0);
		// With kW missing or impossible, demand charges (and so savings) can't be
		// trusted; see demandIssues for what each count means.
		const kwIssues = RateAccounts.demandIssues(months);
		const demandMissingMonths = kwIssues.missing;
		const demandSpikeMonths = kwIssues.spike;
		const demandUnderMonths = kwIssues.under;
		const demandMissing = demandMissingMonths > 0;
		// Any of these failure modes means demand can't be trusted — withhold the pick.
		const demandSuspect = demandMissing || demandSpikeMonths > 0 || demandUnderMonths > 0;
		// A bundled utility rate has to bill a credible all-in price. Real commercial
		// service runs 8-15 c/kWh — the validated EnerNova workbook priced energy at
		// 8.6-10.5 c/kWh — so anything under 4 c/kWh is not full-requirements service,
		// it is a supplemental schedule pricing a slice of the load. The floor was
		// 2 c/kWh, which sounded safe and was not: two rates came in at 2.17 and 2.39
		// c/kWh on a live run, were accepted as the comparison basis, and produced
		// -623% and -588% figures that then fed the portfolio headline.
		//
		// It only applies where the ACTUAL is a bundled bill. On a Distribution Only
		// account the actual covers delivery alone, so a delivery tariff is the
		// like-for-like comparison and prices exactly where this floor sits — 3.6
		// c/kWh on one Illinois account. Applying a bundled test there rejects the
		// only rate that was ever comparable and leaves the account with no answer.
		const bundled = ctx.bundledActual !== false;
		const MIN_EFFECTIVE_RATE = bundled ? 0.04 : 0; // $/kWh
		// Below this modeled demand $/kW-year a rate effectively doesn't bill
		// demand (~$0.50/kW-mo; real demand charges are $2–25/kW-mo).
		const MIN_DEMAND_PER_KW_YR = 6;
		results.forEach(r => {
			r.nonService = (r.annualSavings != null && annualKwh > 0
				&& (Number(r.modeledAnnualCost) / annualKwh) < MIN_EFFECTIVE_RATE);
			// ERCOT / Texas delivery-only "wires" utilities (Oncor, AEP Texas,
			// TNMP, CenterPoint Houston) model DELIVERY charges only — the energy
			// comes from a competitive retailer Genability doesn't have — so their
			// bill isn't comparable to a bundled actual bill (it shows fake positive
			// savings). TX co-ops / munis are full-service and stay comparable.
			r.deliveryOnly = RatePricing._isDeliveryOnlyTDU(r.lseName);
			// A demand-metered site (peak > 500 kW) can't be on a rate that bills
			// ~no demand — those are small-customer rates that model cheap only
			// because they omit demand charges (e.g. "Small General" $0 demand
			// winning for a 16 MW plant). A real full-requirements rate for a large
			// load always bills demand.
			r.demandIncomplete = (r.annualSavings != null && peakKw > 500
				&& (Number(r.modeledDemand) || 0) < peakKw * MIN_DEMAND_PER_KW_YR);
		});
		const isComparable = (r) => r.annualSavings != null && !r.nonService && !r.deliveryOnly && !r.demandIncomplete;
		const ok = results.filter(isComparable);
		const flagged = results.filter(r => r.annualSavings != null && !isComparable(r));
		const failed = results.filter(r => r.annualSavings == null);
		ok.sort((a, b) => b.annualSavings - a.annualSavings);
		// Only crown a "best" when we trust the inputs. With demand data missing
		// OR a spurious spike, the top rate is unreliable (under- or over-modeled
		// demand) — rank the list for reference but withhold the recommendation.
		ok.forEach((r, i) => { r.rank = i + 1; r.isBest = (!demandSuspect && i === 0 && r.annualSavings > 0); });
		// Non-comparable (non-service / delivery-only / demand-incomplete) and
		// errored rates go to the bottom, unranked.
		const ranked = ok.concat(flagged, failed);
		const deliveryOnlyCount = results.filter(r => r.annualSavings != null && r.deliveryOnly).length;
		const nonServiceCount = results.filter(r => r.annualSavings != null && r.nonService && !r.deliveryOnly).length;
		const demandIncompleteCount = results.filter(r => r.annualSavings != null && r.demandIncomplete && !r.nonService && !r.deliveryOnly).length;

		// "Stay with the utility" baseline: the DEFAULT schedule this site would fall
		// onto, priced on the same 12 months. Where a utility publishes more than one,
		// take the one with the most customers on it — that is the standard offer
		// rather than a niche default.
		// The intent is to price the schedule the site would fall onto had it never
		// gone competitive. In practice these utilities publish their DEFAULT-typed
		// schedules for residential service and every commercial rate comes back
		// ALTERNATIVE, so on a commercial account there is usually no DEFAULT to
		// find and the comparison would be blank. Where that happens, fall back to
		// the cheapest rate the account qualifies for and record which basis was
		// used, rather than leaving the column empty.
		const defaults = ok.filter(r => r.isUtilityDefault && r.modeledAnnualCost != null)
			.sort((a, b) => b.customerCount - a.customerCount);
		const utilityDefault = defaults[0] || ok.find(r => r.modeledAnnualCost != null) || null;
		const utilityDefaultBasis = defaults.length ? "utility standard offer" : "cheapest qualifying rate";
		if (utilityDefault) {
			results.forEach(r => { r.isUtilityDefaultPick = (r.masterTariffId === utilityDefault.masterTariffId); });
		}
		const utilityDefaultCost = utilityDefault ? Number(utilityDefault.modeledAnnualCost) : null;
		// Sign is deliberately the opposite of annualSavings. annualSavings asks "how
		// much would switching TO this rate save?"; contractSavings asks "how much did
		// NOT being on the utility's rate already save?" — positive means the supply
		// contract beat the utility over these 12 months.
		const contractSavings = utilityDefaultCost == null ? null : (utilityDefaultCost - actualAnnual);

		const meta = {
			zip,
			locationName,
			actualAnnual,
			utilityDefaultCost,
			utilityDefaultName: utilityDefault ? utilityDefault.tariffName : null,
			utilityDefaultBasis: utilityDefault ? utilityDefaultBasis : null,
			utilityDefaultCode: utilityDefault ? utilityDefault.tariffCode : null,
			utilityDefaultIsTOU: utilityDefault ? !!utilityDefault.isTOU : false,
			contractSavings,
			contractSavingsPct: (contractSavings == null || !utilityDefaultCost) ? null : (contractSavings / utilityDefaultCost) * 100,
			monthCount,
			tariffCount: ranked.length,
			modeledCount: ok.length,
			nonServiceCount: nonServiceCount,
			deliveryOnlyCount: deliveryOnlyCount,
			demandIncompleteCount: demandIncompleteCount,
			demandMissing: demandMissing,
			demandMissingMonths: demandMissingMonths,
			demandSpikeMonths: demandSpikeMonths,
			demandUnderMonths: demandUnderMonths,
			demandSuspect: demandSuspect,
			peakKw: peakKw,
			ridersDropped,
			// A rate that errored is excluded from the ranking. If that rate would have
			// been the cheapest, the headline moves — so the count is surfaced rather
			// than left for someone to notice a short list.
			erroredCount: failed.length,
			erroredRates: failed.map(r => `${r.tariffCode || r.tariffName}: ${String(r.error).slice(0, 120)}`),
			tariffListIncomplete: !!allTariffs.__incomplete,
			totalReturned: allTariffs.length,
			truncated,
			dataThrough: months[0] ? months[0].month : null,
			stale: months[0] ? (moment().diff(moment(months[0].month), "months") > 3) : false,
			lseNames: lses.map(l => l.name).filter(Boolean),
			servingUtility: ctx.servingUtility || null,
			// The comparison is delivery-side, not whole-bill. Carried so the row and
			// the workbook can say so rather than implying otherwise.
			deliverySideOnly: !bundled,
			// True when we could not match the bill's vendor to any LSE in the ZIP and
			// therefore priced every utility there, co-ops included. The ranking is then
			// only as good as the reader's knowledge of who actually serves the site.
			// True when the bill's vendor could not be matched to any utility serving
			// the ZIP, so whatever was priced is not the company named on the bill.
			// In ERCOT that is normal — the bill comes from a retail supplier while
			// the tariffs belong to the wires company — but the reader has to be told,
			// otherwise the utility column and the rate list simply disagree.
			utilityUnmatched: !!(ctx.servingUtility && !lses.some(l => {
				const have = RateAccounts._normUtility(l.name);
				const want = RateAccounts._normUtility(ctx.servingUtility);
				return have === want || have.indexOf(want) >= 0 || want.indexOf(have) >= 0;
			}))
		};
		return { ranked, meta, allTariffs: allTariffsTagged };
	},

	// =====================================================================
	// Applicability filtering
	// =====================================================================
	// Keep tariffs whose monthly kWh / kW applicability windows contain this
	// location's average monthly consumption and peak demand. Tariffs with no
	// declared range are always kept (can't rule them out). We also keep ONLY the
	// GENERAL customer class and drop RESIDENTIAL + SPECIAL_USE — regardless of how
	// small the site's usage is. Every UBM customer is a commercial/industrial
	// account, so a business can't enroll on a residential tariff (incl.
	// low-income/assistance rates like "Residential - Low Income", which are
	// income-qualified and would otherwise show as a bogus "best" for a tiny
	// telecom site) or on special-use rates (street lighting, agricultural, EV,
	// standby). A usage threshold misclassifies small commercial sites (telecom
	// cabinets, small offices) as residential-eligible, so we don't gate on it.
	_filterApplicable(rows, months) {
		const n = months.length || 1;
		const avgKwh = months.reduce((s, m) => s + m.kwh, 0) / n;
		const peakKw = months.reduce((mx, m) => Math.max(mx, m.kw), 0);
		return (rows || []).filter(t => {
			if (t.serviceType && t.serviceType !== "ELECTRICITY") return false;
			const cc = String(t.customerClass || "").toUpperCase();
			if (cc && cc !== "GENERAL") return false; // drop RESIDENTIAL + SPECIAL_USE
			const r = RatePricing._readApplicabilityRanges(t);
			if (r.minKWh != null && avgKwh < r.minKWh) return false;
			if (r.maxKWh != null && avgKwh > r.maxKWh) return false;
			if (r.minKW != null && peakKw < r.minKW) return false;
			if (r.maxKW != null && peakKw > r.maxKW) return false;
			return true;
		});
	},

	_readApplicabilityRanges(t) {
		const out = { minKWh: null, maxKWh: null, minKW: null, maxKW: null };
		if (!t) return out;
		const props = Array.isArray(t.properties) ? t.properties : [];
		const byKey = {};
		for (const p of props) { if (p && p.keyName) byKey[p.keyName] = p; }
		const readNum = (p) => {
			if (!p) return null;
			const v = (p.dataValue != null) ? p.dataValue : p.value;
			if (v == null || v === "") return null;
			const num = Number(v);
			return isNaN(num) ? null : num;
		};
		out.minKWh = readNum(byKey.minimumApplicableKWh) ?? readNum(byKey.minimumMonthlyConsumption);
		out.maxKWh = readNum(byKey.maximumApplicableKWh) ?? readNum(byKey.maximumMonthlyConsumption);
		out.minKW  = readNum(byKey.minimumApplicableKW)  ?? readNum(byKey.minimumDemand);
		out.maxKW  = readNum(byKey.maximumApplicableKW)  ?? readNum(byKey.maximumDemand);
		return out;
	},

	// Is this a Texas/ERCOT delivery-only "wires" utility (TDU)? Their published
	// tariffs are delivery charges only — in a deregulated market the customer buys
	// energy from a competitive retailer, which Genability doesn't have — so their
	// modeled bill isn't comparable to a bundled actual bill. Matched by name
	// precisely so full-service same-name utilities elsewhere aren't caught (e.g.
	// "CenterPoint Energy Indiana" is full-service; only the Houston TDU is wires-only).
	_isDeliveryOnlyTDU(lseName) {
		const n = String(lseName || "").toLowerCase();
		if (n.indexOf("oncor") >= 0) return true;
		if (n.indexOf("aep texas") >= 0) return true;
		if (n.indexOf("texas-new mexico") >= 0 || n.indexOf("texas new mexico") >= 0 || /\btnmp\b/.test(n)) return true;
		if (n.indexOf("centerpoint") >= 0 && n.indexOf("houston") >= 0) return true;
		return false;
	},

	// =====================================================================
	// Concurrency helper — run fn over items, at most `limit` in flight.
	// =====================================================================
	async _mapLimit(items, limit, fn) {
		const out = new Array(items.length);
		let next = 0;
		const worker = async () => {
			while (next < items.length) {
				const i = next++;
				out[i] = await fn(items[i], i);
			}
		};
		const workers = [];
		const w = Math.min(limit, items.length);
		for (let k = 0; k < w; k++) workers.push(worker());
		await Promise.all(workers);
		return out;
	},

	// =====================================================================
	// Billed line items vs. modeled charges
	// =====================================================================
	// Build the actual-vs-modeled comparison for every location in `locs`.
	//   locs -> [{ locationId, locationName, months, ranked }]
	// Build the actual-versus-modeled charge comparison for every account in `locs`,
	// each against the rate that account's headline figure is measured on.
	//   locs -> [{ locationId, locationName, months, chgTotals, actualAnnual, ranked }]
	// Returns { "<accountKey>": compareObject }.
	//
	// The actual side comes from UBM's charge categories on the monthly feed, NOT
	// from the billing line-item table. That table was tried first and rejected: it
	// holds only a fraction of what was actually billed for these accounts — 60% on
	// one customer, 34% on another, and on some accounts no distribution or demand
	// charge at all. A comparison built on it understates what was paid by roughly
	// a third to a half and makes every contract look better than it was. The
	// categories reconcile to the same total_charges figure the rest of the page
	// uses, so the totals here cannot drift from the Accounts tab.
	async _buildLineItemCompare(customerId, locs) {
		const out = {};
		if (!locs || !locs.length) return out;
		for (const l of locs) {
			const ranked = l.ranked || [];
			// The rate the comparison is against: the utility figure the headline uses
			// if there is one, otherwise the recommendation, otherwise the best
			// comparable rate — so there is always something to show.
			const rate = ranked.find(r => r.isUtilityDefaultPick && r.modeledAnnualCost != null)
				|| ranked.find(r => r.isBest)
				|| ranked.find(r => r.annualSavings != null && !r.nonService && !r.deliveryOnly && !r.demandIncomplete)
				|| null;
			out[String(l.locationId)] = RatePricing._compareForRate(
				{ locationId: l.locationId, locationName: l.locationName, months: l.months,
				  chgTotals: l.chgTotals, actualAnnual: l.actualAnnual },
				rate);
		}
		return out;
	},

	// The actual-versus-modeled comparison for ONE account against ONE rate.
	// Pulled out of _buildLineItemCompare so the workbook can run it for every
	// priced rate, not only the one the screen happens to be showing — the
	// validated EnerNova workbook compares charge groups for every rate, and
	// rebuilding that with a second copy of this logic would let the two drift.
	_compareForRate(acct, rate) {
		const c = (acct && acct.chgTotals) || {};
		const months = (acct && acct.months) || [];
		const num = (v) => Number(v) || 0;

		// Modeled side. Genability splits a bill into energy, demand and other;
		// "other" is the fixed and rider portion and carries named lines, so
		// tax-named lines are pulled out of it to face the actual taxes figure.
		const lines = (rate && Array.isArray(rate.lines)) ? rate.lines : [];
		const mTax = lines
			.filter(x => /\btax/i.test(String(x.name || "")))
			.reduce((t, x) => t + num(x.cost), 0);
		const m = {
			energy: rate ? num(rate.modeledEnergy) : 0,
			demand: rate ? num(rate.modeledDemand) : 0,
			taxes: mTax,
			fixed: rate ? num(rate.modeledOther) - mTax : 0
		};

		// A real bill unbundles the per-kWh cost across consumption, generation and
		// commodity lines while a tariff models one bundled energy charge, so those
		// three are compared as one group. Splitting them would report a large
		// shortfall in one and an equal excess in another that mean nothing.
		const aEnergy = num(c.consumption) + num(c.generation) + num(c.commodity);
		const demandItemised = num(c.demand) > 0;

		const groups = [];
		if (demandItemised) {
			groups.push({ group: "Energy (per kWh)", actual: aEnergy, modeled: m.energy,
				basis: "actual = consumption + generation + commodity" });
			groups.push({ group: "Demand (per kW)", actual: num(c.demand), modeled: m.demand,
				basis: "actual = demand charges on the bill" });
		} else {
			// Some utilities book no separate demand charge and carry the whole amount
			// as consumption. Splitting energy from demand on the actual side would then
			// be invented, and shows as a large offsetting difference in both rows that
			// nets to nothing.
			groups.push({ group: "Energy + demand (combined)", actual: aEnergy + num(c.demand),
				modeled: m.energy + m.demand,
				basis: "this bill books no separate demand charge, so the two cannot be split on the actual side without inventing the division" });
		}
		groups.push({ group: "Fixed charges & riders", actual: num(c.customer) + num(c.other), modeled: m.fixed,
			basis: "actual = customer charge + other" });
		groups.push({ group: "Taxes", actual: num(c.taxes), modeled: m.taxes,
			basis: "actual = taxes; modeled = tax-named lines in the rate" });
		const unsplit = num(c.enteredUnsplit);
		if (Math.abs(unsplit) > 0.5) {
			groups.push({ group: "Entered by hand, not split", actual: unsplit, modeled: 0, entered: true,
				basis: "charges typed in as one figure; this account's bills give no breakdown to divide them by" });
		}
		if (Math.abs(num(c.unclassified) - unsplit) > 0.5) {
			groups.push({ group: "Unclassified", actual: num(c.unclassified) - unsplit, modeled: 0,
				basis: "billed cost UBM assigns to no category; shown rather than spread across the groups so the total stays exact" });
		}

		for (const g of groups) {
			g.actual = Number(g.actual.toFixed(2));
			g.modeled = Number(g.modeled.toFixed(2));
			g.delta = Number((g.modeled - g.actual).toFixed(2));
			// "One side only" means the other side is absent, not that it is smaller.
			// Testing modeled < 1 caught negative modeled totals too, and a utility
			// schedule can easily net a credit: Ohio Edison's fixed charges model at
			// -$19,367 against $3,809 billed. The rate plainly DOES carry fixed
			// charges — they net below zero — so calling that "no counterpart" and
			// then counting actual minus modeled as unmatched billed cost added
			// $23,175 of credits to a gap that is supposed to measure charges the
			// rate cannot price. Absence is a value near zero, either way.
			g.oneSided = (g.actual > 1 && Math.abs(g.modeled) < 1)
				|| (g.modeled > 1 && Math.abs(g.actual) < 1);
			g.modeledLines = lines
				.filter(x => RatePricing._groupOfModeledLine(x, demandItemised) === g.group)
				.map(x => ({ name: x.name, unit: x.qty_unit, qty: Number(num(x.qty).toFixed(2)),
					rate: Number(num(x.rate).toFixed(5)), cost: Number(num(x.cost).toFixed(2)) }));
		}

		const actualTotal = groups.reduce((t, g) => t + g.actual, 0);
		const modeledTotal = m.energy + m.demand + m.fixed + m.taxes;

		// Charges really paid that the modeled rate produces no counterpart for —
		// most often taxes, which Genability does not carry. That money is still owed
		// on the utility rate, so it inflates the headline difference by roughly this
		// much.
		// Only what was billed and has nothing to answer it. Never more than the
		// billed amount itself — subtracting a negative modeled side would inflate
		// the gap past the money that was actually charged.
		// A figure typed in without a breakdown is the whole bill, energy included, so
		// it is not a charge the rate lacks.
		const gapGroups = groups.filter(g => g.oneSided && !g.entered && g.actual > g.modeled);
		const structuralGap = gapGroups.reduce((t, g) => t + Math.max(0, g.actual - Math.max(0, g.modeled)), 0);

		return {
			locationId: acct.locationId,
			locationName: acct.locationName,
			monthCount: months.length,
			windowFrom: months.length ? months[months.length - 1].month : null,
			windowTo: months.length ? months[0].month : null,
			rate: rate ? {
				tariffName: rate.tariffName, code: rate.tariffCode, utility: rate.lseName,
				isBest: !!rate.isBest, tou: !!rate.isTOU, da: !!rate.isDA, rtp: !!rate.isRTP,
				isUtilityDefault: !!rate.isUtilityDefaultPick
			} : null,
			actualTotal: Number(actualTotal.toFixed(2)),
			modeledTotal: Number(modeledTotal.toFixed(2)),
			baselineTotal: Number(num(acct.actualAnnual).toFixed(2)),
			// The categories are sourced from the same figure as the Accounts tab, so
			// these agree by construction; the check is kept as a guard.
			variance: Number((actualTotal - num(acct.actualAnnual)).toFixed(2)),
			variancePct: num(acct.actualAnnual) ? Number(((actualTotal - num(acct.actualAnnual)) / num(acct.actualAnnual) * 100).toFixed(1)) : null,
			varianceHigh: num(acct.actualAnnual) ? Math.abs(actualTotal - num(acct.actualAnnual)) / num(acct.actualAnnual) > 0.005 : false,
			structuralGap: Number(structuralGap.toFixed(2)),
			gapGroups: gapGroups.map(g => g.group),
			groups
		};
	},

	// Which comparison group a modeled charge line belongs to. Genability already
	// classified the totals; this only has to place the named lines underneath the
	// right heading so the reader can see what makes up each figure.
	_groupOfModeledLine(line, demandItemised) {
		const n = String(line && line.name || "");
		const u = String(line && line.qty_unit || "").toLowerCase();
		if (/\btax/i.test(n)) return "Taxes";
		if (u === "kwh") return demandItemised ? "Energy (per kWh)" : "Energy + demand (combined)";
		if (u === "kw") return demandItemised ? "Demand (per kW)" : "Energy + demand (combined)";
		return "Fixed charges & riders";
	}
}
