// NYSE's published holidays and early closes for 2026 to 2028, which the calendar's and the planner
// scheduler's checks compare against. The days are NYSE's own: its Holidays & Trading Hours page
// (https://www.nyse.com/markets/hours-calendars), read on 7 Dec 2026, lists these holidays for 2026 to
// 2028 and these early closes at 1:00 p.m., with a 9:30 a.m. to 4:00 p.m. core session.
export const NYSE_HOLIDAYS = [
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  // No New Year's Day holiday is observed in 2028, since 1 Jan 2028 is a Saturday.
  '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19', '2028-07-04', '2028-09-04', '2028-11-23', '2028-12-25',
];
export const NYSE_EARLY_CLOSES = ['2026-11-27', '2026-12-24', '2027-11-26', '2028-07-03', '2028-11-24'];
// NYSE's holidays for 2022 to 2025, which the lab export's check compares against. NYSE's Holidays & Trading
// Hours page, as the Internet Archive kept it on 1 Jun 2022 and 1 Jun 2023, lists the regular holidays for
// 2022 to 2025 (no New Year's Day holiday in 2022, since 1 Jan 2022 was a Saturday). NYSE closed on
// 9 Jan 2025 for the national day of mourning for President Carter, as its owner Intercontinental Exchange
// announced on 30 Dec 2024.
export const NYSE_HOLIDAYS_2022_TO_2025 = [
  '2022-01-17', '2022-02-21', '2022-04-15', '2022-05-30', '2022-06-20', '2022-07-04', '2022-09-05', '2022-11-24', '2022-12-26',
  '2023-01-02', '2023-01-16', '2023-02-20', '2023-04-07', '2023-05-29', '2023-06-19', '2023-07-04', '2023-09-04', '2023-11-23', '2023-12-25',
  '2024-01-01', '2024-01-15', '2024-02-19', '2024-03-29', '2024-05-27', '2024-06-19', '2024-07-04', '2024-09-02', '2024-11-28', '2024-12-25',
  '2025-01-01', '2025-01-09', '2025-01-20', '2025-02-17', '2025-04-18', '2025-05-26', '2025-06-19', '2025-07-04', '2025-09-01', '2025-11-27', '2025-12-25',
];
