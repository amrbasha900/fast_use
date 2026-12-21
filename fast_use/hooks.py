app_name = "fast_use"
app_title = "Fast Use"
app_publisher = "Amr Basha"
app_description = "This App For Fast Add items to sales invoice and purchase invoice fast make invoices paid and add brand to stock balance filter"
app_email = "amrbasha9000@gmail.com"
app_license = "mit"

# Apps
# ------------------

required_apps = ["erpnext"]

# Each item in the list will be shown as an app in the apps page
# add_to_apps_screen = [
# 	{
# 		"name": "fast_use",
# 		"logo": "/assets/fast_use/logo.png",
# 		"title": "Fast Use",
# 		"route": "/fast_use",
# 		"has_permission": "fast_use.api.permission.has_app_permission"
# 	}
# ]

# Includes in <head>
# ------------------

# include js, css files in header of desk.html
# ?v= : bump with __version__ so browsers fetch the new files
app_include_css = "/assets/fast_use/css/fast_use.css?v=0.4.0"
app_include_js = [
	"/assets/fast_use/js/report_brand_filter.js?v=0.4.0",
	"/assets/fast_use/js/item_price_quick_entry.js?v=0.4.0",
	"/assets/fast_use/js/catalog.js?v=0.4.0",
]

# include js, css files in header of web template
# web_include_css = "/assets/fast_use/css/fast_use.css"
# web_include_js = "/assets/fast_use/js/fast_use.js"

# include custom scss in every website theme (without file extension ".scss")
# website_theme_scss = "fast_use/public/scss/website"

# include js, css files in header of web form
# webform_include_js = {"doctype": "public/js/doctype.js"}
# webform_include_css = {"doctype": "public/css/doctype.css"}

# include js in page
# page_js = {"page" : "public/js/file.js"}

# include js in doctype views
# Quick entry bar + Pay & Submit: one script for both invoices
doctype_js = {
	"Sales Invoice": "public/js/invoice.js",
	"Purchase Invoice": "public/js/invoice.js",
	"Item": "public/js/item.js",
	"Item Price": "public/js/item_price.js",
}
# doctype_list_js = {"doctype" : "public/js/doctype_list.js"}
# doctype_tree_js = {"doctype" : "public/js/doctype_tree.js"}
# doctype_calendar_js = {"doctype" : "public/js/doctype_calendar.js"}

# Svg Icons
# ------------------
# include app icons in desk
# app_include_icons = "fast_use/public/icons.svg"

# Home Pages
# ----------

# application home page (will override Website Settings)
# home_page = "login"

# website user home page (by Role)
# role_home_page = {
# 	"Role": "home_page"
# }

# Generators
# ----------

# automatically create page for each record of this doctype
# website_generators = ["Web Page"]

# Jinja
# ----------

# add methods and filters to jinja environment
# jinja = {
# 	"methods": "fast_use.utils.jinja_methods",
# 	"filters": "fast_use.utils.jinja_filters"
# }

# Installation
# ------------

# before_install = "fast_use.install.before_install"
# after_install = "fast_use.install.after_install"

# Uninstallation
# ------------

# before_uninstall = "fast_use.uninstall.before_uninstall"
# after_uninstall = "fast_use.uninstall.after_uninstall"

# Integration Setup
# ------------------
# To set up dependencies/integrations with other apps
# Name of the app being installed is passed as an argument

# before_app_install = "fast_use.utils.before_app_install"
# after_app_install = "fast_use.utils.after_app_install"

# Integration Cleanup
# -------------------
# To clean up dependencies/integrations with other apps
# Name of the app being uninstalled is passed as an argument

# before_app_uninstall = "fast_use.utils.before_app_uninstall"
# after_app_uninstall = "fast_use.utils.after_app_uninstall"

# Desk Notifications
# ------------------
# See frappe.core.notifications.get_notification_config

# notification_config = "fast_use.notifications.get_notification_config"

# Permissions
# -----------
# Permissions evaluated in scripted ways

# a user's quick entry settings are that user's only
permission_query_conditions = {
	"Fast Entry Preferences": "fast_use.api.quick_entry.prefs_query_conditions",
}

has_permission = {
	"Fast Entry Preferences": "fast_use.api.quick_entry.prefs_has_permission",
}

# DocType Class
# ---------------
# Override standard doctype classes

# override_doctype_class = {
# 	"ToDo": "custom_app.overrides.CustomToDo"
# }

# Document Events
# ---------------
# Hook on document methods and events

# doc_events = {
# 	"*": {
# 		"on_update": "method",
# 		"on_cancel": "method",
# 		"on_trash": "method"
# 	}
# }

# Scheduled Tasks
# ---------------

# scheduler_events = {
# 	"all": [
# 		"fast_use.tasks.all"
# 	],
# 	"daily": [
# 		"fast_use.tasks.daily"
# 	],
# 	"hourly": [
# 		"fast_use.tasks.hourly"
# 	],
# 	"weekly": [
# 		"fast_use.tasks.weekly"
# 	],
# 	"monthly": [
# 		"fast_use.tasks.monthly"
# 	],
# }

# Testing
# -------

# before_tests = "fast_use.install.before_tests"

# Overriding Methods
# ------------------------------
#
# override_whitelisted_methods = {
# 	"frappe.desk.doctype.event.event.get_events": "fast_use.event.get_events"
# }
#
# each overriding function accepts a `data` argument;
# generated from the base implementation of the doctype dashboard,
# along with any modifications made in other Frappe apps
# override_doctype_dashboards = {
# 	"Task": "fast_use.task.get_dashboard_data"
# }

# exempt linked doctypes from being automatically cancelled
#
# auto_cancel_exempted_doctypes = ["Auto Repeat"]

# Ignore links to specified DocTypes when deleting documents
# -----------------------------------------------------------

# ignore_links_on_delete = ["Communication", "ToDo"]

# Request Events
# ----------------
# Brand filter on ERPNext's Gross Profit report (fast_use/overrides/reports.py)
before_request = ["fast_use.overrides.reports.apply_patches"]
# after_request = ["fast_use.utils.after_request"]

# Job Events
# ----------
before_job = ["fast_use.overrides.reports.apply_patches"]
# after_job = ["fast_use.utils.after_job"]

# User Data Protection
# --------------------

# user_data_fields = [
# 	{
# 		"doctype": "{doctype_1}",
# 		"filter_by": "{filter_by}",
# 		"redact_fields": ["{field_1}", "{field_2}"],
# 		"partial": 1,
# 	},
# 	{
# 		"doctype": "{doctype_2}",
# 		"filter_by": "{filter_by}",
# 		"partial": 1,
# 	},
# 	{
# 		"doctype": "{doctype_3}",
# 		"strict": False,
# 	},
# 	{
# 		"doctype": "{doctype_4}"
# 	}
# ]

# Authentication and authorization
# --------------------------------

# auth_hooks = [
# 	"fast_use.auth.validate"
# ]

# Automatically update python controller files with type annotations for this app.
# export_python_type_annotations = True

# default_log_clearing_doctypes = {
# 	"Logging DocType Name": 30  # days to retain logs
# }

