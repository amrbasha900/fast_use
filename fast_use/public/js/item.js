// fast_use — Item: «Update Prices» button.
// Opens a dialog: pick a price list, then one row per unit of the item (from its UOMs table) with Price, Packing Unit
// and Valid Upto: one row per unit + packing unit, filled from the latest Item Price of each (a unit with no price gets
// an empty row; «Add Row» adds another packing unit). «Delete Selected» deletes the Item Prices of the ticked rows. On Confirm, only the changed rows are sent:
// the server overwrites the Item Price matching Price List + UOM + Packing Unit + Valid Upto, or adds one.
// Server side: fast_use.api.item_prices.
// Also: the barcodes table's UOM offers only the item's own units.

frappe.ui.form.on("Item", {
	setup(frm) {
		// Barcodes: the unit must be one of the item's units (its UOMs table as it stands on screen, unsaved rows too).
		frm.set_query("uom", "barcodes", (doc) => {
			const uoms = (doc.uoms || []).map((r) => r.uom).filter(Boolean);
			if (doc.stock_uom && !uoms.includes(doc.stock_uom)) uoms.push(doc.stock_uom);
			return { filters: { name: ["in", uoms.length ? uoms : [""]] } };
		});
	},
	refresh(frm) {
		if (frm.is_new() || frm.doc.has_variants) return;
		if (!(frappe.model.can_create("Item Price") || frappe.model.can_write("Item Price"))) return;
		frm.add_custom_button(__("Update Prices"), () => fast_use_price_dialog(frm));
	},
});

function fast_use_price_dialog(frm) {
	const API = "fast_use.api.item_prices.";
	const FIELDS = ["price_list_rate", "packing_unit", "valid_upto"];

	const norm = (row) => ({
		price_list_rate: flt(row.price_list_rate),
		packing_unit: cint(row.packing_unit),
		valid_upto: row.valid_upto || null,
	});
	// Each loaded row keeps its values as read (hidden «orig»), so only edited rows are sent. An added row has none:
	// it is sent once it has a unit and a rate.
	const changed = (row) => {
		if (!row.uom) return false;
		const a = norm(row);
		if (!row.orig) return a.price_list_rate > 0;
		const b = JSON.parse(row.orig);
		return row.uom !== b.uom || FIELDS.some((f) => a[f] !== b[f]);
	};

	const dialog = new frappe.ui.Dialog({
		title: __("Update Prices") + ": " + frm.doc.name,
		size: "large",
		fields: [
			{
				fieldname: "price_list",
				fieldtype: "Link",
				options: "Price List",
				label: __("Price List"),
				reqd: 1,
				get_query: () => ({ filters: { enabled: 1 } }),
				onchange: () => load(),
			},
			{ fieldname: "currency_html", fieldtype: "HTML" },
			{
				fieldname: "prices",
				fieldtype: "Table",
				label: __("Prices"),
				cannot_delete_rows: true,
				in_place_edit: true,
				data: [],
				fields: [
					{
						fieldname: "uom",
						fieldtype: "Link",
						options: "UOM",
						label: __("UOM"),
						reqd: 1,
						in_list_view: 1,
						columns: 3,
						get_query: () => ({
							query: "fast_use.api.uom.item_uom_query",
							filters: { item_code: frm.doc.name },
						}),
					},
					{ fieldname: "price_list_rate", fieldtype: "Float", label: __("Item Rate"), in_list_view: 1, columns: 3 },
					{ fieldname: "packing_unit", fieldtype: "Int", label: __("Packing Unit"), in_list_view: 1, columns: 2 },
					{ fieldname: "valid_upto", fieldtype: "Date", label: __("Valid Upto"), in_list_view: 1, columns: 2 },
					{ fieldname: "orig", fieldtype: "Data", hidden: 1 },
				],
			},
		],
		primary_action_label: __("Confirm Update"),
		primary_action: save,
		secondary_action_label: __("Delete Selected"),
		secondary_action: remove,
	});

	dialog.get_secondary_btn().removeClass("btn-secondary btn-default").addClass("btn-danger");

	let last_list = null;
	function load() {
		const price_list = dialog.get_value("price_list");
		if (price_list === last_list) return;
		last_list = price_list;
		const grid = dialog.fields_dict.prices;
		if (!price_list) {
			grid.df.data = [];
			grid.grid.refresh();
			dialog.fields_dict.currency_html.$wrapper.empty();
			return;
		}
		frappe.call({
			method: API + "get_prices",
			args: { item_code: frm.doc.name, price_list },
			freeze: true,
		}).then((r) => {
			if (dialog.get_value("price_list") !== price_list) return; // changed meanwhile
			const { currency, rows } = r.message;
			grid.df.data = rows.map((row) => ({ ...row, orig: JSON.stringify({ uom: row.uom, ...norm(row) }) }));
			grid.grid.refresh();
			dialog.fields_dict.currency_html.$wrapper.html(
				currency
					? `<div class="text-muted small">${__("Currency")}: <b>${frappe.utils.escape_html(currency)}</b></div>`
					: ""
			);
		});
	}

	/** Ticked rows: a saved price is deleted on the server (by its key as loaded); an added, unsaved row is just dropped. */
	function remove() {
		const price_list = dialog.get_value("price_list");
		const grid = dialog.fields_dict.prices.grid;
		const selected = grid.get_selected_children();
		if (!price_list || !selected.length) {
			frappe.show_alert({ message: __("Tick the rows to delete first"), indicator: "orange" });
			return;
		}
		const keys = selected.filter((row) => row.orig).map((row) => JSON.parse(row.orig));
		const drop_unsaved = () => {
			const data = dialog.fields_dict.prices.df.data;
			dialog.fields_dict.prices.df.data = data.filter((row) => !selected.includes(row));
			grid.refresh();
		};
		if (!keys.length) return drop_unsaved();

		const list = keys
			.map((k) => `<li>${frappe.utils.escape_html(k.uom)} — ${__("Packing Unit")}: ${k.packing_unit}` +
				(k.valid_upto ? ` — ${__("Valid Upto")}: ${frappe.datetime.str_to_user(k.valid_upto)}` : "") +
				` — ${format_number(k.price_list_rate)}</li>`)
			.join("");
		frappe.confirm(`${__("Delete these prices from {0}?", [frappe.utils.escape_html(price_list)])}<ul>${list}</ul>`, () => {
			frappe.call({
				method: API + "delete_prices",
				args: { item_code: frm.doc.name, price_list, rows: keys },
				freeze: true,
			}).then((r) => {
				frappe.show_alert({ message: __("{0} prices deleted", [r.message.deleted]), indicator: "green" });
				last_list = null; // reload from the server
				load();
			});
		});
	}

	function save() {
		const price_list = dialog.get_value("price_list");
		if (!price_list) return;
		const rows = (dialog.fields_dict.prices.df.data || [])
			.filter(changed)
			.map((row) => ({ uom: row.uom, ...norm(row) }));
		if (!rows.length) {
			frappe.show_alert({ message: __("Nothing changed"), indicator: "orange" });
			return;
		}
		frappe.call({
			method: API + "save_prices",
			args: { item_code: frm.doc.name, price_list, rows },
			freeze: true,
			freeze_message: __("Saving prices..."),
		}).then((r) => {
			const { updated, created } = r.message;
			frappe.show_alert({
				message: __("Prices saved: {0} updated, {1} added", [updated, created]),
				indicator: "green",
			});
			dialog.hide();
		});
	}

	dialog.show();
	frappe.db.get_single_value("Selling Settings", "selling_price_list").then((pl) => {
		if (pl && !dialog.get_value("price_list")) dialog.set_value("price_list", pl);
	});
}
