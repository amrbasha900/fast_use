"""One user's quick entry settings for one invoice type. Validated and written only by fast_use.api.quick_entry,
for the session user; readable only by that user (hooks: has_permission / permission_query_conditions)."""

from frappe.model.document import Document


class FastEntryPreferences(Document):
	def validate(self):
		from fast_use.api import quick_entry

		quick_entry.validate_preferences_doc(self)
