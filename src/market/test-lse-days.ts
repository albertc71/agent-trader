// LSE Business days (https://www.londonstockexchange.com/equities-trading/business-days), read on
// 8 Dec 2026, lists these holidays and 12:30 half days from 24 Dec 2026 through 2028.
// GOV.UK's England and Wales bank holidays (https://www.gov.uk/bank-holidays), read the same day,
// supply the earlier 2026 closures.
export const LSE_HOLIDAYS = [
  '2026-01-01', '2026-04-03', '2026-04-06', '2026-05-04', '2026-05-25', '2026-08-31', '2026-12-25', '2026-12-28',
  '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31', '2027-08-30', '2027-12-27', '2027-12-28',
  '2028-01-03', '2028-04-14', '2028-04-17', '2028-05-01', '2028-05-29', '2028-08-28', '2028-12-25', '2028-12-26',
];
export const LSE_HALF_DAYS = ['2026-12-24', '2026-12-31', '2027-12-24', '2027-12-31', '2028-12-22', '2028-12-29'];
