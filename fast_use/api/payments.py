"""Pay & Submit for Sales and Purchase Invoices.

One call submits the draft invoice and records how it was paid: one Payment Entry per payment line, against the
invoice. Everything happens in the same request, so a refused payment leaves the invoice a draft (nothing is kept).

Amounts are in the invoice currency. Per line the user gives what was handed over (``amount``); the lines are
applied in order against what the invoice still owes:

- ``return_change`` on (the default): anything beyond what is owed is handed back, so a line records only what it
  settles. A line that comes after the invoice is fully paid records nothing.
- ``return_change`` off: every line records all it received; the part beyond what is owed stays on the party's
  account as an unallocated advance.
- ``credit``: the invoice is submitted with no payment.
"""

import json

import frappe
from frappe import _
from frappe.utils import cint, flt

SUPPORTED = ("Sales Invoice", "Purchase Invoice")


def _get_invoice(doctype, name):
	if doctype not in SUPPORTED:
		frappe.throw(_("Pay & Submit is only available for Sales and Purchase Invoices."))
	doc = frappe.get_doc(doctype, name)
	doc.check_permission("submit")
	return doc


def _party_field(doctype):
	return "customer" if doctype == "Sales Invoice" else "supplier"


def _blocked_reason(doc):
	"""Why this invoice cannot use Pay & Submit, or None."""
	if doc.docstatus != 0:
		return _("Only a draft invoice can be paid and submitted.")
	if cint(doc.get("is_return")):
		return _("Pay & Submit is not available for return invoices.")
	if doc.doctype == "Sales Invoice" and cint(doc.get("is_pos")):
		return _("This invoice records its own POS payments.")
	if doc.doctype == "Purchase Invoice" and cint(doc.get("is_paid")):
		return _("This invoice is already marked as paid.")
	if flt(doc.outstanding_amount) <= 0:
		return _("Nothing is owed on this invoice.")
	return None


def _modes_of_payment(company):
	"""Enabled modes of payment that have an account for the company, Cash first."""
	rows = frappe.db.sql(
		"""
		select mop.name, mop.type, mpa.default_account as account
		from `tabMode of Payment` mop
		inner join `tabMode of Payment Account` mpa on mpa.parent = mop.name and mpa.company = %(company)s
		where mop.enabled = 1 and ifnull(mpa.default_account, '') != ''
		order by field(mop.type, 'Cash', 'Bank', 'Phone', 'General'), mop.name
		""",
		{"company": company},
		as_dict=True,
	)
	return rows


@frappe.whitelist()
def get_payment_context(doctype, name):
	doc = _get_invoice(doctype, name)
	reason = _blocked_reason(doc)
	if reason:
		frappe.throw(reason)

	party_field = _party_field(doctype)
	return {
		"doctype": doctype,
		"name": doc.name,
		"party_type": "Customer" if party_field == "customer" else "Supplier",
		"party": doc.get(party_field),
		"party_name": doc.get(f"{party_field}_name") or doc.get(party_field),
		"currency": doc.currency,
		"precision": doc.precision("outstanding_amount"),
		"grand_total": flt(doc.rounded_total or doc.grand_total),
		"due": flt(doc.outstanding_amount),
		"modified": str(doc.modified),
		"modes": _modes_of_payment(doc.company),
	}


def plan_payments(due, rows, return_change, precision=2):
	"""How each line is recorded. Pure: used by submit_with_payments and the tests.

	Returns one dict per line: received, allocated (settles the invoice), recorded (goes into the Payment Entry),
	change (handed back). recorded - allocated is the advance left on the party's account.
	"""
	remaining = flt(due, precision)
	plan = []
	for row in rows:
		received = flt(row.get("amount"), precision)
		allocated = flt(min(received, max(remaining, 0)), precision)
		remaining = flt(remaining - allocated, precision)
		extra = flt(received - allocated, precision)
		change = extra if return_change else 0
		plan.append(
			{
				"mode_of_payment": row.get("mode_of_payment"),
				"received": received,
				"allocated": allocated,
				"recorded": flt(received - change, precision),
				"change": change,
			}
		)
	return plan


def _clean_rows(payments):
	rows = json.loads(payments) if isinstance(payments, str) else (payments or [])
	out = []
	for row in rows:
		row = frappe._dict(row)
		if flt(row.amount) < 0:
			frappe.throw(_("A payment amount cannot be negative."))
		if flt(row.amount) == 0:
			continue
		if not row.mode_of_payment:
			frappe.throw(_("Choose a mode of payment for every payment line."))
		out.append(row)
	return out


@frappe.whitelist(methods=["POST"])
def submit_with_payments(doctype, name, credit=0, return_change=1, payments=None, expected_due=None):
	doc = _get_invoice(doctype, name)
	reason = _blocked_reason(doc)
	if reason:
		frappe.throw(reason)

	precision = doc.precision("outstanding_amount")
	if expected_due is not None and flt(expected_due, precision) != flt(doc.outstanding_amount, precision):
		frappe.throw(_("The invoice total changed since the payment window was opened. Close it and try again."))

	credit = cint(credit)
	rows = [] if credit else _clean_rows(payments)
	if not credit and not rows:
		frappe.throw(_("Add at least one payment line, or choose Credit."))

	modes = {m.name: m for m in _modes_of_payment(doc.company)}
	for row in rows:
		if row.mode_of_payment not in modes:
			frappe.throw(
				_("Mode of payment {0} is disabled or has no account for company {1}.").format(
					frappe.bold(row.mode_of_payment), frappe.bold(doc.company)
				)
			)

	doc.submit()
	doc.reload()

	entries = []
	plan = plan_payments(doc.outstanding_amount, rows, cint(return_change), precision)
	for line in plan:
		if line["recorded"] <= 0:
			continue
		pe = _make_payment_entry(doc, modes[line["mode_of_payment"]], line)
		entries.append(pe.name)

	return {
		"invoice": doc.name,
		"payment_entries": entries,
		"change": flt(sum(line["change"] for line in plan), precision),
		"advance": flt(sum(line["recorded"] - line["allocated"] for line in plan), precision),
	}


def _make_payment_entry(doc, mode, line):
	from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry
	from erpnext.accounts.party import get_party_account_currency

	allocated, recorded = line["allocated"], line["recorded"]
	extra = flt(recorded - allocated, doc.precision("outstanding_amount"))

	if extra:
		# The excess stays on the party's account; that is only simple when no currency conversion is involved.
		party_type = "Customer" if doc.doctype == "Sales Invoice" else "Supplier"
		party_currency = get_party_account_currency(party_type, doc.get(_party_field(doc.doctype)), doc.company)
		account_currency = frappe.get_cached_value("Account", mode.account, "account_currency")
		if not (doc.currency == party_currency == account_currency):
			frappe.throw(
				_("Keeping the extra amount on the account needs the invoice, party and {0} in one currency. Turn on «Return change» instead.").format(
					frappe.bold(mode.name)
				)
			)

	pe = get_payment_entry(doc.doctype, doc.name, party_amount=allocated or recorded, bank_account=mode.account)
	if not allocated:
		pe.set("references", [])  # the invoice is already settled: this line is all advance
	if extra:
		pe.paid_amount = recorded
		pe.received_amount = recorded

	pe.mode_of_payment = mode.name
	pe.posting_date = doc.posting_date
	pe.reference_date = doc.posting_date
	if not pe.reference_no:
		pe.reference_no = doc.name  # required for Bank accounts
	pe.insert()
	pe.submit()
	return pe
