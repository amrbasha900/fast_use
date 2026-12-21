"""Item form «Update Prices» dialog: one price list, one row per unit + packing unit of the item.

Each row starts from the latest Item Price added for that unit and packing unit in the chosen price list. On confirm, a changed row
overwrites the Item Price that matches the same Price List + UOM + Packing Unit + Valid Upto, or adds a new one
when none matches. «Delete Selected» deletes the Item Prices matching the selected rows on that same key.

Only general prices are read and written: an Item Price for a specific customer, supplier or batch is never shown
here and never overwritten.
"""

import json

import frappe
from frappe import _
from frappe.utils import cint, flt, getdate

GENERAL = {"customer": ["is", "not set"], "supplier": ["is", "not set"], "batch_no": ["is", "not set"]}


def _item_uoms(item_code):
	item = frappe.db.get_value("Item", item_code, ["stock_uom", "has_variants"], as_dict=True)
	if not item:
		frappe.throw(_("Item {0} not found").format(item_code))
	if item.has_variants:
		frappe.throw(_("Item Price cannot be created for the template item {0}").format(frappe.bold(item_code)))

	uoms = frappe.get_all(
		"UOM Conversion Detail",
		filters={"parenttype": "Item", "parent": item_code},
		fields=["uom", "conversion_factor"],
		order_by="idx",
	)
	if not any(u.uom == item.stock_uom for u in uoms):
		uoms.insert(0, frappe._dict(uom=item.stock_uom, conversion_factor=1))
	return uoms


@frappe.whitelist()
def get_prices(item_code, price_list):
	frappe.has_permission("Item Price", "read", throw=True)
	uoms = _item_uoms(item_code)
	currency = frappe.db.get_value("Price List", price_list, "currency")

	# One row per unit + packing unit, from the latest Item Price of each; a unit with no price gets an empty row.
	prices = frappe.get_all(
		"Item Price",
		filters={"item_code": item_code, "price_list": price_list, **GENERAL},
		fields=["uom", "price_list_rate", "packing_unit", "valid_upto"],
		order_by="creation desc",
	)
	order = {u.uom: i for i, u in enumerate(uoms)}
	factor = {u.uom: u.conversion_factor for u in uoms}
	latest = {}
	for p in prices:
		key = (p.uom, cint(p.packing_unit))
		if p.uom in order and key not in latest:
			latest[key] = p

	rows = [
		{
			"uom": uom,
			"conversion_factor": factor[uom],
			"price_list_rate": flt(p.price_list_rate),
			"packing_unit": packing_unit,
			"valid_upto": p.valid_upto,
		}
		for (uom, packing_unit), p in latest.items()
	]
	priced = {r["uom"] for r in rows}
	rows += [
		{"uom": u.uom, "conversion_factor": u.conversion_factor, "price_list_rate": 0, "packing_unit": 0, "valid_upto": None}
		for u in uoms
		if u.uom not in priced
	]
	rows.sort(key=lambda r: (order[r["uom"]], r["packing_unit"]))
	return {"currency": currency, "rows": rows}


def _matching(item_code, price_list, uom, packing_unit, valid_upto):
	"""The general Item Prices with this Price List + UOM + Packing Unit + Valid Upto."""
	filters = {
		"item_code": item_code,
		"price_list": price_list,
		"uom": uom,
		"packing_unit": cint(packing_unit),
		"valid_upto": getdate(valid_upto) if valid_upto else ["is", "not set"],
		**GENERAL,
	}
	return frappe.get_all("Item Price", filters=filters, pluck="name")


@frappe.whitelist(methods=["POST"])
def save_prices(item_code, price_list, rows):
	rows = json.loads(rows) if isinstance(rows, str) else rows
	allowed = {u.uom for u in _item_uoms(item_code)}
	if not frappe.db.exists("Price List", price_list):
		frappe.throw(_("Price List {0} not found").format(price_list))

	updated = created = 0
	for row in rows or []:
		uom = row.get("uom")
		if uom not in allowed:
			frappe.throw(_("UOM {0} not found in Item {1}").format(uom, item_code))
		rate = flt(row.get("price_list_rate"))
		if rate < 0:
			frappe.throw(_("{0}: the price cannot be negative.").format(uom))
		packing_unit = cint(row.get("packing_unit"))
		valid_upto = getdate(row["valid_upto"]) if row.get("valid_upto") else None

		matches = _matching(item_code, price_list, uom, packing_unit, valid_upto)
		if matches:
			for name in matches:
				doc = frappe.get_doc("Item Price", name)
				if flt(doc.price_list_rate) != rate:
					doc.price_list_rate = rate
					doc.save()  # checks write permission
					updated += 1
		else:
			frappe.get_doc(
				{
					"doctype": "Item Price",
					"item_code": item_code,
					"price_list": price_list,
					"uom": uom,
					"packing_unit": packing_unit,
					"valid_upto": valid_upto,
					"price_list_rate": rate,
				}
			).insert()  # checks create permission
			created += 1

	return {"updated": updated, "created": created}


@frappe.whitelist(methods=["POST"])
def delete_prices(item_code, price_list, rows):
	rows = json.loads(rows) if isinstance(rows, str) else rows
	deleted = 0
	for row in rows or []:
		for name in _matching(item_code, price_list, row.get("uom"), row.get("packing_unit"), row.get("valid_upto")):
			frappe.delete_doc("Item Price", name)  # checks delete permission
			deleted += 1
	return {"deleted": deleted}
