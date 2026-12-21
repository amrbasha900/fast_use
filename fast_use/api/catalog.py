"""The quick entry bar's local catalog: items, units, barcodes and prices, kept in the browser (IndexedDB).

The browser asks for what changed since its last sync (`get_changes`), and now and then for every current name
(`get_names`) to drop what was deleted or renamed. Search, units and the rate preview then run in the browser with
no round-trip; adding the row to the invoice is still ERPNext's own (server) work.

Everything is read with the user's permissions (frappe.get_list), so a user sees only the items they may read.
"""

import frappe
from frappe.utils import now

ITEM_FIELDS = [
	"name",
	"item_name",
	"stock_uom",
	"sales_uom",
	"purchase_uom",
	"disabled",
	"has_variants",
	"variant_of",
	"end_of_life",
	"is_sales_item",
	"is_purchase_item",
	"is_stock_item",
	"is_fixed_asset",
	"is_sub_contracted_item",
	"item_group",
	"brand",
]
PRICE_FIELDS = [
	"name",
	"item_code",
	"price_list",
	"uom",
	"price_list_rate",
	"currency",
	"customer",
	"supplier",
	"packing_unit",
	"valid_from",
	"valid_upto",
]
CHUNK = 500


def _since_filter(since):
	return [["modified", ">=", since]] if since else []


def _can_read(doctype):
	return frappe.has_permission(doctype, "read")


@frappe.whitelist()
def get_changes(since=None):
	"""What changed since `since` (the server time a previous call returned); everything when it is empty."""
	server_time = now()  # taken first: a change made during this call comes again next time
	frappe.has_permission("Item", "read", throw=True)

	items = frappe.get_list(
		"Item", filters=_since_filter(since), fields=ITEM_FIELDS, limit_page_length=0, order_by="name"
	)
	names = [i.name for i in items]
	uoms, barcodes = {}, {}
	for start in range(0, len(names), CHUNK):
		part = names[start : start + CHUNK]
		for row in frappe.get_all(
			"UOM Conversion Detail",
			filters={"parenttype": "Item", "parent": ["in", part]},
			fields=["parent", "uom", "conversion_factor"],
			order_by="idx",
		):
			uoms.setdefault(row.parent, []).append([row.uom, row.conversion_factor])
		for row in frappe.get_all(
			"Item Barcode",
			filters={"parenttype": "Item", "parent": ["in", part]},
			fields=["parent", "barcode", "uom"],
			order_by="idx",
		):
			barcodes.setdefault(row.parent, []).append([row.barcode, row.uom])
	for item in items:
		item.uoms = uoms.get(item.name, [])
		item.barcodes = barcodes.get(item.name, [])

	prices = None  # None: this user cannot read prices; the bar then asks the server for them
	if _can_read("Item Price"):
		prices = frappe.get_list(
			"Item Price",
			filters=_since_filter(since) + [["batch_no", "is", "not set"]],  # the bar has no batch
			fields=PRICE_FIELDS,
			limit_page_length=0,
			order_by="name",
		)

	deleted = {}
	if since:
		for row in frappe.get_all(
			"Deleted Document",
			filters={"deleted_doctype": ["in", ["Item", "Item Price"]], "creation": [">=", since]},
			fields=["deleted_doctype", "deleted_name"],
		):
			deleted.setdefault(row.deleted_doctype, []).append(row.deleted_name)

	return {
		"server_time": server_time,
		"full": not since,
		"items": items,
		"prices": prices,
		"deleted_items": deleted.get("Item", []),
		"deleted_prices": deleted.get("Item Price", []),
		# small tables: always whole
		"price_lists": frappe.get_all(
			"Price List", fields=["name", "currency", "price_not_uom_dependent", "enabled"]
		),
		"party_items": frappe.get_all(
			"Party Specific Item", fields=["party_type", "party", "restrict_based_on", "based_on_value"]
		),
	}


@frappe.whitelist()
def get_names():
	"""Every current item and price name, to drop the ones deleted or renamed since they were stored."""
	frappe.has_permission("Item", "read", throw=True)
	return {
		"items": frappe.get_list("Item", pluck="name", limit_page_length=0),
		"prices": frappe.get_list(
			"Item Price", filters=[["batch_no", "is", "not set"]], pluck="name", limit_page_length=0
		)
		if _can_read("Item Price")
		else None,
	}

