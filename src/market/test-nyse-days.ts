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
