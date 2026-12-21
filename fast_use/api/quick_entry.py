"""Server side of the invoice quick entry bar: an item's units and their price-list rates, in one call.

The rate is a preview only. A row added without a typed rate gets ERPNext's own rate (price list, pricing rules,
discounts) exactly as if the item were typed into the grid.
"""

import frappe
from frappe import _
from frappe.utils import cint, flt, nowdate

SUPPORTED = ("Sales Invoice", "Purchase Invoice")


@frappe.whitelist()
def get_item_info(doctype, item_code, price_list=None, party=None, posting_date=None, currency=None):
	if doctype not in SUPPORTED:
		frappe.throw(_("Quick entry is only available for Sales and Purchase Invoices."))
	if not (frappe.has_permission(doctype, "create") or frappe.has_permission(doctype, "write")):
		frappe.throw(_("Not permitted"), frappe.PermissionError)

	item = frappe.db.get_value(
		"Item",
		item_code,
		["name", "item_name", "stock_uom", "sales_uom", "purchase_uom", "disabled"],
		as_dict=True,
	)
	if not item:
		frappe.throw(_("Item {0} not found").format(item_code))

	uoms = frappe.get_all(
		"UOM Conversion Detail",
		filters={"parenttype": "Item", "parent": item_code},
		fields=["uom", "conversion_factor"],
		order_by="idx",
	)
	if not any(u.uom == item.stock_uom for u in uoms):
		uoms.insert(0, frappe._dict(uom=item.stock_uom, conversion_factor=1))

	selling = doctype == "Sales Invoice"
	default_uom = (item.sales_uom if selling else item.purchase_uom) or item.stock_uom
	if not any(u.uom == default_uom for u in uoms):
		default_uom = item.stock_uom

	rates = {}
	priced = {}  # uom -> the price list has a non-zero price for it (in any currency)
	if price_list:
		from erpnext.stock.get_item_details import get_price_list_rate_for

		price_list_currency = frappe.get_cached_value("Price List", price_list, "currency")
		for u in uoms:
			args = {
				"price_list": price_list,
				"customer": party if selling else None,
				"supplier": None if selling else party,
				"uom": u.uom,
				"stock_uom": item.stock_uom,
				"conversion_factor": u.conversion_factor,
				"transaction_date": posting_date or nowdate(),
				"qty": 1,
			}
			rate = get_price_list_rate_for(args, item_code)
			priced[u.uom] = bool(flt(rate))
			# only shown when it is in the invoice's currency: no conversion is guessed here
			if rate is not None and (not currency or currency == price_list_currency):
				rates[u.uom] = flt(rate)

	return {
		"item_code": item.name,
		"item_name": item.item_name,
		"stock_uom": item.stock_uom,
		"default_uom": default_uom,
		"uoms": [{"uom": u.uom, "conversion_factor": flt(u.conversion_factor)} for u in uoms],
		"rates": rates,
		"priced": priced,
	}


@frappe.whitelist()
def search_items_by_words(doctype, txt, filters=None, page_length=20):
	"""Items whose name (or code) has words starting with each typed piece, in order.

	«ب م ك» or «بط مص ك» finds «بطيخ مصري كبير». Used by the quick entry bar when the search text has more than one
	piece; a single piece goes through the grid's own search (code, name, barcode...) unchanged.

	The candidates come from ERPNext's own item search (its filters, disabled/variant/end-of-life rules and the
	party-specific items of the customer or supplier) with the pieces joined by «%»; only items whose words really
	start with the pieces are kept.
	"""
	from erpnext.controllers.queries import item_query

	if doctype not in SUPPORTED:
		frappe.throw(_("Quick entry is only available for Sales and Purchase Invoices."))
	words = [w for w in (txt or "").replace("%", "").replace("_", "").lower().split() if w]
	if not words:
		return []
	filters = frappe.parse_json(filters) if filters else {}
	rows = item_query("Item", "% ".join(words), "name", 0, 500, filters or {}, as_dict=True)

	found = []
	for r in rows:
		if _words_match(r.get("item_name"), words) or _words_match(r.get("name"), words):
			found.append({"value": r.name, "description": r.get("item_name") or ""})
			if len(found) >= (cint(page_length) or 20):
				break
	return found


def _words_match(text, pieces):
	"""Each piece starts a word of the text, in order (other words may sit between them)."""
	i = 0
	for word in (text or "").lower().split():
		if i < len(pieces) and word.startswith(pieces[i]):
			i += 1
	return i == len(pieces)


# ------------------------------------------------------------------ the user's quick entry settings
#
# One `Fast Entry Preferences` record per user and invoice type, written ONLY here and ONLY for the session user.
# For each bar field, in the user's order: hidden (a hidden field still gives every row its default), default_value,
# fixed_default (after each added row the field returns to its default; otherwise it is cleared).
# A required field may be hidden only with a default value.

PREFS = "Fast Entry Preferences"

# the bar's fields in their default order — the server allowlist (invoice.js FIELD_DEFS)
FIELDS = {
	"item_code": {"type": "link", "doctype": "Item", "required": True},
	"uom": {"type": "link", "doctype": "UOM", "required": False},
	"qty": {"type": "number", "required": True, "positive": True},
	"rate": {"type": "number", "required": False},  # empty = automatic (ERPNext's price)
	"discount_percentage": {"type": "number", "required": False, "max": 100, "hidden_by_default": True},
	"warehouse": {"type": "link", "doctype": "Warehouse", "required": False, "hidden_by_default": True},
}
MAX_DEFAULT = 140


def _check_invoice(doctype):
	if doctype not in SUPPORTED:
		frappe.throw(_("Quick entry is only available for Sales and Purchase Invoices."))
	if not (frappe.has_permission(doctype, "create") or frappe.has_permission(doctype, "write")):
		frappe.throw(_("Not permitted"), frappe.PermissionError)


def _user():
	user = frappe.session.user
	if not user or user == "Guest":
		frappe.throw(_("Login required."), frappe.PermissionError)
	return user


def _label(doctype, key):
	df = frappe.get_meta(doctype + " Item").get_field(key)
	return _(df.label) if df else key


def _refuse(message):
	frappe.throw(message, title=_("Quick Entry Settings"))


def _normalise(doctype, key, value):
	"""The default as stored text ("" = none), or a refusal naming the field. Type checks only."""
	spec = FIELDS[key]
	if value is None or (isinstance(value, str) and not value.strip()):
		return ""
	if isinstance(value, bool) or not isinstance(value, str | int | float):
		_refuse(_("The default of {0} is not valid.").format(_label(doctype, key)))
	text = str(value).strip()
	if len(text) > MAX_DEFAULT:
		_refuse(_("The default of {0} is too long.").format(_label(doctype, key)))
	if spec["type"] == "number":
		raw = text.translate(str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹٫", "01234567890123456789.")).replace("٬", "").replace(",", "")
		try:
			number = float(raw)
		except ValueError:
			number = float("nan")
		if number != number or number in (float("inf"), float("-inf")):
			_refuse(_("The default of {0} must be a number.").format(_label(doctype, key)))
		if spec.get("positive") and number <= 0:
			_refuse(_("The default of {0} must be greater than zero.").format(_label(doctype, key)))
		if number < 0:
			_refuse(_("The default of {0} cannot be negative.").format(_label(doctype, key)))
		if spec.get("max") is not None and number > spec["max"]:
			_refuse(_("The default of {0} cannot be more than {1}.").format(_label(doctype, key), spec["max"]))
		return ("%.9f" % number).rstrip("0").rstrip(".")
	return text


def default_problem(doctype, key, value, company):
	"""Why `value` cannot be the default of `key` on an invoice of `company`, or None."""
	if not value or FIELDS[key]["type"] != "link":
		return None
	missing = _("{0}: {1} is not available here.").format(_label(doctype, key), value)
	if key == "item_code":
		flag = "is_sales_item" if doctype == "Sales Invoice" else "is_purchase_item"
		row = frappe.db.get_value("Item", value, ["disabled", flag, "has_variants"], as_dict=True)
		if not row or row.disabled or not row.get(flag) or row.has_variants or not frappe.has_permission("Item", "read", value):
			return missing
	elif key == "uom":
		if not frappe.db.get_value("UOM", {"name": value, "enabled": 1}):
			return missing
	elif key == "warehouse":
		row = frappe.db.get_value("Warehouse", value, ["company", "is_group", "disabled"], as_dict=True)
		if not row or row.is_group or row.disabled or (company and row.company != company):
			return missing
		if not frappe.has_permission("Warehouse", "read", value):
			return missing
	return None


def _blank_rows():
	return [
		{"field_key": k, "hidden": 1 if spec.get("hidden_by_default") else 0, "default_value": "", "fixed_default": 0}
		for k, spec in FIELDS.items()
	]


def _rows_from(doctype, data):
	"""The submitted fields: known keys only, each once; a field not sent is appended in its default place."""
	if not isinstance(data, list):
		_refuse(_("The quick entry settings are not valid."))
	seen, rows = set(), []
	for entry in data:
		if not isinstance(entry, dict):
			_refuse(_("The quick entry settings are not valid."))
		key = entry.get("field_key")
		if key not in FIELDS:
			_refuse(_("{0} is not a quick entry field.").format(frappe.bold(str(key)[:60])))
		if key in seen:
			_refuse(_("{0} appears more than once.").format(_label(doctype, key)))
		seen.add(key)
		rows.append(
			{
				"field_key": key,
				"hidden": 1 if cint(entry.get("hidden")) else 0,
				"default_value": _normalise(doctype, key, entry.get("default_value")),
				"fixed_default": 1 if cint(entry.get("fixed_default")) else 0,
			}
		)
	rows += [r for r in _blank_rows() if r["field_key"] not in seen]
	for row in rows:
		if row["hidden"] and FIELDS[row["field_key"]]["required"] and not row["default_value"]:
			_refuse(_("{0} is required: give it a default value before hiding it.").format(_label(doctype, row["field_key"])))
		if row["fixed_default"] and not row["default_value"]:
			row["fixed_default"] = 0  # nothing to keep
	return rows


def validate_preferences_doc(doc):
	"""Controller validate: the record is the session user's own; the fields are the allowlist and well typed."""
	if doc.user != frappe.session.user and frappe.session.user != "Administrator":
		frappe.throw(_("You can only change your own quick entry settings."), frappe.PermissionError)
	doc.set("fields", _rows_from(doc.invoice_doctype, [
		{k: r.get(k) for k in ("field_key", "hidden", "default_value", "fixed_default")} for r in doc.get("fields") or []
	]))


def _record(user, doctype):
	name = frappe.db.get_value(PREFS, {"user": user, "invoice_doctype": doctype})
	return frappe.get_doc(PREFS, name) if name else None


def _result(doc, doctype, company):
	if doc:
		rows = [
			dict(field_key=r.field_key, hidden=cint(r.hidden), default_value=r.default_value or "", fixed_default=cint(r.fixed_default))
			for r in doc.fields
		]
	else:
		rows = _blank_rows()
	for row in rows:
		row["problem"] = default_problem(doctype, row["field_key"], row["default_value"], company)
	return {"exists": bool(doc), "version": str(doc.modified) if doc else None, "fields": rows}


@frappe.whitelist()
def get_preferences(doctype, company=None):
	"""The session user's settings for this invoice type; each default marked with a problem when it cannot apply."""
	_check_invoice(doctype)
	return _result(_record(_user(), doctype), doctype, company)


@frappe.whitelist(methods=["POST"])
def save_preferences(doctype, fields, company=None, expected_version=None):
	"""Save the session user's settings. A change saved meanwhile (another window) is refused, never overwritten."""
	_check_invoice(doctype)
	user = _user()
	rows = _rows_from(doctype, frappe.parse_json(fields) if isinstance(fields, str) else fields)
	for row in rows:
		problem = default_problem(doctype, row["field_key"], row["default_value"], company)
		if problem:
			_refuse(problem)
	doc = _record(user, doctype)
	if doc and expected_version and str(doc.modified) != str(expected_version):
		frappe.throw(_("Your quick entry settings were changed in another window. Reload the page."), frappe.TimestampMismatchError)
	if not doc:
		doc = frappe.get_doc({"doctype": PREFS, "user": user, "invoice_doctype": doctype})
	doc.set("fields", rows)
	doc.flags.ignore_permissions = True  # the session user's own record; validate re-checks the owner
	doc.save()
	return _result(doc, doctype, company)


@frappe.whitelist(methods=["POST"])
def reset_preferences(doctype, company=None):
	"""Back to the default settings: the user's record for this invoice type is removed."""
	_check_invoice(doctype)
	doc = _record(_user(), doctype)
	if doc:
		frappe.delete_doc(PREFS, doc.name, ignore_permissions=True, force=True)
	return _result(None, doctype, company)


# permission hooks (hooks.py): a record is its user's alone
def prefs_has_permission(doc, ptype=None, user=None, debug=False):
	user = user or frappe.session.user
	return user == "Administrator" or doc.user == user


def prefs_query_conditions(user=None, doctype=None):
	user = user or frappe.session.user
	if user == "Administrator":
		return ""
	return f"`tab{PREFS}`.`user` = {frappe.db.escape(user)}"
