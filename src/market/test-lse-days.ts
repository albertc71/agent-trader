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
// England and Wales' bank holidays for 2022 to 2025, on which LSE closes, from GOV.UK
// (https://www.gov.uk/bank-holidays.json, read on 11 Dec 2026). They include the spring bank holiday moved
// to 2 June 2022, the Platinum Jubilee bank holiday on 3 June 2022, the bank holiday for Queen Elizabeth
// II's state funeral on 19 Sep 2022 and the one for King Charles III's coronation on 8 May 2023.
export const LSE_HOLIDAYS_2022_TO_2025 = [
  '2022-01-03', '2022-04-15', '2022-04-18', '2022-05-02', '2022-06-02', '2022-06-03', '2022-08-29', '2022-09-19', '2022-12-26', '2022-12-27',
  '2023-01-02', '2023-04-07', '2023-04-10', '2023-05-01', '2023-05-08', '2023-05-29', '2023-08-28', '2023-12-25', '2023-12-26',
  '2024-01-01', '2024-03-29', '2024-04-01', '2024-05-06', '2024-05-27', '2024-08-26', '2024-12-25', '2024-12-26',
  '2025-01-01', '2025-04-18', '2025-04-21', '2025-05-05', '2025-05-26', '2025-08-25', '2025-12-25', '2025-12-26',
];
