import unittest

from fast_use.api.payments import plan_payments


class TestPaymentPlan(unittest.TestCase):
	"""How Pay & Submit splits the payment lines (no database needed)."""

	def test_return_change(self):
		# invoice 200: bank 50, then cash 200 -> cash records 150, 50 handed back
		plan = plan_payments(200, [{"amount": 50}, {"amount": 200}], return_change=True)
		self.assertEqual([p["recorded"] for p in plan], [50, 150])
		self.assertEqual([p["change"] for p in plan], [0, 50])

	def test_keep_excess_on_account(self):
		plan = plan_payments(200, [{"amount": 50}, {"amount": 200}], return_change=False)
		self.assertEqual([p["recorded"] for p in plan], [50, 200])
		self.assertEqual([p["allocated"] for p in plan], [50, 150])
		self.assertEqual(sum(p["change"] for p in plan), 0)

	def test_line_after_fully_paid(self):
		plan = plan_payments(200, [{"amount": 200}, {"amount": 30}], return_change=True)
		self.assertEqual(plan[1]["recorded"], 0)
		self.assertEqual(plan[1]["change"], 30)
		plan = plan_payments(200, [{"amount": 200}, {"amount": 30}], return_change=False)
		self.assertEqual((plan[1]["allocated"], plan[1]["recorded"]), (0, 30))

	def test_partial(self):
		plan = plan_payments(200, [{"amount": 120}], return_change=True)
		self.assertEqual((plan[0]["allocated"], plan[0]["change"]), (120, 0))

	def test_rounding(self):
		# amounts are rounded to the currency precision: 33.33 + 66.68 = 100.01 against 100 due
		plan = plan_payments(100, [{"amount": 33.333}, {"amount": 66.677}], return_change=True, precision=2)
		self.assertAlmostEqual(sum(p["recorded"] for p in plan), 100, places=2)
		self.assertAlmostEqual(plan[1]["change"], 0.01, places=2)
