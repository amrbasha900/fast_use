// fast_use: a «Brand» filter on ERPNext's Stock Balance and Gross Profit reports.
// The report scripts belong to ERPNext, so the filter is added when Frappe loads a report's settings and before it
// builds the filter bar. The server side: Stock Balance already reads `brand`; Gross Profit is patched in
// fast_use/overrides/reports.py.
(() => {
	const REPORTS = {
		"Stock Balance": "item_group",
		"Gross Profit": "item_group",
	};

	function add_brand_filter(settings, after) {
		if (!settings) return;
		settings.filters = settings.filters || [];
		const filters = settings.filters;
		if (filters.some((f) => f.fieldname === "brand")) return;
		let index = filters.findIndex((f) => f.fieldname === after) + 1;
		if (index <= 0) index = filters.length;
		filters.splice(index, 0, { fieldname: "brand", label: __("Brand"), fieldtype: "Link", options: "Brand" });
	}

	function patch() {
		const proto = frappe.views && frappe.views.QueryReport && frappe.views.QueryReport.prototype;
		if (!proto || proto.__fast_use_brand) return Boolean(proto);
		const original = proto.get_report_settings;
		proto.get_report_settings = function () {
			return original.apply(this, arguments).then((result) => {
				if (REPORTS[this.report_name] !== undefined) add_brand_filter(this.report_settings, REPORTS[this.report_name]);
				return result;
			});
		};
		proto.__fast_use_brand = true;
		return true;
	}

	if (!patch()) $(document).on("app_ready", patch);
})();
