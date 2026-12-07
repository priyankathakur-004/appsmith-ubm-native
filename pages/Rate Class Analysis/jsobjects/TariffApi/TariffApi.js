export default {
	// =====================================================================
	// Arcadia (Genability) tariff API: the calls, their retries, and turning a
	// response into totals and charge lines. Knows nothing about customers,
	// screens or the store beyond recording the last fetch error.
	//
	// Calls go through fetch(), not bound REST queries, so they never depend on
	// hidden widgets.
	// =====================================================================

	// ---- Genability API config (Basic token shared with the REST datasource) ----
	_GENABILITY_BASE: "https://api.genability.com",
	_GENABILITY_AUTH: "Basic ZjVjOGRlNmYtZTYyMi00ZTY3LTljNjctN2Y0MDg3ODFmMDQ5OmNkZTk1ZTQwLWYxNDUtNGQzNy05ZTdiLWNhYzFkY2M1ZmRkYw==",

	// =====================================================================
	// Genability fetch helpers
	// =====================================================================
	// Transient network failures are common enough against Genability that a single
	// attempt is not safe: a dropped call removes a rate from the ranking with no
	// trace, and if it was the cheapest the reported saving changes between runs.
	// Retries are spaced out rather than immediate because the usual causes (rate
	// limiting, a brief connection reset) do not clear instantly.
	_RETRIES: 3,
	_RETRY_BASE_MS: 400,

	async _withRetry(label, fn) {
		let last = null;
		for (let attempt = 0; attempt <= TariffApi._RETRIES; attempt++) {
			if (attempt > 0) {
				const wait = TariffApi._RETRY_BASE_MS * Math.pow(2, attempt - 1);
				await new Promise(res => setTimeout(res, wait));
			}
			try {
				const out = await fn();
				if (out && out.__retryable) { last = out.__retryable; continue; }
				return out;
			} catch (e) {
				last = (e && e.message) || String(e);
			}
		}
		await storeValue("rc_last_fetch_err", `${label} failed after ${TariffApi._RETRIES + 1} attempts: ${last}`);
		return { __failed: last || "unknown error" };
	},

	async _fetchLses(zip) {
		const out = await TariffApi._withRetry(`/lses ${zip}`, async () => {
			const url = `${TariffApi._GENABILITY_BASE}/rest/public/lses?zipCode=${encodeURIComponent(zip)}&serviceTypes=ELECTRICITY`;
			const res = await fetch(url, {
				method: "GET",
				headers: { "Authorization": TariffApi._GENABILITY_AUTH, "Accept": "application/json" }
			});
			// 5xx and 429 are worth another attempt; a 4xx will not fix itself.
			if (!res.ok) {
				if (res.status >= 500 || res.status === 429) return { __retryable: `HTTP ${res.status}` };
				return { __failed: `HTTP ${res.status} from /lses` };
			}
			const data = await res.json();
			const arr = (data && (data.results || data.data)) || [];
			return Array.isArray(arr) ? arr : [];
		});
		if (out && out.__failed) return [];
		return Array.isArray(out) ? out : [];
	},

	// Pull every active electric tariff for the LSE. Genability caps a page at
	// 100, and large IOUs have far more (PG&E ~600 active, ConEd ~200), so we
	// paginate via pageStart until a short page comes back — otherwise we'd
	// silently miss rate classes for big utilities. effectiveOn=today restricts
	// to currently-active schedules (excludes the thousands of historical ones).
	async _fetchTariffs(lseId, zip) {
		const pageSize = 100;
		const maxPages = 12; // safety backstop (~1200 tariffs/LSE)
		const today = moment().format("YYYY-MM-DD");
		const all = [];
		for (let page = 0; page < maxPages; page++) {
			const params = [
				`lseId=${encodeURIComponent(lseId)}`,
				`zipCode=${encodeURIComponent(zip)}`,
				`serviceTypes=ELECTRICITY`,
				`effectiveOn=${today}`,
				`populateProperties=true`,
				`pageStart=${page * pageSize}`,
				`pageCount=${pageSize}`
			].join("&");
			const got = await TariffApi._withRetry(`/tariffs lse ${lseId} page ${page}`, async () => {
				const res = await fetch(`${TariffApi._GENABILITY_BASE}/rest/public/tariffs?${params}`, {
					method: "GET",
					headers: { "Authorization": TariffApi._GENABILITY_AUTH, "Accept": "application/json" }
				});
				if (!res.ok) {
					if (res.status >= 500 || res.status === 429) return { __retryable: `HTTP ${res.status}` };
					return { __failed: `HTTP ${res.status} from /tariffs (lse ${lseId})` };
				}
				const data = await res.json();
				return (data && (data.results || data.data)) || [];
			});
			// A page that never came back would silently shorten the tariff list, so
			// stop rather than pretend the list is complete.
			if (got && got.__failed) { all.__incomplete = true; break; }
			const arr = got;
			if (!Array.isArray(arr) || arr.length === 0) break;
			for (const t of arr) all.push(t);
			if (arr.length < pageSize) break; // last page
		}
		return all;
	},

	// ---- Arcadia lookups, memoised for the length of one run ----------------
	// Portfolio runs hit the same zip/utility repeatedly (a customer's sites
	// cluster geographically). Without this, a 40-site run re-pulls the same
	// 600-tariff PG&E list dozens of times.
	async _cachedLses(zip, cache) {
		const key = String(zip);
		const c = (cache && cache.lses) || {};
		if (c[key]) return c[key];
		const v = await TariffApi._fetchLses(zip);
		if (cache && cache.lses) cache.lses[key] = v;
		return v;
	},

	async _cachedTariffs(lseId, zip, cache) {
		const key = `${lseId}|${zip}`;
		const c = (cache && cache.tariffs) || {};
		if (c[key]) return c[key];
		const v = await TariffApi._fetchTariffs(lseId, zip);
		if (cache && cache.tariffs) cache.tariffs[key] = v;
		return v;
	},

	// Build a single annual /calculate body: one consumption (and demand) input
	// per month. Genability sums the per-month charges into results[0].totalCost,
	// so we get a full-year modeled bill from ONE request per tariff.
	_buildAnnualBody(months) {
		const sorted = months.slice().sort((a, b) => (a.month < b.month ? -1 : 1));
		const from = moment(sorted[0].month).startOf("month").format("YYYY-MM-DDTHH:mm:ss");
		const to = moment(sorted[sorted.length - 1].month).endOf("month").format("YYYY-MM-DDTHH:mm:ss");
		const inputs = [];
		for (const m of sorted) {
			const mStart = moment(m.month).startOf("month").format("YYYY-MM-DDTHH:mm:ss");
			const mEnd = moment(m.month).endOf("month").format("YYYY-MM-DDTHH:mm:ss");
			inputs.push({ keyName: "consumption", fromDateTime: mStart, toDateTime: mEnd, unit: "kWh", dataValue: String(m.kwh) });
			if (m.kw > 0) {
				inputs.push({ keyName: "demand", fromDateTime: mStart, toDateTime: mEnd, unit: "kW", dataValue: String(m.kw) });
			}
		}
		return { fromDateTime: from, toDateTime: to, tariffInputs: inputs };
	},

	async _calcTariff(tariff, body) {
		const out = await TariffApi._withRetry(`/calculate ${tariff.masterTariffId}`, async () => {
			const res = await fetch(`${TariffApi._GENABILITY_BASE}/rest/public/calculate/${tariff.masterTariffId}`, {
				method: "POST",
				headers: {
					"Authorization": TariffApi._GENABILITY_AUTH,
					"Content-Type": "application/json",
					"Accept": "application/json"
				},
				body: JSON.stringify(body)
			});
			let data;
			try { data = await res.json(); } catch (_) { data = null; }
			if (!res.ok) {
				if (res.status >= 500 || res.status === 429) return { __retryable: `HTTP ${res.status}` };
				const errMsg = data ? JSON.stringify(data).slice(0, 300) : `HTTP ${res.status}`;
				return { __failed: `HTTP ${res.status}: ${errMsg}` };
			}
			return data;
		});
		if (out && out.__failed) return TariffApi._normalizeCalcResponse({ __error: out.__failed }, tariff);
		return TariffApi._normalizeCalcResponse(out, tariff);
	},

	// Reduce a Genability calc response to a total + grouped line items.
	_normalizeCalcResponse(res, tariff) {
		const result = (res && res.results && res.results[0]) || res || {};
		const items = Array.isArray(result.items) ? result.items : [];
		const groups = new Map();
		// Split the bill into energy / demand / other so the comparison can show
		// WHERE a rate's cost comes from (demand charges are usually the swing
		// factor vs. a customer's actual/negotiated rate).
		let energyCost = 0, demandCost = 0, otherCost = 0;
		for (const it of items) {
			const name = TariffApi._pickStr(it, ["chargeName", "rateGroupName", "name"]);
			if (!name) continue;
			const cost = TariffApi._pickNum(it, ["itemCost", "cost", "totalCost"]) ?? 0;
			const qty = TariffApi._pickNum(it, ["quantity", "itemQuantity", "qty", "quantityValue", "dataValue", "chargePeriodQuantity", "value"]) ?? 0;
			const rawUnit = TariffApi._pickStr(it, ["quantityUnit", "unit", "uom"]);
			const qtyKey = TariffApi._pickStr(it, ["quantityKey", "chargePeriodKey"]);
			const unit = TariffApi._displayUnitFor(rawUnit, qtyKey);
			const rate = TariffApi._pickNum(it, ["rate", "itemRate", "chargePeriodRate", "unitCost", "rateValue"]);

			// Classify by the charge's billing basis.
			const k = (qtyKey || "").toLowerCase();
			const u = (unit || "").toLowerCase();
			if (k === "consumption" || u === "kwh") energyCost += cost;
			else if (k.indexOf("demand") >= 0 || u === "kw") demandCost += cost;
			else otherCost += cost;

			const groupKey = name + "|" + (qtyKey || unit || "");
			const g = groups.get(groupKey) || { name, qty: 0, qty_unit: unit, cost: 0, rateSum: 0, rateCount: 0 };
			g.qty += qty;
			g.cost += cost;
			if (rate != null && rate !== 0) { g.rateSum += rate; g.rateCount += 1; }
			if (!g.qty_unit && unit) g.qty_unit = unit;
			groups.set(groupKey, g);
		}
		const lines = Array.from(groups.values()).map(g => {
			let rate = 0;
			if (g.qty !== 0) rate = g.cost / g.qty;
			else if (g.rateCount > 0) rate = g.rateSum / g.rateCount;
			return { name: g.name, qty: g.qty, qty_unit: g.qty_unit, rate: rate, cost: g.cost };
		});
		return {
			masterTariffId: tariff && tariff.masterTariffId,
			tariffName: tariff && tariff.tariffName,
			tariffCode: tariff && tariff.tariffCode,
			lseName: tariff && tariff.lseName,
			serviceType: TariffApi._serviceLabel(tariff && tariff.serviceType),
			adjustedTotalCost: Number(result.totalCost != null ? result.totalCost : (result.adjustedTotalCost || 0)),
			subTotalCost: Number(result.subTotalCost != null ? result.subTotalCost : (result.totalCost || 0)),
			taxCost: Number(result.taxCost || 0),
			energyCost: energyCost,
			demandCost: demandCost,
			otherCost: otherCost,
			lines: lines,
			error: res && res.__error ? res.__error : null
		};
	},

	_displayUnitFor(quantityUnit, quantityKey) {
		if (quantityUnit) return String(quantityUnit);
		const key = String(quantityKey || "").toLowerCase();
		if (key === "consumption") return "kWh";
		if (key === "demand") return "kW";
		return "";
	},

	_serviceLabel(s) {
		if (!s) return "";
		const m = { ELECTRICITY: "Electricity", GAS: "Gas", SOLAR_PV: "Solar" };
		return m[s] || s;
	},

	// =====================================================================
	// Small shared utilities (kept from the original)
	// =====================================================================
	_pickNum(obj, keys) {
		if (!obj) return null;
		for (const k of keys) {
			const v = obj[k];
			if (v == null || v === "") continue;
			const n = Number(v);
			if (isFinite(n)) return n;
		}
		return null;
	},

	_pickStr(obj, keys) {
		if (!obj) return "";
		for (const k of keys) {
			const v = obj[k];
			if (v != null && v !== "") return String(v);
		}
		return "";
	}
}
