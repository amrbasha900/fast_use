"""Brand filter for ERPNext's Gross Profit report.

Stock Balance already filters by `brand` on the server (StockBalanceReport.apply_items_filters); only its filter
control is missing, which public/js/report_brand_filter.js adds. Gross Profit has no brand condition, so its item
loader is wrapped: the rows are kept only for items of the chosen brand (the Item's current brand, as Stock
Balance does), before they are grouped and totalled.

Applied on every request and background job (hooks before_request / before_job); the patch is idempotent.
"""

import frappe


def brand_is_accounting_dimension():
	from erpnext.accounts.doctype.accounting_dimension.accounting_dimension import get_accounting_dimensions

	return "brand" in get_accounting_dimensions()  # cached by ERPNext, enabled dimensions only


def apply_patches(*args, **kwargs):
	try:
		from erpnext.accounts.report.gross_profit.gross_profit import GrossProfitGenerator
	except ImportError:
		return

	if getattr(GrossProfitGenerator.load_invoice_items, "_fast_use_brand", False):
		return

	original = GrossProfitGenerator.load_invoice_items

	def load_invoice_items(self):
		original(self)
		brand = self.filters.get("brand")
		# A site with Brand as an Accounting Dimension: ERPNext shows and applies its own Brand filter already.
		if not brand or brand_is_accounting_dimension():
			return
		brands = frappe.parse_json(brand) if isinstance(brand, str) and brand.startswith("[") else brand
		brands = list(brands) if isinstance(brands, list | tuple) else [brands]
		items = set(frappe.get_all("Item", filters={"brand": ["in", brands]}, pluck="name"))
		self.si_list = [row for row in self.si_list if row.item_code in items]

	load_invoice_items._fast_use_brand = True
	GrossProfitGenerator.load_invoice_items = load_invoice_items
