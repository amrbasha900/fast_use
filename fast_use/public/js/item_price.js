// fast_use — Item Price form: the UOM field offers only the units in the item's UOMs table.
// The list view's quick entry gets the same filter in item_price_quick_entry.js. Server: fast_use.api.uom.

frappe.ui.form.on("Item Price", {
	setup(frm) {
		frm.set_query("uom", () => ({
			query: "fast_use.api.uom.item_uom_query",
			filters: { item_code: frm.doc.item_code || "" },
		}));
	},
});
