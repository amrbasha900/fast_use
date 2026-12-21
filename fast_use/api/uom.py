"""Link search for a UOM field: only the units in the item's UOMs table (Item Price form and quick entry)."""

import frappe
from frappe.utils import cint


@frappe.whitelist()
@frappe.validate_and_sanitize_search_inputs
def item_uom_query(doctype, txt, searchfield, start, page_len, filters):
	item_code = frappe.parse_json(filters or {}).get("item_code")
	if not item_code:
		return []
	uoms = frappe.get_all(
		"UOM Conversion Detail",
		filters={"parenttype": "Item", "parent": item_code},
		pluck="uom",
		order_by="idx",
	)
	stock_uom = frappe.db.get_value("Item", item_code, "stock_uom")
	if stock_uom and stock_uom not in uoms:
		uoms.insert(0, stock_uom)
	txt = (txt or "").lower()
	rows = [(u,) for u in uoms if txt in u.lower()]
	return rows[cint(start) : cint(start) + cint(page_len)]
