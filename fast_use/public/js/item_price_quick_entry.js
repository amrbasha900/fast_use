// fast_use — Item Price quick entry (list view «+ Add»): the same UOM filter as the form (see item_price.js).
// Frappe picks frappe.ui.form.ItemPriceQuickEntryForm by name, so this must load on every desk page.

frappe.provide("fast_use.uom");

frappe.ui.form.ItemPriceQuickEntryForm = class ItemPriceQuickEntryForm extends frappe.ui.form.QuickEntryForm {
	render_dialog() {
		super.render_dialog();
		const d = this.dialog;
		const uom = d.fields_dict.uom;
		const item = d.fields_dict.item_code;
		if (!uom || !item) return;
		uom.get_query = () => ({
			query: "fast_use.api.uom.item_uom_query",
			filters: { item_code: d.get_value("item_code") || "" },
		});
		const prev = item.df.onchange;
		item.df.onchange = function () {
			prev && prev.apply(this, arguments);
			const item_code = d.get_value("item_code");
			if (!item_code) return;
			frappe.call({
				method: "fast_use.api.uom.item_uom_query",
				args: { doctype: "UOM", txt: "", searchfield: "name", start: 0, page_len: 500, filters: { item_code } },
			}).then((r) => {
				const uoms = (r.message || []).map((row) => row[0]);
				if (uoms.length && !uoms.includes(d.get_value("uom"))) d.set_value("uom", uoms[0]);
			});
		};
	}
};
