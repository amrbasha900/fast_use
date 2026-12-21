// fast_use — the quick entry bar's local catalog.
//
// Items (names, units, barcodes, flags) and their prices are kept in the browser (IndexedDB, one copy per site and
// user) and brought up to date in the background: what changed since the last sync every minute, and every
// current name every 30 minutes (drops deleted items/prices; a new or renamed one starts a full reload).
// Search, the item's units and the rate preview then answer at once, with no server round-trip and without the
// internet. Adding the row to the invoice is still ERPNext's own work on the server.
//
// When the catalog cannot answer (not loaded yet, an item it does not have, a filter it does not know, a user who
// cannot read prices) it returns null and the bar asks the server, as before.
// Server side: fast_use.api.catalog.

frappe.provide("fast_use.catalog");

(() => {
	if (fast_use.catalog.loaded) return;
	fast_use.catalog.loaded = true;

	const API = "fast_use.api.catalog.";
	const SCHEMA = 1;
	const SYNC_EVERY = 60 * 1000;
	const PRUNE_EVERY = 30 * 60 * 1000;
	const DB_NAME = "fast_use_catalog";
	const STORE = "catalog";

	let state = null; // { schema, since, last_prune, items: {name: item}, prices: {name: price} | null, price_lists, party_items }
	let index = null; // { items: [...with normalized text], prices_by_item: Map, price_lists: Map }
	let starting = null;
	let syncing = null;
	let timer = null;
	const listeners = new Set();

	// ------------------------------------------------------------ storage (IndexedDB)

	function open_db() {
		return new Promise((resolve, reject) => {
			const req = indexedDB.open(DB_NAME, 1);
			req.onupgradeneeded = () => req.result.createObjectStore(STORE);
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
	}
	const key = () => `${frappe.boot.sitename || location.host}|${frappe.session.user}`;

	async function db_get() {
		const db = await open_db();
		return new Promise((resolve, reject) => {
			const req = db.transaction(STORE).objectStore(STORE).get(key());
			req.onsuccess = () => resolve(req.result || null);
			req.onerror = () => reject(req.error);
		});
	}
	async function db_put(value) {
		const db = await open_db();
		return new Promise((resolve, reject) => {
			const tx = db.transaction(STORE, "readwrite");
			tx.objectStore(STORE).put(value, key());
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
		});
	}

	// ------------------------------------------------------------ text

	/** Lower case, Arabic letter forms unified (أإآ→ا, ة→ه, ى→ي), no diacritics or tatweel, Arabic digits → 0-9. */
	function norm(s) {
		return String(s == null ? "" : s)
			.toLowerCase()
			.replace(/[\u064B-\u0652\u0640]/g, "")
			.replace(/[إأآٱ]/g, "ا")
			.replace(/ة/g, "ه")
			.replace(/ى/g, "ي")
			.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
			.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
			.trim();
	}
	const words_of = (s) => norm(s).split(/\s+/).filter(Boolean);

	/** Each piece starts a word, in order (other words may sit between). */
	function words_match(words, pieces) {
		let i = 0;
		for (const w of words) if (i < pieces.length && w.startsWith(pieces[i])) i++;
		return i === pieces.length;
	}

	// ------------------------------------------------------------ index

	function build_index() {
		const items = Object.values(state.items).map((it) => ({
			it,
			code: norm(it.name),
			name: norm(it.item_name),
			code_words: words_of(it.name),
			name_words: words_of(it.item_name),
			barcodes: (it.barcodes || []).map((b) => norm(b[0])),
		}));
		const prices_by_item = new Map();
		if (state.prices) {
			for (const p of Object.values(state.prices)) {
				if (!prices_by_item.has(p.item_code)) prices_by_item.set(p.item_code, []);
				prices_by_item.get(p.item_code).push(p);
			}
		}
		index = {
			items,
			by_name: new Map(items.map((x) => [x.it.name, x])),
			prices_by_item,
			price_lists: new Map((state.price_lists || []).map((p) => [p.name, p])),
		};
		listeners.forEach((fn) => fn(status()));
	}

	// ------------------------------------------------------------ sync

	function apply_changes(r) {
		if (r.full || !state) {
			state = { schema: SCHEMA, since: null, last_prune: Date.now(), items: {}, prices: r.prices ? {} : null };
		}
		r.items.forEach((it) => (state.items[it.name] = it));
		r.deleted_items.forEach((n) => delete state.items[n]);
		if (r.prices === null) state.prices = null;
		else {
			if (!state.prices) state.prices = {};
			r.prices.forEach((p) => (state.prices[p.name] = p));
			r.deleted_prices.forEach((n) => delete state.prices[n]);
		}
		state.price_lists = r.price_lists;
		state.party_items = r.party_items;
		state.since = r.server_time;
	}

	/** Drop what is gone; anything new by name (renamed, newly permitted) → a full reload next. */
	async function prune() {
		const r = await frappe.xcall(API + "get_names");
		const items = new Set(r.items);
		let unknown = r.items.some((n) => !state.items[n]);
		Object.keys(state.items).forEach((n) => items.has(n) || delete state.items[n]);
		if (r.prices && state.prices) {
			const prices = new Set(r.prices);
			unknown = unknown || r.prices.some((n) => !state.prices[n]);
			Object.keys(state.prices).forEach((n) => prices.has(n) || delete state.prices[n]);
		}
		state.last_prune = Date.now();
		return unknown;
	}

	function sync({ full = false } = {}) {
		if (syncing) return syncing;
		syncing = (async () => {
			try {
				let r = await frappe.xcall(API + "get_changes", { since: full || !state ? null : state.since });
				apply_changes(r);
				if (!r.full && Date.now() - (state.last_prune || 0) > PRUNE_EVERY && (await prune())) {
					r = await frappe.xcall(API + "get_changes", { since: null });
					apply_changes(r);
				}
				state.synced_at = Date.now();
				build_index();
				await db_put(state).catch((e) => console.warn("fast_use catalog: not stored", e));
			} catch (e) {
				console.warn("fast_use catalog: sync failed, the local copy stays", e);
				listeners.forEach((fn) => fn(status()));
			} finally {
				syncing = null;
			}
		})();
		return syncing;
	}

	/** Load the stored copy (instant), then sync in the background and every minute while the page is visible. */
	function start() {
		if (starting) return starting;
		starting = (async () => {
			try {
				const stored = await db_get();
				if (stored && stored.schema === SCHEMA) {
					state = stored;
					build_index();
				}
			} catch (e) {
				console.warn("fast_use catalog: no local storage", e);
			}
			const first = sync();
			if (!state) await first; // nothing stored yet: wait for the first load
			if (!timer) {
				timer = setInterval(() => document.visibilityState === "visible" && sync(), SYNC_EVERY);
			}
		})();
		return starting;
	}

	function status() {
		return {
			ready: Boolean(index),
			items: index ? index.items.length : 0,
			prices: state && state.prices ? Object.keys(state.prices).length : null,
			synced_at: state ? state.synced_at : null,
			syncing: Boolean(syncing),
		};
	}

	// ------------------------------------------------------------ filters

	const today = () => frappe.datetime.get_today();

	/**
	 * The grid query's filters as a test on a local item, or null when one cannot be checked here (the server then
	 * searches). customer/supplier: that party's Party Specific Item rules, as ERPNext's item_query applies them.
	 */
	function make_filter(filters) {
		const tests = [];
		for (const [field, cond] of Object.entries(filters || {})) {
			if (field === "customer" || field === "supplier") {
				if (cond) tests.push(party_test(cond));
				continue;
			}
			const sample = index.items[0] && index.items[0].it;
			if (sample && !(field in sample)) return null;
			let op = "=";
			let value = cond;
			if (Array.isArray(cond)) [op, value] = cond;
			if (op === "=") tests.push((it) => String(it[field] ?? "") == String(value ?? ""));
			else if (op === "!=") tests.push((it) => String(it[field] ?? "") != String(value ?? ""));
			else if (op === "in") tests.push((it) => (value || []).map(String).includes(String(it[field] ?? "")));
			else if (op === "not in") tests.push((it) => !(value || []).map(String).includes(String(it[field] ?? "")));
			else return null;
		}
		const t = today();
		tests.unshift((it) => !cint(it.disabled) && !cint(it.has_variants) && (!it.end_of_life || it.end_of_life > t));
		return (it) => tests.every((fn) => fn(it));
	}

	function party_test(party) {
		const rules = {};
		(state.party_items || [])
			.filter((r) => r.party === party)
			.forEach((r) => {
				const field = r.restrict_based_on === "Item" ? "name" : frappe.scrub(r.restrict_based_on);
				(rules[field] = rules[field] || []).push(r.based_on_value);
			});
		const fields = Object.keys(rules);
		if (!fields.length) return () => true;
		return (it) =>
			fields.every((f) =>
				f === "name" ? rules.name.includes(it.name) || rules.name.includes(it.variant_of) : rules[f].includes(it[f])
			);
	}

	// ------------------------------------------------------------ search

	/**
	 * Items for the typed text, best first, as search_link rows ({value, description}); null when the catalog
	 * cannot answer. One piece: code, name or barcode containing it (an exact barcode or code first). Several
	 * pieces («ب م ك», «بط مص ك»): words of the name or code starting with them, in order.
	 */
	function search(txt, { filters, limit = 20 } = {}) {
		if (!index) return null;
		const test = make_filter(filters);
		if (!test) return null;
		const pieces = words_of(txt);
		if (!pieces.length) return [];
		const scored = [];
		if (pieces.length > 1) {
			for (const x of index.items) {
				if (!(words_match(x.name_words, pieces) || words_match(x.code_words, pieces))) continue;
				if (test(x.it)) scored.push([0, x]);
			}
		} else {
			const q = pieces[0];
			for (const x of index.items) {
				let s;
				if (x.barcodes.includes(q)) s = 0;
				else if (x.code === q) s = 1;
				else if (x.code.startsWith(q)) s = 2;
				else if (x.name.startsWith(q)) s = 3;
				else if (x.name_words.some((w) => w.startsWith(q))) s = 4;
				else if (x.code.includes(q) || x.name.includes(q) || x.barcodes.some((b) => b.includes(q))) s = 5;
				else continue;
				if (test(x.it)) scored.push([s, x]);
			}
		}
		scored.sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name, "ar"));
		return scored.slice(0, limit).map(([, x]) => ({ value: x.it.name, description: x.it.item_name || "" }));
	}

	// ------------------------------------------------------------ prices (ERPNext's get_price_list_rate_for)

	function price_rows(item_code, price_list, uom, party_field, party, date) {
		const rows = (index.prices_by_item.get(item_code) || []).filter(
			(p) =>
				p.price_list === price_list &&
				(!p.uom || p.uom === uom) &&
				(!p.valid_from || p.valid_from <= date) &&
				(!p.valid_upto || p.valid_upto >= date) &&
				(party ? p[party_field] === party || (!p.customer && !p.supplier) : !p.customer && !p.supplier)
		);
		// a party's own price first, then the latest valid_from, then a price for the unit before one for any unit
		const cmp = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
		return rows.sort(
			(a, b) =>
				cmp(a[party_field] || "", b[party_field] || "") ||
				cmp(a.valid_from || "", b.valid_from || "") ||
				cmp(a.uom || "", b.uom || "")
		);
	}
	const fits = (rows, qty) => {
		const p = rows.find((r) => !flt(r.packing_unit) || (flt(qty) && Math.abs(flt(qty) % flt(r.packing_unit)) < 1e-9));
		return p ? [p] : [];
	};
	const is_party = (rows) => Boolean(rows.length && (rows[0].customer || rows[0].supplier));

	/** The price list rate ERPNext would give this unit and quantity, or null for none. */
	function rate_for(item, uom, factor, ctx) {
		const { price_list, party_field, party, date, qty } = ctx;
		const stock = item.stock_uom;
		let data = [];
		const rows = price_rows(item.name, price_list, uom, party_field, party, date);
		if (rows.length) {
			data = fits(rows, qty);
			if (!is_party(data) && party && uom !== stock) {
				const own = fits(price_rows(item.name, price_list, stock, party_field, party, date), flt(qty) * flt(factor));
				if (is_party(own)) data = own;
			}
		} else if (uom !== stock) {
			data = price_rows(item.name, price_list, stock, party_field, party, date);
		}
		if (!data.length) return null;
		const p = data[0];
		const pl = index.price_lists.get(price_list);
		if (p.uom === uom || (pl && cint(pl.price_not_uom_dependent))) return flt(p.price_list_rate);
		return flt(p.price_list_rate) * flt(factor || 1);
	}

	/**
	 * The item's units and their rates, in the shape of quick_entry.get_item_info (plus local: true); null when the
	 * catalog does not have the item or the user's prices. ctx: doctype, price_list, party, posting_date, currency, qty.
	 */
	function item_info(item_code, ctx) {
		if (!index || !state.prices) return null;
		const x = index.by_name.get(item_code);
		if (!x) return null;
		const it = x.it;
		const uoms = (it.uoms || []).map(([uom, conversion_factor]) => ({ uom, conversion_factor: flt(conversion_factor) }));
		if (!uoms.some((u) => u.uom === it.stock_uom)) uoms.unshift({ uom: it.stock_uom, conversion_factor: 1 });
		const selling = ctx.doctype === "Sales Invoice";
		let default_uom = (selling ? it.sales_uom : it.purchase_uom) || it.stock_uom;
		if (!uoms.some((u) => u.uom === default_uom)) default_uom = it.stock_uom;

		const rates = {};
		const priced = {};
		if (ctx.price_list) {
			const pl = index.price_lists.get(ctx.price_list);
			const same_currency = !ctx.currency || !pl || pl.currency === ctx.currency;
			const rctx = {
				price_list: ctx.price_list,
				party_field: selling ? "customer" : "supplier",
				party: ctx.party || null,
				date: ctx.posting_date || today(),
				qty: ctx.qty || 1,
			};
			uoms.forEach((u) => {
				const r = rate_for(it, u.uom, u.conversion_factor, rctx);
				priced[u.uom] = Boolean(flt(r));
				if (r !== null && same_currency) rates[u.uom] = r;
			});
		}
		return { item_code: it.name, item_name: it.item_name, stock_uom: it.stock_uom, default_uom, uoms, rates, priced, local: true };
	}

	Object.assign(fast_use.catalog, {
		start,
		sync,
		search,
		item_info,
		status,
		on_change: (fn) => listeners.add(fn),
		off_change: (fn) => listeners.delete(fn),
		_norm: norm,
		_words_match: words_match,
	});
})();
