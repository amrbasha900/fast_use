// fast_use — Sales Invoice and Purchase Invoice:
//   1. a keyboard quick entry bar above the items table: Item, UOM, Qty, Rate;
//   2. a «Pay & Submit» button (separate from the standard Submit) opening a payment window that submits the
//      invoice and records its payments in one step, then optionally prints it with the default print format.
//
// Quick entry keyboard contract (as reflection_brokerage's deal bar): type to search, arrows move in the list,
// Enter picks and moves to the next field, Enter on the last field adds the row, Ctrl+Enter adds at once.
// A row is added the standard way (add_child, items_add, set_value), so ERPNext fetches the item details, price and
// taxes exactly as typing in the grid would. A rate left automatic is not sent: ERPNext's own pricing applies.
// Item search, the item's units and the rate preview come from the local catalog (catalog.js) when it can answer,
// otherwise from the server.

frappe.provide("fast_use.invoice");

(() => {
	// One file serves both doctypes (doctype_js): register once.
	if (fast_use.invoice.loaded) return;
	fast_use.invoice.loaded = true;

	const DOCTYPES = ["Sales Invoice", "Purchase Invoice"];
	const SEARCH_DELAY = 150;
	const PAGE_LENGTH = 20;

	const esc = (s) => frappe.utils.escape_html(s == null ? "" : String(s));

	/** Numbers as typed, Arabic-Indic digits and separators included. */
	function parse_number(raw) {
		if (raw === null || raw === undefined) return null;
		let s = String(raw).trim();
		if (!s) return null;
		s = s
			.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
			.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
			.replace(/٫/g, ".")
			.replace(/[٬,]/g, "");
		const n = Number(s);
		return Number.isFinite(n) ? n : NaN;
	}

	// =====================================================================
	// Quick entry bar
	// =====================================================================
	//
	// The user's settings (Fast Entry Preferences, one per user and invoice type, on the server): the field order
	// (drag the ⠿ handle or use ⚙), which fields are shown, a default value per field and whether it comes back after
	// each row. A hidden field still gives every row its default. Settings: fast_use.api.quick_entry.

	const PREFS_API = "fast_use.api.quick_entry";
	const prefs_cache = {}; // invoice doctype -> the settings read this page load

	function child_label(frm, fieldname, fallback) {
		const df = frappe.meta.get_docfield(frm.doctype + " Item", fieldname);
		return __(df && df.label ? df.label : fallback);
	}

	/** The grid field's own Link query, as search_link arguments. */
	function grid_query(frm, fieldname, doctype, fallback_filters) {
		const df = frm.fields_dict.items && frm.fields_dict.items.grid.get_field(fieldname);
		const raw = df && df.get_query;
		let q = {};
		if (typeof raw === "function") {
			// Some queries read their row (Sales Invoice's warehouse: locals[cdt][cdn].item_code): give them a
			// temporary one with the bar's item, removed right after.
			const cdt = frm.doctype + " Item";
			const cdn = "__fu_quick_entry_row";
			const bar = frm.__fu_quick_entry;
			const item_code = bar && bar.cells && bar.cells.item_code ? bar.cells.item_code.get_value() : null;
			locals[cdt] = locals[cdt] || {};
			locals[cdt][cdn] = { doctype: cdt, name: cdn, parent: frm.doc.name, parenttype: frm.doctype, parentfield: "items", item_code };
			try {
				q = raw(frm.doc, cdt, cdn) || {};
			} catch (e) {
				console.warn(`fast_use: the ${fieldname} query failed, searching without it`, e);
			} finally {
				delete locals[cdt][cdn];
			}
		} else if (raw) {
			q = raw;
		}
		const args = { doctype, reference_doctype: frm.doctype + " Item" };
		if (q.query) args.query = q.query;
		if (q.filters) args.filters = q.filters;
		else if (fallback_filters) args.filters = fallback_filters();
		return args;
	}

	/** The invoice's pricing context, for the local catalog and quick_entry.get_item_info. */
	function price_ctx(frm, qty) {
		const selling = frm.doctype === "Sales Invoice";
		return {
			doctype: frm.doctype,
			price_list: selling ? frm.doc.selling_price_list : frm.doc.buying_price_list,
			party: selling ? frm.doc.customer : frm.doc.supplier,
			posting_date: frm.doc.posting_date,
			currency: frm.doc.currency,
			qty: qty || 1,
		};
	}
	const catalog = () => (fast_use.catalog && fast_use.catalog.status && fast_use.catalog.status().ready ? fast_use.catalog : null);

	// The bar's fields, in their default order (the server allowlist: quick_entry.FIELDS).
	function field_defs(frm) {
		return [
			{ key: "item_code", type: "link", doctype: "Item", reqd: true, grow: 3, label: child_label(frm, "item_code", "Item"),
			  placeholder: __("Search item, code or barcode"), query: () => grid_query(frm, "item_code", "Item") },
			{ key: "uom", type: "uom", doctype: "UOM", grow: 1.2, label: child_label(frm, "uom", "UOM") },
			{ key: "qty", type: "number", reqd: true, positive: true, grow: 1, label: child_label(frm, "qty", "Quantity"), fallback: 1 },
			{ key: "rate", type: "number", grow: 1, label: child_label(frm, "rate", "Rate"), auto: true },
			{ key: "discount_percentage", type: "number", max: 100, grow: 1, label: child_label(frm, "discount_percentage", "Discount (%)") },
			{ key: "warehouse", type: "link", doctype: "Warehouse", grow: 2, label: child_label(frm, "warehouse", "Warehouse"),
			  query: () => grid_query(frm, "warehouse", "Warehouse", () => ({ company: frm.doc.company, is_group: 0 })) },
		];
	}

	/** The fields in the user's order with their settings; a default with a problem is not applied. */
	function apply_prefs(defs, prefs) {
		const rows = (prefs && prefs.fields) || [];
		const by_key = new Map(defs.map((d) => [d.key, d]));
		const out = [];
		rows.forEach((f) => {
			const def = by_key.get(f.field_key);
			if (!def || out.includes(def)) return;
			const usable = !f.problem && f.default_value !== null && f.default_value !== undefined && f.default_value !== "";
			Object.assign(def, {
				hidden: Boolean(Number(f.hidden)),
				default_value: usable ? f.default_value : null,
				fixed_default: Boolean(usable && Number(f.fixed_default)),
			});
			out.push(def);
		});
		defs.forEach((def) => {
			if (out.includes(def)) return;
			// no settings yet: the extra fields start hidden (as quick_entry._blank_rows)
			Object.assign(def, { hidden: ["discount_percentage", "warehouse"].includes(def.key), default_value: null, fixed_default: false });
			out.push(def);
		});
		return out;
	}

	function load_prefs(frm) {
		if (prefs_cache[frm.doctype]) return Promise.resolve(prefs_cache[frm.doctype]);
		return frappe
			.xcall(`${PREFS_API}.get_preferences`, { doctype: frm.doctype, company: frm.doc.company })
			.then((prefs) => (prefs_cache[frm.doctype] = prefs));
	}

	// ---------------------------------------------------------------- cells

	class LinkPicker {
		constructor(bar, def, $cell) {
			Object.assign(this, { bar, def });
			this.$input = $cell.find("input");
			this.$list = $cell.find(".fu-qe-list");
			this.$hint = $cell.find(".fu-qe-hint");
			this.value = null;
			this.results = [];
			this.active = -1;
			this.seq = 0;
			this.$input.on("input", () => this.on_type());
			this.$input.on("focus", () => this.$input.select());
			this.$input.on("keydown", (e) => this.on_keydown(e));
			this.$input.on("blur", () => setTimeout(() => this.on_blur(), 120));
			this.$list.on("mousedown", ".fu-qe-option", (e) => {
				e.preventDefault();
				this.choose(Number($(e.currentTarget).attr("data-idx")));
				this.bar.advance(this.def.key);
			});
		}

		on_type() {
			const had = this.value;
			this.value = null;
			this.$hint.text("");
			if (had) this.bar.on_link_changed(this.def.key, null);
			clearTimeout(this.timer);
			const txt = this.$input.val().trim();
			if (!txt) return this.close();
			const local = this.def.key === "item_code" && catalog();
			this.timer = setTimeout(() => this.search(txt), local ? 0 : SEARCH_DELAY);
		}

		search(txt) {
			const seq = ++this.seq;
			const args = Object.assign({ txt, page_length: PAGE_LENGTH }, this.def.query());
			// the local catalog first; nothing found there (or it cannot answer) → the server, in case it is behind
			const local = this.def.key === "item_code" && catalog() ? catalog().search(txt, { filters: args.filters, limit: PAGE_LENGTH }) : null;
			if (local && local.length) {
				this.render(local);
				return (this.searching = Promise.resolve());
			}
			// Item with several pieces («ب م ك», «بط مص ك»): word beginnings, in order (quick_entry.search_items_by_words).
			const by_words = this.def.key === "item_code" && /\s/.test(txt);
			this.searching = (by_words
				? frappe.xcall(`${PREFS_API}.search_items_by_words`, {
						doctype: this.bar.frm.doctype,
						txt,
						filters: args.filters || null,
						page_length: PAGE_LENGTH,
				  })
				: frappe.xcall("frappe.desk.search.search_link", args))
				.then((rows) => {
					if (seq !== this.seq || this.$input.val().trim() !== txt) return; // an older answer
					this.render(rows || []);
				})
				.catch(() => this.render([]));
			return this.searching;
		}

		render(rows) {
			this.results = rows;
			this.active = rows.length ? 0 : -1;
			this.$list.empty();
			if (!rows.length) {
				this.$list.append(`<div class="fu-qe-empty">${esc(__("No matches"))}</div>`).prop("hidden", false);
				return;
			}
			rows.forEach((r, i) => {
				const label = frappe.utils.html2text(r.description || r.label || "");
				$(`<div class="fu-qe-option${i === 0 ? " is-active" : ""}" data-idx="${i}">
					<span class="fu-qe-code">${esc(r.value)}</span><span class="fu-qe-label">${esc(label)}</span></div>`).appendTo(this.$list);
			});
			this.$list.prop("hidden", false);
		}

		move(delta) {
			if (!this.results.length) return;
			this.active = (this.active + delta + this.results.length) % this.results.length;
			this.$list.find(".fu-qe-option").removeClass("is-active").filter(`[data-idx=${this.active}]`).addClass("is-active")[0]?.scrollIntoView({ block: "nearest" });
		}

		choose(index) {
			const r = this.results[index];
			if (!r) return false;
			this.close();
			this.set_value(r.value, frappe.utils.html2text(r.description || ""));
			return true;
		}

		close() {
			this.$list.prop("hidden", true).empty();
			this.results = [];
			this.active = -1;
		}

		on_blur() {
			if (this.$input.is(":focus")) return;
			if (!this.value && this.results.length === 1) this.choose(0);
			this.close();
			if (!this.value && this.$input.val()) this.set_invalid(true);
		}

		async on_keydown(e) {
			if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				if (!this.results.length) return;
				e.preventDefault();
				this.move(e.key === "ArrowDown" ? 1 : -1);
				return;
			}
			if (e.key === "Escape" && this.results.length) {
				e.preventDefault();
				e.stopPropagation();
				this.close();
				return;
			}
			if (e.key !== "Enter") return;
			e.preventDefault();
			e.stopPropagation();
			if (e.repeat) return;
			// Enter typed before the search answered (a scanner): wait for that answer.
			const txt = this.$input.val().trim();
			if (!this.value && txt && !this.results.length) {
				clearTimeout(this.timer);
				await this.search(txt);
			}
			if (this.results.length && this.active >= 0) this.choose(this.active);
			else if (!this.value) {
				if (txt) this.set_invalid(true);
				else if (!this.def.reqd) return this.bar.advance(this.def.key); // an optional link may stay empty
				return;
			}
			if (e.ctrlKey || e.metaKey) this.bar.commit();
			else this.bar.advance(this.def.key);
		}

		get_value() {
			return this.value;
		}

		set_value(value, hint) {
			this.value = value || null;
			this.$input.val(value || "");
			this.$hint.text(hint && hint !== value ? hint : "");
			this.set_invalid(false);
			this.bar.on_link_changed(this.def.key, this.value);
		}

		set_invalid(flag) {
			this.$input.closest(".fu-qe-cell").toggleClass("is-invalid", Boolean(flag));
		}

		focus() {
			this.$input.trigger("focus");
		}
	}

	/** The chosen item's units; a wanted unit (a default) is selected once the item offers it. */
	class UomCell {
		constructor(bar, def, $cell) {
			Object.assign(this, { bar, def });
			this.$input = $cell.find("select");
			this.$hint = $cell.find(".fu-qe-hint");
			this.wanted = null;
			this.$input.on("change", () => bar.on_uom_change());
		}

		fill(info) {
			this.$input.empty();
			if (!info) {
				this.$input.prop("disabled", true);
				return;
			}
			info.uoms.forEach((u) => $("<option>").val(u.uom).text(__(u.uom)).appendTo(this.$input));
			const wanted = this.wanted && info.uoms.some((u) => u.uom === this.wanted) ? this.wanted : info.default_uom;
			this.$input.val(wanted).prop("disabled", info.uoms.length < 2);
		}

		get_value() {
			return this.$input.val() || null;
		}

		set_value(value) {
			this.wanted = value || null;
			if (value && this.$input.find(`option[value="${CSS.escape(value)}"]`).length) this.$input.val(value);
		}

		is_skippable() {
			return this.$input.prop("disabled");
		}

		set_invalid(flag) {
			this.$input.closest(".fu-qe-cell").toggleClass("is-invalid", Boolean(flag));
		}

		focus() {
			this.$input.trigger("focus");
		}
	}

	class NumberCell {
		constructor(bar, def, $cell) {
			Object.assign(this, { bar, def });
			this.$input = $cell.find("input");
			this.$hint = $cell.find(".fu-qe-hint");
			this.touched = false;
			this.$input.on("input", () => {
				this.set_invalid(false);
				if (def.key === "qty") bar.on_qty_change();
				if (def.auto) {
					this.touched = this.$input.val().trim() !== "";
					this.$input.closest(".fu-qe-cell").toggleClass("is-auto", !this.touched);
					if (!this.touched) bar.show_auto_rate();
				}
			});
		}

		get_value() {
			return parse_number(this.$input.val());
		}

		set_value(value) {
			const empty = value === null || value === undefined || value === "";
			this.$input.val(empty ? "" : value);
			if (this.def.auto) {
				this.touched = !empty; // a default rate is the user's figure, not the automatic one
				this.$input.closest(".fu-qe-cell").toggleClass("is-auto", empty);
				if (empty) this.bar.show_auto_rate();
			}
			this.set_invalid(false);
		}

		set_invalid(flag) {
			this.$input.closest(".fu-qe-cell").toggleClass("is-invalid", Boolean(flag));
		}

		focus() {
			this.$input.trigger("focus");
		}
	}

	// ---------------------------------------------------------------- the bar

	class QuickEntryBar {
		constructor(frm, prefs) {
			this.frm = frm;
			this.docname = frm.doc.name;
			this.prefs = prefs || null; // null: the settings could not be read — every field works, nothing is saved
			this.defs = apply_prefs(field_defs(frm), this.prefs);
			this.cells = {};
			this.info = null; // the chosen item's units and rates
			this.busy = false;
			this.render();
			this.apply_defaults(false);
		}

		render() {
			this.$wrapper = $(`
				<div class="fu-qe">
					<div class="fu-qe-title">
						<span class="fu-qe-bolt"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M13 2L4 14h7l-1 8 9-12h-7z"/></svg></span>
						<span>${esc(__("Quick Entry"))}</span>
						<span class="fu-qe-keys">${esc(__("Enter: next field · Ctrl+Enter: add row"))}</span>
						<button type="button" class="btn btn-xs btn-link fu-qe-sync" title="${esc(__("Sync now", null, "fast_use"))}"></button>
					</div>
					<div class="fu-qe-row"><div class="fu-qe-fields"></div>
						<div class="fu-qe-cell fu-qe-add">
							<label>&nbsp;</label>
							<div class="fu-qe-buttons">
								<button type="button" class="btn btn-sm btn-primary fu-qe-add-btn" title="${esc(__("Ctrl+Enter"))}">${esc(__("Add"))}</button>
								<button type="button" class="btn btn-sm btn-default fu-qe-settings" title="${esc(__("Quick Entry Settings"))}">
									<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
								</button>
							</div>
						</div>
					</div>
				</div>`);
			this.$fields = this.$wrapper.find(".fu-qe-fields");

			this.defs.forEach((def) => {
				const $cell = $(`<div class="fu-qe-cell" data-field="${esc(def.key)}"></div>`).css("flex", `${def.grow} 1 0`).appendTo(this.$fields);
				if (def.hidden) $cell.prop("hidden", true);
				$(`<label><span class="fu-qe-handle" title="${esc(__("Drag to reorder"))}">⠿</span>${esc(def.label)}${def.reqd ? " *" : ""}</label>`).appendTo($cell);
				if (def.type === "uom") {
					$cell.append(`<select class="form-control input-sm" disabled></select><div class="fu-qe-hint"></div>`);
					this.cells[def.key] = new UomCell(this, def, $cell);
				} else if (def.type === "link") {
					$cell.append(`<input type="text" class="form-control input-sm" autocomplete="off"><div class="fu-qe-list" hidden></div><div class="fu-qe-hint"></div>`);
					if (def.placeholder) $cell.find("input").attr("placeholder", def.placeholder);
					this.cells[def.key] = new LinkPicker(this, def, $cell);
				} else {
					$cell.append(`<input type="text" class="form-control input-sm" inputmode="decimal" autocomplete="off"><div class="fu-qe-hint"></div>`);
					if (def.auto) $cell.addClass("is-auto").find("input").attr("placeholder", __("Automatic", null, "fast_use"));
					this.cells[def.key] = new NumberCell(this, def, $cell);
				}
				// Enter / Ctrl+Enter on the select and number cells (link pickers handle their own keys)
				if (def.type !== "link") {
					const $el = this.cells[def.key].$input;
					$el.on("focus", () => $el.is("input") && $el.select());
					$el.on("keydown", (e) => {
						if (e.key !== "Enter") return;
						e.preventDefault();
						e.stopPropagation();
						if (e.repeat) return;
						if (e.ctrlKey || e.metaKey) this.commit();
						else this.advance(def.key);
					});
				}
			});

			this.$add = this.$wrapper.find(".fu-qe-add-btn").on("click", () => this.commit());
			this.setup_catalog();
			this.$wrapper.find(".fu-qe-settings").on("click", () => this.open_settings());
			this.setup_sortable();
		}

		setup_sortable() {
			if (typeof Sortable === "undefined" || this.sortable) return;
			this.sortable = new Sortable(this.$fields.get(0), {
				handle: ".fu-qe-handle",
				draggable: ".fu-qe-cell",
				animation: 150,
				ghostClass: "fu-qe-ghost",
				onEnd: () => this.save_order(),
			});
		}

		/** After a drag: Enter follows the new order, and the order is saved for the user. Values stay. */
		save_order() {
			const order = this.$fields.find(".fu-qe-cell").map((_i, el) => $(el).attr("data-field")).get();
			const by_key = new Map(this.defs.map((d) => [d.key, d]));
			const moved = order.map((k) => by_key.get(k)).filter(Boolean);
			this.defs = moved.concat(this.defs.filter((d) => !moved.includes(d)));
			if (!this.prefs) return;
			const stored = new Map((this.prefs.fields || []).map((f) => [f.field_key, f]));
			const rows = this.defs.map((d) => {
				const f = stored.get(d.key) || {};
				return { field_key: d.key, hidden: d.hidden ? 1 : 0, default_value: f.default_value || "", fixed_default: f.fixed_default ? 1 : 0 };
			});
			this.save_prefs(rows).catch(() => {});
		}

		save_prefs(fields) {
			return frappe
				.xcall(`${PREFS_API}.save_preferences`, {
					doctype: this.frm.doctype,
					company: this.frm.doc.company,
					fields: JSON.stringify(fields),
					expected_version: this.prefs && this.prefs.exists ? this.prefs.version : null,
				})
				.then((prefs) => {
					this.prefs = prefs_cache[this.frm.doctype] = prefs;
					return prefs;
				});
		}

		/** A fresh bar with new settings, in place of this one. */
		rebuild(prefs) {
			prefs_cache[this.frm.doctype] = prefs;
			const fresh = new QuickEntryBar(this.frm, prefs);
			this.$wrapper.replaceWith(fresh.$wrapper);
			this.destroy();
			this.frm.__fu_quick_entry = fresh;
			fresh.focus_first();
			return fresh;
		}

		open_settings() {
			if (!this.prefs) {
				frappe.msgprint(__("Your quick entry settings could not be loaded. Reload the page."));
				return;
			}
			open_settings(this);
		}

		mount() {
			const field = this.frm.fields_dict.items;
			if (!field || !field.$wrapper) return false;
			field.$wrapper.prepend(this.$wrapper);
			return true;
		}

		/** The local catalog: start it (once per page) and show its state; click to sync now. */
		setup_catalog() {
			const $sync = this.$wrapper.find(".fu-qe-sync");
			if (!fast_use.catalog || !fast_use.catalog.start) return $sync.remove();
			const show = (st) => {
				const when = st.synced_at ? moment(st.synced_at).format("HH:mm") : "—";
				$sync.text(
					st.ready
						? __("Local: {0} items · {1}", [st.items, when], "fast_use")
						: __("Loading items...", null, "fast_use")
				);
			};
			this.on_catalog = show;
			fast_use.catalog.on_change(show);
			show(fast_use.catalog.status());
			fast_use.catalog.start();
			$sync.on("click", () => {
				$sync.text(__("Syncing...", null, "fast_use"));
				fast_use.catalog.sync().then(() => show(fast_use.catalog.status()));
			});
		}

		destroy() {
			if (this.on_catalog && fast_use.catalog) fast_use.catalog.off_change(this.on_catalog);
			Object.values(this.cells).forEach((c) => clearTimeout(c.timer));
			this.sortable && this.sortable.destroy();
			this.$wrapper.remove();
		}

		visible_defs() {
			return this.defs.filter((d) => !d.hidden);
		}

		focus_first() {
			const first = this.visible_defs()[0];
			if (first) this.cells[first.key].focus();
		}

		advance(from) {
			const order = this.visible_defs().filter((d) => !(d.type === "uom" && this.cells[d.key].is_skippable()) || d.key === from);
			const i = order.findIndex((d) => d.key === from);
			if (i === order.length - 1) return this.commit(); // Enter past the last field adds the row
			this.cells[order[i + 1].key].focus();
		}

		/**
		 * Each field's starting value: its default when the bar opens; after a row only a default marked «keep» (or
		 * the default of a hidden field — it has no other way to get a value). Quantity falls back to 1.
		 */
		apply_defaults(after_row) {
			this.defs.forEach((def) => {
				const keep = !after_row || def.fixed_default || def.hidden;
				let value = keep ? def.default_value : null;
				if ((value === null || value === undefined) && def.fallback !== undefined) value = def.fallback;
				this.cells[def.key].set_value(value === undefined ? null : value);
			});
			if (!this.cells.item_code.get_value()) this.on_link_changed("item_code", null);
		}

		on_link_changed(key, value) {
			if (key !== "item_code") return;
			this.info = null;
			this.cells.uom.fill(null);
			this.cells.uom.$hint.text("");
			this.show_auto_rate();
			if (value) this.load_item(value);
		}

		bar_qty() {
			const q = this.cells.qty ? this.cells.qty.get_value() : null;
			return q && q > 0 ? q : 1;
		}

		async load_item(item_code) {
			const frm = this.frm;
			const local = catalog() && catalog().item_info(item_code, price_ctx(frm, this.bar_qty()));
			if (local) {
				this.info_request = null;
				this.set_info(local);
				return;
			}
			const { qty, ...ctx } = price_ctx(frm);
			const request = (this.info_request = frappe.xcall(`${PREFS_API}.get_item_info`, { ...ctx, item_code }));
			let info;
			try {
				info = await request;
			} catch (e) {
				return;
			}
			if (this.info_request !== request || this.cells.item_code.get_value() !== item_code) return; // a newer pick
			this.set_info(info);
		}

		set_info(info) {
			this.info = info;
			const picker = this.cells.item_code;
			if (!picker.$hint.text()) picker.$hint.text(info.item_name && info.item_name !== info.item_code ? info.item_name : "");
			this.cells.uom.fill(info);
			this.on_uom_change();
		}

		on_uom_change() {
			const cell = this.cells.uom;
			const uom = cell.get_value();
			const u = this.info && this.info.uoms.find((x) => x.uom === uom);
			cell.$hint.text(u && uom !== this.info.stock_uom ? `= ${u.conversion_factor} ${__(this.info.stock_uom)}` : "");
			this.show_auto_rate();
		}

		/** Local rates depend on the quantity (packing units): work them out again. */
		refresh_local_rates() {
			if (!this.info || !this.info.local || !catalog()) return;
			const fresh = catalog().item_info(this.info.item_code, price_ctx(this.frm, this.bar_qty()));
			if (fresh) Object.assign(this.info, { rates: fresh.rates, priced: fresh.priced });
		}

		on_qty_change() {
			this.refresh_local_rates();
			this.show_auto_rate();
		}

		show_auto_rate() {
			const cell = this.cells && this.cells.rate;
			if (!cell || cell.touched) return;
			const r = this.info ? this.info.rates[this.cells.uom.get_value()] : undefined;
			if (this.info && this.auto_rate_missing()) {
				// no price (or zero) for this unit: empty, and the row is refused until a rate is typed (0 included)
				cell.$input.attr("placeholder", "");
				cell.$hint.text(__("No price: type the rate", null, "fast_use"));
				return;
			}
			cell.$input.attr("placeholder", r === undefined ? __("Automatic", null, "fast_use") : format_currency(r, this.frm.doc.currency));
			cell.$hint.text(r === undefined ? "" : __("Price list", null, "fast_use"));
		}

		/** The item is chosen and its price list has no non-zero price for the chosen unit. */
		auto_rate_missing() {
			if (!this.info || !this.cells.item_code.get_value()) return false;
			return !(this.info.priced || {})[this.cells.uom.get_value()];
		}

		collect() {
			const values = {};
			let first_bad = null;
			let rate_missing = false;
			this.defs.forEach((def) => {
				const cell = this.cells[def.key];
				let value = cell.get_value();
				let bad = false;
				if (def.type === "number") {
					if (def.auto && !cell.touched) {
						value = null;
						if (this.auto_rate_missing()) bad = rate_missing = true;
					}
					if (value !== null && (Number.isNaN(value) || value < 0 || (def.positive && value <= 0) || (def.max !== undefined && value > def.max))) bad = true;
				} else if (def.type === "link" && !value && cell.$input.val()) {
					bad = true; // typed but not chosen
				}
				if (def.reqd && (value === null || value === "")) bad = true;
				cell.set_invalid(bad);
				if (bad && !first_bad) first_bad = def;
				values[def.key] = value;
			});
			if (first_bad) {
				if (first_bad.key === "rate" && rate_missing && !first_bad.hidden) {
					this.cells.rate.focus();
					frappe.show_alert({ message: __("Not accepted: this item has no price for this unit. Type the rate (0 is accepted).", null, "fast_use"), indicator: "red" });
				} else if (first_bad.hidden) {
					frappe.show_alert({ message: __("{0} is hidden and has no value. Set its default or show it in Quick Entry Settings.", [first_bad.label]), indicator: "orange" });
				} else {
					this.cells[first_bad.key].focus();
					frappe.show_alert({ message: __("Check {0}", [first_bad.label]), indicator: "orange" });
				}
				return null;
			}
			return values;
		}

		drop_blank_rows() {
			const open = frappe.ui.form.get_open_grid_form && frappe.ui.form.get_open_grid_form();
			(this.frm.doc.items || [])
				.filter((row) => !row.item_code && !(open && open.doc && open.doc.name === row.name))
				.forEach((row) => frappe.model.clear_doc(row.doctype, row.name));
		}

		async commit() {
			const frm = this.frm;
			if (frm.doc.docstatus !== 0 || this.busy) return;
			if (this.info_request && !this.info) await this.info_request.catch(() => null); // its prices decide the rate check
			this.refresh_local_rates();
			const v = this.collect();
			if (!v) return;
			const party = frm.doctype === "Sales Invoice" ? "customer" : "supplier";
			if (!frm.doc[party] || !frm.doc.company) {
				frappe.show_alert({ message: __("Set the {0} first", [__(frappe.meta.get_label(frm.doctype, party))]), indicator: "orange" });
				return;
			}

			this.busy = true;
			this.$add.prop("disabled", true);
			let row = null;
			const idle = () => new Promise((resolve) => frappe.after_ajax(resolve));
			const set = async (field, value) => {
				await frappe.model.set_value(row.doctype, row.name, field, value);
				await idle();
			};
			try {
				this.drop_blank_rows();
				const grid = frm.fields_dict.items.grid;
				grid.grid_pagination && grid.grid_pagination.go_to_last_page_to_add_row && grid.grid_pagination.go_to_last_page_to_add_row();
				const qty = Number(frm.doc.is_return) ? -Math.abs(v.qty) : v.qty;

				// The standard path: items_add, then set_value — ERPNext fetches the item details, price and taxes.
				row = frm.add_child("items");
				await frm.script_manager.trigger("items_add", row.doctype, row.name);
				const first = { item_code: v.item_code, qty };
				if (v.warehouse) first.warehouse = v.warehouse; // the item details are read for this warehouse
				await frappe.model.set_value(row.doctype, row.name, first);
				await idle();
				if (!row.item_code) throw new Error("item refused"); // ERPNext removed it
				if (v.warehouse && row.warehouse !== v.warehouse) await set("warehouse", v.warehouse);
				if (v.uom && row.uom !== v.uom) await set("uom", v.uom);
				const discount = v.discount_percentage !== null && v.discount_percentage !== undefined;
				if (v.rate !== null && discount) {
					await set("price_list_rate", v.rate); // the typed rate is the price before the discount
					await set("discount_percentage", v.discount_percentage);
				} else if (v.rate !== null) {
					await set("rate", v.rate);
				} else if (discount) {
					await set("discount_percentage", v.discount_percentage);
				}
				frm.refresh_field("items");
				row = null;
				this.after_commit();
			} catch (e) {
				if (row && locals[row.doctype] && locals[row.doctype][row.name]) {
					frappe.model.clear_doc(row.doctype, row.name);
					frm.refresh_field("items");
				}
				console.error(e);
				frappe.show_alert({ message: __("Row not added"), indicator: "red" });
			} finally {
				this.busy = false;
				this.$add.prop("disabled", false);
			}
		}

		after_commit() {
			Object.values(this.cells).forEach((c) => {
				c.set_invalid(false);
				if (c.close) c.close();
			});
			this.apply_defaults(true);
			this.focus_first();
		}
	}

	// ---------------------------------------------------------------- settings window

	function open_settings(bar) {
		const frm = bar.frm;
		const CTX = "fast_use";
		const defs = apply_prefs(field_defs(frm), bar.prefs); // the stored settings, not what is typed in the bar
		const stored = new Map((bar.prefs.fields || []).map((f) => [f.field_key, f]));
		const controls = {};
		const read_default = (key) => {
			const c = controls[key];
			const v = c.get_value ? c.get_value() : c.val();
			return v === null || v === undefined ? "" : String(v);
		};
		const $table = $(`<table class="table fu-qe-settings-table"><thead><tr>
			<th></th><th>${esc(__("Field", null, CTX))}</th><th class="text-center">${esc(__("Show", null, CTX))}</th>
			<th>${esc(__("Default Value", null, CTX))}</th><th class="text-center">${esc(__("Keep Default After Each Row", null, CTX))}</th>
			</tr></thead><tbody></tbody></table>`);

		const dialog = new frappe.ui.Dialog({
			title: __("Quick Entry Settings"),
			size: "large",
			fields: [{ fieldtype: "HTML", fieldname: "intro" }, { fieldtype: "HTML", fieldname: "table" }],
			primary_action_label: __("Save"),
			primary_action: () => {
				const fields = $table.find("tr[data-key]").map((_i, tr) => {
					const key = $(tr).attr("data-key");
					return {
						field_key: key,
						hidden: $(tr).find(".fu-qe-show").prop("checked") ? 0 : 1,
						default_value: read_default(key),
						fixed_default: $(tr).find(".fu-qe-keep").prop("checked") ? 1 : 0,
					};
				}).get();
				bar.save_prefs(fields).then((prefs) => {
					dialog.hide();
					frm.__fu_quick_entry.rebuild(prefs);
					frappe.show_alert({ message: __("Quick entry settings saved"), indicator: "green" });
				});
			},
			secondary_action_label: __("Reset to Default"),
			secondary_action: () => {
				frappe.confirm(__("Restore the default fields and order and clear every default value?"), () => {
					frappe.xcall(`${PREFS_API}.reset_preferences`, { doctype: frm.doctype, company: frm.doc.company }).then((prefs) => {
						dialog.hide();
						frm.__fu_quick_entry.rebuild(prefs);
						frappe.show_alert({ message: __("Quick entry settings reset"), indicator: "green" });
					});
				});
			},
		});
		dialog.$wrapper.addClass("fu-qe-settings-dialog");
		dialog.fields_dict.intro.$wrapper.html(
			`<p class="text-muted small">${esc(__("Saved for your user on the server, for {0}. They follow you to any browser or device.", [__(frm.doctype)]))}</p>`
		);

		defs.forEach((def) => {
			const f = stored.get(def.key) || {};
			const $tr = $(`<tr data-key="${esc(def.key)}"></tr>`);
			const $move = $(`<td class="fu-qe-move"></td>`).appendTo($tr);
			$(`<button type="button" class="btn btn-xs btn-default" title="${esc(__("Move Up", null, CTX))}">↑</button>`)
				.on("click", () => $tr.prev().length && $tr.insertBefore($tr.prev())).appendTo($move);
			$(`<button type="button" class="btn btn-xs btn-default" title="${esc(__("Move Down", null, CTX))}">↓</button>`)
				.on("click", () => $tr.next().length && $tr.insertAfter($tr.next())).appendTo($move);
			$(`<td class="fu-qe-field-name"></td>`).text(def.label + (def.reqd ? " *" : "")).appendTo($tr);
			$(`<td class="text-center"></td>`).append($(`<input type="checkbox" class="fu-qe-show">`).prop("checked", !Number(f.hidden ?? (def.hidden ? 1 : 0)))).appendTo($tr);
			const $default = $("<td></td>").appendTo($tr);
			const current = f.default_value || "";
			if (def.type === "link" || def.type === "uom") {
				const args = def.query ? def.query() : {};
				const control = frappe.ui.form.make_control({
					parent: $default.get(0),
					df: {
						fieldtype: "Link",
						fieldname: `fu_qe_default_${def.key}`,
						options: def.doctype,
						get_query: () => (args.query ? { query: args.query, filters: args.filters } : { filters: args.filters || {} }),
					},
					render_input: true,
					only_input: true,
				});
				control.set_value(current);
				controls[def.key] = control;
			} else {
				controls[def.key] = $(`<input type="text" class="form-control input-xs" inputmode="decimal">`)
					.val(current)
					.attr("placeholder", def.auto ? __("Automatic", null, CTX) : "")
					.appendTo($default);
			}
			if (f.problem) $(`<div class="fu-qe-problem"></div>`).text(f.problem).appendTo($default);
			$(`<td class="text-center"></td>`).append($(`<input type="checkbox" class="fu-qe-keep">`).prop("checked", Boolean(Number(f.fixed_default)))).appendTo($tr);
			$table.find("tbody").append($tr);
		});
		dialog.fields_dict.table.$wrapper.empty().append($table);
		dialog.show();
		return dialog;
	}

	function setup_quick_entry(frm) {
		const bar = frm.__fu_quick_entry;
		const show = frm.doc.docstatus === 0 && frm.fields_dict.items && !frm.get_field("items").df.read_only;
		if (!show) {
			if (bar) bar.destroy();
			frm.__fu_quick_entry = null;
			return;
		}
		// refresh() fires repeatedly: keep the bar of this document while it is on the page
		if (bar && bar.docname === frm.doc.name && bar.$wrapper.closest("body").length) return;
		if (bar) bar.destroy();
		frm.__fu_quick_entry = null;
		const token = (frm.__fu_qe_token = {});
		load_prefs(frm)
			.catch((e) => {
				console.warn("fast_use: quick entry settings not loaded", e);
				return null; // the bar still works with the default fields; nothing is saved
			})
			.then((prefs) => {
				if (frm.__fu_qe_token !== token || frm.__fu_quick_entry) return; // a newer refresh took over
				const fresh = new QuickEntryBar(frm, prefs);
				if (fresh.mount()) frm.__fu_quick_entry = fresh;
			});
	}

	// =====================================================================
	// Pay & Submit
	// =====================================================================

	const ICONS = {
		Cash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/></svg>',
		Bank: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10l9-6 9 6"/><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8"/><path d="M3 20h18"/></svg>',
		Phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18h2"/></svg>',
		General: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/></svg>',
	};
	const icon_for = (type) => ICONS[type] || ICONS.General;

	class PayDialog {
		constructor(frm, ctx) {
			this.frm = frm;
			this.ctx = ctx;
			this.selling = frm.doctype === "Sales Invoice";
			this.credit = false;
			this.return_change = true;
			this.lines = [];
			this.busy = false;
			this.uid = 0;
		}

		fmt(v) {
			return format_currency(v, this.ctx.currency, this.ctx.precision);
		}

		round(v) {
			return flt(v, this.ctx.precision);
		}

		text() {
			return this.selling
				? {
						received: __("Received", null, "fast_use"),
						change: __("Change to Customer"),
						return_change: __("Return change to customer"),
						return_hint: __("Off: the extra amount is kept as a credit on the customer's account."),
						credit_hint: __("Submit without payment: the full amount stays on the customer's account."),
						to_account: __("Credit on customer's account"),
						party: __("Customer", null, "fast_use"),
				  }
				: {
						received: __("Paid", null, "fast_use"),
						change: __("Change from Supplier"),
						return_change: __("Supplier returns the change"),
						return_hint: __("Off: the extra amount is kept as an advance with the supplier."),
						credit_hint: __("Submit without payment: the full amount stays owed to the supplier."),
						to_account: __("Advance with supplier"),
						party: __("Supplier", null, "fast_use"),
				  };
		}

		show() {
			const t = this.text();
			this.dialog = new frappe.ui.Dialog({
				title: __("Pay & Submit"),
				size: "large",
				fields: [{ fieldtype: "HTML", fieldname: "body" }],
				primary_action_label: __("Confirm", null, "fast_use"),
				primary_action: () => this.confirm(false),
				secondary_action_label: __("Confirm & Print"),
				secondary_action: () => this.confirm(true),
			});
			this.dialog.$wrapper.addClass("fu-pay-dialog");
			const ctx = this.ctx;
			const modes = ctx.modes
				.map(
					(m, i) => `<button type="button" class="fu-pay-mode fu-type-${esc((m.type || "General").toLowerCase())}" data-idx="${i}">
						<span class="fu-pay-mode-icon">${icon_for(m.type)}</span>
						<span class="fu-pay-mode-text"><span class="fu-pay-mode-name">${esc(__(m.name))}</span>
						<span class="fu-pay-mode-type">${esc(__(m.type || "General"))}</span></span>
						<span class="fu-pay-mode-plus">+</span></button>`
				)
				.join("");

			this.$body = $(`
				<div class="fu-pay">
					<div class="fu-pay-hero">
						<div>
							<div class="fu-pay-hero-label">${esc(__("Amount Due"))}</div>
							<div class="fu-pay-hero-amount">${esc(this.fmt(ctx.due))}</div>
							${ctx.grand_total !== ctx.due ? `<div class="fu-pay-hero-sub">${esc(__("Invoice Total"))}: ${esc(this.fmt(ctx.grand_total))}</div>` : ""}
						</div>
						<div class="fu-pay-hero-meta">
							<div class="fu-pay-hero-party" title="${esc(ctx.party)}">${esc(ctx.party_name || "")}</div>
							<div class="fu-pay-chip">${esc(__(ctx.doctype))} · ${esc(ctx.name)}</div>
						</div>
					</div>

					<label class="fu-pay-credit">
						<input type="checkbox" class="fu-pay-credit-check">
						<span class="fu-switch"></span>
						<span class="fu-pay-credit-text">
							<span class="fu-pay-credit-title">${esc(__("Credit (Pay Later)"))}</span>
							<span class="fu-pay-credit-hint">${esc(t.credit_hint)}</span>
						</span>
					</label>

					<div class="fu-pay-body">
						<div class="fu-pay-section">${esc(__("Payment Methods"))} <span class="fu-pay-section-hint">${esc(__("Click a method to add a payment line"))}</span></div>
						<div class="fu-pay-modes">${modes || `<div class="fu-pay-warn">${esc(__("No mode of payment has an account for this company."))}</div>`}</div>

						<div class="fu-pay-lines-head">
							<span>${esc(__("Mode of Payment"))}</span><span>${esc(t.received)}</span><span>${esc(t.change)}</span><span></span>
						</div>
						<div class="fu-pay-lines"></div>
						<div class="fu-pay-empty">${esc(__("No payment lines yet"))}</div>

						<label class="fu-pay-return">
							<input type="checkbox" class="fu-pay-return-check" checked>
							<span class="fu-switch fu-switch-sm"></span>
							<span><span class="fu-pay-return-title">${esc(t.return_change)}</span>
							<span class="fu-pay-return-hint">${esc(t.return_hint)}</span></span>
						</label>
					</div>

					<div class="fu-pay-summary">
						<div class="fu-stat"><span class="fu-stat-label">${esc(__("Due", null, "fast_use"))}</span><span class="fu-stat-value" data-stat="due"></span></div>
						<div class="fu-stat"><span class="fu-stat-label">${esc(t.received)}</span><span class="fu-stat-value" data-stat="received"></span></div>
						<div class="fu-stat" data-tile="remaining"><span class="fu-stat-label" data-stat-label="remaining"></span><span class="fu-stat-value" data-stat="remaining"></span></div>
						<div class="fu-stat" data-tile="extra"><span class="fu-stat-label" data-stat-label="extra"></span><span class="fu-stat-value" data-stat="extra"></span></div>
					</div>
					<div class="fu-pay-keys">${esc(__("Ctrl+Enter: Confirm"))}</div>
				</div>`);

			this.dialog.fields_dict.body.$wrapper.empty().append(this.$body);
			this.$lines = this.$body.find(".fu-pay-lines");

			this.$body.on("click", ".fu-pay-mode", (e) => this.add_line(this.ctx.modes[Number($(e.currentTarget).attr("data-idx"))].name));
			this.$body.find(".fu-pay-credit-check").on("change", (e) => {
				this.credit = e.target.checked;
				this.$body.toggleClass("is-credit", this.credit);
				this.update();
			});
			this.$body.find(".fu-pay-return-check").on("change", (e) => {
				this.return_change = e.target.checked;
				this.update();
			});
			this.$lines.on("input", ".fu-pay-amount", (e) => {
				const line = this.line_of(e.target);
				line.amount = parse_number(e.target.value);
				$(e.target).toggleClass("is-invalid", Number.isNaN(line.amount) || line.amount < 0);
				this.update();
			});
			this.$lines.on("focus", ".fu-pay-amount", (e) => e.target.select());
			this.$lines.on("change", ".fu-pay-line-mode", (e) => {
				this.line_of(e.target).mode = e.target.value;
				this.render_lines();
			});
			this.$lines.on("click", ".fu-pay-remove", (e) => {
				const line = this.line_of(e.target);
				this.lines = this.lines.filter((l) => l !== line);
				this.render_lines();
			});
			this.dialog.$wrapper.on("keydown", (e) => {
				if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
					e.preventDefault();
					this.confirm(false);
				}
			});

			// No line to start with: the user picks the first method, which then gets the whole amount.
			this.render_lines();
			this.dialog.show();
		}

		line_of(el) {
			const uid = Number($(el).closest(".fu-pay-line").attr("data-uid"));
			return this.lines.find((l) => l.uid === uid);
		}

		/** A new line is filled with what is still owed. */
		add_line(mode) {
			const remaining = this.compute().unpaid;
			this.lines.push({ uid: ++this.uid, mode, amount: remaining > 0 ? remaining : 0 });
			this.render_lines();
			this.$lines.find(".fu-pay-amount").last().trigger("focus");
		}

		render_lines() {
			const options = (selected) =>
				this.ctx.modes.map((m) => `<option value="${esc(m.name)}"${m.name === selected ? " selected" : ""}>${esc(__(m.name))}</option>`).join("");
			this.$lines.empty();
			this.lines.forEach((line) => {
				const mode = this.ctx.modes.find((m) => m.name === line.mode) || {};
				$(`<div class="fu-pay-line" data-uid="${line.uid}">
						<div class="fu-pay-line-modewrap"><span class="fu-pay-line-icon fu-type-${esc((mode.type || "General").toLowerCase())}">${icon_for(mode.type)}</span>
							<select class="form-control fu-pay-line-mode">${options(line.mode)}</select></div>
						<input type="text" class="form-control fu-pay-amount" inputmode="decimal" autocomplete="off" value="${line.amount === null || Number.isNaN(line.amount) ? "" : esc(line.amount)}">
						<div class="fu-pay-line-change" data-change></div>
						<button type="button" class="btn fu-pay-remove" title="${esc(__("Remove", null, "fast_use"))}">&times;</button>
					</div>`).appendTo(this.$lines);
			});
			this.update();
		}

		/** Mirrors fast_use.api.payments.plan_payments — the server recomputes it on confirm. */
		compute() {
			let remaining = this.round(this.ctx.due);
			let received = 0, change = 0, extra = 0;
			const per_line = this.lines.map((line) => {
				const got = this.round(line.amount > 0 ? line.amount : 0);
				const allocated = this.round(Math.min(got, Math.max(remaining, 0)));
				remaining = this.round(remaining - allocated);
				const over = this.round(got - allocated);
				received += got;
				if (this.return_change) change += over;
				else extra += over;
				return this.return_change ? over : 0;
			});
			return { per_line, received: this.round(received), unpaid: Math.max(remaining, 0), change: this.round(change), extra: this.round(extra) };
		}

		update() {
			const t = this.text();
			const c = this.compute();
			this.$lines.find(".fu-pay-line").each((i, el) => {
				const v = c.per_line[i] || 0;
				$(el).find("[data-change]").text(v ? this.fmt(v) : "—").toggleClass("has-change", v > 0);
			});
			this.$body.find(".fu-pay-empty").toggle(!this.lines.length);
			this.$body.find(".fu-pay-lines-head").toggle(Boolean(this.lines.length));
			this.$body.find(".fu-pay-return").toggleClass("is-relevant", c.change > 0 || c.extra > 0);

			const set = (k, v) => this.$body.find(`[data-stat=${k}]`).text(v);
			const label = (k, v) => this.$body.find(`[data-stat-label=${k}]`).text(v);
			set("due", this.fmt(this.ctx.due));
			if (this.credit) {
				set("received", this.fmt(0));
				label("remaining", __("On Account", null, "fast_use"));
				set("remaining", this.fmt(this.ctx.due));
				this.tile("remaining", "warn");
				label("extra", t.change);
				set("extra", "—");
				this.tile("extra", "");
				return;
			}
			set("received", this.fmt(c.received));
			label("remaining", c.unpaid > 0 ? __("Remaining", null, "fast_use") : __("Fully Paid", null, "fast_use"));
			set("remaining", c.unpaid > 0 ? this.fmt(c.unpaid) : "✓");
			this.tile("remaining", c.unpaid > 0 ? "warn" : "ok");
			if (this.return_change) {
				label("extra", t.change);
				set("extra", c.change > 0 ? this.fmt(c.change) : "—");
				this.tile("extra", c.change > 0 ? "ok" : "");
			} else {
				label("extra", t.to_account);
				set("extra", c.extra > 0 ? this.fmt(c.extra) : "—");
				this.tile("extra", c.extra > 0 ? "info" : "");
			}
		}

		tile(name, state) {
			this.$body.find(`[data-tile=${name}]`).removeClass("is-ok is-warn is-info").addClass(state ? `is-${state}` : "");
		}

		payload_lines() {
			return this.lines.filter((l) => l.amount > 0).map((l) => ({ mode_of_payment: l.mode, amount: this.round(l.amount) }));
		}

		validate() {
			if (this.credit) return true;
			if (this.lines.some((l) => Number.isNaN(l.amount) || l.amount < 0)) {
				frappe.show_alert({ message: __("Check the payment amounts"), indicator: "red" });
				return false;
			}
			if (!this.payload_lines().length) {
				frappe.show_alert({ message: __("Add a payment line with an amount, or choose Credit"), indicator: "orange" });
				return false;
			}
			return true;
		}

		async confirm(print) {
			if (this.busy || !this.validate()) return;
			const c = this.compute();
			if (!this.credit && c.unpaid > 0) {
				const ok = await new Promise((resolve) =>
					frappe.confirm(
						__("{0} is not paid and stays on the account. Submit anyway?", [this.fmt(c.unpaid)]),
						() => resolve(true),
						() => resolve(false)
					)
				);
				if (!ok) return;
			}
			// Opened now, while the click still counts as the user's: a window opened after the server call is blocked.
			const win = print ? window.open("about:blank", "_blank") : null;
			this.busy = true;
			this.dialog.disable_primary_action && this.dialog.disable_primary_action();
			this.dialog.get_secondary_btn().prop("disabled", true);
			try {
				const r = await frappe.xcall(
					"fast_use.api.payments.submit_with_payments",
					{
						doctype: this.ctx.doctype,
						name: this.ctx.name,
						credit: this.credit ? 1 : 0,
						return_change: this.return_change ? 1 : 0,
						payments: JSON.stringify(this.credit ? [] : this.payload_lines()),
						expected_due: this.ctx.due,
					},
					null,
					{ freeze: true, freeze_message: __("Submitting and recording payments...") }
				);
				this.dialog.hide();
				if (win) win.location.href = print_url(this.frm);
				this.frm.reload_doc();
				this.announce(r);
			} catch (e) {
				if (win) win.close();
			} finally {
				this.busy = false;
				this.dialog.enable_primary_action && this.dialog.enable_primary_action();
				this.dialog.get_secondary_btn().prop("disabled", false);
			}
		}

		announce(r) {
			const t = this.text();
			if (r.change > 0) {
				frappe.msgprint({
					title: __("Submitted", null, "fast_use"),
					indicator: "green",
					message: `<div class="fu-pay-done"><div class="fu-pay-done-label">${esc(t.change)}</div><div class="fu-pay-done-amount">${esc(this.fmt(r.change))}</div></div>`,
				});
			} else {
				const parts = [__("Invoice submitted")];
				if (r.payment_entries.length) parts.push(__("{0} payment(s) recorded", [r.payment_entries.length]));
				if (r.advance > 0) parts.push(`${t.to_account}: ${this.fmt(r.advance)}`);
				frappe.show_alert({ message: parts.join(" · "), indicator: "green" }, 7);
			}
		}
	}

	function print_url(frm) {
		const params = new URLSearchParams({
			doctype: frm.doctype,
			name: frm.doc.name,
			format: frm.meta.default_print_format || "Standard",
			trigger_print: 1,
		});
		if (frm.doc.letter_head) params.set("letterhead", frm.doc.letter_head);
		if (frm.doc.language) params.set("_lang", frm.doc.language);
		return frappe.urllib.get_full_url("/printview?" + params.toString());
	}

	function can_pay(frm) {
		const d = frm.doc;
		if (d.docstatus !== 0 || Number(d.is_return)) return false;
		if (frm.doctype === "Sales Invoice" && Number(d.is_pos)) return false;
		if (frm.doctype === "Purchase Invoice" && Number(d.is_paid)) return false;
		return Boolean(frm.perm && frm.perm[0] && frm.perm[0].submit);
	}

	async function open_pay_dialog(frm) {
		if (frm.is_new() || frm.is_dirty()) {
			await frm.save();
			if (frm.is_dirty() || frm.is_new()) return; // not saved
		}
		const ctx = await frappe.xcall("fast_use.api.payments.get_payment_context", { doctype: frm.doctype, name: frm.doc.name });
		new PayDialog(frm, ctx).show();
	}

	function add_pay_button(frm) {
		if (!can_pay(frm)) return;
		const $btn = frm.add_custom_button(__("Pay & Submit"), () => open_pay_dialog(frm));
		$btn.removeClass("btn-default btn-secondary").addClass("fu-pay-btn");
		$btn.prepend(`<span class="fu-pay-btn-icon">${ICONS.Cash}</span>`);
	}

	fast_use.invoice.PayDialog = PayDialog;
	fast_use.invoice.QuickEntryBar = QuickEntryBar;
	fast_use.invoice.open_settings = open_settings;
	fast_use.invoice.parse_number = parse_number;

	const handlers = {
		refresh(frm) {
			setup_quick_entry(frm);
			add_pay_button(frm);
		},
	};
	DOCTYPES.forEach((doctype) => frappe.ui.form.on(doctype, handlers));
})();
